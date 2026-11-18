import { ConvexError, v } from "convex/values";
import type { MutationCtx } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import { sameValue, startRecording, type Recorder } from "../platform/activity";
import { ownerQuery, workerMutation } from "../platform/access";
import { requireCapability } from "../platform/workers";
import { parseIsoDate } from "../../shared/date";
import { keyAfter, lastTaskOrder } from "./model";
import { colours, type ThingsFace } from "./tables";
import {
  differingKeys,
  faceOf,
  hasLiveOperation,
  linkedIds,
  parentFrom,
  reconcile,
  statusFrom,
  taskFieldsFrom,
  whenFrom,
  type LinkedIds,
} from "./thingsFace";
import { toSnapshot, vRawThings, type ThingsSnapshot } from "./thingsRead";
import { advance, claimOperation as claim, vStep, vStepOutput, waitingCount } from "./thingsPush";

type Counts = { inserted: number; updated: number; departed: number };

const DEPARTURE_SCAN_LIMIT = 5000;

const emptyCounts = () => ({ inserted: 0, updated: 0, departed: 0 }) satisfies Counts;

const syncLabels = async (ctx: MutationCtx, record: Recorder, names: Iterable<string>) => {
  const ids = new Map<string, Id<"labels">>();
  for (const name of new Set(names)) {
    const existing = await ctx.db
      .query("labels")
      .withIndex("by_name", (q) => q.eq("name", name))
      .first();
    if (existing) {
      ids.set(name, existing._id);
      continue;
    }
    const last = await ctx.db.query("labels").withIndex("by_order").order("desc").first();
    ids.set(name, await record.insert("labels", { name, colour: "slate", order: keyAfter(last?.order) }));
  }
  return (tags: string[]) => tags.flatMap((tag) => ids.get(tag) ?? []);
};

const syncAreas = async (ctx: MutationCtx, record: Recorder, snapshot: ThingsSnapshot, now: number) => {
  const counts = emptyCounts();
  const seen = new Set<string>();
  for (const area of snapshot.areas) {
    seen.add(area.thingsId);
    const link = { id: area.thingsId, index: area.index };
    const existing = await ctx.db
      .query("areas")
      .withIndex("by_things_id", (q) => q.eq("things.id", area.thingsId))
      .unique();
    if (!existing) {
      const last = await ctx.db.query("areas").withIndex("by_order").order("desc").first();
      await record.insert("areas", {
        title: area.title,
        colour: colours[area.index % colours.length] ?? "slate",
        order: keyAfter(last?.order),
        things: link,
      });
      counts.inserted += 1;
      continue;
    }
    if (await record.patch("areas", existing._id, { title: area.title, trashedAt: undefined })) counts.updated += 1;
    if (existing.things?.index !== link.index) await ctx.db.patch("areas", existing._id, { things: link });
  }
  for (const area of await ctx.db.query("areas").take(DEPARTURE_SCAN_LIMIT)) {
    if (!area.things || seen.has(area.things.id) || area.trashedAt !== undefined) continue;
    await record.patch("areas", area._id, { trashedAt: now });
    counts.departed += 1;
  }
  return counts;
};

