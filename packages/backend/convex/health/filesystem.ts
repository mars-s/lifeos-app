import type { McpServer, McpUser, ToolCtx } from "@convex-dev/mcp";
import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import { MCP_SCOPES, mcpOwnerUserId } from "../platform/access";
import { melbourneToday, ouraFiles, parseOuraUri } from "./collections";

const META = "io.modelcontextprotocol/serverInfo";
const HEADER_MISMATCH = -32020;

type Hooks = {
  handleModern(ctx: ToolCtx, request: Request, body: unknown, user: McpUser): Promise<Response>;
  handleLegacyMessage(ctx: ToolCtx, message: unknown, user: McpUser): Promise<unknown>;
  serverInfo: { name: string; version: string; title?: string };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const filesNow = () => {
  const today = melbourneToday(Date.now());
  return today ? ouraFiles(today) : [];
};

const listed = () =>
  filesNow().map((file) => ({
    uri: file.uri,
    name: file.name,
    description: file.description,
    mimeType: "application/json",
  }));

const callerOf = (user: McpUser) => ({
  userId: user.userId,
  scopes: [...user.scopes],
  connectionId: user.connectionId,
  ...(user.clientId ? { clientId: user.clientId } : {}),
});

const canRead = (user: McpUser) => user.scopes.includes(MCP_SCOPES.read);

const decodeHeader = (value: string | null) => {
  if (value === null) return null;
  const match = value.match(/^=\?base64\?(.*)\?=$/);
  if (!match?.[1]) return value;
  try {
    const bytes = Uint8Array.from(atob(match[1]), (char) => char.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
};

const messageOf = (error: unknown) => {
  if (error instanceof ConvexError) {
    const data = error.data;
    return typeof data === "string" ? data : JSON.stringify(data);
  }
  return "Oura could not be read. Try again later.";
};

const readUri = async (ctx: ToolCtx, user: McpUser, uri: string) => {
  const parsed = parseOuraUri(uri);
  if (!parsed) return { error: `No Oura file has the uri "${uri}". Use oura://status, oura://personal_info, or oura://<collection>/<YYYY-MM-DD>.` };
  const caller = callerOf(user);
  if (parsed.kind === "status") {
    const status: unknown = await ctx.runQuery(internal.health.reads.status, { caller });
    return { text: JSON.stringify(status) };
  }
  const args =
    parsed.kind === "personal_info"
      ? { caller, collection: "personal_info", allPages: true }
      : { caller, collection: parsed.collection, startDate: parsed.day, endDate: parsed.day, allPages: true };
  try {
    const page: { data: unknown[]; nextToken?: string } = await ctx.runAction(internal.health.reads.readPage, args);
    return { text: JSON.stringify(page) };
  } catch (error) {
    return { error: messageOf(error) };
  }
};

const contentsOf = (uri: string, text: string) => ({
  contents: [{ uri, mimeType: "application/json", text }],
  ttlMs: 0,
  cacheScope: "private" as const,
});

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0" as const, id, error: { code, message } });

export const attachOuraFilesystem = (server: McpServer) => {
  const hooks = server as unknown as Hooks;
  Object.defineProperty(server, "capabilities", {
    configurable: true,
    get: () => ({ tools: { listChanged: false }, resources: { listChanged: false } }),
  });
  const modern = hooks.handleModern.bind(server);
  const legacy = hooks.handleLegacyMessage.bind(server);

  hooks.handleModern = async (ctx, request, body, user) => {
    if (!isRecord(body) || typeof body.method !== "string") return modern(ctx, request, body, user);
    if (body.method !== "resources/list" && body.method !== "resources/read") return modern(ctx, request, body, user);
    const id = body.id;
    if (typeof id !== "string" && typeof id !== "number") return modern(ctx, request, body, user);
    const params = isRecord(body.params) ? body.params : {};
    const headerVersion = request.headers.get("MCP-Protocol-Version");
    const meta = isRecord(body._meta) ? body._meta : {};
    const version = meta["io.modelcontextprotocol/protocolVersion"];
    if (headerVersion !== version) {
      return Response.json(rpcError(id, HEADER_MISMATCH, `Header mismatch: MCP-Protocol-Version is ${headerVersion ?? "missing"}, body says ${String(version)}`));
    }
    if (request.headers.get("Mcp-Method") !== body.method) {
      return Response.json(rpcError(id, HEADER_MISMATCH, "Header mismatch: Mcp-Method does not match the request body"));
    }
    const result = (value: Record<string, unknown>) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: { resultType: "complete", ...value, _meta: { [META]: hooks.serverInfo } },
      });
    if (user.userId !== mcpOwnerUserId()) {
      return Response.json(rpcError(id, -32602, "This LifeOS belongs to someone else."));
    }
    if (!canRead(user)) return result(body.method === "resources/list" ? { resources: [], ttlMs: 0, cacheScope: "private" } : { contents: [], ttlMs: 0, cacheScope: "private" });
    if (body.method === "resources/list") {
      return result({ resources: params.cursor ? [] : listed(), ttlMs: 0, cacheScope: "private" });
    }
    const uri = params.uri;
    const headerName = decodeHeader(request.headers.get("Mcp-Name"));
    if (typeof uri !== "string" || headerName !== uri) {
      return Response.json(rpcError(id, HEADER_MISMATCH, "Header mismatch: Mcp-Name does not match the request body"));
    }
    const read = await readUri(ctx, user, uri);
    if (read.error) return Response.json(rpcError(id, -32602, read.error));
    return result(contentsOf(uri, read.text ?? ""));
  };

  hooks.handleLegacyMessage = async (ctx, message, user) => {
    if (!isRecord(message) || typeof message.method !== "string") return legacy(ctx, message, user);
    if (message.method !== "resources/list" && message.method !== "resources/read") return legacy(ctx, message, user);
    const id = message.id;
    const params = isRecord(message.params) ? message.params : {};
    if (user.userId !== mcpOwnerUserId()) {
      return rpcError(id, -32602, "This LifeOS belongs to someone else.");
    }
    if (!canRead(user)) {
      return {
        jsonrpc: "2.0",
        id,
        result: message.method === "resources/list" ? { resources: [] } : { contents: [] },
      };
    }
    if (message.method === "resources/list") {
      return { jsonrpc: "2.0", id, result: { resources: params.cursor ? [] : listed() } };
    }
    if (typeof params.uri !== "string") return rpcError(id, -32602, "resources/read needs a uri.");
    const read = await readUri(ctx, user, params.uri);
    if (read.error) return rpcError(id, -32602, read.error);
    return { jsonrpc: "2.0", id, result: contentsOf(params.uri, read.text ?? "") };
  };
};
