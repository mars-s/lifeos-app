import { parseArgs } from "node:util";
import { ConvexHttpClient } from "convex/browser";
import type { FunctionArgs } from "convex/server";
import { ResultAsync } from "neverthrow";
import { api } from "@lifeos/backend/api";
import { applyStep, readSyncToken, readThings } from "./things.ts";

type SyncError = { readonly kind: "convex_rejected"; readonly detail: string };
type Raw = FunctionArgs<typeof api.planner.things.sync>["raw"];
type Output = FunctionArgs<typeof api.planner.things.advanceOperation>["output"];

const MAX_OPERATIONS = 20;

const { values } = parseArgs({
  options: { watch: { type: "boolean", default: false }, every: { type: "string", default: "60" } },
});

const convexUrl = process.env.CONVEX_URL;
if (!convexUrl) {
  console.error("Set CONVEX_URL in apps/things-sync/.env.local (see .env.example).");
  process.exit(1);
}
const client = new ConvexHttpClient(convexUrl);

const rejected = (error: unknown) =>
  ({ kind: "convex_rejected", detail: error instanceof Error ? error.message : String(error) }) satisfies SyncError;

const applyOperations = async (token: string) => {
  let applied = 0;
  for (; applied < MAX_OPERATIONS; applied += 1) {
    let next = await client.mutation(api.planner.things.claimOperation, { token });
    if (!next) break;
    while (next) {
      const output = (await applyStep(next.step)) as Output;
      next = await client.mutation(api.planner.things.advanceOperation, { token, jobId: next.jobId, attempt: next.attempt, step: next.step, output });
    }
  }
  return applied;
};

const syncOnce = () =>
  readSyncToken().andThen((token) =>
    ResultAsync.fromPromise(applyOperations(token), rejected).andThen((applied) =>
      readThings().andThen((raw) =>
        ResultAsync.fromPromise(client.mutation(api.planner.things.sync, { token, raw: raw as Raw }), rejected).map((changes) => ({ changes, applied })),
      ),
    ),
  );

const report = async () => {
  const result = await syncOnce();
  const time = new Date().toLocaleTimeString("en-AU");
  result.match(
    ({ changes, applied }) => {
      const { inserted, updated, departed } = changes.tasks;
      console.log(
        `${time} Applied ${applied} LifeOS change(s) to Things. Synced from Things (${inserted} new, ${updated} changed, ${departed} left Things). ${changes.waiting} waiting.`,
      );
    },
    (error) => {
      console.error(`${time} Sync failed: ${JSON.stringify(error)}`);
      process.exitCode = 1;
    },
  );
};

await report();
if (values.watch) {
  const seconds = Math.max(15, Number(values.every) || 60);
  setInterval(() => void report(), seconds * 1000);
}