const syncProjects = async (
  ctx: MutationCtx,
  record: Recorder,
  snapshot: ThingsSnapshot,
  ids: LinkedIds,
  labelsFor: (tags: string[]) => Id<"labels">[],
  now: number,
) => {
  const counts = emptyCounts();
  const seen = new Set<string>();
  const trash = new Set(snapshot.trash);
  const logbook = new Map(snapshot.logbook.map(({ thingsId, status }) => [thingsId, status]));
  for (const project of snapshot.projects.filter(({ thingsId }) => !trash.has(thingsId))) {
    seen.add(project.thingsId);
    const link = { id: project.thingsId, index: project.index };
    const areaId = await ids.area(project.areaThingsId);
    const existing = await ctx.db
      .query("projects")
      .withIndex("by_things_id", (q) => q.eq("things.id", project.thingsId))
      .unique();
    const owned = {
      title: project.title,
      notes: project.notes,
      areaId,
      when: whenFrom(project.when, existing?.when),
      deadline: project.deadline,
      labelIds: labelsFor(project.tags),
      status: statusFrom(project.status, existing?.status, project.modifiedAt),
      trashedAt: undefined,
    };
    if (!existing) {
      const last = await ctx.db
        .query("projects")
        .withIndex("by_area_order", (q) => q.eq("areaId", areaId))
        .order("desc")
        .first();
      const { areaId: _area, deadline: _deadline, trashedAt: _trashed, ...required } = owned;
      await record.insert("projects", {
        ...required,
        ...(areaId ? { areaId } : {}),
        ...(project.deadline ? { deadline: project.deadline } : {}),
        order: keyAfter(last?.order),
        things: link,
      });
      counts.inserted += 1;
      continue;
    }
    if (await record.patch("projects", existing._id, owned)) counts.updated += 1;
    if (existing.things?.index !== link.index) await ctx.db.patch("projects", existing._id, { things: link });
  }
  for (const project of await ctx.db.query("projects").take(DEPARTURE_SCAN_LIMIT)) {
    if (!project.things || seen.has(project.things.id)) continue;
    if (project.status.kind !== "open" || project.trashedAt !== undefined) continue;
    const departure = trash.has(project.things.id)
      ? { trashedAt: now }
      : { status: { kind: logbook.get(project.things.id) ?? "completed", at: now } };
    await record.patch("projects", project._id, departure);
    counts.departed += 1;
  }
  return counts;
};

const departedFace = (face: ThingsFace, thingsId: string, trash: ReadonlySet<string>, logbook: ReadonlyMap<string, "completed" | "canceled">) => {
  const closed = logbook.get(thingsId);
  return closed && !trash.has(thingsId) ? { ...face, status: closed } : { ...face, trashed: true };
};

const syncTasks = async (
  ctx: MutationCtx,
  record: Recorder,
  snapshot: ThingsSnapshot,
  ids: LinkedIds,
  labelsFor: (tags: string[]) => Id<"labels">[],
  now: number,
) => {
  const counts = emptyCounts();
  const present = new Set<string>();
  const trash = new Set(snapshot.trash);
  const logbook = new Map(snapshot.logbook.map(({ thingsId, status }) => [thingsId, status]));
  for (const task of snapshot.tasks.filter(({ thingsId }) => !trash.has(thingsId))) {
    present.add(task.thingsId);
    const face = {
      title: task.title,
      notes: task.notes,
      when: task.when.kind === "scheduled" ? { kind: "scheduled", date: task.when.date } : { kind: task.when.kind },
      deadline: task.deadline ?? null,
      container: await ids.container(task),
      status: task.status,
      trashed: false,
    } satisfies ThingsFace;
    const existing = await ctx.db
      .query("tasks")
      .withIndex("by_things_id", (q) => q.eq("things.id", task.thingsId))
      .unique();
    const link = { id: task.thingsId, list: task.list, index: task.index, modifiedAt: task.modifiedAt, seen: face };
    if (!existing) {
      const parent = parentFrom(face.container, undefined);
      await record.insert("tasks", {
        title: task.title,
        notes: task.notes,
        when: task.when,
        ...(task.deadline ? { deadline: task.deadline } : {}),
        parent,
        labelIds: labelsFor(task.tags),
        status: statusFrom(task.status, undefined, task.modifiedAt),
        order: keyAfter(await lastTaskOrder(ctx, parent)),
        things: link,
      });
      counts.inserted += 1;
      continue;
    }
    const mine = faceOf(existing);
    const pending = differingKeys(mine, existing.things?.seen ?? face).length > 0;
    const thingsWins = reconcile(face, mine, existing.things?.seen, pending && (await hasLiveOperation(ctx, existing._id)));
    const fields = { ...taskFieldsFrom(face, thingsWins, existing, task.modifiedAt), labelIds: labelsFor(task.tags) };
    if (await record.patch("tasks", existing._id, fields)) counts.updated += 1;
    if (!sameValue(existing.things, link)) await ctx.db.patch("tasks", existing._id, { things: link });
  }
  const open = await ctx.db
    .query("tasks")
    .withIndex("by_trashed_status_when", (q) => q.eq("trashedAt", undefined).eq("status.kind", "open"))
    .take(DEPARTURE_SCAN_LIMIT);
  for (const task of open) {
    if (!task.things || present.has(task.things.id)) continue;
    const mine = faceOf(task);
    const face = departedFace(task.things.seen ?? mine, task.things.id, trash, logbook);
    const live = await hasLiveOperation(ctx, task._id);
    const fields = taskFieldsFrom(face, reconcile(face, mine, task.things.seen, live), task, now);
    if (await record.patch("tasks", task._id, fields)) counts.departed += 1;
    if (!sameValue(task.things.seen, face)) await ctx.db.patch("tasks", task._id, { things: { ...task.things, seen: face } });
  }
  return counts;
};

