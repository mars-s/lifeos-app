function run(argv) {
  const step = JSON.parse(argv[0]);
  const app = Application("com.culturedcode.ThingsMac");
  if (!app.running()) throw new Error("Things is not running");
  const shell = Application.currentApplication();
  shell.includeStandardAdditions = true;

  const LISTS = {
    today: "TMTodayListSource",
    inbox: "TMInboxListSource",
    upcoming: "TMCalendarListSource",
    someday: "TMSomedayListSource",
    anytime: "TMNextListSource",
    trash: "TMTrashListSource",
    logbook: "TMLogbookListSource",
  };
  const MOVABLE = ["today", "inbox", "someday", "anytime"];

  const pad = (n) => String(n).padStart(2, "0");
  const civil = (d) => (d ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : null);
  const thingsId = (id) => {
    if (typeof id !== "string" || !/^[A-Za-z0-9-]+$/.test(id)) throw new Error(`Not a Things id: ${id}`);
    return id;
  };
  const localDate = (iso) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw new Error(`Not a date: ${iso}`);
    const date = new Date(`${iso}T12:00:00`);
    if (civil(date) !== iso) throw new Error(`Not a date: ${iso}`);
    return date;
  };
  const idOf = (ref) => (ref ? ref.id() : null);

  const find = (id) => {
    const toDo = app.toDos.byId(thingsId(id));
    try {
      return toDo.id() === id ? toDo : null;
    } catch {
      return null;
    }
  };

  const read = (id) => {
    const toDo = find(id);
    if (!toDo) return { kind: "item", today: civil(new Date()), item: null };
    return {
      kind: "item",
      today: civil(new Date()),
      item: {
        id,
        title: toDo.name(),
        notes: toDo.notes(),
        status: toDo.status(),
        start: civil(toDo.activationDate()),
        deadline: civil(toDo.dueDate()),
        tags: toDo.tagNames(),
        area: idOf(toDo.area()),
        project: idOf(toDo.project()),
        modified: toDo.modificationDate().getTime(),
        lists: Object.keys(LISTS).filter((name) => app.lists.byId(LISTS[name]).toDos.id().includes(id)),
      },
    };
  };

  const moveToList = (id, name) => {
    if (!MOVABLE.includes(name)) throw new Error(`Cannot move to ${name}`);
    shell.runScript(
      `tell application id "com.culturedcode.ThingsMac" to move to do id "${thingsId(id)}" to list id "${LISTS[name]}"`,
      { in: "AppleScript" },
    );
  };

  const write = (id, change) => {
    const toDo = find(id);
    if (!toDo) throw new Error("The to-do is no longer in Things");
    switch (change.kind) {
      case "title":
        toDo.name = String(change.value);
        return;
      case "notes":
        toDo.notes = String(change.value);
        return;
      case "status":
        if (!["open", "completed", "canceled"].includes(change.value)) throw new Error(`Unknown status ${change.value}`);
        toDo.status = change.value;
        return;
      case "deadline":
        if (change.value !== null) toDo.dueDate = localDate(change.value);
        else if (toDo.dueDate() !== null) app.delete(toDo.dueDate);
        return;
      case "list":
        moveToList(id, change.value);
        return;
      case "schedule":
        app.schedule(toDo, { for: localDate(change.value) });
        return;
      case "area":
        toDo.area = app.areas.byId(thingsId(change.value));
        return;
      case "project":
        toDo.project = app.projects.byId(thingsId(change.value));
        return;
      case "trash":
        app.delete(toDo);
        return;
      default:
        throw new Error(`Unknown change ${change.kind}`);
    }
  };

  switch (step.action) {
    case "create": {
      const made = app.make({ new: "toDo", withProperties: { name: String(step.title) } });
      return JSON.stringify({ kind: "created", thingsId: made.id() });
    }
    case "read":
      return JSON.stringify(read(step.thingsId));
    case "write":
      for (const change of step.changes) write(step.thingsId, change);
      return JSON.stringify(read(step.thingsId));
    default:
      throw new Error(`Unknown action ${step.action}`);
  }
}
