import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../jxa/apply-operation.js", import.meta.url), "utf8");

const fakeThings = () => {
  const calls: string[] = [];
  const state = { name: "Walk", notes: "", status: "open", dueDate: new Date("2026-11-30T12:00:00") as Date | null };
  const toDo: Record<string, unknown> = { id: () => "T1" };
  for (const key of Object.keys(state) as (keyof typeof state)[]) {
    Object.defineProperty(toDo, key, {
      get: () => () => state[key],
      set: (value: never) => {
        calls.push(`set ${key}`);
        state[key] = value;
      },
    });
  }
  Object.assign(toDo, {
    activationDate: () => null,
    tagNames: () => "",
    area: () => null,
    project: () => null,
    modificationDate: () => new Date(0),
  });
  const list = { toDos: { id: () => ["T1"] } };
  const app = {
    running: () => true,
    toDos: { byId: (id: string) => (id === "T1" ? toDo : { id: () => { throw new Error("missing"); } }) },
    lists: { byId: () => list },
    areas: { byId: (id: string) => ({ id: () => id }) },
    projects: { byId: (id: string) => ({ id: () => id }) },
    make: () => {
      calls.push("make");
      return { id: () => "NEW1" };
    },
    schedule: () => calls.push("schedule"),
    delete: (target: unknown) => {
      calls.push(target === toDo ? "delete to-do" : "delete property");
      if (target !== toDo) state.dueDate = null;
    },
  };
  const shell = { includeStandardAdditions: false, runScript: (script: string) => calls.push(`applescript ${script}`) };
  const Application = Object.assign((name: string) => (name === "com.culturedcode.ThingsMac" ? app : shell), {
    currentApplication: () => shell,
  });
  const run = (step: unknown) => {
    const context = vm.createContext({ Application });
    vm.runInContext(source, context);
    return JSON.parse((context.run as (argv: string[]) => string)([JSON.stringify(step)])) as { kind: string; item?: unknown; thingsId?: string };
  };
  return { run, calls, state };
};

test("clearing a Deadline deletes the date instead of setting an empty value, which Things reads as 1 January 1904", () => {
  const things = fakeThings();
  things.run({ action: "write", thingsId: "T1", changes: [{ kind: "deadline", value: null }] });
  assert.deepEqual(things.calls, ["delete property"]);
  assert.equal(things.state.dueDate, null);
});

test("moving between lists goes through the AppleScript move command, with a checked id", () => {
  const things = fakeThings();
  things.run({ action: "write", thingsId: "T1", changes: [{ kind: "list", value: "someday" }] });
  assert.deepEqual(things.calls, ['applescript tell application id "com.culturedcode.ThingsMac" to move to do id "T1" to list id "TMSomedayListSource"']);
  assert.throws(() => things.run({ action: "read", thingsId: 'T1" to delete' }), /Not a Things id/);
});

test("create only makes the to-do and returns its id, so the id is saved before anything else", () => {
  const things = fakeThings();
  assert.deepEqual(things.run({ action: "create", title: "Call Mum" }), { kind: "created", thingsId: "NEW1" });
  assert.deepEqual(things.calls, ["make"]);
});

test("a write reads the to-do back, and a missing to-do reads as null", () => {
  const things = fakeThings();
  const output = things.run({ action: "write", thingsId: "T1", changes: [{ kind: "title", value: "Long walk" }, { kind: "status", value: "completed" }] });
  assert.deepEqual(output.item, {
    id: "T1",
    title: "Long walk",
    notes: "",
    status: "completed",
    start: null,
    deadline: "2026-11-30",
    tags: "",
    area: null,
    project: null,
    modified: 0,
    lists: ["today", "inbox", "upcoming", "someday", "anytime", "trash", "logbook"],
  });
  const missing = things.run({ action: "read", thingsId: "T2" });
  assert.equal(missing.kind, "item");
  assert.equal(missing.item, null);
});
