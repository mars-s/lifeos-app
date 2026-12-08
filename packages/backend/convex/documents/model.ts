import { Result } from "effect";
import type { DocumentFormat } from "./tables";
import { InvalidDocument, InvalidShare } from "./errors";

export const MAX_BODY_BYTES = 140_000;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const encoder = new TextEncoder();

export const checkRequestId = (requestId: string, what: "document" | "share") =>
  REQUEST_ID.test(requestId) ? Result.succeed(requestId) : Result.fail(what === "document" ? new InvalidDocument({ reason: "request_id" }) : new InvalidShare({ reason: "request_id" }));

export const checkDocument = (input: { title: string; summary: string; format: string; body: string }) => {
  const title = input.title.trim();
  const summary = input.summary.trim();
  const body = input.body.trim();
  if (!title || title.length > 200) return Result.fail(new InvalidDocument({ reason: "title" }));
  if (summary.length > 1000) return Result.fail(new InvalidDocument({ reason: "summary" }));
  if (input.format !== "markdown" && input.format !== "html") return Result.fail(new InvalidDocument({ reason: "format" }));
  if (!body) return Result.fail(new InvalidDocument({ reason: "body" }));
  if (encoder.encode(body).length > MAX_BODY_BYTES) return Result.fail(new InvalidDocument({ reason: "bytes" }));
  return Result.succeed({ title, summary, format: input.format as DocumentFormat, body });
};

export const checkShare = (input: { label: string; expiresAt: string | null }) => {
  const label = input.label.trim();
  if (label.length > 100) return Result.fail(new InvalidShare({ reason: "label" }));
  if (input.expiresAt === null) return Result.succeed({ label, expiresAt: undefined as number | undefined });
  if (!Number.isFinite(Date.parse(input.expiresAt))) return Result.fail(new InvalidShare({ reason: "expiry" }));
  return Result.succeed({ label, expiresAt: Date.parse(input.expiresAt) });
};

export const fingerprintOf = async (value: unknown) => {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(value)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

export const shareToken = () =>
  [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
