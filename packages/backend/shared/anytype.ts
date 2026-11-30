import { v, type Infer } from "convex/values";
import { Predicate, Result, Schema } from "effect";

export const ANYTYPE_SPEC_PATH = "/docs/openapi.json";

export const ANYTYPE_BODY_LIMIT = 60_000;

export const vAnytypeMethod = v.union(v.literal("GET"), v.literal("POST"), v.literal("PATCH"), v.literal("DELETE"));

export const vAnytypeParam = v.object({
  name: v.string(),
  type: v.string(),
  required: v.boolean(),
  description: v.optional(v.string()),
});

export const vAnytypeOperation = v.object({
  operationId: v.string(),
  method: vAnytypeMethod,
  path: v.string(),
  summary: v.string(),
  pathParams: v.array(vAnytypeParam),
  queryParams: v.array(vAnytypeParam),
  body: v.optional(v.object({ required: v.boolean(), schema: v.string() })),
});

export const vAnytypeRequest = v.object({
  method: vAnytypeMethod,
  path: v.string(),
  query: v.record(v.string(), v.string()),
  body: v.optional(v.string()),
});

export const vAnytypeResponse = v.object({ status: v.number(), body: v.string() });

export type AnytypeMethod = Infer<typeof vAnytypeMethod>;
export type AnytypeParam = Infer<typeof vAnytypeParam>;
export type AnytypeOperation = Infer<typeof vAnytypeOperation>;
export type AnytypeRequest = Infer<typeof vAnytypeRequest>;
export type AnytypeResponse = Infer<typeof vAnytypeResponse>;

export class AnytypeSpecUnreadable extends Schema.TaggedError<AnytypeSpecUnreadable>()("AnytypeSpecUnreadable", {
  kind: Schema.tag("spec_unreadable"),
  at: Schema.String,
}) {}

const methods = { get: "GET", post: "POST", patch: "PATCH", delete: "DELETE" } as const satisfies Record<string, AnytypeMethod>;

const isMethod = (key: string): key is keyof typeof methods => Object.hasOwn(methods, key);

const ParamType = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

const Parameter = Schema.Struct({
  name: Schema.String,
  in: Schema.String,
  required: Schema.optional(Schema.Boolean),
  description: Schema.optional(Schema.String),
  schema: Schema.optional(Schema.Struct({ type: Schema.optional(ParamType) })),
});

const Operation = Schema.Struct({
  operationId: Schema.String,
  summary: Schema.optional(Schema.String),
  parameters: Schema.optional(Schema.Array(Parameter)),
  requestBody: Schema.optional(
    Schema.Struct({
      required: Schema.optional(Schema.Boolean),
      content: Schema.Record(Schema.String, Schema.Struct({ schema: Schema.optional(Schema.Unknown) })),
    }),
  ),
});

const Spec = Schema.Struct({
  info: Schema.Struct({ version: Schema.String }),
  paths: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
  components: Schema.optional(Schema.Struct({ schemas: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) })),
});

const COMPONENT_REF = "#/components/schemas/";

const refName = (node: unknown) =>
  Predicate.isObject(node) && "$ref" in node && Predicate.isString(node.$ref) && node.$ref.startsWith(COMPONENT_REF)
    ? node.$ref.slice(COMPONENT_REF.length)
    : undefined;

const rewriteRefs: (node: unknown, used: Set<string>, components: Record<string, unknown>) => unknown = (node, used, components) => {
  if (Array.isArray(node)) return node.map((each) => rewriteRefs(each, used, components));
  if (!Predicate.isObject(node)) return node;
  const name = refName(node);
  if (name !== undefined && !used.has(name) && name in components) {
    used.add(name);
    rewriteRefs(components[name], used, components);
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) =>
      key === "$ref" && name !== undefined ? [key, `#/$defs/${name}`] : [key, rewriteRefs(value, used, components)],
    ),
  );
};

const bodySchemaOf = (schema: unknown, components: Record<string, unknown>) => {
  const used = new Set<string>();
  const rootName = refName(schema);
  const root = rewriteRefs(rootName !== undefined && rootName in components ? components[rootName] : schema, used, components);
  const defs = Object.fromEntries([...used].toSorted().map((name) => [name, rewriteRefs(components[name], new Set(), components)]));
  const withDefs = used.size === 0 || !Predicate.isObject(root) ? root : { ...root, $defs: defs };
  return JSON.stringify(withDefs ?? {});
};

const typeOf = (parameter: typeof Parameter.Type) => {
  const type = parameter.schema?.type;
  if (type === undefined) return "string";
  return Predicate.isString(type) ? type : type.filter((each) => each !== "null").join(" | ");
};

const paramOf = (parameter: typeof Parameter.Type) => ({
  name: parameter.name,
  type: typeOf(parameter),
  required: parameter.required ?? false,
  ...(parameter.description ? { description: parameter.description } : {}),
});

const jsonContent = (content: Record<string, { readonly schema?: unknown }>) =>
  content["application/json"] ?? Object.values(content)[0];

const operationOf = (
  path: string,
  method: AnytypeMethod,
  operation: typeof Operation.Type,
  components: Record<string, unknown>,
) => {
  const parameters = operation.parameters ?? [];
  const content = operation.requestBody ? jsonContent(operation.requestBody.content) : undefined;
  const compact: AnytypeOperation = {
    operationId: operation.operationId,
    method,
    path,
    summary: operation.summary ?? "",
    pathParams: parameters.filter((each) => each.in === "path").map(paramOf),
    queryParams: parameters.filter((each) => each.in === "query").map(paramOf),
    ...(operation.requestBody
      ? { body: { required: operation.requestBody.required ?? false, schema: bodySchemaOf(content?.schema ?? {}, components) } }
      : {}),
  };
  return compact;
};

const decodeSpec = Schema.decodeUnknownResult(Schema.fromJsonString(Spec));

export const compactSpec = (text: string) =>
  Result.gen(function* () {
    const spec = yield* Result.mapError(decodeSpec(text), () => new AnytypeSpecUnreadable({ at: "spec" }));
    const components = spec.components?.schemas ?? {};
    const operations: AnytypeOperation[] = [];
    for (const [path, item] of Object.entries(spec.paths)) {
      for (const [key, raw] of Object.entries(item)) {
        if (!isMethod(key)) continue;
        const operation = yield* Result.mapError(
          Schema.decodeUnknownResult(Operation)(raw),
          () => new AnytypeSpecUnreadable({ at: `${key.toUpperCase()} ${path}` }),
        );
        operations.push(operationOf(path, methods[key], operation, components));
      }
    }
    return { specVersion: spec.info.version, operations };
  });

export const truncateBody = (body: string) =>
  body.length > ANYTYPE_BODY_LIMIT ? { body: body.slice(0, ANYTYPE_BODY_LIMIT), truncated: true } : { body, truncated: false };
