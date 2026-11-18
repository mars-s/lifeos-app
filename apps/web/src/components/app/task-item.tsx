"use client";

import { Archive, ArrowSquareOut, CalendarDots, ListChecks, Moon, Note, Stack, Star, Tray, X, type Icon } from "@phosphor-icons/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Fragment, useEffect, useRef, useState } from "react";
import type { PlannerTask } from "@lifeos/backend/types";
import { AreaDot } from "@/components/lifeos/area";
import { ThingsStatus } from "@/components/lifeos/states";
import { DeadlineMarker, EstimateChip } from "@/components/lifeos/task-row";
import { toast } from "@/components/ui/toast-stack";
import { haptic } from "@/lib/haptics";
import { instant, springLayout } from "@/lib/motion-tokens";
import { cn } from "@/lib/utils";
import { clockTime, deadlineMark, isToday, localDate, shortDay, whenLabel } from "./dates";
import { useShell } from "./shell-context";
import { useTaskChanges } from "./task-changes";

const URL_PATTERN = /(https?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]])/g;

export const Linkified = ({ text }: { text: string }) => (
  <>
    {text.split(URL_PATTERN).map((part, index) =>
      index % 2 === 1 ? (
        <a
          key={index}
          href={part}
          target="_blank"
          rel="noreferrer"
          className="rounded-sm text-brand underline-offset-2 hover:underline"
          onClick={(event) => event.stopPropagation()}
        >
          {part}
        </a>
      ) : (
        <Fragment key={index}>{part}</Fragment>
      ),
    )}
  </>
);

const WHEN_ICON = {
  inbox: Tray,
  anytime: Stack,
  someday: Archive,
} as const satisfies Record<Exclude<PlannerTask["when"]["kind"], "scheduled">, Icon>;

const WhenGlyph = ({ task, today }: { task: PlannerTask; today: string }) => {
  const className = cn("size-4", isToday(task.when, today) ? "text-brand" : "text-muted-foreground");
  if (task.when.kind !== "scheduled") {
    const Glyph = WHEN_ICON[task.when.kind];
    return <Glyph weight="fill" className={className} aria-hidden="true" />;
  }
  if (!isToday(task.when, today)) return <CalendarDots weight="fill" className={className} aria-hidden="true" />;
  return task.when.evening ? (
    <Moon weight="fill" className={className} aria-hidden="true" />
  ) : (
    <Star weight="fill" className={className} aria-hidden="true" />
  );
};

type ThingsState = PlannerTask["thingsState"];
type Refusal = Extract<ThingsState, { kind: "refused" }>;

const FIELD_NAMES = {
  title: "title",
  notes: "notes",
  when: "When",
  deadline: "Deadline",
  container: "Area or Project",
  status: "status",
  trashed: "Trash",
} as const satisfies Record<Refusal["fields"][number], string>;

const fieldList = (fields: Refusal["fields"]) => fields.map((field) => FIELD_NAMES[field]).join(" and ");

const refusalText = (refusal: Refusal) => {
  switch (refusal.reason) {
    case "things_changed":
      return { title: "Things kept its version", detail: `The ${fieldList(refusal.fields)} changed in Things first, so LifeOS now shows what Things has.` };
    case "unsupported":
      return { title: "Things cannot do that yet", detail: `LifeOS put the ${fieldList(refusal.fields)} back the way Things has it.` };
    case "failed":
      return { title: "Things did not take that change", detail: "LifeOS tried a few times, then put it back the way Things has it." };
    case "missing":
      return { title: "Things no longer has this to-do", detail: "It may have been deleted in Things." };
    case "interrupted":
      return { title: "Check Things for a copy", detail: "LifeOS stopped while creating this to-do and will not try again, so look in Things first." };
  }
};

const CONFIRMED_MS = 2400;

