import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { api } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { newBackend, registerWorker, unwrap } from "../backend.test-utils";
import type { RawItem } from "./thingsRead";
import { snapshotOf, testToday, thingsTask } from "./things.test-utils";

type Claimed = NonNullable<FunctionReturnType<typeof api.planner.things.claimOperation>>;
type Step = FunctionArgs<typeof api.planner.things.advanceOperation>["step"];
type Output = FunctionArgs<typeof api.planner.things.advanceOperation>["output"];

const listsFor = (start: string) => (start <= testToday ? ["today", "anytime"] : ["upcoming"]);

const fakeThings = () => {
  const items = new Map<string, RawItem>();
  const scripts: Step[] = [];
  let made = 0;
  const add = (id: string, fields: Partial<RawItem> = {}) => {
    const item: RawItem = {
      id,
      title: "",
      notes: "",
      status: "open",
      start: null,
      deadline: null,
      tags: "",
      area: null,
      project: null,
      modified: 1,
      lists: ["inbox"],
      ...fields,
    };
    items.set(id, item);
    return item;
  };
  const run = (step: Step) => {
    scripts.push(step);
    if (step.action === "create") {
      made += 1;
      const item = add(`NEW${made}`, { title: step.title });
      return { kind: "created", thingsId: item.id } satisfies Output;
    }
    const item = items.get(step.thingsId);
    if (step.action === "write" && item) {
      for (const change of step.changes) {
        if (change.kind === "title") item.title = change.value;
        if (change.kind === "notes") item.notes = change.value;
        if (change.kind === "status") item.status = change.value;
        if (change.kind === "deadline") item.deadline = change.value;
        if (change.kind === "schedule") Object.assign(item, { start: change.value, lists: listsFor(change.value) });
        if (change.kind === "list") {
          Object.assign(item, { start: null, lists: [change.value] });
          if (change.value === "inbox") Object.assign(item, { area: null, project: null });
        }
        if (change.kind === "area") item.area = change.value;
        if (change.kind === "project") item.project = change.value;
        if (change.kind === "trash") item.lists = ["trash"];
      }
      item.modified += 1;
    }
    return { kind: "item", today: testToday, item: item ? { ...item } : null } satisfies Output;
  };
  return { items, scripts, add, run };
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 10, 18, 9, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

const setup = async () => {
  const t = await newBackend();
  const token = await registerWorker(t, "things", ["things"]);
  const things = fakeThings();
  const sync = (snapshot: ReturnType<typeof snapshotOf>) => t.mutation(api.planner.things.sync, { token, raw: snapshot });
  const claim = () => t.mutation(api.planner.things.claimOperation, { token });
  const advance = (claimed: Claimed, output: Output) =>
    t.mutation(api.planner.things.advanceOperation, { token, jobId: claimed.jobId, attempt: claimed.attempt, step: claimed.step, output });
  const drive = async () => {
    const receipts = [];
    for (let claimed = await claim(); claimed; claimed = await claim()) {
      for (let step: Claimed | null = claimed; step; step = await advance(step, things.run(step.step)));
      receipts.push(await t.run(async (ctx) => (await ctx.db.get("jobs", claimed.jobId))?.status));
    }
    return receipts;
  };
  const task = async (taskId: Id<"tasks">) => (await t.query(api.planner.tasks.card, { taskId }))!;
  const linked = async (thingsId: string, title: string, fields: Partial<RawItem> = {}) => {
    things.add(thingsId, { title, ...fields });
    await sync(snapshotOf({ tasks: [thingsTask(thingsId, title, { list: "inbox", when: { kind: "inbox" } })] }));
    const id = await t.run(async (ctx) =>
      (await ctx.db.query("tasks").withIndex("by_things_id", (q) => q.eq("things.id", thingsId)).unique())!._id,
    );
    return id;
  };
  return { t, token, things, sync, claim, advance, drive, task, linked };
};

test("completing a Task in LifeOS reaches Things: read first, write, read back, receipt", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  unwrap(await s.t.mutation(api.planner.tasks.complete, { taskId }));
  const [receipt] = await s.drive();
  expect(s.things.scripts.map((step) => step.action)).toEqual(["read", "write"]);
  expect(s.things.scripts[1]).toMatchObject({ changes: [{ kind: "status", value: "completed" }] });
  expect(s.things.items.get("T1")?.status).toBe("completed");
  expect(receipt).toMatchObject({ kind: "done", receipt: { outcome: "applied", fields: { status: "applied" } } });
  const card = await s.task(taskId);
  expect(card.status.kind).toBe("completed");
  expect(card.thingsRefusal).toBeUndefined();
});

