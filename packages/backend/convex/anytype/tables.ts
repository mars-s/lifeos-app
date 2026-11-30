import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";
import { vAnytypeOperation, vAnytypeRequest } from "../../shared/anytype";

export const vAnytypeResult = v.object({ status: v.number(), body: v.string(), truncated: v.boolean() });

export const vExpiredStage = v.union(v.literal("queued"), v.literal("running"));

export const vAnytypeCallStatus = v.union(
  v.object({ kind: v.literal("queued") }),
  v.object({ kind: v.literal("running"), claimedAt: v.number(), until: v.number() }),
  v.object({ kind: v.literal("done"), at: v.number(), result: vAnytypeResult }),
  v.object({ kind: v.literal("failed"), at: v.number(), reason: v.string() }),
  v.object({ kind: v.literal("expired"), at: v.number(), stage: vExpiredStage }),
);

export type AnytypeCallStatus = Infer<typeof vAnytypeCallStatus>;
export type AnytypeResult = Infer<typeof vAnytypeResult>;

export const anytypeTables = {
  anytypeCatalogue: defineTable({
    specVersion: v.string(),
    hash: v.string(),
    publishedAt: v.number(),
    operations: v.array(vAnytypeOperation),
  }),
  anytypeCalls: defineTable({
    operation: v.string(),
    request: vAnytypeRequest,
    status: vAnytypeCallStatus,
    deadline: v.number(),
    connectionId: v.string(),
  })
    .index("by_status_deadline", ["status.kind", "deadline"])
    .index("by_deadline", ["deadline"]),
};
