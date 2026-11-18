import { v, type Infer } from "convex/values";
import type { MutationCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { sameValue, startRecording } from "../platform/activity";
import { claimNext, finishJob, heldBy, releaseJob } from "../platform/jobs";
import { thingsFaceKeys, vThingsFace, vThingsFaceKey, type ThingsFace, type ThingsFaceKey, type ThingsRefusal } from "./tables";
import { differingKeys, faceOf, linkedIds, taskFieldsFrom } from "./thingsFace";
import { itemTask, vRawItem, type RawItem } from "./thingsRead";

const vScriptChange = v.union(
  v.object({ kind: v.literal("title"), value: v.string() }),
  v.object({ kind: v.literal("notes"), value: v.string() }),
  v.object({ kind: v.literal("status"), value: v.union(v.literal("open"), v.literal("completed"), v.literal("canceled")) }),
  v.object({ kind: v.literal("deadline"), value: v.union(v.string(), v.null()) }),
  v.object({ kind: v.literal("list"), value: v.union(v.literal("inbox"), v.literal("anytime"), v.literal("someday")) }),
  v.object({ kind: v.literal("schedule"), value: v.string() }),
  v.object({ kind: v.literal("area"), value: v.string() }),
  v.object({ kind: v.literal("project"), value: v.string() }),
  v.object({ kind: v.literal("trash") }),
);

const vPlan = v.object({
  want: vThingsFace,
  write: v.array(vThingsFaceKey),
  already: v.array(vThingsFaceKey),
  conflict: v.array(vThingsFaceKey),
  unsupported: v.array(vThingsFaceKey),
});

export const vStep = v.union(
  v.object({ action: v.literal("create"), title: v.string() }),
  v.object({ action: v.literal("read"), thingsId: v.string() }),
  v.object({ action: v.literal("write"), thingsId: v.string(), changes: v.array(vScriptChange), plan: v.optional(vPlan) }),
);

export const vStepOutput = v.union(
  v.object({ kind: v.literal("created"), thingsId: v.string() }),
  v.object({ kind: v.literal("item"), today: v.string(), item: v.union(vRawItem, v.null()) }),
  v.object({ kind: v.literal("failed"), message: v.string() }),
);

type Step = Infer<typeof vStep>;
type StepOutput = Infer<typeof vStepOutput>;
type Plan = Infer<typeof vPlan>;
type ScriptChange = Infer<typeof vScriptChange>;
const stepOf = (step: Step) => step;

type FieldResult = "applied" | "conflict" | "failed" | "unsupported";
type ThingsJob = Doc<"jobs"> & { job: Extract<Doc<"jobs">["job"], { kind: "things" }> };

const CLAIM_SCAN = 10;
const WAITING_SCAN = 100;

const createdFace = (title: string) =>
  ({
    title,
    notes: "",
    when: { kind: "inbox" },
    deadline: null,
    container: { kind: "loose" },
    status: "open",
    trashed: false,
  }) satisfies ThingsFace;

const isThingsJob = (job: Doc<"jobs">): job is ThingsJob => job.job.kind === "things";

export const waitingCount = async (ctx: MutationCtx) => {
  const [queued, claimed] = await Promise.all(
    (["queued", "claimed"] as const).map((kind) =>
      ctx.db
        .query("jobs")
        .withIndex("by_kind_status_available", (q) => q.eq("job.kind", "things").eq("status.kind", kind))
        .take(WAITING_SCAN),
    ),
  );
  return (queued?.length ?? 0) + (claimed?.length ?? 0);
};

const refusalReason = (results: Partial<Record<ThingsFaceKey, FieldResult>>) => {
  const outcomes = Object.values(results);
  if (outcomes.includes("conflict")) return "things_changed";
  if (outcomes.includes("unsupported")) return "unsupported";
  return "failed";
};

const setRefusal = (ctx: MutationCtx, taskId: Id<"tasks">, refusal: ThingsRefusal | undefined) =>
  ctx.db.patch("tasks", taskId, { thingsRefusal: refusal });

const thingsIdOf = async (ctx: MutationCtx, container: ThingsFace["container"]) => {
  if (container.kind === "loose") return null;
  const doc = container.kind === "area" ? await ctx.db.get("areas", container.areaId) : await ctx.db.get("projects", container.projectId);
  return doc?.things?.id;
};

const itemFace = async (ctx: MutationCtx, item: RawItem, today: string, fallback: ThingsFace) => {
  const read = itemTask(item, today);
  if (read.isErr()) return null;
  const task = read.value;
  return {
    title: task.title,
    notes: task.notes,
    when: task.when
      ? task.when.kind === "scheduled"
        ? { kind: "scheduled", date: task.when.date }
        : { kind: task.when.kind }
      : fallback.when,
    deadline: task.deadline ?? null,
    container: await linkedIds(ctx).container(task),
    status: task.status,
    trashed: task.trashed,
  } satisfies ThingsFace;
};

const whenChange = (when: ThingsFace["when"]) =>
  when.kind === "scheduled"
    ? ({ kind: "schedule", value: when.date } satisfies ScriptChange)
    : when.kind === "inbox"
      ? null
      : ({ kind: "list", value: when.kind } satisfies ScriptChange);

const changesFor = async (ctx: MutationCtx, plan: Plan, current: ThingsFace) => {
  const writing = new Set(plan.write);
  const settled = (key: ThingsFaceKey) => (plan.conflict.includes(key) ? current : plan.want)[key];
  const changes: ScriptChange[] = [];
  const restore = writing.has("trashed") && !plan.want.trashed;
  const container = writing.has("container") || restore ? (settled("container") as ThingsFace["container"]) : null;
  if (restore || container) changes.push({ kind: "list", value: "inbox" });
  if (container && container.kind !== "loose") {
    const thingsId = await thingsIdOf(ctx, container);
    if (thingsId) changes.push({ kind: container.kind, value: thingsId });
  }
  const when = writing.has("when") ? plan.want.when : restore || container ? (settled("when") as ThingsFace["when"]) : null;
  const scheduled = when && whenChange(when);
  if (scheduled) changes.push(scheduled);
  if (when?.kind === "inbox" && !(restore || container)) changes.push({ kind: "list", value: "inbox" });
  if (writing.has("title")) changes.push({ kind: "title", value: plan.want.title });
  if (writing.has("notes")) changes.push({ kind: "notes", value: plan.want.notes });
  if (writing.has("deadline")) changes.push({ kind: "deadline", value: plan.want.deadline });
  if (writing.has("status")) changes.push({ kind: "status", value: plan.want.status });
  if (writing.has("trashed") && plan.want.trashed) changes.push({ kind: "trash" });
  return changes;
};

const planFor = async (ctx: MutationCtx, mine: ThingsFace, base: ThingsFace, current: ThingsFace) => {
  const plan: Plan = { want: mine, write: [], already: [], conflict: [], unsupported: [] };
  for (const key of differingKeys(mine, base)) {
    if (sameValue(current[key], mine[key])) plan.already.push(key);
    else if (!sameValue(current[key], base[key])) plan.conflict.push(key);
    else if (key === "container" && mine.container.kind !== "loose" && !(await thingsIdOf(ctx, mine.container))) plan.unsupported.push(key);
    else plan.write.push(key);
  }
  return plan;
};

const finish = async (
  ctx: MutationCtx,
  job: ThingsJob,
  task: Doc<"tasks">,
  item: RawItem,
  current: ThingsFace,
  want: ThingsFace,
  results: Partial<Record<ThingsFaceKey, FieldResult>>,
) => {
  const mine = faceOf(task);
  const thingsWins = thingsFaceKeys.filter((key) => !sameValue(current[key], mine[key]) && sameValue(mine[key], want[key]));
  if (thingsWins.length > 0) {
    const record = startRecording(ctx, { kind: "things" }, "things.receipt");
    await record.patch("tasks", task._id, taskFieldsFrom(current, thingsWins, task, Date.now()));
    await record.finish();
  }
  const listed = itemTask(item, "").map((read) => read.list).unwrapOr(undefined);
  const link = task.things ?? { id: item.id, list: "inbox" as const, index: 0, modifiedAt: item.modified };
  await ctx.db.patch("tasks", task._id, {
    things: { ...link, id: item.id, list: listed ?? link.list, modifiedAt: item.modified, seen: current },
  });
  const refused = (Object.entries(results) as [ThingsFaceKey, FieldResult][]).filter(([, result]) => result !== "applied");
  await setRefusal(
    ctx,
    task._id,
    refused.length > 0 ? { at: Date.now(), reason: refusalReason(results), fields: refused.map(([key]) => key) } : undefined,
  );
  await finishJob(ctx, job._id, {
    outcome: refused.length === 0 ? "applied" : refused.length === Object.keys(results).length ? "refused" : "partly_applied",
    thingsId: item.id,
    fields: results,
  });
};

const giveUp = async (ctx: MutationCtx, job: ThingsJob, task: Doc<"tasks"> | null, reason: ThingsRefusal["reason"], error: string) => {
  await releaseJob(ctx, job, error, false);
  if (!task) return;
  const seen = task.things?.seen;
  const keys = seen ? differingKeys(faceOf(task), seen) : [...thingsFaceKeys];
  if (seen && keys.length > 0) {
    const record = startRecording(ctx, { kind: "things" }, "things.receipt");
    await record.patch("tasks", task._id, taskFieldsFrom(seen, keys, task, Date.now()));
    await record.finish();
  }
  await setRefusal(ctx, task._id, { at: Date.now(), reason, fields: keys });
};

const taskOf = async (ctx: MutationCtx, job: ThingsJob) =>
  job.job.payload.entity.table === "tasks" ? ctx.db.get("tasks", job.job.payload.entity.id) : null;

const firstStep = async (ctx: MutationCtx, job: ThingsJob) => {
  const { entity, thingsId, creatingSince } = job.job.payload;
  if (entity.table !== "tasks") {
    await finishJob(ctx, job._id, { outcome: "unsupported", reason: "Only Tasks reach Things for now." });
    return null;
  }
  const task = await ctx.db.get("tasks", entity.id);
  if (!task) {
    if (thingsId) return stepOf({ action: "write", thingsId, changes: [{ kind: "trash" }] });
    await finishJob(ctx, job._id, { outcome: "nothing_to_change" });
    return null;
  }
  if (!task.things) {
    if (creatingSince !== undefined) {
      await giveUp(ctx, job, task, "interrupted", "interrupted_create");
      return null;
    }
    if (task.trashedAt !== undefined) {
      await finishJob(ctx, job._id, { outcome: "nothing_to_change" });
      return null;
    }
    await ctx.db.patch("jobs", job._id, { job: { ...job.job, payload: { ...job.job.payload, creatingSince: Date.now() } } });
    return stepOf({ action: "create", title: task.title });
  }
  const { seen } = task.things;
  if (seen && differingKeys(faceOf(task), seen).length === 0) {
    await finishJob(ctx, job._id, { outcome: "nothing_to_change" });
    return null;
  }
  return stepOf({ action: "read", thingsId: task.things.id });
};

export const claimOperation = async (ctx: MutationCtx, worker: Doc<"workers">) => {
  for (let scanned = 0; scanned < CLAIM_SCAN; scanned += 1) {
    const job = await claimNext(ctx, worker, ["things"]);
    if (!job) return null;
    if (!isThingsJob(job)) continue;
    const step = await firstStep(ctx, job);
    if (step) return { jobId: job._id, attempt: job.attempts, step };
  }
  return null;
};

const linkCreated = async (ctx: MutationCtx, job: ThingsJob, task: Doc<"tasks">, thingsId: string, title: string) => {
  const seen = createdFace(title);
  await ctx.db.patch("tasks", task._id, {
    things: { id: thingsId, list: "inbox", index: 0, modifiedAt: Date.now(), seen },
  });
  const { creatingSince: _creating, ...payload } = job.job.payload;
  await ctx.db.patch("jobs", job._id, { job: { ...job.job, payload } });
  if (differingKeys(faceOf(task), seen).length > 0) return stepOf({ action: "read", thingsId });
  await setRefusal(ctx, task._id, undefined);
  await finishJob(ctx, job._id, { outcome: "applied", thingsId, fields: { title: "applied" } });
  return null;
};

const afterFailure = async (ctx: MutationCtx, job: ThingsJob, step: Step, message: string) => {
  const task = await taskOf(ctx, job);
  if (step.action === "create" && !message.includes("Things is not running")) {
    await giveUp(ctx, job, task, "interrupted", "interrupted_create");
    return;
  }
  if (step.action === "create") {
    const { creatingSince: _creating, ...payload } = job.job.payload;
    await ctx.db.patch("jobs", job._id, { job: { ...job.job, payload } });
  }
  const retrying = await releaseJob(ctx, job, message, true);
  if (!retrying) await giveUp(ctx, job, task, "failed", message);
};

const afterItem = async (ctx: MutationCtx, job: ThingsJob, step: Exclude<Step, { action: "create" }>, item: RawItem | null, today: string) => {
  const task = await taskOf(ctx, job);
  if (!task || !task.things) {
    const trashed = item === null || item.lists.includes("trash");
    await finishJob(ctx, job._id, { outcome: trashed ? "applied" : "failed", thingsId: step.thingsId, fields: { trashed: trashed ? "applied" : "failed" } });
    return null;
  }
  const mine = faceOf(task);
  if (!item) {
    await setRefusal(ctx, task._id, { at: Date.now(), reason: "missing", fields: differingKeys(mine, task.things.seen ?? mine) });
    await finishJob(ctx, job._id, { outcome: "refused", thingsId: step.thingsId, reason: "missing" });
    return null;
  }
  const base = task.things.seen ?? mine;
  const current = await itemFace(ctx, item, today, base);
  if (!current) {
    await giveUp(ctx, job, task, "failed", "unreadable_item");
    return null;
  }
  if (step.action === "write" && step.plan) {
    const { plan } = step;
    const results: Partial<Record<ThingsFaceKey, FieldResult>> = {};
    for (const key of plan.write) results[key] = sameValue(current[key], plan.want[key]) ? "applied" : "failed";
    for (const key of plan.already) results[key] = "applied";
    for (const key of plan.conflict) results[key] = "conflict";
    for (const key of plan.unsupported) results[key] = "unsupported";
    await finish(ctx, job, task, item, current, plan.want, results);
    return null;
  }
  const plan = await planFor(ctx, mine, base, current);
  if (plan.write.length === 0) {
    const results: Partial<Record<ThingsFaceKey, FieldResult>> = {};
    for (const key of plan.already) results[key] = "applied";
    for (const key of plan.conflict) results[key] = "conflict";
    for (const key of plan.unsupported) results[key] = "unsupported";
    await finish(ctx, job, task, item, current, mine, results);
    return null;
  }
  return stepOf({ action: "write", thingsId: item.id, changes: await changesFor(ctx, plan, current), plan });
};

const nextStep = async (ctx: MutationCtx, job: ThingsJob, step: Step, output: StepOutput) => {
  if (output.kind === "failed") {
    await afterFailure(ctx, job, step, output.message);
    return null;
  }
  if (output.kind === "created") {
    const task = await taskOf(ctx, job);
    if (step.action !== "create" || !task) {
      await finishJob(ctx, job._id, { outcome: "failed", reason: "unexpected_create", thingsId: output.thingsId });
      return null;
    }
    return linkCreated(ctx, job, task, output.thingsId, step.title);
  }
  if (step.action === "create") {
    await giveUp(ctx, job, await taskOf(ctx, job), "interrupted", "create_returned_item");
    return null;
  }
  return afterItem(ctx, job, step, output.item, output.today);
};

export const advance = async (
  ctx: MutationCtx,
  worker: Doc<"workers">,
  { jobId, attempt, step, output }: { jobId: Id<"jobs">; attempt: number; step: Step; output: StepOutput },
) => {
  const held = await heldBy(ctx, worker, jobId, attempt);
  if (held.isErr() || !isThingsJob(held.value)) return null;
  const next = await nextStep(ctx, held.value, step, output);
  return next && { jobId, attempt, step: next };
};
