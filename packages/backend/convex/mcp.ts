import { McpServer } from "@convex-dev/mcp";
import type { Auth, FunctionReference, FunctionReturnType } from "convex/server";
import { components, internal } from "./_generated/api";
import { MCP_SCOPES, mcpOwnerUserId } from "./platform/access";
import { attachOuraFilesystem } from "./health/filesystem";
import { LIFEOS_TOOLS } from "./tools";

type RunsQueries = {
  auth: Auth;
  runQuery: <Query extends FunctionReference<"query", "internal">>(query: Query) => Promise<FunctionReturnType<Query>>;
};

const runsQueries = (ctx: { auth: Auth }): ctx is RunsQueries => "runQuery" in ctx && typeof ctx.runQuery === "function";
const siteUrl = process.env.SITE_URL ?? "http://localhost:3000";

export const mcp: McpServer = new McpServer(components.mcp, {
  name: "lifeos",
  title: "LifeOS",
  version: "0.3.0",
  instructions: [
    "LifeOS is Avi's personal planner and the home of his Tasks, Areas, Projects and plans.",
    "Use search, list_tasks or list_areas to find ids before you change anything. Dates are YYYY-MM-DD and times are in Avi's time zone unless you pass timeZone.",
    "Every write is recorded as one Agent Run per connection (it ends after 10 idle minutes) and returns its runId and activityIds, so Avi can undo one change or the whole run. The undo tool does the same.",
    "Notes are read only here: list_notes, search_notes and get_note read their searchable copy (title, excerpt, folder, Labels and links). The full text stays on Avi's devices.",
    "Documents are immutable snapshots: create_artifact saves one, and share_artifact publishes a public link with no expiry unless expiresAt is set. Anyone holding that link can read it.",
    "Oura health is read only. read_oura fetches one collection page. OpenAI mcpfs mounts the same data as files under resources/oura/<collection>/<YYYY-MM-DD>, plus resources/oura/personal_info and resources/oura/status. Never publish health data.",
    "Apple Calendar owns External Commitments and Oura owns sleep: read them, never plan over them without asking.",
    "Anytype, Avi's notes app, is reached through the LifeOS Mac app: call anytype_operations first, then anytype_read for GET operations and anytype_write for the rest, and know that LifeOS undo does not cover Anytype changes.",
  ].join(" "),
  consentUrl: process.env.MCP_CONSENT_URL ?? `${siteUrl}/connect`,
  scopes: {
    [MCP_SCOPES.read]: "See your Tasks, Projects, Areas, notes, documents, plans, calendar and sleep, and read Anytype and Oura",
    [MCP_SCOPES.write]: "Create and change Tasks, plans and documents, share documents, undo those changes, and change Anytype",
  },
  tools: LIFEOS_TOOLS,
});

attachOuraFilesystem(mcp);

export const { getAuthRequest, findAuthRequest, authorize, listConnections, revokeConnection, createApiKey } = mcp.api({
  getUserId: async (ctx) =>
    runsQueries(ctx) && (await ctx.runQuery(internal.platform.access.isOwner)) ? mcpOwnerUserId() : null,
});

export const { createApiKeyForUser } = mcp.internalApi();
