import { v, type Infer } from "convex/values";
import { Result, err, ok } from "neverthrow";
import { vThingsList, vWhen, type When } from "./tables";

const vColumn = {
  ids: v.array(v.string()),
  titles: v.array(v.string()),
  notes: v.array(v.string()),
  statuses: v.array(v.string()),
  starts: v.array(v.union(v.string(), v.null())),
  deadlines: v.array(v.union(v.string(), v.null())),
  tags: v.array(v.string()),
  areas: v.array(v.union(v.string(), v.null())),
  modified: v.array(v.number()),
};

const vListColumn = v.object({ ...vColumn, projects: v.array(v.union(v.string(), v.null())) });

export const vRawThings = v.object({
  today: v.string(),
  lists: v.object({
    today: vListColumn,
    inbox: vListColumn,
    upcoming: vListColumn,
    someday: vListColumn,
    anytime: vListColumn,
  }),
  projects: v.object(vColumn),
  projectToDos: v.array(vListColumn),
  areas: v.object({ ids: v.array(v.string()), titles: v.array(v.string()) }),
  trash: v.array(v.string()),
  logbook: v.object({ ids: v.array(v.string()), statuses: v.array(v.string()) }),
});

export const vRawItem = v.object({
  id: v.string(),
  title: v.string(),
  notes: v.string(),
  status: v.string(),
  start: v.union(v.string(), v.null()),
  deadline: v.union(v.string(), v.null()),
  tags: v.string(),
  area: v.union(v.string(), v.null()),
  project: v.union(v.string(), v.null()),
  modified: v.number(),
  lists: v.array(v.string()),
});

const vThingsStatus = v.union(v.literal("open"), v.literal("completed"), v.literal("canceled"));

const snapshotFields = {
  thingsId: v.string(),
  title: v.string(),
  notes: v.string(),
  status: vThingsStatus,
  when: vWhen,
  deadline: v.optional(v.string()),
  tags: v.array(v.string()),
  areaThingsId: v.optional(v.string()),
  index: v.number(),
  modifiedAt: v.number(),
};

export const vThingsSnapshot = v.object({
  areas: v.array(v.object({ thingsId: v.string(), title: v.string(), index: v.number() })),
  projects: v.array(v.object(snapshotFields)),
  tasks: v.array(v.object({ ...snapshotFields, projectThingsId: v.optional(v.string()), list: vThingsList })),
  trash: v.array(v.string()),
  logbook: v.array(v.object({ thingsId: v.string(), status: v.union(v.literal("completed"), v.literal("canceled")) })),
});

export type RawThings = Infer<typeof vRawThings>;
export type RawItem = Infer<typeof vRawItem>;
export type ThingsSnapshot = Infer<typeof vThingsSnapshot>;
export type SnapshotTask = ThingsSnapshot["tasks"][number];
export type ThingsStatus = Infer<typeof vThingsStatus>;
type ListName = SnapshotTask["list"];
type Column = RawThings["projects"];
type ListColumn = RawThings["lists"]["today"];

export type ReadError =
  | { readonly kind: "misaligned_columns"; readonly where: string }
  | { readonly kind: "unknown_status"; readonly id: string; readonly status: string };

const LIST_PRECEDENCE: readonly ListName[] = ["today", "inbox", "upcoming", "someday", "anytime"];
const STATUSES: ReadonlySet<string> = new Set<ThingsStatus>(["open", "completed", "canceled"]);

const isStatus = (value: string): value is ThingsStatus => STATUSES.has(value);

const tagsOf = (tags: string) => tags.split(", ").filter(Boolean);

