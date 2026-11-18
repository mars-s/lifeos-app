import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { ResultAsync } from "neverthrow";

const run = promisify(execFile);
const script = (name: string) => readFileSync(new URL(`../jxa/${name}`, import.meta.url), "utf8");
const READER = script("read-things.js");
const APPLIER = script("apply-operation.js");

export type ReadError = { readonly kind: "things_unreadable"; readonly detail: string };
export type TokenError = { readonly kind: "token_missing" };

const detailOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const osascript = (source: string, args: string[]) =>
  new Promise<string>((resolve, reject) => {
    const child = execFile("osascript", ["-l", "JavaScript", "-", ...args], { maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(stderr.trim() || error.message)) : resolve(stdout),
    );
    child.stdin?.end(source);
  });

export const readThings = () =>
  ResultAsync.fromPromise(
    osascript(READER, []),
    (error) => ({ kind: "things_unreadable", detail: detailOf(error) }) satisfies ReadError,
  ).map((stdout) => JSON.parse(stdout) as unknown);

export const applyStep = async (step: unknown) => {
  try {
    return JSON.parse(await osascript(APPLIER, [JSON.stringify(step)])) as unknown;
  } catch (error) {
    return { kind: "failed", message: detailOf(error).slice(0, 500) };
  }
};

export const readSyncToken = () => {
  const fromEnv = process.env.LIFEOS_THINGS_SYNC_TOKEN;
  if (fromEnv) return ResultAsync.fromSafePromise(Promise.resolve(fromEnv));
  return ResultAsync.fromPromise(
    run("security", ["find-generic-password", "-s", "lifeos-app-things-sync", "-a", process.env.USER ?? "", "-w"]),
    () => ({ kind: "token_missing" }) satisfies TokenError,
  ).map(({ stdout }) => stdout.trim());
};
