import { v } from "convex/values";
import { Clock, Effect } from "effect";
import { asWire } from "../../shared/result";
import { truncateBody, vAnytypeOperation } from "../../shared/anytype";
import { ownerMutation, ownerQuery, reading, writing } from "../platform/effect";
import { sha256Hex } from "../platform/workers";
import { CallExpired, CallNotFound, CallNotQueued, CallNotRunning } from "./errors";
import { RUN_ALLOWANCE_MS } from "./model";

const PENDING_LIMIT = 20;

export const pending = ownerQuery({
  args: {},
  handler: () =>
    reading(async (ctx) => {
      const queued = await ctx.db
        .query("anytypeCalls")
        .withIndex("by_status_deadline", (q) => q.eq("status.kind", "queued"))
        .take(PENDING_LIMIT);
      return queued.map((call) => ({ callId: call._id, operation: call.operation, request: call.request }));
    }),
});

export const publishCatalogue = ownerMutation({
  args: { specVersion: v.string(), operations: v.array(vAnytypeOperation) },
  handler: Effect.fn("anytype.publishCatalogue")(function* ({ specVersion, operations }) {
    const hash = yield* Effect.promise(() => sha256Hex(JSON.stringify({ specVersion, operations })));
    const current = yield* reading((ctx) => ctx.db.query("anytypeCatalogue").first());
    if (current?.hash === hash) return { changed: false };
    const publishedAt = yield* Clock.currentTimeMillis;
    const catalogue = { specVersion, hash, publishedAt, operations };
    if (current) yield* writing((ctx) => ctx.db.replace("anytypeCatalogue", current._id, catalogue));
    else yield* writing((ctx) => ctx.db.insert("anytypeCatalogue", catalogue));
    return { changed: true };
  }),
});

const loadCall = Effect.fn("anytype.loadCall")(function* (callId: string) {
  const id = yield* reading(async (ctx) => ctx.db.normalizeId("anytypeCalls", callId));
  const call = id ? yield* reading((ctx) => ctx.db.get("anytypeCalls", id)) : null;
  if (!call) return yield* new CallNotFound();
  return call;
});

export const claim = ownerMutation({
  args: { callId: v.string() },
  handler: Effect.fn("anytype.claim")(function* ({ callId }) {
    const call = yield* loadCall(callId);
    if (call.status.kind !== "queued") return yield* new CallNotQueued();
    const now = yield* Clock.currentTimeMillis;
    if (now >= call.deadline) {
      yield* writing((ctx) => ctx.db.patch("anytypeCalls", call._id, { status: { kind: "expired", at: now, stage: "queued" } }));
      return yield* new CallExpired();
    }
    yield* writing((ctx) =>
      ctx.db.patch("anytypeCalls", call._id, { status: { kind: "running", claimedAt: now, until: now + RUN_ALLOWANCE_MS } }),
    );
    return { request: call.request };
  }, asWire),
});

export const finish = ownerMutation({
  args: {
    callId: v.string(),
    outcome: v.union(
      v.object({ kind: v.literal("response"), status: v.number(), body: v.string() }),
      v.object({ kind: v.literal("failure"), reason: v.string() }),
    ),
  },
  handler: Effect.fn("anytype.finish")(function* ({ callId, outcome }) {
    const call = yield* loadCall(callId);
    if (call.status.kind !== "running") return yield* new CallNotRunning();
    const at = yield* Clock.currentTimeMillis;
    yield* writing((ctx) =>
      ctx.db.patch("anytypeCalls", call._id, {
        status:
          outcome.kind === "response"
            ? { kind: "done", at, result: { status: outcome.status, ...truncateBody(outcome.body) } }
            : { kind: "failed", at, reason: outcome.reason.slice(0, 2_000) },
      }),
    );
    return { finished: true as const };
  }, asWire),
});
