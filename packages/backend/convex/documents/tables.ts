import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";

export const vDocumentFormat = v.union(v.literal("markdown"), v.literal("html"));

export type DocumentFormat = Infer<typeof vDocumentFormat>;

export const documentTables = {
  documents: defineTable({
    requestId: v.string(),
    fingerprint: v.string(),
    title: v.string(),
    summary: v.string(),
    format: vDocumentFormat,
    body: v.string(),
    createdAt: v.number(),
  }).index("by_request", ["requestId"]),
  documentShares: defineTable({
    documentId: v.id("documents"),
    requestId: v.string(),
    fingerprint: v.string(),
    token: v.string(),
    label: v.string(),
    createdAt: v.number(),
    expiresAt: v.optional(v.number()),
    revokedAt: v.optional(v.number()),
  })
    .index("by_request", ["requestId"])
    .index("by_token", ["token"])
    .index("by_document", ["documentId"]),
};
