import type { RawThings, SnapshotTask, ThingsSnapshot } from "./thingsRead";

type SnapshotProject = ThingsSnapshot["projects"][number];
type Row = Omit<SnapshotTask, "list" | "index"> & { projectThingsId?: string };
type ListName = SnapshotTask["list"];

export const testToday = "2026-11-18";

export const thingsTask = (thingsId: string, title: string, fields: Partial<SnapshotTask> = {}) =>
  ({
    thingsId,
    title,
    notes: "",
    status: "open",
    when: { kind: "anytime" },
    tags: [],
    list: "anytime",
    index: 0,
    modifiedAt: 1,
    ...fields,
  }) satisfies SnapshotTask;

const startOf = (row: Row) => (row.when.kind === "scheduled" ? row.when.date : null);

export const columnOf = (rows: Row[]) => ({
  ids: rows.map((row) => row.thingsId),
  titles: rows.map((row) => row.title),
  notes: rows.map((row) => row.notes),
  statuses: rows.map((row) => row.status),
  starts: rows.map(startOf),
  deadlines: rows.map((row) => row.deadline ?? null),
  tags: rows.map((row) => row.tags.join(", ")),
  areas: rows.map((row) => row.areaThingsId ?? null),
  modified: rows.map((row) => row.modifiedAt),
  projects: rows.map((row) => row.projectThingsId ?? null),
});

type TestSnapshot = {
  areas: ThingsSnapshot["areas"];
  projects: SnapshotProject[];
  tasks: SnapshotTask[];
  trash: string[];
  logbook: ThingsSnapshot["logbook"];
  projectToDos: Row[][];
  today: string;
};

export const snapshotOf = (snapshot: Partial<TestSnapshot>) => {
  const { areas = [], projects = [], tasks = [], trash = [], logbook = [], projectToDos = [], today = testToday } = snapshot;
  const list = (name: ListName) => columnOf(tasks.filter((task) => task.list === name).toSorted((a, b) => a.index - b.index));
  const { projects: _projects, ...projectColumn } = columnOf(projects);
  return {
    today,
    lists: { today: list("today"), inbox: list("inbox"), upcoming: list("upcoming"), someday: list("someday"), anytime: list("anytime") },
    projects: projectColumn,
    projectToDos: projectToDos.map(columnOf),
    areas: { ids: areas.map((area) => area.thingsId), titles: areas.map((area) => area.title) },
    trash,
    logbook: { ids: logbook.map((entry) => entry.thingsId), statuses: logbook.map((entry) => entry.status) },
  } satisfies RawThings;
};