const datesOf = (snapshot: ThingsSnapshot) =>
  [...snapshot.projects, ...snapshot.tasks].flatMap(({ when, deadline }) => [
    ...(when.kind === "scheduled" ? [when.date] : []),
    ...(deadline ? [deadline] : []),
  ]);

const assertSensible = async (ctx: MutationCtx, snapshot: ThingsSnapshot) => {
  const badDate = datesOf(snapshot).find((date) => parseIsoDate(date).isErr());
  if (badDate !== undefined) throw new ConvexError(`This Things snapshot has an invalid date: ${badDate}.`);
  const previous = await ctx.db.query("thingsSync").first();
  const wasMirroring = previous !== null && previous.counts.areas + previous.counts.tasks > 0;
  if (wasMirroring && snapshot.areas.length + snapshot.tasks.length === 0) {
    throw new ConvexError("This Things snapshot is empty, so nothing was changed. Check that Things is open.");
  }
};

const applySnapshot = async (ctx: MutationCtx, snapshot: ThingsSnapshot) => {
  await assertSensible(ctx, snapshot);
  const now = Date.now();
  const record = startRecording(ctx, { kind: "things" }, "things.snapshot");
  const ids = linkedIds(ctx);
  const labelsFor = await syncLabels(ctx, record, [
    ...snapshot.projects.flatMap((project) => project.tags),
    ...snapshot.tasks.flatMap((task) => task.tags),
  ]);
  const areas = await syncAreas(ctx, record, snapshot, now);
  const projects = await syncProjects(ctx, record, snapshot, ids, labelsFor, now);
  const tasks = await syncTasks(ctx, record, snapshot, ids, labelsFor, now);
  await record.finish();
  const state = {
    syncedAt: now,
    counts: { areas: snapshot.areas.length, projects: snapshot.projects.length, tasks: snapshot.tasks.length },
  };
  const previous = await ctx.db.query("thingsSync").first();
  if (previous) await ctx.db.replace("thingsSync", previous._id, state);
  else await ctx.db.insert("thingsSync", state);
  return { areas, projects, tasks, syncedAt: now, waiting: await waitingCount(ctx) };
};

export const sync = workerMutation({
  args: { raw: vRawThings },
  handler: async (ctx, { raw }, worker) => {
    requireCapability(worker, "things");
    const snapshot = toSnapshot(raw);
    if (snapshot.isErr()) throw new ConvexError(`This Things snapshot could not be read: ${JSON.stringify(snapshot.error)}.`);
    return applySnapshot(ctx, snapshot.value);
  },
});

export const claimOperation = workerMutation({
  args: {},
  handler: (ctx, _args, worker) => claim(ctx, requireCapability(worker, "things")),
});

export const advanceOperation = workerMutation({
  args: { jobId: v.id("jobs"), attempt: v.number(), step: vStep, output: vStepOutput },
  handler: (ctx, args, worker) => advance(ctx, requireCapability(worker, "things"), args),
});

export const status = ownerQuery({
  args: {},
  handler: (ctx) => ctx.db.query("thingsSync").first(),
});