test("the Worker pushes the values a Task has when it applies, not the ones it had when queued", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  unwrap(await s.t.mutation(api.planner.tasks.rename, { taskId, title: "Walk the dog" }));
  unwrap(await s.t.mutation(api.planner.tasks.rename, { taskId, title: "Walk the dog at six" }));
  await s.drive();
  expect(s.things.items.get("T1")?.title).toBe("Walk the dog at six");
  expect(s.things.scripts.filter((step) => step.action === "write")).toHaveLength(1);
});

test("Things wins: a title Things changed after the LifeOS edit is kept, LifeOS follows, and the refusal is recorded", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  unwrap(await s.t.mutation(api.planner.tasks.rename, { taskId, title: "Walk in LifeOS" }));
  s.things.items.get("T1")!.title = "Walk in Things";
  const [receipt] = await s.drive();
  expect(s.things.scripts.map((step) => step.action)).toEqual(["read"]);
  expect(receipt).toMatchObject({ kind: "done", receipt: { outcome: "refused", fields: { title: "conflict" } } });
  const card = await s.task(taskId);
  expect(card.title).toBe("Walk in Things");
  expect(card.thingsRefusal).toMatchObject({ reason: "things_changed", fields: ["title"] });
});

test("a Things edit to another field survives a LifeOS edit, and LifeOS takes it", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  unwrap(await s.t.mutation(api.planner.tasks.rename, { taskId, title: "Long walk" }));
  s.things.items.get("T1")!.notes = "Via the beach";
  await s.drive();
  expect(s.things.items.get("T1")).toMatchObject({ title: "Long walk", notes: "Via the beach" });
  expect(await s.task(taskId)).toMatchObject({ title: "Long walk", notes: "Via the beach" });
});

test("a snapshot taken while a LifeOS edit waits keeps the edit, then the edit reaches Things", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  unwrap(await s.t.mutation(api.planner.tasks.rename, { taskId, title: "Long walk" }));
  await s.sync(snapshotOf({ tasks: [thingsTask("T1", "Walk", { list: "inbox", when: { kind: "inbox" } })] }));
  expect((await s.task(taskId)).title).toBe("Long walk");
  await s.drive();
  expect(s.things.items.get("T1")?.title).toBe("Long walk");
});

test("a snapshot overwrites a LifeOS value that no Operation will push, so nothing waits forever", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  await s.t.run((ctx) => ctx.db.patch("tasks", taskId, { title: "Stranded" }));
  await s.sync(snapshotOf({ tasks: [thingsTask("T1", "Walk", { list: "inbox", when: { kind: "inbox" } })] }));
  expect(await s.task(taskId)).toMatchObject({ title: "Walk", thingsState: { kind: "synced" } });
});

