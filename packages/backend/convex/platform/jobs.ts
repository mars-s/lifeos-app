import { v } from "convex/values";
import { err, ok } from "neverthrow";
import { internalMutation, type MutationCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { serialise } from "../../shared/result";
import { vJob, type Job, type JobKind } from "./tables";
import { workerMutation } from "./access";

export const jobKinds = {
  things: { maxAttempts: 5, leaseMs: 60_000 },
  agent: { maxAttempts: 1, leaseMs: 15 * 60_000 },
} as const satisfies Record<JobKind, { maxAttempts: number; leaseMs: number }>;

const retryDelayMs = (attempts: number) => Math.min(5 * 60_000, 5_000 * 2 ** Math.max(0, attempts - 1));

export type JobError = { readonly kind: "not_claimed"; readonly jobId: Id<"jobs"> };

export const enqueueJob = async (ctx: MutationCtx, job: Job, idempotencyKey: string) => {
  const existing = await ctx.db
    .query("jobs")
    .withIndex("by_idempotency_key", (q) => q.eq("idempotencyKey", idempotencyKey))
    .unique();
  if (existing) return existing._id;
  return ctx.db.insert("jobs", {
    job,
    idempotencyKey,
    status: { kind: "queued", availableAt: Date.now() },
    attempts: 0,
  });
};

export const enqueue = internalMutation({
  args: { job: vJob, idempotencyKey: v.string() },
  handler: (ctx, { job, idempotencyKey }) => enqueueJob(ctx, job, idempotencyKey),
});

const nextQueued = (ctx: MutationCtx, kind: JobKind, now: number) =>
  ctx.db
    .query("jobs")
    .withIndex("by_kind_status_available", (q) =>
      q.eq("job.kind", kind).eq("status.kind", "queued").lte("status.availableAt", now),
    )
    .first();

const nextExpired = (ctx: MutationCtx, kind: JobKind, now: number) =>
  ctx.db
    .query("jobs")
    .withIndex("by_kind_status_lease", (q) =>
      q.eq("job.kind", kind).eq("status.kind", "claimed").lt("status.leaseUntil", now),
    )
    .first();

const claimableOf = async (ctx: MutationCtx, kind: JobKind, now: number) => {
  const queued = await nextQueued(ctx, kind, now);
  if (queued) return queued;
  for (let expired = await nextExpired(ctx, kind, now); expired; expired = await nextExpired(ctx, kind, now)) {
    if (expired.attempts < jobKinds[kind].maxAttempts) return expired;
    await ctx.db.patch("jobs", expired._id, { status: { kind: "failed", at: now, error: "lease_expired" } });
  }
  return null;
};

export const claimNext = async (ctx: MutationCtx, worker: Doc<"workers">, kinds: readonly JobKind[]) => {
  const now = Date.now();
  for (const kind of kinds) {
    const job = await claimableOf(ctx, kind, now);
    if (!job) continue;
    const leaseUntil = now + jobKinds[kind].leaseMs;
    const attempts = job.attempts + 1;
    await ctx.db.patch("jobs", job._id, {
      status: { kind: "claimed", workerId: worker._id, leaseUntil, heartbeatAt: now },
      attempts,
    });
    return { ...job, attempts, leaseUntil };
  }
  return null;
};

export const claim = workerMutation({
  args: {},
  handler: async (ctx, _args, worker) => {
    const job = await claimNext(ctx, worker, worker.capabilities);
    return job && { jobId: job._id, job: job.job, attempts: job.attempts, leaseUntil: job.leaseUntil };
  },
});

export const heldBy = async (ctx: MutationCtx, worker: Doc<"workers">, jobId: Id<"jobs">, attempt: number) => {
  const job = await ctx.db.get("jobs", jobId);
  const held = job?.status.kind === "claimed" && job.status.workerId === worker._id && job.attempts === attempt;
  return held ? ok<Doc<"jobs">, JobError>(job) : err<Doc<"jobs">, JobError>({ kind: "not_claimed", jobId });
};

export const heartbeat = workerMutation({
  args: { jobId: v.id("jobs"), attempt: v.number() },
  handler: async (ctx, { jobId, attempt }, worker) =>
    serialise(
      await (await heldBy(ctx, worker, jobId, attempt)).asyncMap(async (job) => {
        const now = Date.now();
        const leaseUntil = now + jobKinds[job.job.kind].leaseMs;
        if (job.status.kind === "claimed") {
          await ctx.db.patch("jobs", jobId, { status: { ...job.status, leaseUntil, heartbeatAt: now } });
        }
        return { leaseUntil };
      }),
    ),
});

export const complete = workerMutation({
  args: { jobId: v.id("jobs"), attempt: v.number(), receipt: v.any() },
  handler: async (ctx, { jobId, attempt, receipt }, worker) =>
    serialise(
      await (await heldBy(ctx, worker, jobId, attempt)).asyncMap(async () => {
        await finishJob(ctx, jobId, receipt);
        return { jobId };
      }),
    ),
});

export const finishJob = (ctx: MutationCtx, jobId: Id<"jobs">, receipt: unknown) =>
  ctx.db.patch("jobs", jobId, { status: { kind: "done", at: Date.now(), receipt } });

export const releaseJob = async (ctx: MutationCtx, job: Doc<"jobs">, error: string, retry: boolean) => {
  const now = Date.now();
  const retrying = retry && job.attempts < jobKinds[job.job.kind].maxAttempts;
  await ctx.db.patch("jobs", job._id, {
    status: retrying ? { kind: "queued", availableAt: now + retryDelayMs(job.attempts) } : { kind: "failed", at: now, error },
  });
  return retrying;
};

export const fail = workerMutation({
  args: { jobId: v.id("jobs"), attempt: v.number(), error: v.string(), retry: v.boolean() },
  handler: async (ctx, { jobId, attempt, error, retry }, worker) =>
    serialise(
      await (await heldBy(ctx, worker, jobId, attempt)).asyncMap(async (job) => ({
        retrying: await releaseJob(ctx, job, error, retry),
      })),
    ),
});
