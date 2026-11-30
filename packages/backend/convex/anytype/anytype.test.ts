import { Result } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "../_generated/api";
import { newBackend, type Backend } from "../backend.test-utils";
import { ANYTYPE_BODY_LIMIT, compactSpec } from "../../shared/anytype";
import spec from "./openapi.fixture.json";

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, unknown> };

const connect = async (t: Backend, scopes?: string[]) =>
  (await t.action(internal.mcp.createApiKeyForUser, { userId: "owner", name: "Claude Code", ...(scopes ? { scopes } : {}) })).apiKey;

const rpc = async (t: Backend, key: string, method: string, params: Record<string, unknown>) => {
  const response = await t.fetch("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

const callTool = async (t: Backend, key: string, name: string, args: Record<string, unknown> = {}) => {
  const { status, body } = await rpc(t, key, "tools/call", { name, arguments: args });
  return { status, result: body?.result as ToolResult | undefined };
};

const ok = async <T = Record<string, unknown>>(t: Backend, key: string, name: string, args: Record<string, unknown> = {}) => {
  const { status, result } = await callTool(t, key, name, args);
  if (status !== 200 || !result || result.isError) throw new Error(`${name} failed: ${status} ${JSON.stringify(result)}`);
  return result.structuredContent as T;
};

const refused = async (t: Backend, key: string, name: string, args: Record<string, unknown> = {}) => {
  const { result } = await callTool(t, key, name, args);
  expect(result?.isError).toBe(true);
  return result?.content[0]?.text ?? "";
};

const publish = async (t: Backend) => {
  const catalogue = compactSpec(JSON.stringify(spec));
  if (Result.isFailure(catalogue)) throw new Error("the fixture did not compact");
  return t.mutation(api.anytype.bridge.publishCatalogue, catalogue.success);
};

const setup = async () => {
  const t = await newBackend();
  await publish(t);
  return { t, key: await connect(t) };
};

const nextPending = async (t: Backend) => {
  for (let tries = 0; tries < 200; tries += 1) {
    const [call] = await t.query(api.anytype.bridge.pending, {});
    if (call) return call;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("no call was queued");
};

const bridge = async (t: Backend, outcome: { kind: "response"; status: number; body: string } | { kind: "failure"; reason: string }) => {
  const call = await nextPending(t);
  const claimed = await t.mutation(api.anytype.bridge.claim, { callId: call.callId });
  expect(claimed).toEqual({ ok: true, value: { request: call.request } });
  expect(await t.mutation(api.anytype.bridge.finish, { callId: call.callId, outcome })).toEqual({ ok: true, value: { finished: true } });
  return call;
};

afterEach(() => {
  vi.useRealTimers();
});

describe("the catalogue", () => {
  test("anytype_operations says plainly that the Mac app has not published one yet", async () => {
    const t = await newBackend();
    expect(await refused(t, await connect(t), "anytype_operations")).toMatch(/No Anytype operation list has been published yet.*Mac app/);
  });

  test("publishing the same catalogue twice changes nothing the second time", async () => {
    const t = await newBackend();
    expect(await publish(t)).toEqual({ changed: true });
    expect(await publish(t)).toEqual({ changed: false });
    expect(await t.run(async (ctx) => (await ctx.db.query("anytypeCatalogue").collect()).length)).toBe(1);
  });

  test("the listing leaves out every operation LifeOS never forwards", async () => {
    const { t, key } = await setup();
    const { operations } = await ok<{ operations: { name: string; method: string; params: { name: string; in: string }[] }[] }>(
      t,
      key,
      "anytype_operations",
    );
    expect(operations.map((each) => each.name).toSorted()).toEqual([
      "auth_whoami",
      "delete_object",
      "get_object",
      "get_op_schema",
      "get_space",
      "list_spaces",
      "patch_object",
      "restore_object",
      "search_space",
      "update_space",
    ]);
    expect(operations.find((each) => each.name === "get_space")?.params).toEqual([
      { name: "space_id", in: "path", type: "string", required: true },
      { name: "ids", in: "query", type: "string", required: false },
    ]);
  });

  test("one operation comes back in full with its body schema", async () => {
    const { t, key } = await setup();
    const { operations } = await ok<{ operations: { name: string; body?: { required: boolean; schema: string } }[] }>(
      t,
      key,
      "anytype_operations",
      { operation: "search_space" },
    );
    expect(operations).toHaveLength(1);
    expect(operations[0]?.body?.required).toBe(true);
    expect(JSON.parse(operations[0]?.body?.schema ?? "{}").$defs.FilterNode).toBeDefined();
    expect(await refused(t, key, "anytype_operations", { operation: "create_api_key" })).toMatch(/pairs a new API key/);
    expect(await refused(t, key, "anytype_operations", { operation: "nope" })).toMatch(/no operation called "nope"/);
  });
});

describe("refusals, before anything reaches the Mac", () => {
  test.each([
    ["anytype_write", "create_auth_challenge", /pairs a new API key/],
    ["anytype_write", "create_api_key", /pairs a new API key/],
    ["anytype_write", "stream_space_search", /live event stream/],
    ["anytype_read", "stream_chat_messages", /live event stream/],
    ["anytype_write", "upload_file", /JSON only/],
    ["anytype_read", "download_file", /JSON only/],
  ])("%s refuses %s", async (tool, operation, message) => {
    const { t, key } = await setup();
    expect(await refused(t, key, tool, { operation, params: { space_id: "abc" } })).toMatch(message);
    expect(await t.query(api.anytype.bridge.pending, {})).toEqual([]);
  });

  test("anytype_read runs only GETs and anytype_write runs only the rest", async () => {
    const { t, key } = await setup();
    expect(await refused(t, key, "anytype_read", { operation: "restore_object", params: { space_id: "abc", object_id: "def" } })).toBe(
      "restore_object is a POST that changes Anytype, so run it with anytype_write.",
    );
    expect(await refused(t, key, "anytype_write", { operation: "search_space", params: { space_id: "abc" } })).toBe(
      "search_space only reads, so run it with anytype_read.",
    );
    expect(await refused(t, key, "anytype_write", { operation: "list_spaces" })).toBe("list_spaces only reads, so run it with anytype_read.");
  });

  test("a read-only connection cannot see or reach anytype_write", async () => {
    const t = await newBackend();
    await publish(t);
    const reader = await connect(t, ["lifeos:read"]);
    const listed = await rpc(t, reader, "tools/list", {});
    const names = (listed.body.result.tools as { name: string }[]).map((each) => each.name);
    expect(names).toEqual(expect.arrayContaining(["anytype_operations", "anytype_read"]));
    expect(names).not.toContain("anytype_write");
    expect((await callTool(t, reader, "anytype_write", { operation: "delete_object" })).status).toBe(403);
    const caller = { userId: "owner", scopes: ["lifeos:read"], connectionId: "read-only" };
    await expect(
      t.mutation(internal.anytype.agentTools.request, {
        caller,
        via: "write",
        operation: "delete_object",
        params: JSON.stringify({ space_id: "abc", object_id: "def" }),
      }),
    ).rejects.toThrow(/can only read/);
    expect(await t.query(api.anytype.bridge.pending, {})).toEqual([]);
    await t.mutation(internal.anytype.agentTools.request, {
      caller,
      via: "read",
      operation: "search_space",
      params: JSON.stringify({ space_id: "abc" }),
      body: JSON.stringify({ query: "meeting notes" }),
    });
    expect((await t.query(api.anytype.bridge.pending, {})).map((call) => call.request)).toEqual([
      { method: "POST", path: "/v2/spaces/abc/search", query: {}, body: JSON.stringify({ query: "meeting notes" }) },
    ]);
  });

  test("a missing required path param, an unknown param or an unsafe id is refused", async () => {
    const { t, key } = await setup();
    expect(await refused(t, key, "anytype_read", { operation: "get_object", params: { space_id: "abc" } })).toMatch(
      /needs the "object_id" param/,
    );
    expect(await refused(t, key, "anytype_read", { operation: "get_space", params: { space_id: "abc", colour: "red" } })).toMatch(
      /takes no "colour" param. It takes: space_id, ids/,
    );
    expect(await refused(t, key, "anytype_read", { operation: "get_space", params: { space_id: "../auth" } })).toMatch(/must be an id/);
    expect(await refused(t, key, "anytype_read", { operation: "get_space", params: { space_id: ".." } })).toMatch(/must be an id/);
    expect(await t.query(api.anytype.bridge.pending, {})).toEqual([]);
  });

  test("delete_object only archives", async () => {
    const { t, key } = await setup();
    for (const permanent of [true, "true", "1"]) {
      expect(
        await refused(t, key, "anytype_write", { operation: "delete_object", params: { space_id: "abc", object_id: "def", permanent } }),
      ).toMatch(/only archives/);
    }
    expect(await t.query(api.anytype.bridge.pending, {})).toEqual([]);
  });
});

describe("calls the Mac app runs", () => {
  test("a read waits for the bridge and returns Anytype's JSON", async () => {
    const { t, key } = await setup();
    const answer = ok(t, key, "anytype_read", { operation: "get_space", params: { space_id: "bafy.abc", ids: "full" } });
    const call = await bridge(t, { kind: "response", status: 200, body: '{"space":{"id":"bafy.abc","name":"Uni"}}' });
    expect(call.request).toEqual({ method: "GET", path: "/v2/spaces/bafy.abc", query: { ids: "full" } });
    expect(await answer).toEqual({ operation: "get_space", status: 200, body: { space: { id: "bafy.abc", name: "Uni" } }, truncated: false });
  });

  test("a write sends its body as JSON text and its query, including dry_run", async () => {
    const { t, key } = await setup();
    const body = { ops: [{ op: "set_properties", set: { name: "Thesis $draft", "Fällig": "2026-12-01" } }] };
    const answer = ok(t, key, "anytype_write", {
      operation: "patch_object",
      params: { space_id: "abc", object_id: "obj1", dry_run: true },
      body,
    });
    const call = await bridge(t, { kind: "response", status: 200, body: '{"$schema":"x","dry_run":true}' });
    expect(call.request).toEqual({
      method: "PATCH",
      path: "/v2/spaces/abc/objects/obj1",
      query: { dry_run: "true" },
      body: JSON.stringify(body),
    });
    expect(await answer).toEqual({ operation: "patch_object", status: 200, body: { $schema: "x", dry_run: true }, truncated: false });
  });

  test("an Anytype error or a bridge failure comes back as a tool error", async () => {
    const { t, key } = await setup();
    const missing = refused(t, key, "anytype_read", { operation: "get_space", params: { space_id: "gone" } });
    await bridge(t, { kind: "response", status: 404, body: '{"status":404,"code":"not_found"}' });
    expect(await missing).toBe('Anytype answered 404: {"status":404,"code":"not_found"}');

    const noKey = refused(t, key, "anytype_read", { operation: "list_spaces" });
    await bridge(t, { kind: "failure", reason: "No Anytype API key on this Mac." });
    expect(await noKey).toBe("The LifeOS Mac app could not reach Anytype: No Anytype API key on this Mac.");
  });

  test("a very large body is cut short and flagged", async () => {
    const { t, key } = await setup();
    const answer = ok<{ body: string; truncated: boolean }>(t, key, "anytype_read", { operation: "list_spaces" });
    await bridge(t, { kind: "response", status: 200, body: `{"data":"${"x".repeat(ANYTYPE_BODY_LIMIT)}"}` });
    const { body, truncated } = await answer;
    expect(truncated).toBe(true);
    expect(body).toHaveLength(ANYTYPE_BODY_LIMIT);
  });

  test("a call nobody claims expires and can never run later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { t, key } = await setup();
    const answer = refused(t, key, "anytype_read", { operation: "list_spaces" });
    const call = await nextPending(t);
    vi.setSystemTime(Date.now() + 26_000);
    expect(await answer).toMatch(/did not pick up this call in time. The Mac must be awake with LifeOS open and Anytype running/);
    expect(await t.query(api.anytype.bridge.pending, {})).toEqual([]);
    expect(await t.mutation(api.anytype.bridge.claim, { callId: call.callId })).toEqual({ ok: false, error: { kind: "not_queued" } });
  });

  test("a claim past the deadline is refused and the call expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await newBackend();
    await publish(t);
    const callId = await t.mutation(internal.anytype.agentTools.request, {
      caller: { userId: "owner", scopes: ["lifeos:read"], connectionId: "c" },
      via: "read",
      operation: "list_spaces",
      params: "{}",
    });
    vi.setSystemTime(Date.now() + 26_000);
    expect(await t.mutation(api.anytype.bridge.claim, { callId })).toEqual({ ok: false, error: { kind: "expired" } });
    expect(await t.query(api.anytype.bridge.pending, {})).toEqual([]);
  });

  test("a claimed call that never finishes expires with a warning that it may have happened", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { t, key } = await setup();
    const answer = refused(t, key, "anytype_write", { operation: "restore_object", params: { space_id: "a", object_id: "b" } });
    const call = await nextPending(t);
    expect((await t.mutation(api.anytype.bridge.claim, { callId: call.callId })).ok).toBe(true);
    vi.setSystemTime(Date.now() + 30_000);
    expect(await answer).toMatch(/may or may not have happened/);
    const late = await t.mutation(api.anytype.bridge.finish, { callId: call.callId, outcome: { kind: "response", status: 200, body: "{}" } });
    expect(late).toEqual({ ok: false, error: { kind: "not_running" } });
  });

  test("old calls are forgotten", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await newBackend();
    await publish(t);
    await t.mutation(internal.anytype.agentTools.request, {
      caller: { userId: "owner", scopes: ["lifeos:read"], connectionId: "c" },
      via: "read",
      operation: "list_spaces",
      params: "{}",
    });
    expect(await t.mutation(internal.anytype.agentTools.purge, {})).toEqual({ purged: 0 });
    vi.setSystemTime(Date.now() + 2 * 60 * 60_000);
    expect(await t.mutation(internal.anytype.agentTools.purge, {})).toEqual({ purged: 1 });
  });
});
