"use client";

import { invoke, isTauri } from "@tauri-apps/api/core";
import { useMutation } from "convex/react";
import type { OptimisticLocalStore } from "convex/browser";
import type { FunctionReference } from "convex/server";
import { api } from "@lifeos/backend/api";
import type { Id } from "@lifeos/backend/dataModel";
import type { SerialisedResult } from "@lifeos/backend/result";
import type { PlannerTask } from "@lifeos/backend/types";
import { showUndo } from "@/components/lifeos/undo";
import { toast } from "@/components/ui/toast-stack";
import { haptic } from "@/lib/haptics";

type TaskPatch = Partial<Pick<PlannerTask, "title" | "when" | "status" | "thingsState">>;
type Change = SerialisedResult<{ activityId: Id<"activity"> | null }, { kind: string }>;

const VIEWS = [
  api.planner.today.get,
  api.planner.lists.inbox,
  api.planner.lists.anytime,
  api.planner.lists.someday,
  api.planner.lists.upcoming,
  api.planner.lists.logbook,
  api.planner.lists.area,
  api.planner.lists.project,
  api.planner.tasks.card,
] as const;

const WAITING = { kind: "waiting" } as const;

const patchTask = <T>(value: T, taskId: Id<"tasks">, patch: TaskPatch) => {
  const copy = structuredClone(value);
  const visit = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node !== null && typeof node === "object") {
      if ("_id" in node && node._id === taskId) Object.assign(node, patch);
      Object.values(node).forEach(visit);
    }
  };
  visit(copy);
  return copy;
};

const patchView = <Q extends FunctionReference<"query">>(store: OptimisticLocalStore, view: Q, taskId: Id<"tasks">, patch: TaskPatch) => {
  for (const { args, value } of store.getAllQueries(view)) {
    if (value !== undefined) store.setQuery(view, args, patchTask(value, taskId, patch));
  }
};

const optimistic = (patch: (args: { taskId: Id<"tasks"> } & Record<string, unknown>) => TaskPatch) =>
  (store: OptimisticLocalStore, args: { taskId: Id<"tasks"> } & Record<string, unknown>) => {
    for (const view of VIEWS) patchView(store, view, args.taskId, { ...patch(args), thingsState: WAITING });
  };

const completeLocally = optimistic(() => ({ status: { kind: "completed", at: Date.now() } }));
const reopenLocally = optimistic(() => ({ status: { kind: "open" } }));
const renameLocally = optimistic(({ title }) => ({ title: String(title) }));
const rescheduleLocally = optimistic(({ when }) => ({ when: when as PlannerTask["when"] }));

const nudgeThings = () => {
  if (isTauri()) invoke("sync_things_now").catch(() => undefined);
};

const refusedMessage = (kind: string) =>
  kind === "changed_since" ? "It changed again since, so it stays as it is." : "LifeOS could not make that change.";

export const useTaskChanges = () => {
  const undo = useMutation(api.platform.undo.undo);
  const complete = useMutation(api.planner.tasks.complete).withOptimisticUpdate(completeLocally);
  const uncomplete = useMutation(api.planner.tasks.uncomplete).withOptimisticUpdate(reopenLocally);
  const rename = useMutation(api.planner.tasks.rename).withOptimisticUpdate(renameLocally);
  const setWhen = useMutation(api.planner.tasks.setWhen).withOptimisticUpdate(rescheduleLocally);

  const undoChange = async (activityId: Id<"activity">) => {
    const result = await undo({ activityId });
    if (result.ok) {
      nudgeThings();
      return;
    }
    haptic("error");
    toast.error("Could not undo", { description: refusedMessage(result.error.kind) });
  };

  const run = async (title: string, call: () => Promise<Change>) => {
    try {
      const result = await call();
      if (!result.ok) {
        haptic("error");
        toast.error(title, { description: refusedMessage(result.error.kind) });
        return;
      }
      nudgeThings();
      const { activityId } = result.value;
      if (activityId) showUndo(title, () => void undoChange(activityId));
    } catch {
      haptic("error");
      toast.error("That change did not save", {
        description: "Check your connection, then try again.",
        action: { label: "Try again", onClick: () => void run(title, call) },
      });
    }
  };

  return {
    complete: (taskId: Id<"tasks">) => {
      haptic("complete");
      void run("Completed", () => complete({ taskId }));
    },
    uncomplete: (taskId: Id<"tasks">) => {
      haptic("toggle");
      void run("Reopened", () => uncomplete({ taskId }));
    },
    rename: (taskId: Id<"tasks">, title: string) => void run("Renamed", () => rename({ taskId, title })),
    setWhen: (taskId: Id<"tasks">, when: PlannerTask["when"]) => void run("Rescheduled", () => setWhen({ taskId, when })),
  };
};
