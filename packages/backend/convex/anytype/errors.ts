import { Schema } from "effect";

export class NoCatalogue extends Schema.TaggedError<NoCatalogue>()("NoCatalogue", {
  kind: Schema.tag("no_catalogue"),
}) {}

export class UnknownOperation extends Schema.TaggedError<UnknownOperation>()("UnknownOperation", {
  kind: Schema.tag("unknown_operation"),
  operation: Schema.String,
}) {}

export class NeverForwarded extends Schema.TaggedError<NeverForwarded>()("NeverForwarded", {
  kind: Schema.tag("never_forwarded"),
  operation: Schema.String,
  reason: Schema.Literals(["pairing", "stream", "file"]),
}) {}

export class WrongTool extends Schema.TaggedError<WrongTool>()("WrongTool", {
  kind: Schema.tag("wrong_tool"),
  operation: Schema.String,
  method: Schema.String,
  reads: Schema.Boolean,
}) {}

export class ReadOnlyConnection extends Schema.TaggedError<ReadOnlyConnection>()("ReadOnlyConnection", {
  kind: Schema.tag("read_only"),
}) {}

export class MissingParam extends Schema.TaggedError<MissingParam>()("MissingParam", {
  kind: Schema.tag("missing_param"),
  operation: Schema.String,
  param: Schema.String,
}) {}

export class UnknownParam extends Schema.TaggedError<UnknownParam>()("UnknownParam", {
  kind: Schema.tag("unknown_param"),
  operation: Schema.String,
  param: Schema.String,
  accepted: Schema.Array(Schema.String),
}) {}

export class BadPathParam extends Schema.TaggedError<BadPathParam>()("BadPathParam", {
  kind: Schema.tag("bad_path_param"),
  param: Schema.String,
}) {}

export class UnexpectedBody extends Schema.TaggedError<UnexpectedBody>()("UnexpectedBody", {
  kind: Schema.tag("unexpected_body"),
  operation: Schema.String,
}) {}

export class PermanentDelete extends Schema.TaggedError<PermanentDelete>()("PermanentDelete", {
  kind: Schema.tag("permanent_delete"),
}) {}

export type CallRefusal =
  | NoCatalogue
  | UnknownOperation
  | NeverForwarded
  | WrongTool
  | ReadOnlyConnection
  | MissingParam
  | UnknownParam
  | BadPathParam
  | UnexpectedBody
  | PermanentDelete;

export class CallNotFound extends Schema.TaggedError<CallNotFound>()("CallNotFound", {
  kind: Schema.tag("not_found"),
}) {}

export class CallExpired extends Schema.TaggedError<CallExpired>()("CallExpired", {
  kind: Schema.tag("expired"),
}) {}

export class CallNotQueued extends Schema.TaggedError<CallNotQueued>()("CallNotQueued", {
  kind: Schema.tag("not_queued"),
}) {}

export class CallNotRunning extends Schema.TaggedError<CallNotRunning>()("CallNotRunning", {
  kind: Schema.tag("not_running"),
}) {}

export type ClaimFailure = CallNotFound | CallExpired | CallNotQueued;

export type FinishFailure = CallNotFound | CallNotRunning;