const rowsOf = (column: Column, projects: (string | null)[] | undefined, where: string) => {
  const columns = [column.titles, column.notes, column.statuses, column.starts, column.deadlines, column.tags, column.areas, column.modified];
  const aligned = [...columns, ...(projects ? [projects] : [])].every((values) => values.length === column.ids.length);
  if (!aligned) return err<never, ReadError>({ kind: "misaligned_columns", where });
  return Result.combine(
    column.ids.map((id, i) => {
      const status = column.statuses[i] ?? "";
      if (!isStatus(status)) return err<never, ReadError>({ kind: "unknown_status", id, status });
      const deadline = column.deadlines[i];
      const area = column.areas[i];
      const project = projects?.[i];
      return ok({
        thingsId: id,
        title: column.titles[i] ?? "",
        notes: column.notes[i] ?? "",
        status,
        tags: tagsOf(column.tags[i] ?? ""),
        modifiedAt: column.modified[i] ?? 0,
        index: i,
        start: column.starts[i] ?? undefined,
        ...(deadline ? { deadline } : {}),
        ...(area ? { areaThingsId: area } : {}),
        ...(project ? { projectThingsId: project } : {}),
      });
    }),
  );
};

const scheduled = (date: string) => ({ kind: "scheduled", date, evening: false }) satisfies When;

export const whenFor = (list: ListName, start: string | undefined, today: string) => {
  const whens = {
    inbox: { kind: "inbox" },
    today: scheduled(start ?? today),
    upcoming: start ? scheduled(start) : { kind: "anytime" },
    anytime: { kind: "anytime" },
    someday: start ? scheduled(start) : { kind: "someday" },
  } satisfies Record<ListName, When>;
  return whens[list];
};

const listRows = (column: ListColumn, list: ListName, today: string) =>
  rowsOf(column, column.projects, list).map((rows) =>
    rows.map(({ start, ...row }) => ({ ...row, list, when: whenFor(list, start, today) }) satisfies SnapshotTask),
  );

const departedStatus = (status: string) => (status === "canceled" ? "canceled" : "completed");

export const toSnapshot = (raw: RawThings) =>
  rowsOf(raw.projects, undefined, "projects").andThen((projectRows) => {
    const projectIds = new Set(projectRows.map((project) => project.thingsId));
    const fromLists = LIST_PRECEDENCE.map((list) => listRows(raw.lists[list], list, raw.today));
    const fromProjects = raw.projectToDos.map((column, i) => listRows(column, "someday", raw.today).mapErr(() => ({ kind: "misaligned_columns", where: `project ${i}` }) satisfies ReadError));
    return Result.combine([...fromLists, ...fromProjects]).map((rows) => {
      const tasks = new Map<string, SnapshotTask>();
      for (const row of rows.flat()) {
        if (projectIds.has(row.thingsId) || tasks.has(row.thingsId)) continue;
        if (row.list === "someday" && row.status !== "open" && row.projectThingsId) continue;
        tasks.set(row.thingsId, row);
      }
      return {
        areas: raw.areas.ids.map((id, index) => ({ thingsId: id, title: raw.areas.titles[index] ?? "", index })),
        projects: projectRows
          .filter((project) => project.status === "open")
          .map(({ start, ...project }) => ({ ...project, when: start ? scheduled(start) : { kind: "anytime" } })),
        tasks: [...tasks.values()],
        trash: raw.trash,
        logbook: raw.logbook.ids.map((thingsId, i) => ({ thingsId, status: departedStatus(raw.logbook.statuses[i] ?? "") })),
      } satisfies ThingsSnapshot;
    });
  });

export const itemTask = (item: RawItem, today: string) => {
  if (!isStatus(item.status)) return err<never, ReadError>({ kind: "unknown_status", id: item.id, status: item.status });
  const list = LIST_PRECEDENCE.find((name) => item.lists.includes(name)) ?? (item.project ? "someday" : undefined);
  return ok({
    thingsId: item.id,
    title: item.title,
    notes: item.notes,
    status: item.status,
    tags: tagsOf(item.tags),
    modifiedAt: item.modified,
    index: 0,
    when: list ? whenFor(list, item.start ?? undefined, today) : undefined,
    list,
    trashed: item.lists.includes("trash"),
    ...(item.deadline ? { deadline: item.deadline } : {}),
    ...(item.area ? { areaThingsId: item.area } : {}),
    ...(item.project ? { projectThingsId: item.project } : {}),
  });
};
