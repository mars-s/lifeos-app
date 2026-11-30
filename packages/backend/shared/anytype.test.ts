import { Result } from "effect";
import { expect, test } from "vitest";
import spec from "../convex/anytype/openapi.fixture.json";
import { ANYTYPE_BODY_LIMIT, compactSpec, truncateBody } from "./anytype";

const compacted = () => {
  const result = compactSpec(JSON.stringify(spec));
  if (Result.isFailure(result)) throw new Error(`the fixture did not compact: ${result.failure.at}`);
  return result.success;
};

const operation = (operationId: string) => {
  const found = compacted().operations.find((each) => each.operationId === operationId);
  if (!found) throw new Error(`no ${operationId}`);
  return found;
};

test("every operation in the spec becomes one compact operation with its method and path template", () => {
  const { specVersion, operations } = compacted();
  expect(specVersion).toBe("2025-11-08");
  expect(operations).toHaveLength(16);
  expect(operation("get_object")).toMatchObject({ method: "GET", path: "/v2/spaces/{space_id}/objects/{object_id}" });
  expect(operation("delete_object").method).toBe("DELETE");
  expect(operation("patch_object").method).toBe("PATCH");
});

test("path and query params keep their type and whether they are required, and header params are dropped", () => {
  const read = operation("get_object");
  expect(read.pathParams.map(({ name, type, required }) => ({ name, type, required }))).toEqual([
    { name: "space_id", type: "string", required: true },
    { name: "object_id", type: "string", required: true },
  ]);
  expect(read.queryParams.map((param) => param.name)).toEqual(["include", "outline", "block", "ids", "format"]);
  expect(read.queryParams.find((param) => param.name === "outline")?.type).toBe("boolean");
  expect(read.body).toBeUndefined();
  expect(operation("patch_object").queryParams.map((param) => param.name)).not.toContain("If-Match");
});

test("a body schema is self-contained: a root reference is inlined and shared definitions move into $defs", () => {
  const update = operation("update_space");
  expect(update.body?.required).toBe(true);
  const updateSchema = JSON.parse(update.body?.schema ?? "null");
  expect(updateSchema.$ref).toBeUndefined();
  expect(updateSchema.$defs).toBeUndefined();
  expect(updateSchema.properties).toBeDefined();

  const search = JSON.parse(operation("search_space").body?.schema ?? "null");
  expect(Object.keys(search.$defs)).toEqual(["FilterNode"]);
  expect(JSON.stringify(search)).not.toContain("#/components/");
  expect(JSON.stringify(search.$defs.FilterNode)).toContain('"#/$defs/FilterNode"');
});

test("a spec that is not an OpenAPI document is refused and says where", () => {
  const refused = compactSpec(JSON.stringify({ paths: {} }));
  expect(Result.isFailure(refused) && refused.failure.at).toBe("spec");
  expect(Result.isFailure(compactSpec("<html>"))).toBe(true);
  const broken = compactSpec(JSON.stringify({ info: { version: "1" }, paths: { "/v2/spaces": { get: { summary: "no id" } } } }));
  expect(Result.isFailure(broken) && broken.failure.at).toBe("GET /v2/spaces");
});

test("a body over the limit is cut to the limit and flagged", () => {
  expect(truncateBody("{}")).toEqual({ body: "{}", truncated: false });
  const long = truncateBody("x".repeat(ANYTYPE_BODY_LIMIT + 1));
  expect(long.truncated).toBe(true);
  expect(long.body).toHaveLength(ANYTYPE_BODY_LIMIT);
});
