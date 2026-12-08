import { v } from "convex/values";
import { Clock, Effect, Result } from "effect";
import type { Doc, Id } from "../_generated/dataModel";
import { env } from "../_generated/server";
import { changeMutation, internalQuery, reading, recording } from "../platform/effect";
import { DocumentNotFound, DocumentRequestMismatch, InvalidShare, ShareNotFound } from "./errors";
import { checkDocument, checkRequestId, checkShare, fingerprintOf, shareToken } from "./model";

const LIST_LIMIT = 100;

const iso = (at: number | undefined) => (at === undefined ? null : new Date(at).toISOString());

const activeShare = (share: Doc<"documentShares">, now: number) =>
  share.revokedAt === undefined && (share.expiresAt === undefined || share.expiresAt > now);

const accessOf = Effect.fn("documents.access")(function* (documentId: Id<"documents">) {
  const now = yield* Clock.currentTimeMillis;
  const shares = yield* reading((ctx) =>
    ctx.db
      .query("documentShares")
      .withIndex("by_document", (q) => q.eq("documentId", documentId))
      .take(200),
  );
  const activeShareCount = shares.filter((link) => activeShare(link, now)).length;
  return { visibility: activeShareCount > 0 ? ("shared" as const) : ("private" as const), activeShareCount };
});

export const saved = Effect.fn("documents.saved")(function* (row: Doc<"documents">) {
  const access = yield* accessOf(row._id);
  return {
    artifactId: row._id as string,
    title: row.title,
    summary: row.summary,
    format: row.format,
    body: row.body,
    createdAt: new Date(row.createdAt).toISOString(),
    ...access,
  };
});

const summaryOf = Effect.fn("documents.summary")(function* (row: Doc<"documents">) {
  const access = yield* accessOf(row._id);
  return {
    artifactId: row._id as string,
    title: row.title,
    summary: row.summary,
    format: row.format,
    createdAt: new Date(row.createdAt).toISOString(),
    ...access,
  };
});

export const presentLink = (share: Doc<"documentShares">, now: number) => {
  const active = activeShare(share, now);
  return {
    shareId: share._id as string,
    artifactId: share.documentId as string,
    label: share.label,
    url: active ? `${env.CONVEX_SITE_URL}/s/${share.token}` : null,
    active,
    expiresAt: iso(share.expiresAt),
    revokedAt: iso(share.revokedAt),
    access: "Anyone with this link can view and forward it. No sign-in required.",
  };
};

export const loadDocument = Effect.fn("documents.load")(function* (artifactId: string) {
  const row = yield* reading(async (ctx) => {
    const id = ctx.db.normalizeId("documents", artifactId);
    return id ? ctx.db.get("documents", id) : null;
  });
  if (!row) return yield* new DocumentNotFound();
  return row;
});

export const create = changeMutation({
  action: "document.create",
  args: {
    requestId: v.string(),
    title: v.string(),
    summary: v.optional(v.string()),
    format: v.optional(v.string()),
    body: v.string(),
  },
  handler: Effect.fn("documents.create")(function* ({ requestId, title, summary, format, body }) {
    const request = checkRequestId(requestId, "document");
    if (Result.isFailure(request)) return yield* request.failure;
    const checked = checkDocument({ title, summary: summary ?? "", format: format ?? "markdown", body });
    if (Result.isFailure(checked)) return yield* checked.failure;
    const fingerprint = yield* Effect.promise(() => fingerprintOf({ requestId, ...checked.success }));
    const existing = yield* reading((ctx) =>
      ctx.db
        .query("documents")
        .withIndex("by_request", (q) => q.eq("requestId", requestId))
        .unique(),
    );
    if (existing) {
      if (existing.fingerprint !== fingerprint) return yield* new DocumentRequestMismatch({ what: "document" });
      return yield* saved(existing);
    }
    const createdAt = yield* Clock.currentTimeMillis;
    const id = yield* recording((record) => record.insert("documents", { requestId, fingerprint, ...checked.success, createdAt }));
    const row = yield* reading((ctx) => ctx.db.get("documents", id));
    if (!row) return yield* new DocumentNotFound();
    return yield* saved(row);
  }),
});

