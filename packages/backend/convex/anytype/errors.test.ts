import { expect, expectTypeOf, test } from "vitest";
import { wireError, type SameWire } from "../../shared/result";
import { CallExpired, CallNotFound, CallNotQueued, CallNotRunning, type ClaimFailure, type FinishFailure } from "./errors";

type ClaimError = { readonly kind: "not_found" } | { readonly kind: "expired" } | { readonly kind: "not_queued" };

type FinishError = { readonly kind: "not_found" } | { readonly kind: "not_running" };

test("the bridge refusals cross the wire as plain kinds", () => {
  expectTypeOf<SameWire<ClaimFailure, ClaimError>>().toEqualTypeOf<true>();
  expectTypeOf<SameWire<FinishFailure, FinishError>>().toEqualTypeOf<true>();
  expect(wireError(new CallNotFound())).toStrictEqual({ kind: "not_found" });
  expect(wireError(new CallExpired())).toStrictEqual({ kind: "expired" });
  expect(wireError(new CallNotQueued())).toStrictEqual({ kind: "not_queued" });
  expect(wireError(new CallNotRunning())).toStrictEqual({ kind: "not_running" });
});