test("rescheduling covers a date, Someday, Anytime and the Inbox, and a Deadline can be set and cleared", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  const cases = [
    { when: { kind: "scheduled", date: "2026-11-25", evening: false }, change: { kind: "schedule", value: "2026-11-25" }, lists: ["upcoming"] },
    { when: { kind: "someday" }, change: { kind: "list", value: "someday" }, lists: ["someday"] },
    { when: { kind: "anytime" }, change: { kind: "list", value: "anytime" }, lists: ["anytime"] },
    { when: { kind: "inbox" }, change: { kind: "list", value: "inbox" }, lists: ["inbox"] },
  ] as const;
  for (const { when, change, lists } of cases) {
    s.things.scripts.length = 0;
    unwrap(await s.t.mutation(api.planner.tasks.setWhen, { taskId, when }));
    await s.drive();
    expect(s.things.scripts.at(-1)).toMatchObject({ action: "write", changes: [change] });
    expect(s.things.items.get("T1")?.lists).toEqual(lists);
    expect((await s.task(taskId)).thingsState).toEqual({ kind: "synced" });
  }
  unwrap(await s.t.mutation(api.planner.tasks.setDeadline, { taskId, deadline: "2026-11-30" }));
  await s.drive();
  expect(s.things.items.get("T1")?.deadline).toBe("2026-11-30");
  unwrap(await s.t.mutation(api.planner.tasks.setDeadline, { taskId, deadline: null }));
  await s.drive();
  expect(s.things.items.get("T1")?.deadline).toBeNull();
});

test("moving to an Area or Project sets it in Things; leaving them clears through the Inbox and keeps When", async () => {
  const s = await setup();
  s.things.add("T1", { title: "Draft", lists: ["anytime"] });
  await s.sync(
    snapshotOf({
      areas: [{ thingsId: "A1", title: "University", index: 0 }],
      projects: [{ ...thingsTask("P1", "Thesis"), areaThingsId: "A1" }].map(({ list: _list, ...project }) => project),
      tasks: [thingsTask("T1", "Draft")],
    }),
  );
  const ids = await s.t.run(async (ctx) => ({
    task: (await ctx.db.query("tasks").first())!._id,
    area: (await ctx.db.query("areas").first())!._id,
    project: (await ctx.db.query("projects").first())!._id,
  }));
  unwrap(await s.t.mutation(api.planner.tasks.move, { taskId: ids.task, parent: { kind: "project", projectId: ids.project } }));
  await s.drive();
  expect(s.things.items.get("T1")).toMatchObject({ project: "P1" });
  unwrap(await s.t.mutation(api.planner.tasks.move, { taskId: ids.task, parent: { kind: "area", areaId: ids.area } }));
  await s.drive();
  expect(s.things.items.get("T1")).toMatchObject({ project: null, area: "A1", lists: ["anytime"] });
  unwrap(await s.t.mutation(api.planner.tasks.move, { taskId: ids.task, parent: { kind: "loose" } }));
  await s.drive();
  expect(s.things.scripts.at(-1)).toMatchObject({ changes: [{ kind: "list", value: "inbox" }, { kind: "list", value: "anytime" }] });
  expect(s.things.items.get("T1")).toMatchObject({ area: null, lists: ["anytime"] });
  expect((await s.task(ids.task)).thingsState).toEqual({ kind: "synced" });
});

test("a move to an Area Things does not know is reported unsupported and rolled back, never faked", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  const areaId = await s.t.run((ctx) => ctx.db.insert("areas", { title: "LifeOS only", colour: "teal", order: "a0" }));
  unwrap(await s.t.mutation(api.planner.tasks.move, { taskId, parent: { kind: "area", areaId } }));
  const receipts = await s.drive();
  expect(receipts.at(-1)).toMatchObject({ receipt: { outcome: "refused", fields: { container: "unsupported" } } });
  expect(await s.task(taskId)).toMatchObject({ parent: { kind: "loose" }, thingsRefusal: { reason: "unsupported" } });
});