const useThingsNotice = (task: PlannerTask) => {
  const { thingsState } = task;
  const [previous, setPrevious] = useState(thingsState.kind);
  const [confirmed, setConfirmed] = useState(false);
  if (previous !== thingsState.kind) {
    setPrevious(thingsState.kind);
    setConfirmed(previous === "waiting" && thingsState.kind === "synced");
  }
  useEffect(() => {
    if (!confirmed) return;
    const timer = setTimeout(() => setConfirmed(false), CONFIRMED_MS);
    return () => clearTimeout(timer);
  }, [confirmed]);
  const refusal = thingsState.kind === "refused" ? thingsState : null;
  const announced = useRef(refusal?.at);
  useEffect(() => {
    if (!refusal || refusal.at === announced.current) return;
    announced.current = refusal.at;
    const { title, detail } = refusalText(refusal);
    haptic("error");
    toast.error(title, { id: `things-${task._id}`, description: detail });
  }, [refusal, task._id]);
  return confirmed;
};

const WaitingDots = () => (
  <span role="img" aria-label="Waiting for Things" className="flex shrink-0 gap-[3px]">
    {[0, 1, 2].map((index) => (
      <span key={index} className="size-1 animate-pending rounded-full bg-brand" style={{ animationDelay: `${index * 160}ms` }} />
    ))}
  </span>
);

const STATUS_BOX = "relative mt-[3px] grid size-[18px] shrink-0 place-items-center rounded-[6px]";

