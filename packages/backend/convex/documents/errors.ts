import { Schema } from "effect";

export class DocumentRequestMismatch extends Schema.TaggedError<DocumentRequestMismatch>()("DocumentRequestMismatch", {
  kind: Schema.tag("request_mismatch"),
  what: Schema.Literals(["document", "share"]),
}) {}

export class DocumentNotFound extends Schema.TaggedError<DocumentNotFound>()("DocumentNotFound", {
  kind: Schema.tag("document_not_found"),
}) {}

export class ShareNotFound extends Schema.TaggedError<ShareNotFound>()("ShareNotFound", {
  kind: Schema.tag("share_not_found"),
}) {}

export class InvalidDocument extends Schema.TaggedError<InvalidDocument>()("InvalidDocument", {
  kind: Schema.tag("invalid_document"),
  reason: Schema.Literals(["request_id", "title", "summary", "body", "format", "bytes"]),
}) {}

export class InvalidShare extends Schema.TaggedError<InvalidShare>()("InvalidShare", {
  kind: Schema.tag("invalid_share"),
  reason: Schema.Literals(["request_id", "label", "expiry", "past"]),
}) {}

export type DocumentFailure = DocumentRequestMismatch | DocumentNotFound | ShareNotFound | InvalidDocument | InvalidShare;
