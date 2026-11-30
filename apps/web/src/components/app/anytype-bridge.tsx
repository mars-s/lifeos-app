"use client";

import { invoke, isTauri } from "@tauri-apps/api/core";
import { useConvex, useQuery, type ConvexReactClient } from "convex/react";
import { Predicate, Result } from "effect";
import { useEffect, useRef } from "react";
import { api } from "@lifeos/backend/api";
import type { Id } from "@lifeos/backend/dataModel";
import {
  ANYTYPE_BODY_LIMIT,
  ANYTYPE_SPEC_PATH,
  compactSpec,
  type AnytypeRequest,
  type AnytypeResponse,
} from "@lifeos/backend/anytype";

const CATALOGUE_EVERY_MS = 60 * 60_000;
const FOCUS_AT_MOST_EVERY_MS = 5 * 60_000;

const anytype = (request: AnytypeRequest) => invoke<AnytypeResponse>("anytype_request", { request });

const reasonOf = (error: unknown) =>
  Predicate.isString(error) ? error : error instanceof Error ? error.message : "The Mac app could not run the request.";

const runCall = async (convex: ConvexReactClient, callId: Id<"anytypeCalls">) => {
  const claimed = await convex.mutation(api.anytype.bridge.claim, { callId });
  if (!claimed.ok) return;
  const outcome = await anytype(claimed.value.request).then(
    (response) => ({ kind: "response" as const, status: response.status, body: response.body.slice(0, ANYTYPE_BODY_LIMIT + 1) }),
    (error: unknown) => ({ kind: "failure" as const, reason: reasonOf(error) }),
  );
  await convex.mutation(api.anytype.bridge.finish, { callId, outcome });
};

const useCatalogue = (convex: ConvexReactClient) => {
  useEffect(() => {
    let published: string | null = null;
    let lastLook = 0;
    const look = async () => {
      lastLook = Date.now();
      const spec = await anytype({ method: "GET", path: ANYTYPE_SPEC_PATH, query: {} }).catch(() => null);
      if (spec?.status !== 200) return;
      const catalogue = compactSpec(spec.body);
      if (Result.isFailure(catalogue)) return;
      const key = JSON.stringify(catalogue.success);
      if (key === published) return;
      await convex.mutation(api.anytype.bridge.publishCatalogue, catalogue.success);
      published = key;
    };
    const lookQuietly = () => void look().catch(() => undefined);
    const onFocus = () => {
      if (Date.now() - lastLook >= FOCUS_AT_MOST_EVERY_MS) lookQuietly();
    };
    lookQuietly();
    const timer = setInterval(lookQuietly, CATALOGUE_EVERY_MS);
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [convex]);
};

const MacAnytypeBridge = () => {
  const convex = useConvex();
  const pending = useQuery(api.anytype.bridge.pending, {});
  const running = useRef(new Set<string>());
  useCatalogue(convex);

  useEffect(() => {
    for (const { callId } of pending ?? []) {
      if (running.current.has(callId)) continue;
      running.current.add(callId);
      void runCall(convex, callId)
        .catch(() => undefined)
        .finally(() => running.current.delete(callId));
    }
  }, [convex, pending]);

  return null;
};

export const AnytypeBridge = () => (isTauri() ? <MacAnytypeBridge /> : null);