export const share = changeMutation({
  action: "document.share",
  args: {
    requestId: v.string(),
    artifactId: v.string(),
    label: v.optional(v.string()),
    expiresAt: v.optional(v.union(v.string(), v.null())),
  },
  handler: Effect.fn("documents.share")(function* ({ requestId, artifactId, label, expiresAt }) {
    const request = checkRequestId(requestId, "share");
    if (Result.isFailure(request)) return yield* request.failure;
    const checked = checkShare({ label: label ?? "", expiresAt: expiresAt ?? null });
    if (Result.isFailure(checked)) return yield* checked.failure;
    const now = yield* Clock.currentTimeMillis;
    if (checked.success.expiresAt !== undefined && checked.success.expiresAt <= now) return yield* new InvalidShare({ reason: "past" });
    const document = yield* loadDocument(artifactId);
    const fingerprint = yield* Effect.promise(() =>
      fingerprintOf({ requestId, artifactId: document._id, label: checked.success.label, expiresAt: checked.success.expiresAt ?? null }),
    );
    const existing = yield* reading((ctx) =>
      ctx.db
        .query("documentShares")
        .withIndex("by_request", (q) => q.eq("requestId", requestId))
        .unique(),
    );
    if (existing) {
      if (existing.fingerprint !== fingerprint) return yield* new DocumentRequestMismatch({ what: "share" });
      return presentLink(existing, now);
    }
    const id = yield* recording((record) =>
      record.insert("documentShares", {
        documentId: document._id,
        requestId,
        fingerprint,
        token: shareToken(),
        label: checked.success.label,
        createdAt: now,
        ...(checked.success.expiresAt === undefined ? {} : { expiresAt: checked.success.expiresAt }),
      }),
    );
    const row = yield* reading((ctx) => ctx.db.get("documentShares", id));
    if (!row) return yield* new ShareNotFound();
    return presentLink(row, now);
  }),
});

export const revoke = changeMutation({
  action: "document.revokeShare",
  args: { shareId: v.string() },
  handler: Effect.fn("documents.revoke")(function* ({ shareId }) {
    const row = yield* reading(async (ctx) => {
      const id = ctx.db.normalizeId("documentShares", shareId);
      return id ? ctx.db.get("documentShares", id) : null;
    });
    if (!row) return yield* new ShareNotFound();
    const now = yield* Clock.currentTimeMillis;
    if (row.revokedAt === undefined) yield* recording((record) => record.patch("documentShares", row._id, { revokedAt: now }));
    const current = (yield* reading((ctx) => ctx.db.get("documentShares", row._id))) ?? row;
    return { shareId: current._id as string, revoked: true, revokedAt: iso(current.revokedAt ?? now) };
  }),
});

export const listRows = Effect.fn("documents.listRows")(function* () {
  const rows = yield* reading((ctx) => ctx.db.query("documents").take(LIST_LIMIT));
  const ordered = rows.toSorted((a, b) => b.createdAt - a.createdAt || (a._id < b._id ? 1 : -1)).slice(0, LIST_LIMIT);
  const artifacts = [];
  for (const row of ordered) artifacts.push(yield* summaryOf(row));
  return { artifacts };
});

export const linksFor = Effect.fn("documents.linksFor")(function* (artifactId: string) {
  const document = yield* loadDocument(artifactId);
  const now = yield* Clock.currentTimeMillis;
  const rows = yield* reading((ctx) =>
    ctx.db
      .query("documentShares")
      .withIndex("by_document", (q) => q.eq("documentId", document._id))
      .take(LIST_LIMIT),
  );
  return {
    shares: rows
      .toSorted((a, b) => b.createdAt - a.createdAt)
      .slice(0, LIST_LIMIT)
      .map((link) => presentLink(link, now)),
  };
});

export const published = internalQuery({
  args: { token: v.string() },
  handler: ({ token }) =>
    Effect.gen(function* () {
      if (!/^[a-f0-9]{64}$/.test(token)) return null;
      const now = yield* Clock.currentTimeMillis;
      const link = yield* reading((ctx) =>
        ctx.db
          .query("documentShares")
          .withIndex("by_token", (q) => q.eq("token", token))
          .unique(),
      );
      if (!link || link.revokedAt !== undefined || (link.expiresAt !== undefined && link.expiresAt <= now)) return null;
      const document = yield* reading((ctx) => ctx.db.get("documents", link.documentId));
      if (!document) return null;
      return {
        title: document.title,
        summary: document.summary,
        format: document.format,
        body: document.body,
        createdAt: document.createdAt,
      };
    }),
});
