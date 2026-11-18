import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { Doc, Id } from "../_generated/dataModel";
import { sameValue } from "../platform/activity";
import type { ThingsStatus } from "./thingsRead";
import { thingsFaceKeys, type Parent, type Status, type ThingsFace, type ThingsFaceKey, type When } from "./tables";

type FaceSource = Pick<Doc<"tasks">, "title" | "notes" | "when" | "deadline" | "parent" | "status" | "trashedAt">;

export const faceOf = (task: FaceSource) =>
  ({
    title: task.title,
    notes: task.notes,
    when: task.when.kind === "scheduled" ? { kind: "scheduled", date: task.when.date } : { kind: task.when.kind },
    deadline: task.deadline ?? null,
    container:
      task.parent.kind === "project"
        ? { kind: "project", projectId: task.parent.projectId }
        : task.parent.kind === "area"
          ? { kind: "area", areaId: task.parent.areaId }
          : { kind: "loose" },
    status: task.status.kind,
    trashed: task.trashedAt !== undefined,
  }) satisfies ThingsFace;

export const differingKeys = (a: ThingsFace, b: ThingsFace) => thingsFaceKeys.filter((key) => !sameValue(a[key], b[key]));

export const statusFrom = (incoming: ThingsStatus, current: Status | undefined, at: number) =>
  incoming === "open"
    ? ({ kind: "open" } satisfies Status)
    : current?.kind === incoming
      ? current
      : ({ kind: incoming, at } satisfies Status);

export const whenFrom = (incoming: When, current: When | undefined) =>
  incoming.kind === "scheduled" && current?.kind === "scheduled" && current.date === incoming.date
    ? { ...incoming, evening: current.evening }
    : incoming;

export const parentFrom = (container: ThingsFace["container"], current: Parent | undefined) => {
  if (container.kind === "project") {
    const headingId =
      current?.kind === "project" && current.projectId === container.projectId ? current.headingId : undefined;
    return { kind: "project", projectId: container.projectId, ...(headingId ? { headingId } : {}) } satisfies Parent;
  }
  return container.kind === "area" ? ({ kind: "area", areaId: container.areaId } satisfies Parent) : ({ kind: "loose" } satisfies Parent);
};

export const taskFieldsFrom = (face: ThingsFace, keys: readonly ThingsFaceKey[], current: Doc<"tasks">, at: number) => {
  const fields: Partial<Pick<Doc<"tasks">, "title" | "notes" | "when" | "deadline" | "parent" | "status" | "trashedAt">> = {};
  for (const key of keys) {
    if (key === "title") fields.title = face.title;
    if (key === "notes") fields.notes = face.notes;
    if (key === "when") fields.when = whenFrom(face.when.kind === "scheduled" ? { ...face.when, evening: false } : face.when, current.when);
    if (key === "deadline") fields.deadline = face.deadline ?? undefined;
    if (key === "container") fields.parent = parentFrom(face.container, current.parent);
    if (key === "status") fields.status = statusFrom(face.status, current.status, at);
    if (key === "trashed") fields.trashedAt = face.trashed ? (current.trashedAt ?? at) : undefined;
  }
  return fields;
};

export const linkedIds = (ctx: QueryCtx) => {
  const areas = new Map<string, Id<"areas"> | undefined>();
  const projects = new Map<string, Id<"projects"> | undefined>();
  const area = async (thingsId: string | undefined) => {
    if (!thingsId) return undefined;
    if (!areas.has(thingsId)) {
      const found = await ctx.db
        .query("areas")
        .withIndex("by_things_id", (q) => q.eq("things.id", thingsId))
        .unique();
      areas.set(thingsId, found?._id);
    }
    return areas.get(thingsId);
  };
  const project = async (thingsId: string | undefined) => {
    if (!thingsId) return undefined;
    if (!projects.has(thingsId)) {
      const found = await ctx.db
        .query("projects")
        .withIndex("by_things_id", (q) => q.eq("things.id", thingsId))
        .unique();
      projects.set(thingsId, found?._id);
    }
    return projects.get(thingsId);
  };
  const container = async (task: { projectThingsId?: string; areaThingsId?: string }) => {
    const projectId = await project(task.projectThingsId);
    if (projectId) return { kind: "project", projectId } satisfies ThingsFace["container"];
    const areaId = await area(task.areaThingsId);
    return areaId ? ({ kind: "area", areaId } satisfies ThingsFace["container"]) : ({ kind: "loose" } satisfies ThingsFace["container"]);
  };
  return { area, project, container };
};

export type LinkedIds = ReturnType<typeof linkedIds>;

export const hasLiveOperation = async (ctx: MutationCtx, taskId: Id<"tasks">) => {
  for (const kind of ["queued", "claimed"] as const) {
    const live = await ctx.db
      .query("jobs")
      .withIndex("by_entity_status", (q) => q.eq("job.payload.entity.id", taskId).eq("status.kind", kind))
      .first();
    if (live) return true;
  }
  return false;
};

export const reconcile = (incoming: ThingsFace, mine: ThingsFace, seen: ThingsFace | undefined, live: boolean) => {
  const base = seen ?? incoming;
  return thingsFaceKeys.filter(
    (key) => !sameValue(incoming[key], mine[key]) && !(live && sameValue(incoming[key], base[key]) && !sameValue(mine[key], base[key])),
  );
};

export const thingsStateOf = (task: FaceSource & Pick<Doc<"tasks">, "things" | "thingsRefusal">) => {
  const seen = task.things?.seen;
  const waiting = seen ? differingKeys(faceOf(task), seen).length > 0 : !task.things && !task.thingsRefusal && task.trashedAt === undefined;
  if (waiting) return { kind: "waiting" } as const;
  if (task.thingsRefusal) return { kind: "refused", ...task.thingsRefusal } as const;
  return { kind: "synced" } as const;
};
