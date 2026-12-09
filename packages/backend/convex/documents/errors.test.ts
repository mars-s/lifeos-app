import { expectTypeOf, test } from "vitest";
import type { SameWire } from "../../shared/result";
import { DocumentNotFound, DocumentRequestMismatch, InvalidDocument, InvalidShare, ShareNotFound, type DocumentFailure } from "./errors";

type DocumentError =
  | { kind: "request_mismatch"; what: "document" | "share" }
  | { kind: "document_not_found" }
  | { kind: "share_not_found" }
  | { kind: "invalid_document"; reason: "request_id" | "title" | "summary" | "body" | "format" | "bytes" }
  | { kind: "invalid_share"; reason: "request_id" | "label" | "expiry" | "past" };

test("document failures cross the wire with their kind and fields", () => {
  expectTypeOf<SameWire<DocumentFailure, DocumentError>>().toEqualTypeOf<true>();
  expectTypeOf<SameWire<DocumentRequestMismatch, { kind: "request_mismatch"; what: "document" | "share" }>>().toEqualTypeOf<true>();
  expectTypeOf<SameWire<DocumentNotFound, { kind: "document_not_found" }>>().toEqualTypeOf<true>();
  expectTypeOf<SameWire<ShareNotFound, { kind: "share_not_found" }>>().toEqualTypeOf<true>();
  expectTypeOf<SameWire<InvalidDocument, { kind: "invalid_document"; reason: "request_id" | "title" | "summary" | "body" | "format" | "bytes" }>>().toEqualTypeOf<true>();
  expectTypeOf<SameWire<InvalidShare, { kind: "invalid_share"; reason: "request_id" | "label" | "expiry" | "past" }>>().toEqualTypeOf<true>();
});
