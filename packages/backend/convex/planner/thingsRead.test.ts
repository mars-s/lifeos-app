import { expect, test } from "vitest";
import { itemTask, toSnapshot, type RawThings } from "./thingsRead";

const today = "2026-11-18";

type Row = { id: string; title: string; status?: string; start?: string; area?: string; tags?: string; project?: string };

const column = (rows: Row[]) => ({
  ids: rows.map((row) => row.id),
  titles: rows.map((row) => row.title),
  notes: rows.map(() => ""),
  statuses: rows.map((row) => row.status ?? "open"),
  starts: rows.map((row) => row.start ?? null),
  deadlines: rows.map(() => null),
  tags: rows.map((row) => row.tags ?? ""),
  areas: rows.map((row) => row.area ?? null),
  modified: rows.map(() => 1),
  projects: rows.map((row) => row.project ?? null),
});

const raw = (lists: Partial<RawThings["lists"]>, projects: Row[] = [], extra: Partial<RawThings> = {}) => {
  const { projects: _projects, ...projectColumn } = column(projects);
  return {
    today,
    lists: { today: column([]), inbox: column([]), upcoming: column([]), someday: column([]), anytime: column([]), ...lists },
    projects: projectColumn,
    projectToDos: [],
    areas: { ids: ["a1"], titles: ["Personal"] },
    trash: ["x1"],
    logbook: { ids: [], statuses: [] },
    ...extra,
  } satisfies RawThings;
};

test("a task in Today and Anytime is mirrored once, in Today", () => {
  const snapshot = toSnapshot(
    raw({
      today: column([{ id: "t1", title: "Walk", start: today }]),
      anytime: column([{ id: "t2", title: "Read" }, { id: "t1", title: "Walk", start: today }]),
    }),
  )._unsafeUnwrap();
  expect(snapshot.tasks.map((task) => [task.thingsId, task.list, task.index])).toEqual([
    ["t1", "today", 0],
    ["t2", "anytime", 0],
  ]);
});

test("projects listed among to-dos are not mirrored as tasks", () => {
  const snapshot = toSnapshot(
    raw({ today: column([{ id: "p1", title: "Thesis" }, { id: "t1", title: "Draft intro", project: "p1" }]) }, [{ id: "p1", title: "Thesis", area: "a1" }]),
  )._unsafeUnwrap();
  expect(snapshot.tasks.map((task) => [task.thingsId, task.projectThingsId])).toEqual([["t1", "p1"]]);
  expect(snapshot.projects.map((project) => [project.thingsId, project.areaThingsId])).toEqual([["p1", "a1"]]);
});

test("empty Things fields are left out and tags are split", () => {
  const [task] = toSnapshot(raw({ inbox: column([{ id: "t1", title: "Call", tags: "phone, quick" }]) }))._unsafeUnwrap().tasks;
  expect(task).toEqual({
    thingsId: "t1",
    title: "Call",
    notes: "",
    status: "open",
    tags: ["phone", "quick"],
    modifiedAt: 1,
    index: 0,
    list: "inbox",
    when: { kind: "inbox" },
  });
});

test("an unknown status or misaligned columns fails instead of guessing", () => {
  const unknown = toSnapshot(raw({ inbox: column([{ id: "t1", title: "Call", status: "paused" }]) }));
  expect(unknown._unsafeUnwrapErr()).toEqual({ kind: "unknown_status", id: "t1", status: "paused" });
  const broken = column([{ id: "t1", title: "Call" }]);
  broken.titles.push("extra");
  expect(toSnapshot(raw({ inbox: broken }))._unsafeUnwrapErr()).toEqual({ kind: "misaligned_columns", where: "inbox" });
});

test("each Things list becomes a When, and Today without a start date means today", () => {
  const snapshot = toSnapshot(
    raw({
      today: column([{ id: "t1", title: "Walk" }, { id: "t0", title: "Overdue essay", start: "2026-11-16" }]),
      upcoming: column([{ id: "t2", title: "Dentist", start: "2026-11-24" }, { id: "t3", title: "Repeating" }]),
      someday: column([{ id: "t4", title: "Learn Welsh" }]),
      anytime: column([{ id: "t5", title: "Read" }]),
    }),
  )._unsafeUnwrap();
  expect(snapshot.tasks.map((task) => [task.thingsId, task.when])).toEqual([
    ["t1", { kind: "scheduled", date: today, evening: false }],
    ["t0", { kind: "scheduled", date: "2026-11-16", evening: false }],
    ["t2", { kind: "scheduled", date: "2026-11-24", evening: false }],
    ["t3", { kind: "anytime" }],
    ["t4", { kind: "someday" }],
    ["t5", { kind: "anytime" }],
  ]);
  expect(snapshot.trash).toEqual(["x1"]);
});

test("a Project's start date becomes a Scheduled When", () => {
  const snapshot = toSnapshot(raw({}, [{ id: "p1", title: "Move house", start: "2026-12-01" }, { id: "p2", title: "Thesis" }]))._unsafeUnwrap();
  expect(snapshot.projects.map((project) => [project.thingsId, project.when])).toEqual([
    ["p1", { kind: "scheduled", date: "2026-12-01", evening: false }],
    ["p2", { kind: "anytime" }],
  ]);
});

test("open to-dos inside a Someday Project, which no Things list shows, are read from the Project as Someday", () => {
  const snapshot = toSnapshot(
    raw({}, [{ id: "p1", title: "Learn Welsh" }], {
      projectToDos: [column([
        { id: "t1", title: "Buy a grammar", project: "p1" },
        { id: "t2", title: "Old lesson", project: "p1", status: "completed" },
      ])],
    }),
  )._unsafeUnwrap();
  expect(snapshot.tasks.map((task) => [task.thingsId, task.list, task.when, task.projectThingsId])).toEqual([
    ["t1", "someday", { kind: "someday" }, "p1"],
  ]);
});

test("the Logbook says whether a to-do was completed or canceled", () => {
  const snapshot = toSnapshot(raw({}, [], { logbook: { ids: ["t1", "t2"], statuses: ["completed", "canceled"] } }))._unsafeUnwrap();
  expect(snapshot.logbook).toEqual([
    { thingsId: "t1", status: "completed" },
    { thingsId: "t2", status: "canceled" },
  ]);
});

test("one to-do read by the apply script maps the same way as a snapshot row", () => {
  const item = {
    id: "t1",
    title: "Walk",
    notes: "",
    status: "open",
    start: "2026-11-25",
    deadline: null,
    tags: "",
    area: "a1",
    project: null,
    modified: 2,
    lists: ["upcoming"],
  };
  expect(itemTask(item, today)._unsafeUnwrap()).toMatchObject({
    list: "upcoming",
    when: { kind: "scheduled", date: "2026-11-25" },
    areaThingsId: "a1",
    trashed: false,
  });
  expect(itemTask({ ...item, lists: ["trash"] }, today)._unsafeUnwrap()).toMatchObject({ trashed: true, when: undefined });
});
