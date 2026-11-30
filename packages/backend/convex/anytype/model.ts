import { Option, Result, Schema } from "effect";
import type { AnytypeOperation, AnytypeParam, AnytypeRequest } from "../../shared/anytype";
import {
  BadPathParam,
  MissingParam,
  NeverForwarded,
  NoCatalogue,
  PermanentDelete,
  ReadOnlyConnection,
  UnexpectedBody,
  UnknownOperation,
  UnknownParam,
  WrongTool,
  type CallRefusal,
} from "./errors";
import type { AnytypeCallStatus, AnytypeResult } from "./tables";

export const CALL_DEADLINE_MS = 10_000;
export const RUN_ALLOWANCE_MS = 22_000;
export const KEEP_CALLS_MS = 60 * 60_000;

const neverListed = {
  create_auth_challenge: "pairing",
  create_api_key: "pairing",
  upload_file: "file",
  download_file: "file",
} as const satisfies Record<string, NeverForwarded["reason"]>;

export const neverForwardedReason = (operationId: string) =>
  operationId.startsWith("stream_") ? ("stream" as const) : Object.hasOwn(neverListed, operationId) ? neverListed[operationId as keyof typeof neverListed] : undefined;

export const forwardable = (operations: readonly AnytypeOperation[]) =>
  operations.filter((operation) => neverForwardedReason(operation.operationId) === undefined);

export type CallTool = "read" | "write";

export type ParamValue = string | number | boolean;

export type CallInput = {
  readonly operation: string;
  readonly params: Readonly<Record<string, ParamValue>>;
  readonly body?: string;
};

const PATH_VALUE = /^[A-Za-z0-9._~-]+$/;

const isPathValue = (value: string) => PATH_VALUE.test(value) && value !== "." && value !== "..";

const TRUE_WORDS = new Set(["1", "t", "true"]);

const isTrue = (value: ParamValue | undefined) => value !== undefined && TRUE_WORDS.has(String(value).toLowerCase());

const READ_ONLY_POSTS: ReadonlySet<string> = new Set(["search_global", "search_space", "validate"]);

export const readsOnly = (operation: Pick<AnytypeOperation, "method" | "operationId">) =>
  operation.method === "GET" || READ_ONLY_POSTS.has(operation.operationId);

const fitsTool = (operation: AnytypeOperation, tool: CallTool) => readsOnly(operation) === (tool === "read");

const firstMissing = (params: readonly AnytypeParam[], given: CallInput["params"]) =>
  params.find((param) => param.required && given[param.name] === undefined);

export const planCall = (operations: readonly AnytypeOperation[] | null, input: CallInput, tool: CallTool, canWrite: boolean) =>
  Result.gen(function* () {
    const reason = neverForwardedReason(input.operation);
    if (reason) return yield* Result.fail<CallRefusal>(new NeverForwarded({ operation: input.operation, reason }));
    if (!operations) return yield* Result.fail<CallRefusal>(new NoCatalogue());
    const operation = operations.find((each) => each.operationId === input.operation);
    if (!operation) return yield* Result.fail<CallRefusal>(new UnknownOperation({ operation: input.operation }));
    if (!fitsTool(operation, tool)) {
      return yield* Result.fail<CallRefusal>(new WrongTool({ operation: operation.operationId, method: operation.method, reads: readsOnly(operation) }));
    }
    if (tool === "write" && !canWrite) return yield* Result.fail<CallRefusal>(new ReadOnlyConnection());
    const accepted = [...operation.pathParams, ...operation.queryParams].map((param) => param.name);
    const unknown = Object.keys(input.params).find((name) => !accepted.includes(name));
    if (unknown !== undefined) {
      return yield* Result.fail<CallRefusal>(new UnknownParam({ operation: operation.operationId, param: unknown, accepted }));
    }
    const missing = firstMissing(operation.pathParams, input.params) ?? firstMissing(operation.queryParams, input.params);
    if (missing) return yield* Result.fail<CallRefusal>(new MissingParam({ operation: operation.operationId, param: missing.name }));
    let path = operation.path;
    for (const param of operation.pathParams) {
      const value = String(input.params[param.name] ?? "");
      if (!isPathValue(value)) return yield* Result.fail<CallRefusal>(new BadPathParam({ param: param.name }));
      path = path.replace(`{${param.name}}`, value);
    }
    if (operation.operationId === "delete_object" && isTrue(input.params.permanent)) {
      return yield* Result.fail<CallRefusal>(new PermanentDelete());
    }
    if (input.body !== undefined && !operation.body) {
      return yield* Result.fail<CallRefusal>(new UnexpectedBody({ operation: operation.operationId }));
    }
    const query = Object.fromEntries(
      operation.queryParams.flatMap((param) => {
        const value = input.params[param.name];
        return value === undefined ? [] : [[param.name, String(value)]];
      }),
    );
    const request: AnytypeRequest = {
      method: operation.method,
      path,
      query,
      ...(input.body !== undefined ? { body: input.body } : {}),
    };
    return { operation: operation.operationId, request };
  });

export const refusalMessage = (refusal: CallRefusal) => {
  switch (refusal.kind) {
    case "no_catalogue":
      return "No Anytype operation list has been published yet. The LifeOS Mac app publishes it when it opens: open LifeOS on Avi's Mac with Anytype running, then try again.";
    case "unknown_operation":
      return `Anytype has no operation called "${refusal.operation}". Call anytype_operations to list them.`;
    case "never_forwarded":
      return {
        pairing: `${refusal.operation} pairs a new API key, so LifeOS never forwards it.`,
        stream: `${refusal.operation} is a live event stream, which a tool call cannot carry. Use the matching list or read operation instead.`,
        file: `${refusal.operation} sends or receives a file, and tool calls carry JSON only.`,
      }[refusal.reason];
    case "wrong_tool":
      return refusal.reads
        ? `${refusal.operation} only reads, so run it with anytype_read.`
        : `${refusal.operation} is a ${refusal.method} that changes Anytype, so run it with anytype_write.`;
    case "read_only":
      return "This connection can only read. Reconnect LifeOS with the lifeos:write scope to change Anytype.";
    case "missing_param":
      return `${refusal.operation} needs the "${refusal.param}" param. anytype_operations with operation "${refusal.operation}" shows what it takes.`;
    case "unknown_param":
      return `${refusal.operation} takes no "${refusal.param}" param. It takes: ${refusal.accepted.join(", ") || "none"}.`;
    case "bad_path_param":
      return `"${refusal.param}" must be an id or key made of letters, digits, ".", "_", "~" and "-".`;
    case "unexpected_body":
      return `${refusal.operation} takes no body.`;
    case "permanent_delete":
      return "LifeOS only archives Anytype objects, so they can be restored from Anytype's Bin. Leave out permanent=true.";
  }
};

export type Progress =
  | { readonly kind: "settled"; readonly status: Extract<AnytypeCallStatus, { kind: "done" | "failed" | "expired" }> }
  | { readonly kind: "expire" }
  | { readonly kind: "wait" };

export const progressOf = (call: { status: AnytypeCallStatus; deadline: number }, now: number) => {
  const { status } = call;
  const progress: Progress =
    status.kind === "done" || status.kind === "failed" || status.kind === "expired"
      ? { kind: "settled", status }
      : now >= (status.kind === "queued" ? call.deadline : status.until)
        ? { kind: "expire" }
        : { kind: "wait" };
  return progress;
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const bodyOf = (result: AnytypeResult) =>
  result.truncated ? result.body : Option.getOrElse(decodeJson(result.body), () => result.body);