const StatusMark = ({ task }: { task: PlannerTask }) => (
  <>
      <span
        className={cn(
          "absolute inset-0 rounded-[inherit] border-[1.5px] transition-colors duration-(--dur-fast)",
          task.when.kind === "someday" && "border-dashed",
          task.status.kind === "completed" ? "border-transparent bg-brand" : "border-foreground/30",
          task.status.kind === "canceled" && "border-foreground/20 bg-foreground/[0.06]",
          task.status.kind === "open" && "group-hover/status:border-foreground/55",
        )}
      />
      {task.status.kind === "completed" && (
        <svg viewBox="0 0 18 18" aria-hidden="true" className="relative size-full text-brand-foreground">
          <path d="M5 9.5l2.7 2.7L13 6.7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
      {task.status.kind === "canceled" && <X weight="bold" className="relative size-2.5 text-muted-foreground" aria-hidden="true" />}
  </>
);

const StatusBox = ({ task }: { task: PlannerTask }) => {
  const { complete, uncomplete } = useTaskChanges();
  const open = task.status.kind === "open";
  return (
    <button
      type="button"
      aria-label={open ? `Complete ${task.title}` : `Reopen ${task.title}`}
      onClick={() => (open ? complete(task._id) : uncomplete(task._id))}
      className={cn(
        STATUS_BOX,
        "group/status outline-offset-4 transition-transform duration-(--dur-press) ease-out before:absolute before:-inset-2.5 active:scale-[0.9]",
      )}
    >
      <StatusMark task={task} />
    </button>
  );
};

const ChecklistCount = ({ items }: { items: PlannerTask["checklist"] }) => (
  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-micro text-faint-foreground">
    <ListChecks className="size-3.5" aria-hidden="true" />
    <span className="sr-only">Checklist </span>
    {items.filter((item) => item.done).length}/{items.length}
  </span>
);

const ThingsNote = ({ task, confirmed }: { task: PlannerTask; confirmed: boolean }) => {
  if (task.thingsState.kind === "waiting" || confirmed) return <ThingsStatus state={confirmed ? "confirmed" : "waiting"} />;
  if (task.thingsState.kind === "refused") {
    const { title, detail } = refusalText(task.thingsState);
    return (
      <span>
        <span className="text-negative">{title}.</span> {detail}
      </span>
    );
  }
  return task.status.kind === "open" ? "Kept in step with Things. Changes go both ways within a minute." : null;
};

const CardBody = ({ task, today, confirmed }: { task: PlannerTask; today: string; confirmed: boolean }) => (
    <div className="space-y-3 pt-1 pr-3 pb-3 pl-[2.625rem]">
      {(task.title.match(URL_PATTERN) ?? []).map((url) => (
        <p key={url} className="text-small break-all">
          <Linkified text={url} />
        </p>
      ))}
      {task.notes && (
        <p className="text-small break-words whitespace-pre-wrap text-muted-foreground">
          <Linkified text={task.notes} />
        </p>
      )}
      {task.checklist.length > 0 && (
        <ul aria-label="Checklist" className="-ml-2 rounded-xl bg-foreground/[0.035] p-1">
          {task.checklist.map((item) => (
            <li key={item._id} className="flex min-h-8 items-center gap-2.5 px-2 py-1 text-small">
              <span
                aria-hidden="true"
                className={cn(
                  "grid size-4 shrink-0 place-items-center rounded-full border-[1.5px]",
                  item.done ? "border-transparent bg-brand text-brand-foreground" : "border-foreground/30",
                )}
              >
                {item.done && (
                  <svg viewBox="0 0 18 18" className="size-full">
                    <path d="M5 9.5l2.7 2.7L13 6.7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </span>
              <span className={cn("min-w-0 break-words", item.done && "text-faint-foreground line-through")}>
                {item.title}
                <span className="sr-only">{item.done ? ", done" : ", to do"}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="-ml-0.5 flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span className="inline-flex h-7 items-center gap-1.5 text-small font-medium">
          <WhenGlyph task={task} today={today} />
          <span className="sr-only">When </span>
          {task.status.kind === "open" ? whenLabel(task.when, today) : `${task.status.kind === "completed" ? "Completed" : "Canceled"} ${shortDay(localDate(task.status.at))}`}
        </span>
        {task.area && (
          <span className="inline-flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-full bg-foreground/[0.06] px-2 text-small text-foreground/80">
            <AreaDot colour={task.area.colour} className="size-1.5" />
            <span className="truncate">{task.project?.title ?? task.area.title}</span>
          </span>
        )}
        {task.labels.map((label) => (
          <span key={label._id} className="inline-flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-full bg-foreground/[0.06] px-2 text-small text-foreground/80">
            <AreaDot colour={label.colour} className="size-1.5" />
            <span className="truncate">{label.name}</span>
          </span>
        ))}
        <span className="ml-auto flex items-center gap-3">
          {task.deadline && <DeadlineMarker deadline={deadlineMark(task.deadline, today)} className="[&>span:last-child]:inline" />}
          {task.estimateMinutes !== undefined && <EstimateChip minutes={task.estimateMinutes} />}
        </span>
      </div>
      {(task.things || task.thingsState.kind !== "synced") && (
        <p className="flex min-h-6 items-center justify-between gap-3 text-micro text-faint-foreground">
          <ThingsNote task={task} confirmed={confirmed} />
          {task.things && (
            <a
              href={`things:///show?id=${task.things.id}`}
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-2 text-small text-muted-foreground transition-[background-color,color,scale] duration-(--dur-press) ease-out hover:bg-foreground/[0.06] hover:text-foreground active:scale-[0.96]"
            >
              Open in Things
              <ArrowSquareOut className="size-3.5" aria-hidden="true" />
            </a>
          )}
        </p>
      )}
    </div>
);

export type TaskItemShow = { context?: boolean; star?: boolean; when?: boolean; closedAt?: boolean };

export const TaskItem = ({ task, itemKey = task._id, show = {} }: { task: PlannerTask; itemKey?: string; show?: TaskItemShow }) => {
  const { today, openCard, setOpenCard } = useShell();
  const reduce = useReducedMotion();
  const container = useRef<HTMLLIElement>(null);
  const open = openCard?.key === itemKey;
  const transition = reduce || openCard?.instant ? instant : springLayout;
  const closed = task.status.kind !== "open";
  const confirmed = useThingsNotice(task);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && container.current?.contains(event.target)) return;
      if (event.target instanceof Element && event.target.closest("[data-arrow-item]")) return;
      setOpenCard(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open, setOpenCard]);

  return (
    <li ref={container}>
      <motion.div
        initial={false}
        animate={{ marginTop: open ? 8 : 0, marginBottom: open ? 8 : 0 }}
        transition={transition}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !open) return;
          event.stopPropagation();
          setOpenCard(null);
        }}
        className={cn(
          "group/row @container rounded-xl transition-[background-color,box-shadow] duration-(--dur-fast) ease-out",
          open
            ? "bg-popover shadow-lift has-[[data-arrow-item]:focus-visible]:ring-2 has-[[data-arrow-item]:focus-visible]:ring-ring"
            : "hover:bg-foreground/[0.04] has-[[data-arrow-item]:focus-visible]:bg-brand/[0.09] has-[[data-arrow-item]:focus-visible]:ring-2 has-[[data-arrow-item]:focus-visible]:ring-ring",
        )}
      >
        <div className="flex items-start gap-3 px-3 py-2">
          <StatusBox task={task} />
          <button
            type="button"
            data-arrow-item
            aria-expanded={open}
            onClick={(event) => setOpenCard(open ? null : { key: itemKey, instant: event.detail === 0 })}
            className="min-w-0 flex-1 rounded-md text-left outline-none"
          >
            <span className="flex items-center gap-1.5">
              {show.star && isToday(task.when, today) && (
                <>
                  <Star weight="fill" className="size-3.5 shrink-0 text-brand" aria-hidden="true" />
                  <span className="sr-only">In Today: </span>
                </>
              )}
              <span
                className={cn(
                  "min-w-0",
                  open ? "font-medium break-words" : "truncate",
                  !open && (task.when.kind === "someday" || closed) && "text-muted-foreground",
                  task.status.kind === "canceled" && "line-through",
                )}
              >
                {task.title}
              </span>
              {!open && task.notes && (
                <>
                  <Note className="size-3.5 shrink-0 text-faint-foreground" aria-hidden="true" />
                  <span className="sr-only">, has notes</span>
                </>
              )}
              {!open && task.checklist.length > 0 && <ChecklistCount items={task.checklist} />}
            </span>
            {!open && ((show.context && task.context) || (task.deadline && !closed)) && (
              <span
                className={cn(
                  "flex items-center gap-1.5 text-small text-muted-foreground",
                  !(show.context && task.context) && "@md:hidden",
                )}
              >
                {show.context && task.context && (
                  <>
                    {task.area && <AreaDot colour={task.area.colour} />}
                    <span className="truncate">{task.context}</span>
                    {task.project && task.area && <span className="hidden shrink-0 text-faint-foreground @md:inline">{task.area.title}</span>}
                  </>
                )}
                {task.deadline && !closed && <DeadlineMarker deadline={deadlineMark(task.deadline, today)} className="ml-auto @md:hidden" />}
              </span>
            )}
          </button>
          {!open && (
            <span className="flex shrink-0 items-center gap-3 pt-px">
              {task.thingsState.kind === "waiting" && <span className="flex h-5 items-center"><WaitingDots /></span>}
              {show.when && task.when.kind === "scheduled" && !isToday(task.when, today) && (
                <span className="hidden text-small text-muted-foreground @sm:inline">{whenLabel(task.when, today)}</span>
              )}
              {task.deadline && !closed && <DeadlineMarker deadline={deadlineMark(task.deadline, today)} className="hidden @md:inline-flex" />}
              {task.estimateMinutes !== undefined && (
                <EstimateChip minutes={task.estimateMinutes} className={cn(closed && "hidden opacity-60 @md:inline-flex")} />
              )}
              {show.closedAt && task.status.kind !== "open" && (
                <time dateTime={new Date(task.status.at).toISOString()} className="w-[4.5rem] text-right font-mono text-small text-faint-foreground">
                  {clockTime(task.status.at)}
                </time>
              )}
            </span>
          )}
        </div>
        <AnimatePresence initial={false}>
          {open && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: "auto", opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={transition}
              className="overflow-hidden"
            >
              <CardBody task={task} today={today} confirmed={confirmed} />
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </li>
  );
};

export const TaskItems = ({ tasks, show, className }: { tasks: PlannerTask[]; show?: TaskItemShow; className?: string }) => (
  <ul className={cn("-mx-3", className)}>
    {tasks.map((task) => (
      <TaskItem key={task._id} task={task} show={show} />
    ))}
  </ul>
);
