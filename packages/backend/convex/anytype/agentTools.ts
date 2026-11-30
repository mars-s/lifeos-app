import { tool, type ToolCtx, type ToolDefinition } from "@convex-dev/mcp";
import { ConvexError, v, type Infer } from "convex/values";
import { Clock, Effect, Result, Schema } from "effect";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { MCP_SCOPES, requireOwnerConnection, vAgentCaller, type AgentCaller } from "../platform/access";
import { acting, agentQuery, internalAction, internalMutation, internalQuery, reading, writing } from "../platform/effect";
import type { AnytypeOperation } from "../../shared/anytype";
import {
  CALL_DEADLINE_MS,
  KEEP_CALLS_MS,
  bodyOf,
  forwardable,
  neverForwardedReason,
  planCall,
  progressOf,
  refusalMessage,
} from "./model";
import { NeverForwarded, NoCatalogue, UnknownOperation } from "./errors";
import { vAnytypeCallStatus, type AnytypeCallStatus } from "./tables";

const POLL_MS = 250;
const PURGE_BATCH = 100;

const refuse = (message: string) => Effect.die(new ConvexError(message));

const Params = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])));

const decodeParams = Schema.decodeUnknownResult(Params);

const vTool = v.union(v.literal("read"), v.literal("write"));

const loadCatalogue = reading((ctx) => ctx.db.query("anytypeCatalogue").first());

export const request = internalMutation({
  args: { caller: vAgentCaller, via: vTool, operation: v.string(), params: v.string(), body: v.optional(v.string()) },
  handler: Effect.fn("anytype.request")(function* ({ caller, via, operation, params, body }) {
    yield* Effect.sync(() => requireOwnerConnection(caller));
    const given = decodeParams(params);
    if (Result.isFailure(given)) return yield* refuse("params must be an object of strings, numbers and booleans.");
    const catalogue = yield* loadCatalogue;
    const input = { operation, params: given.success, ...(body !== undefined ? { body } : {}) };
    const planned = planCall(catalogue?.operations ?? null, input, via, caller.scopes.includes(MCP_SCOPES.write));
    if (Result.isFailure(planned)) return yield* refuse(refusalMessage(planned.failure));
    const now = yield* Clock.currentTimeMillis;
    return yield* writing((ctx) =>
      ctx.db.insert("anytypeCalls", {
        ...planned.success,
        status: { kind: "queued" },
        deadline: now + CALL_DEADLINE_MS,
        connectionId: caller.connectionId,
      }),
    );
  }),
});

export const state = internalQuery({
  args: { callId: v.id("anytypeCalls") },
  handler: ({ callId }) => reading((ctx) => ctx.db.get("anytypeCalls", callId)),
});

const settle = (call: Doc<"anytypeCalls">, now: number) => {
  const progress = progressOf(call, now);
  if (progress.kind !== "expire") return undefined;
  const stage = call.status.kind === "running" ? ("running" as const) : ("queued" as const);
  const expired: AnytypeCallStatus = { kind: "expired", at: now, stage };
  return expired;
};

export const expire = internalMutation({
  args: { callId: v.id("anytypeCalls") },
  returns: v.union(vAnytypeCallStatus, v.null()),
  handler: Effect.fn("anytype.expire")(function* ({ callId }) {
    const call = yield* reading((ctx) => ctx.db.get("anytypeCalls", callId));
    if (!call) return null;
    const now = yield* Clock.currentTimeMillis;
    const expired = settle(call, now);
    if (!expired) return call.status;
    yield* writing((ctx) => ctx.db.patch("anytypeCalls", callId, { status: expired }));
    return expired;
  }),
});

const readCall = (callId: Id<"anytypeCalls">) =>
  acting((ctx) => {
    const read: Promise<Doc<"anytypeCalls"> | null> = ctx.runQuery(internal.anytype.agentTools.state, { callId });
    return read;
  });