test("a Task created in LifeOS is made in Things once, its id saved before the rest is applied", async () => {
  const s = await setup();
  const { taskId } = unwrap(
    await s.t.mutation(api.planner.tasks.create, { title: "Call Mum", when: { kind: "someday" }, deadline: "2026-11-30" }),
  );
  expect((await s.task(taskId)).thingsState).toEqual({ kind: "waiting" });
  const claimed = (await s.claim())!;
  expect(claimed.step).toEqual({ action: "create", title: "Call Mum" });
  const next = await s.advance(claimed, s.things.run(claimed.step));
  expect((await s.task(taskId)).things?.id).toBe("NEW1");
  for (let step = next; step; step = await s.advance(step, s.things.run(step.step)));
  expect(s.things.items.get("NEW1")).toMatchObject({ title: "Call Mum", deadline: "2026-11-30", lists: ["someday"] });
  expect((await s.task(taskId)).thingsState).toEqual({ kind: "synced" });
  await s.drive();
  expect(s.things.items.size).toBe(1);
});

test("an interrupted create is never repeated: it is refused for Avi to check Things", async () => {
  const s = await setup();
  const { taskId } = unwrap(await s.t.mutation(api.planner.tasks.create, { title: "Call Mum" }));
  expect((await s.claim())?.step.action).toBe("create");
  vi.advanceTimersByTime(61_000);
  expect(await s.claim()).toBeNull();
  const job = await s.t.run(async (ctx) => (await ctx.db.query("jobs").first())!.status);
  expect(job).toMatchObject({ kind: "failed", error: "interrupted_create" });
  expect((await s.task(taskId)).thingsState).toMatchObject({ kind: "refused", reason: "interrupted" });
});

test("a create that failed because Things was closed is retried later and made once", async () => {
  const s = await setup();
  unwrap(await s.t.mutation(api.planner.tasks.create, { title: "Call Mum" }));
  const claimed = (await s.claim())!;
  expect(await s.advance(claimed, { kind: "failed", message: "execution error: Error: Things is not running (-2700)" })).toBeNull();
  vi.advanceTimersByTime(10_000);
  await s.drive();
  expect([...s.things.items.values()].map((item) => item.title)).toEqual(["Call Mum"]);
});

test("a Things failure is retried, and after the last attempt LifeOS goes back to what Things has", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  unwrap(await s.t.mutation(api.planner.tasks.rename, { taskId, title: "Long walk" }));
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const claimed = (await s.claim())!;
    expect(claimed.attempt).toBe(attempt);
    await s.advance(claimed, { kind: "failed", message: "osascript crashed" });
    vi.advanceTimersByTime(5 * 60_000);
  }
  expect(await s.claim()).toBeNull();
  expect(await s.task(taskId)).toMatchObject({ title: "Walk", thingsRefusal: { reason: "failed", fields: ["title"] } });
});

test("undoing a create that reached Things moves the Things to-do to Trash", async () => {
  const s = await setup();
  const { taskId, activityId } = unwrap(await s.t.mutation(api.planner.tasks.create, { title: "Oops" }));
  await s.drive();
  expect((await s.task(taskId)).things?.id).toBe("NEW1");
  unwrap(await s.t.mutation(api.platform.undo.undo, { activityId: activityId! }));
  await s.drive();
  expect(s.things.items.get("NEW1")?.lists).toEqual(["trash"]);
});

test("trash and restore reach Things", async () => {
  const s = await setup();
  const taskId = await s.linked("T1", "Walk");
  unwrap(await s.t.mutation(api.planner.tasks.trash, { taskId }));
  await s.drive();
  expect(s.things.items.get("T1")?.lists).toEqual(["trash"]);
  unwrap(await s.t.mutation(api.planner.tasks.restore, { taskId }));
  await s.drive();
  expect(s.things.items.get("T1")?.lists).toEqual(["inbox"]);
  expect((await s.task(taskId)).thingsState).toEqual({ kind: "synced" });
});

test("only a Worker with the things capability can claim or advance Things Operations", async () => {
  const s = await setup();
  const agent = await registerWorker(s.t, "home-server", ["agent"]);
  await expect(s.t.mutation(api.planner.things.claimOperation, { token: agent })).rejects.toThrow("This Worker cannot do things work.");
  await expect(s.t.mutation(api.planner.things.claimOperation, { token: "guess" })).rejects.toThrow("This Worker token is not valid.");
});
