import { describe, expect, test } from "vitest";
import { internal } from "../_generated/api";
import { newBackend, type Backend } from "../backend.test-utils";

const connect = async (t: Backend) => (await t.action(internal.mcp.createApiKeyForUser, { userId: "owner", name: "mcpfs" })).apiKey;

const rpc = async (t: Backend, key: string, method: string, params: Record<string, unknown>) => {
  const response = await t.fetch("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? (JSON.parse(text) as Record<string, any>) : {} };
};

describe("Oura files on the MCP server", () => {
  test("resources/list advertises oura files and resources/read of status does not call Oura", async () => {
    const t = await newBackend();
    const key = await connect(t);
    const listed = await rpc(t, key, "resources/list", {});
    const resources = listed.body.result.resources as { uri: string }[];
    expect(resources.map((resource) => resource.uri)).toContain("oura://status");
    expect(resources.map((resource) => resource.uri)).toContain("oura://personal_info");
    expect(resources.some((resource) => resource.uri.startsWith("oura://sleep/"))).toBe(true);
    const status = await rpc(t, key, "resources/read", { uri: "oura://status" });
    expect(status.status).toBe(200);
    const text = status.body.result.contents[0].text as string;
    expect(JSON.parse(text)).toMatchObject({ connected: false, configured: false });
    const missing = await rpc(t, key, "resources/read", { uri: "oura://not-a-collection/2026-12-08" });
    expect(missing.body.error.message).toMatch(/No Oura file/);
  });

  test("a 2026-07-28 resources/list is the catalogue mcpfs mounts", async () => {
    const t = await newBackend();
    const key = await connect(t);
    const response = await t.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "resources/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "resources/list",
        params: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": { resources: {} },
        },
      }),
    });
    const body = JSON.parse(await response.text()) as { result: { resultType: string; resources: { uri: string }[] } };
    expect(response.status).toBe(200);
    expect(body.result.resultType).toBe("complete");
    expect(body.result.resources.some((resource) => resource.uri === "oura://status")).toBe(true);
  });

  test("initialize advertises the resources capability mcpfs looks for", async () => {
    const t = await newBackend();
    const key = await connect(t);
    const ready = await rpc(t, key, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "mcpfs", version: "0" } });
    expect(ready.body.result.capabilities.resources).toEqual({ listChanged: false });
    expect(ready.body.result.capabilities.tools).toEqual({ listChanged: false });
  });
});
