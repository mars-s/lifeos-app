import { describe, expect, test } from "vitest";
import { api, internal } from "../_generated/api";
import { newBackend, unwrap } from "../backend.test-utils";

describe("document shares", () => {
  test("a snapshot stays private until it is shared, and a revoked link is the same unavailable page", async () => {
    const t = await newBackend();
    const created = unwrap(
      await t.mutation(api.documents.documents.create, {
        requestId: "research-note-v1",
        title: "Research note",
        body: "## Findings\n\n<script>alert(1)</script>\n\nKept",
      }),
    );
    expect(created.visibility).toBe("private");
    expect(created.activityId).toEqual(expect.any(String));
    const again = unwrap(
      await t.mutation(api.documents.documents.create, {
        requestId: "research-note-v1",
        title: "Research note",
        body: "## Findings\n\n<script>alert(1)</script>\n\nKept",
      }),
    );
    expect(again.artifactId).toBe(created.artifactId);
    expect(again.activityId).toBeNull();
    expect(
      await t.mutation(api.documents.documents.create, {
        requestId: "research-note-v1",
        title: "Research note",
        body: "Changed",
      }),
    ).toMatchObject({ ok: false, error: { kind: "request_mismatch", what: "document" } });

    const shared = unwrap(
      await t.mutation(api.documents.documents.share, { requestId: "research-note-share-1", artifactId: created.artifactId }),
    );
    expect(shared.expiresAt).toBeNull();
    expect(shared.active).toBe(true);
    expect(shared.url).toMatch(/\/s\/[a-f0-9]{64}$/);
    const token = shared.url?.split("/s/")[1] ?? "";
    const page = await t.fetch(`/s/${token}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("cache-control")).toContain("no-store");
    expect(page.headers.get("x-robots-tag")).toContain("noindex");
    const html = await page.text();
    expect(html).toContain("Research note");
    expect(html).toContain("Kept");
    expect(html).not.toContain("<script");

    unwrap(await t.mutation(api.documents.documents.revoke, { shareId: shared.shareId }));
    const gone = await t.fetch(`/s/${token}`);
    const goneText = await gone.text();
    expect(gone.status).toBe(404);
    expect(goneText).toContain("This document is unavailable");
    expect(goneText).not.toContain("Research note");
    const missing = await t.fetch("/s/not-a-token");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe(goneText);
  });

  test("a share link is readable without using the document id", async () => {
    const t = await newBackend();
    const created = unwrap(await t.mutation(api.documents.documents.create, { requestId: "open", title: "Open", body: "Hello" }));
    const shared = unwrap(await t.mutation(api.documents.documents.share, { requestId: "open-link", artifactId: created.artifactId }));
    const token = shared.url?.split("/s/")[1] ?? "";
    expect(await t.query(internal.documents.documents.published, { token })).toMatchObject({ title: "Open", body: "Hello" });
    expect(await t.query(internal.documents.documents.published, { token: "ab".repeat(32) })).toBeNull();
  });
});
