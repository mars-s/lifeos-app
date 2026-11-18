# Things Bridge

The Things Bridge keeps LifeOS and Things 3 in step. Things owns titles, notes, When, Deadline, Area, Project, tags and status (`CONTEXT.md`, Authority). This page says how changes travel each way, what Things scripting can and cannot do, and how to run the sync by hand.

## Who does what

| Part | Where | Job |
| --- | --- | --- |
| Reader | `apps/things-sync/jxa/read-things.js` | Reads every open to-do, Project, Area, the Trash and the Logbook in one pass, as columns |
| Apply script | `apps/things-sync/jxa/apply-operation.js` | Runs one step it is given: `create`, `read` or `write`. It decides nothing. |
| Server | `packages/backend/convex/planner/things.ts` and the `things*.ts` files beside it | Maps what Things said, merges it, and decides every step of every Operation |
| Worker loop | The Mac app (`apps/desktop/src-tauri`), or `pnpm sync:things` by hand | Shuttles JSON between Convex and `osascript`. It never interprets an Operation. |

The Worker authenticates with the token in the macOS Keychain item `lifeos-app-things-sync` (account: your macOS user). Convex keeps only its SHA-256 hash.

## Things to LifeOS: snapshots

The Worker runs the reader and sends its raw output to `planner/things:sync`. The server maps it (`thingsRead.ts`) and merges each Task field three ways (`thingsFace.ts`):

- **LifeOS** is the Task as it is now.
- **Things** is what this snapshot says.
- **Seen** (`things.seen` on the Task) is what Things said last time.

If Things changed a field since Seen, Things wins. If only LifeOS changed it and an Operation is still pushing it, LifeOS keeps it. Otherwise Things wins. `docs/data-model.md` lists the departure rules (Trash, Logbook, deleted).

## LifeOS to Things: Operations

Every LifeOS edit to a Things-owned field queues a Things Operation: a Job that names the Task and nothing else. The Worker runs it as a conversation with the server:

1. `planner/things:claimOperation` returns the first step.
2. The Worker runs the step with the apply script and sends Things' answer to `planner/things:advanceOperation`, which returns the next step or `null`.

```
create (only for a Task with no Things id)  ->  { created, thingsId }   the server saves the id at once
read                                        ->  { item }                the server plans the writes
write [changes]                             ->  { item }                read back; the server records the receipt
```

The plan compares three values per field: what LifeOS wants now, what Seen says, and what Things has now.

| Things now | Result |
| --- | --- |
| Equals what LifeOS wants | Already applied. Nothing is written. |
| Differs from Seen | Things changed it first. Not written. LifeOS takes Things' value and records a refusal (`things_changed`). |
| Equals Seen | Written, then read back. A mismatch on read-back is `failed`. |

After the receipt, LifeOS takes Things' value for every field it did not change during the Operation, and Seen becomes Things' read-back. The receipt sits on the Job (`status.done.receipt`), for example `{ outcome: "applied", thingsId, fields: { status: "applied" } }`.

Safety rules:

- **Current values only.** An Operation carries no values, so a retry or an older Operation never writes a stale one (#18).
- **A create runs once.** The create step makes the to-do with its title only and returns its id, which the server saves before anything else. The Job is marked `creatingSince` when the step is handed out. If that step never reports back, the Job fails with `interrupted_create` and the Task shows "Check Things for a copy". It is never created again. Only "Things is not running", which happens before anything is made, is retried.
- **Unsupported is said, not faked.** A move to an Area or Project that Things does not know is refused as `unsupported` and rolled back.
- **Retries.** A step that fails (for example `osascript` crashed) retries with backoff, 5 attempts in all. After the last, LifeOS goes back to Seen and the Task shows the refusal.
- **Undo** writes the inverse change, which queues its own Operation. Undoing a create that reached Things moves the Things to-do to Trash.

## What Things scripting can do

Checked against Things 3 on 18 November 2026 with a test to-do.

| Change | How the apply script does it | Notes |
| --- | --- | --- |
| Create | `make new to do` with a name | Lands in the Inbox |
| Title, notes | Set `name`, `notes` | |
| Complete, cancel, reopen | Set `status` | Completed to-dos move to the Logbook |
| Schedule a date | `schedule` command | Today's date lands in Today |
| Inbox, Anytime, Someday | AppleScript `move to do id … to list id …` | JXA's `move` fails with "Can't convert types", so the script runs this one line of AppleScript |
| Set a Deadline | Set `dueDate` | |
| Clear a Deadline | `delete` the `dueDate` property | Setting it to `null` fails, and setting it to `undefined` writes 1 January 1904 |
| Area, Project | Set `area` or `project` | |
| Leave an Area or Project | Move to the Inbox, then re-apply When | Setting `area` to `null` fails. The Inbox move clears both. |
| Trash | `delete` the to-do | Moves it to Things' Trash |
| Restore from Trash | Move to the Inbox, then re-apply When and Area or Project | |

Not supported yet, and refused rather than faked:

- Tags (`labelIds`). Things wins on every snapshot.
- This Evening. Things scripting cannot read or set it, so LifeOS keeps it while the date stays the same.
- Headings. Things scripting does not expose them.
- Areas and Projects as records (rename, create, complete). Their Operations finish as `unsupported`.

## Running it by hand

```sh
pnpm sync:things          # apply queued Operations, then take one snapshot
pnpm sync:things:watch    # the same every 60 seconds
```

This runs from your terminal, so macOS asks whether the terminal may control Things.
