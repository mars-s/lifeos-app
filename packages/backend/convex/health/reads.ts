import { tool, type ToolDefinition } from "@convex-dev/mcp";
import { ConvexError, v } from "convex/values";
import { Effect, Redacted, Result } from "effect";
import { internal } from "../_generated/api";
import { env } from "../_generated/server";
import { MCP_SCOPES, requireOwnerConnection, vAgentCaller } from "../platform/access";
import { internalAction, internalQuery, reading } from "../platform/effect";
import { pageQuery } from "./collections";
import type { OuraFailure } from "./errors";
import { Oura, OuraToken, authorisedToken } from "./oura";

const MAX_PAGES = 10;

const refuse = (message: string) => Effect.die(new ConvexError(message));

const explain = (failure: OuraFailure) => {
  switch (failure._tag) {
    case "OuraNotConfigured":
      return "Oura is not set up. Set OURA_CLIENT_ID and OURA_CLIENT_SECRET on the Convex deployment.";
    case "OuraNotConnected":
      return "Oura is not connected. Set OURA_REFRESH_TOKEN on the Convex deployment, or reconnect from Connect Oura in LifeOS. The grant needs personal, daily, heartrate, workout, tag, session and spo2.";
    case "OuraUnauthorised":
      return "Oura refused the saved token. Reconnect from Connect Oura in LifeOS. The previous refresh token was kept.";
    case "OuraForbidden":
      return "Oura refused this collection. Reconnect so the grant includes personal, daily, heartrate, workout, tag, session and spo2.";
    case "OuraRateLimited":
      return failure.retryAfterSeconds
        ? `Oura read limit reached. Wait ${failure.retryAfterSeconds} seconds before asking again.`
        : "Oura read limit reached. Wait a minute before asking again.";
    case "OuraUnavailable":
      return "Oura is temporarily unavailable. Do not retry automatically.";
    case "OuraInvalidResponse":
      return "Oura returned a body LifeOS could not read.";
  }
};

const readCollection = Effect.fn("ouraReads.readCollection")(function* (
  collection: string,
  params: Readonly<Record<string, string>>,
  allPages: boolean,
) {
  const oura = yield* Oura;
  const token = yield* authorisedToken();
  const withToken = <A, E>(effect: Effect.Effect<A, E, OuraToken>) =>
    effect.pipe(Effect.provideService(OuraToken, Redacted.make(token)));
  const collected: unknown[] = [];
  let next = params.next_token;
  const base = Object.fromEntries(Object.entries(params).filter(([key]) => key !== "next_token"));
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const got = yield* withToken(oura.page(collection, { ...base, ...(next ? { next_token: next } : {}) }));
    collected.push(...got.data);
    next = got.nextToken;
    if (!allPages || !next) return { data: collected, ...(next ? { nextToken: next } : {}) };
  }
  return { data: collected, ...(next ? { nextToken: next } : {}) };
});

export const readPage = internalAction({
  args: {
    caller: vAgentCaller,
    collection: v.string(),
    startDate: v.optional(v.string()),
    endDate: v.optional(v.string()),
    nextToken: v.optional(v.string()),
    allPages: v.optional(v.boolean()),
  },
  returns: v.object({ data: v.array(v.any()), nextToken: v.optional(v.string()) }),
  handler: Effect.fn("ouraReads.readPage")(
    function* ({ caller, collection, startDate, endDate, nextToken, allPages }) {
      yield* Effect.sync(() => requireOwnerConnection(caller));
      if (!caller.scopes.includes(MCP_SCOPES.read)) {
        return yield* refuse("This connection cannot read Oura. Reconnect LifeOS with the lifeos:read scope.");
      }
      const query = pageQuery(collection, startDate, endDate);
      if (Result.isFailure(query)) return yield* refuse(query.failure);
      const params = { ...query.success.params, ...(nextToken ? { next_token: nextToken } : {}) };
      return yield* readCollection(query.success.collection, params, allPages === true).pipe(
        Effect.catch((failure) => refuse(explain(failure))),
      );
    },
    Effect.provide(Oura.layer),
  ),
});

const vStatus = v.object({
  configured: v.boolean(),
  refreshTokenConfigured: v.boolean(),
  connected: v.boolean(),
  scopes: v.array(v.string()),
  sync: v.union(
    v.object({ kind: v.literal("never") }),
    v.object({ kind: v.literal("ok"), at: v.number() }),
    v.object({ kind: v.literal("failed"), at: v.number(), errorKind: v.string() }),
  ),
});

export const status = internalQuery({
  args: { caller: vAgentCaller },
  returns: vStatus,
  handler: ({ caller }) =>
    reading(async (ctx) => {
      requireOwnerConnection(caller);
      if (!caller.scopes.includes(MCP_SCOPES.read)) {
        throw new ConvexError("This connection cannot read Oura. Reconnect LifeOS with the lifeos:read scope.");
      }
      const connection = await ctx.db.query("ouraConnection").first();
      const sync = !connection
        ? ({ kind: "never" } as const)
        : connection.sync.kind === "failed"
          ? { kind: "failed" as const, at: connection.sync.at, errorKind: connection.sync.error.kind }
          : connection.sync.kind === "ok"
            ? { kind: "ok" as const, at: connection.sync.at }
            : ({ kind: "never" } as const);
      return {
        configured: Boolean(env.OURA_CLIENT_ID && env.OURA_CLIENT_SECRET),
        refreshTokenConfigured: Boolean(env.OURA_REFRESH_TOKEN),
        connected: connection !== null,
        scopes: connection ? connection.scope.split(" ").filter(Boolean) : [],
        sync,
      };
    }),
});

const vPage = v.object({ data: v.array(v.any()), nextToken: v.optional(v.string()) });

export const ouraReadTools: Record<string, ToolDefinition> = {
  read_oura: tool({
    title: "Read Oura",
    description:
      "Read one page of Avi's Oura collection, live from Oura. collection is one of daily_activity, daily_cardiovascular_age, daily_readiness, daily_resilience, daily_sleep, daily_spo2, daily_stress, enhanced_tag, heartrate, personal_info, rest_mode_period, session, sleep, sleep_time, tag, vO2_max, workout. personal_info takes no dates. Every other collection needs startDate and endDate as YYYY-MM-DD, at most 30 days apart. heartrate needs the same day for both. Pass nextToken to continue a page. HRV is in sleep (average_hrv) and daily_readiness (hrv_balance). Sensitive health data: answer Avi with it, never publish or share it. OpenAI mcpfs also mounts each recent day as resources/oura/<collection>/<YYYY-MM-DD>, plus resources/oura/personal_info and resources/oura/status.",
    args: {
      collection: v.string(),
      startDate: v.optional(v.string()),
      endDate: v.optional(v.string()),
      nextToken: v.optional(v.string()),
    },
    returns: vPage,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    scope: MCP_SCOPES.read,
    handler: (ctx, args, caller) => ctx.runAction(internal.health.reads.readPage, { ...args, caller, allPages: false }),
  }),
  read_oura_status: tool({
    title: "Oura connection status",
    description:
      "Whether Oura is connected, which scopes the grant has, and when sleep last synced. Not a health record. LifeOS does not subscribe to Oura webhooks, so this is not a webhook freshness check. The same facts are the oura://status file.",
    args: {},
    returns: vStatus,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    scope: MCP_SCOPES.read,
    handler: (ctx, _args, caller) => ctx.runQuery(internal.health.reads.status, { caller }),
  }),
};