const expireCall = (callId: Id<"anytypeCalls">) =>
  acting((ctx) => {
    const expired: Promise<AnytypeCallStatus | null> = ctx.runMutation(internal.anytype.agentTools.expire, { callId });
    return expired;
  });

export const wait = internalAction({
  args: { callId: v.id("anytypeCalls") },
  returns: vAnytypeCallStatus,
  handler: Effect.fn("anytype.wait")(function* ({ callId }) {
    for (;;) {
      const call = yield* readCall(callId);
      if (!call) return yield* Effect.die(new Error("The Anytype call disappeared while LifeOS waited for it."));
      const progress = progressOf(call, yield* Clock.currentTimeMillis);
      if (progress.kind === "settled") return progress.status;
      if (progress.kind === "expire") {
        const status = yield* expireCall(callId);
        if (status && status.kind !== "queued" && status.kind !== "running") return status;
      }
      yield* Effect.sleep(POLL_MS);
    }
  }),
});

export const purge = internalMutation({
  args: {},
  handler: Effect.fn("anytype.purge")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const old = yield* reading((ctx) =>
      ctx.db
        .query("anytypeCalls")
        .withIndex("by_deadline", (q) => q.lt("deadline", now - KEEP_CALLS_MS))
        .take(PURGE_BATCH),
    );
    for (const call of old) yield* writing((ctx) => ctx.db.delete("anytypeCalls", call._id));
    return { purged: old.length };
  }),
});

const paramsOf = (operation: AnytypeOperation, detail: boolean) =>
  [
    ...operation.pathParams.map((param) => ({ ...param, in: "path" as const })),
    ...operation.queryParams.map((param) => ({ ...param, in: "query" as const })),
  ].map(({ name, in: where, type, required, description }) => ({
    name,
    in: where,
    type,
    required,
    ...(detail && description ? { description } : {}),
  }));

const listed = (operation: AnytypeOperation, detail: boolean) => ({
  name: operation.operationId,
  method: operation.method,
  path: operation.path,
  summary: operation.summary,
  params: paramsOf(operation, detail),
  takesBody: operation.body !== undefined,
  ...(detail && operation.body ? { body: operation.body } : {}),
});

export const operations = agentQuery({
  args: { operation: v.optional(v.string()) },
  handler: Effect.fn("anytype.operations")(function* ({ operation }) {
    if (operation !== undefined) {
      const reason = neverForwardedReason(operation);
      if (reason) return yield* refuse(refusalMessage(new NeverForwarded({ operation, reason })));
    }
    const catalogue = yield* loadCatalogue;
    if (!catalogue) {
      return yield* refuse(refusalMessage(new NoCatalogue()));
    }
    const open = forwardable(catalogue.operations);
    const chosen = operation === undefined ? open : open.filter((each) => each.operationId === operation);
    if (operation !== undefined && chosen.length === 0) return yield* refuse(refusalMessage(new UnknownOperation({ operation })));
    return {
      specVersion: catalogue.specVersion,
      publishedAt: new Date(catalogue.publishedAt).toISOString(),
      operations: chosen.map((each) => listed(each, operation !== undefined)),
    };
  }),
});

const vParam = v.object({
  name: v.string(),
  in: v.union(v.literal("path"), v.literal("query")),
  type: v.string(),
  required: v.boolean(),
  description: v.optional(v.string()),
});

const vOperations = v.object({
  specVersion: v.string(),
  publishedAt: v.string(),
  operations: v.array(
    v.object({
      name: v.string(),
      method: v.string(),
      path: v.string(),
      summary: v.string(),
      params: v.array(vParam),
      takesBody: v.boolean(),
      body: v.optional(v.object({ required: v.boolean(), schema: v.string() })),
    }),
  ),
});

const vAnswer = v.object({ operation: v.string(), status: v.number(), body: v.any(), truncated: v.boolean() });

type Answer = Infer<typeof vAnswer>;

const notPickedUp = `Anytype is reached through the LifeOS Mac app, which did not pick up this call in time. The Mac must be awake with LifeOS open and Anytype running. Ask Avi to check, then try again.`;

const notFinished = `The LifeOS Mac app started this call but Anytype did not answer in time, so it may or may not have happened. Read the object back before you retry a write.`;

const answerOf = (operation: string, status: AnytypeCallStatus) => {
  if (status.kind === "done") {
    if (status.result.status >= 400) throw new ConvexError(`Anytype answered ${status.result.status}: ${status.result.body}`);
    const answer: Answer = { operation, status: status.result.status, body: bodyOf(status.result), truncated: status.result.truncated };
    return answer;
  }
  if (status.kind === "failed") throw new ConvexError(`The LifeOS Mac app could not reach Anytype: ${status.reason}`);
  if (status.kind === "expired") throw new ConvexError(status.stage === "queued" ? notPickedUp : notFinished);
  throw new Error(`An Anytype call came back still ${status.kind}.`);
};

const vParams = v.optional(v.record(v.string(), v.union(v.string(), v.number(), v.boolean())));

type RunArgs = { operation: string; params?: Record<string, string | number | boolean>; body?: unknown };

const runCall = async (ctx: ToolCtx, which: "read" | "write", args: RunArgs, caller: AgentCaller) => {
  const callId = await ctx.runMutation(internal.anytype.agentTools.request, {
    caller,
    via: which,
    operation: args.operation,
    params: JSON.stringify(args.params ?? {}),
    ...(args.body !== undefined ? { body: JSON.stringify(args.body) } : {}),
  });
  return answerOf(args.operation, await ctx.runAction(internal.anytype.agentTools.wait, { callId }));
};

const relayNote = `Calls run on Avi's Mac through the LifeOS Mac app, which must be open and awake with Anytype running; a call waits up to about 10 seconds for the Mac to pick it up.`;

export const anytypeTools: Record<string, ToolDefinition> = {
  anytype_operations: tool({
    title: "Anytype operations",
    description: `List the Anytype API operations LifeOS can run: name, method, path, summary and params. Call this first. Pass operation to get one operation in full, with param descriptions and its JSON body schema. Then run GET operations with anytype_read and the rest with anytype_write. ${relayNote}`,
    args: { operation: v.optional(v.string()) },
    returns: vOperations,
    annotations: { readOnlyHint: true },
    scope: MCP_SCOPES.read,
    handler: (ctx, args, caller) => ctx.runQuery(internal.anytype.agentTools.operations, { ...args, caller }),
  }),
  anytype_read: tool({
    title: "Anytype read",
    description: `Run one reading operation from anytype_operations against Avi's Anytype: any GET, such as list_spaces, get_object or get_op_schema, plus search_space, search_global and validate. params holds its path and query params by name, such as { "space_id": "...", "object_id": "..." }. Returns Anytype's HTTP status and its JSON body, cut short with truncated: true when it is very large (use limit, fields or outline=true to read less).${relayNote}`,
    args: { operation: v.string(), params: vParams },
    returns: vAnswer,
    annotations: { readOnlyHint: true, openWorldHint: true },
    scope: MCP_SCOPES.read,
    handler: (ctx, args, caller) => runCall(ctx, "read", args, caller),
  }),
  anytype_write: tool({
    title: "Anytype write",
    description: `Run one operation that changes Avi's Anytype (POST, PATCH or DELETE), for example create_object or patch_object. Searches and validate run with anytype_read. params holds its path and query params by name; body is its JSON body (anytype_operations with operation shows the schema). LifeOS undo does not cover Anytype: changes are made in Anytype directly, and delete_object only moves an object to Anytype's Bin, where Avi can restore it (permanent=true is refused). Add dry_run: true to params to check a change first where the operation offers it. ${relayNote}`,
    args: { operation: v.string(), params: vParams, body: v.optional(v.any()) },
    returns: vAnswer,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    scope: MCP_SCOPES.write,
    handler: (ctx, args, caller) => runCall(ctx, "write", args, caller),
  }),
};
