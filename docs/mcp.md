# MCP connector

LifeOS runs its remote MCP server inside the Convex deployment, with the [`@convex-dev/mcp`](https://www.convex.dev/components/mcp) component. There is no separate server and no separate auth provider. Claude Code, claude.ai, ChatGPT and Grok all talk to the same URL:

```
https://curious-pigeon-412.ap-southeast-2.convex.site/mcp
```

## Tools

Each tool reads or writes through the same code as the app. Reads call the app's own owner queries (`readAsOwner` in `platform/effect.ts`). Writes call the app's own change mutations (`changeAs` in `platform/effect.ts`), so every write records Activity and can be undone. Nothing is ever written to Things 3.

Ids come from the read tools. Dates are `YYYY-MM-DD`. Times are in Avi's time zone (the zone of his latest Work Block, else `Australia/Melbourne`) unless a tool is given `timeZone`. Results are small, declared objects (`returns`), so nothing undeclared reaches the agent.

### Read (`lifeos:read`)

| Tool | What it does |
| --- | --- |
| `list_tasks` | One view: `today`, `inbox`, `upcoming` (next `days`, default 14), `anytime`, `someday` or `logbook`. At most `limit` (default 50, max 200), and says how many it left out. The logbook pages with `cursor` |
| `search` | Tasks by words in the title (open only unless `includeClosed`), and Projects and Areas by name |
| `get_task` | One Task in full: notes, Checklist Items with ids, Work Blocks, Actual Time and its repeat |
| `list_areas` | Every open Area with its open Projects, Projects without an Area, and the Label names |
| `get_day_plan` | The Planner for a date: Day Plan Tasks in order, the Goal and the day meter (planned, guessed, working, busy and free minutes), Work Blocks, External Commitments and the Sleep Window either side |
| `list_repeats_and_templates` | Recurrence Rules due in the next `days` with a readable schedule, and every Template |
| `list_smart_blocks` | Smart Blocks on a date and the `days` after it (max 14): window, repeat, filters, and how many Work Blocks fill each |
| `preview_smart_block_fill` | Which Tasks would fill one Smart Block occurrence, with times, size source and a reason each, what stays, what is freed and what was skipped. Writes nothing. `exclude` and `prefer` take Task ids |
| `recent_activity` | Recent changes, newest first, with the actor, the Agent Run, what they touched and whether they were undone. Filter by `runId`, page with `cursor` |
| `read_oura` | One page of an Oura collection (`sleep`, `daily_readiness`, `daily_activity`, `heartrate`, and the rest of the v2 user collection). `personal_info` takes no dates. Heart rate is one day. Other collections take `startDate` and `endDate`, at most 30 days apart. `nextToken` continues a page. Sensitive: do not publish it |
| `read_oura_status` | Whether Oura is connected, the granted scopes, and the last sleep sync. Not a health record and not a webhook check |
| `list_artifacts` | Metadata for the latest 100 document snapshots. No bodies and no public links |
| `read_artifact` | One private document, including its body. Does not publish a link |
| `list_artifact_shares` | The latest 100 links for one document, with active, expired and revoked status |
| `anytype_operations` | The Anytype API operations LifeOS forwards: name, method, path, summary and params. With `operation`, that one in full, with param descriptions and its JSON body schema. See Anytype below |
| `anytype_read` | Runs one Anytype `GET` operation with `{ operation, params }` and returns Anytype's status and JSON body |

### Write (`lifeos:write`)

| Tool | What it does | App change it runs |
| --- | --- | --- |
| `create_task` | A Task with notes, When, Deadline, Estimate, Labels (by name), Area or Project, and Checklist Items | `tasks.create`, `checklist.add` |
| `update_task` | Any of title, notes, When, Deadline, Estimate, Labels and parent. `null` clears the Deadline or Estimate | `tasks.rename`, `setNotes`, `setWhen`, `setDeadline`, `setEstimate`, `setLabels`, `move` |
| `set_task_status` | `completed`, `open` (reopen or restore) or `trashed` | `tasks.complete`, `uncomplete`, `restore`, `trash` |
| `update_checklist` | Add items, tick and untick items of that Task | `checklist.add`, `checklist.tick` |
| `save_area` | Create an Area, or rename one | `areas.create`, `areas.rename` |
| `save_project` | Create a Project (in an Area or not), or rename and move one | `projects.create`, `rename`, `move` |
| `convert_task_to_project` | Turn a Task into a Project: its Checklist Items become Tasks in it, its Work Blocks, Focus Sessions and links move to the first open new Task, and the Task goes to Trash | `convert.toProject` |
| `set_day_goal` | Set a date's Goal in minutes, or `null` to reset it | `plan.setGoal` |
| `save_work_block` | Add a Work Block for a Task, or move and resize one | `workBlocks.create`, `move`, `resize` |
| `remove_work_block` | Remove one Work Block | `workBlocks.remove` |
| `start_focus` | Start a Focus Session, a Pomodoro when `minutes` is given | `focus.start` |
| `stop_focus` | Stop the running Focus Session | `focus.stop` |
| `set_repeat` | Make a Task repeat, or stop it with `schedule: null` | `recurrence.setRepeat`, `stopRepeat` |
| `create_task_from_template` | A Task from a Template, with its own Checklist Items | `templates.createTask` |
| `create_smart_block` | A Smart Block on a date, `start` and `end` as HH:mm, optional Area, Project and Label filters and a repeat. It starts empty | `smartBlocks.create` |
| `accept_smart_block_fill` | Works out the same fill as the preview and places its Work Blocks inside the block in one change | `smartBlocks.fill` |
| `undo` | Undo one of this connection's changes, one of its runs, or its current run | `platform/undo` |
| `create_artifact` | Save a private immutable document. `requestId` is reused after a timeout. Same content returns the same document. Different content with the same id is refused | `documents.create` |
| `share_artifact` | Publish one document. The link does not expire unless `expiresAt` is set. Anyone with the URL can read it. `label` is a private note, not an identity check | `documents.share` |
| `revoke_artifact_share` | Disable one link. The document and any other links stay | `documents.revoke` |
| `anytype_write` | Runs one Anytype `POST`, `PATCH` or `DELETE` operation with `{ operation, params, body }`. Not undoable from LifeOS | None: Anytype makes the change |

`When` is written the way the tools read it back: `inbox`, `anytime`, `someday`, `today`, `tomorrow` or a date, with ` evening` for This Evening.

The Smart Block tools refuse while the Smart Blocks Feature is off.

A bad id, date, When or Label name comes back as a tool error that says what to do next, and nothing is written: each write tool runs in one transaction.

### Where the code lives

| File | Holds |
| --- | --- |
| `convex/mcp.ts` | The server, its scopes and instructions, and the consent API the web page calls |
| `convex/planner/agentReads.ts` | The read tools and their result shapes |
| `convex/planner/agentWrites.ts` | The Planner write tools |
| `convex/platform/agentTools.ts` | `recent_activity` and `undo` |
| `convex/platform/agentRuns.ts` | One Agent Run per connection, and the in-app runs of `ai/runs.ts` (connection `run:<jobId>`) |
| `convex/tools.ts` | The one tool registry, shared with the in-app agent through `ai/adapter.ts` |
| `convex/anytype/agentTools.ts` | The Anytype tools, and the internal functions that queue a call, wait for it and expire it |
| `convex/anytype/bridge.ts` | The owner functions the Mac app calls: `pending`, `claim`, `finish` and `publishCatalogue` |
| `convex/anytype/model.ts` | Which operations are never forwarded, and how a call becomes a request |
| `convex/platform/access.ts` | `agentQuery` and `agentMutation`, the guard every tool goes through |
| `convex/health/reads.ts` | `read_oura` and `read_oura_status` |
| `convex/health/filesystem.ts` | The `oura://` resources mcpfs mounts |
| `convex/documents/agentTools.ts` | The document tools |
| `convex/documents/documents.ts` | Create, share, revoke, and the public lookup |
| `convex/mcp.test.ts` | Every tool through real MCP HTTP calls |

A new Module adds its tools in its own `agentReads.ts` or `agentWrites.ts` and spreads them into `tools` in `convex/mcp.ts`.

## Oura files

`read_oura` is the tool. The same deployment also advertises MCP resources so [OpenAI mcpfs](https://github.com/openai/mcpfs) can mount them as files. `resources/list` includes `oura://status`, `oura://personal_info`, and one file per collection per day for the last 16 days in Australia/Melbourne, for example `oura://sleep/2026-12-08`. mcpfs shows that file at `resources/oura/sleep/2026-12-08`. Opening it fetches that day from Oura. A day that is not in the list can still be read with `resources/read` or `read_oura`.

```sh
MCPFS_BEARER_TOKEN="<apiKey>" mcpfs-fusefs mount https://curious-pigeon-412.ap-southeast-2.convex.site/mcp /tmp/lifeos
cat /tmp/lifeos/resources/oura/status
```

Use an `https://` mount. mcpfs sends the bearer token in the clear over `http://`.

## Documents

`create_artifact` stores the snapshot in Convex. `share_artifact` returns a URL on the Convex site, `https://<deployment>.convex.site/s/<64 hex chars>`. The link does not expire unless `expiresAt` is a future timestamp. The page strips scripts, event handlers, remote images and embeds. Convex HTTP routes have no HEAD method, so the page is GET only.

## Anytype

Anytype's local API runs only on Avi's Mac, at `http://127.0.0.1:31009`. The MCP server runs on hosted Convex and cannot reach it, so the LifeOS Mac app relays each call:

1. `anytype_read` or `anytype_write` looks the operation up in the catalogue, checks its params, builds the request in Core (the path comes from the catalogue, never from the caller) and queues an `anytypeCalls` row with a 25 second deadline.
2. The Mac app's webview (`AnytypeBridge` in `apps/web/src/components/app/anytype-bridge.tsx`, mounted only inside the Tauri shell) is subscribed to queued calls. It claims the call, runs it through the `anytype_request` Tauri command (`apps/desktop/src-tauri/src/anytype.rs`) and finishes it with Anytype's status and body.
3. The tool waits for the answer. Anytype's JSON comes back as `body`; a body over 60,000 characters is cut short with `truncated: true`. A 4xx or 5xx comes back as a tool error with Anytype's own error.

**The Mac must be awake, with LifeOS open (its window may be closed, since closing only hides it) and Anytype running.** A call nobody claims within 10 seconds expires and can never run later, and the tool says so. A call the Mac claimed but did not finish in time also expires, and the tool warns that it may still have reached Anytype.

The Mac app also publishes the catalogue: on launch, hourly and on window focus, it reads `GET /docs/openapi.json`, compacts it and publishes it when it changed. Until it has run once, `anytype_operations` says that no catalogue has been published.

The Tauri command talks only to `127.0.0.1:31009`. It allows `GET /docs/openapi.json` (sent without a key) and paths under `/v2/` made of plain segments, with `GET`, `POST`, `PATCH` or `DELETE`. It reads the API key from 1Password with `op read` once, keeps it in memory until the app quits or Anytype answers `401`, and passes it to curl on stdin, so it never appears in a process list, an error or a log.

### Setup

The key lives in Avi's personal 1Password account (`my.1password.eu`), in the Personal vault, as the item "LifeOS Anytype API key" (field `password`). The Mac app reads it by its item id, so renaming the item is safe. It needs the 1Password app unlocked with Settings, Developer, "Integrate with 1Password CLI" on, and `op` installed (nix-darwin puts it in `/run/current-system/sw/bin`). The first call after launch may ask for Touch ID.

To check the key:

```sh
op read --account my.1password.eu "op://Personal/LifeOS Anytype API key/password" >/dev/null && echo ok
```

Without it, every call fails with a message that names the item. The spec fetch needs no key, so `anytype_operations` works before the key is readable.

### What is never forwarded

Core refuses these whatever the connection's scope, and leaves them out of `anytype_operations`:

- `create_auth_challenge` and `create_api_key`: they pair a new API key.
- Every `stream_*` operation: Server-Sent Events, which a tool call cannot carry.
- `upload_file` and `download_file`: binary, and tool calls carry JSON only.
- `delete_object` with `permanent=true`. Deletes only archive, so Avi can restore an object from Anytype's Bin.

### Scopes and undo

`anytype_read` runs `GET` operations plus the read-only `POST`s `search_space`, `search_global` and `validate`, and needs `lifeos:read`. `anytype_write` runs everything else and needs `lifeos:write`, so a read-only connection can search Anytype but never change it.

Anytype changes are not Activity, so LifeOS undo does not cover them. The tool descriptions tell the agent this, and to use Anytype's `dry_run=true` param to check a change first.

## Who may call

- Every tool runs an internal function built with `agentQuery` or `agentMutation`. It refuses any connection that is not the owner's (`LIFEOS_OWNER_USER_ID`, default `owner`) with "This LifeOS belongs to someone else."
- Connections are made only by the owner. `getUserId` returns the owner id only for Avi's own Convex Auth session (`platform/access:isOwner`), so nobody else can approve a connection or mint a key.
- **Scopes.** `lifeos:read` sees the read tools only. `lifeos:write` adds the write tools. The component answers a write from a read-only connection with HTTP 403, and `agentMutation` checks the scope again.

## Agent Runs and undo

- Every write is recorded as an **Agent Run**, one per connection. The first write opens it, and every write within 10 minutes of the last joins it. After 10 quiet minutes the next write opens a new run. Two connections (Claude and Grok, or two machines) never share a run.
- The run is a Job of kind `agent`, claimed by the Worker named `mcp`, with the actor `{ kind: "agentRun", jobId }` on each Activity entry. Its name is the connection's name, for example "claude.ai over MCP".
- Every write tool returns `runId` and `activityIds`.
- **The agent undoes its own work** with `undo`: `{ activityId }` for one change, `{ runId }` for a whole run, or `{ currentRun: true }` for everything since the run began. It can never undo Avi's changes or another connection's.
- **Avi undoes an agent's work** with `platform/undo:undo` for one entry, or `platform/undo:undoRun` for the whole run, from his signed-in session. A run written to in the last 10 minutes refuses with `run_active`; it closes on its own after 10 quiet minutes. The app has no Agent Run screen yet, so today the simplest way is to ask the agent to undo its run.
- Undo is refused when a later change touched the same fields, the same as in the app.

## Connect Claude Code (API key)

Run once, in `packages/backend` (it uses the logged-in Convex CLI):

```sh
npx convex run mcp:createApiKeyForUser '{"userId":"owner","name":"Claude Code"}'
```

Copy `apiKey` from the output. It is shown once, so keep it in your password manager. Then:

```sh
claude mcp add --transport http lifeos https://curious-pigeon-412.ap-southeast-2.convex.site/mcp \
  --header "Authorization: Bearer <apiKey>"
```

For a read-only key add `"scopes":["lifeos:read"]` to the JSON.

## Connect claude.ai or ChatGPT (OAuth)

claude.ai and ChatGPT sign in with OAuth. Their servers talk only to the public `convex.site` URL. The consent page is opened in **your** browser, so it does not need to be public: `http://localhost:3000/connect` works, as long as the web app is running on the Mac you connect from. After you approve once, they keep the connection with refresh tokens and never need the page again.

1. On the Mac, run `pnpm dev:web` and leave it running.
2. In claude.ai, open Settings, Connectors, **Add custom connector**. Name it `LifeOS` and paste the URL above. Leave the OAuth client fields empty. In ChatGPT, add the same URL as a connector in its settings.
3. Click **Connect**. A tab opens on `localhost:3000/connect`. Sign in with GitHub if it asks.
4. Check the client name and what it may do, then click **Allow**. You land back in claude.ai, connected.
5. You can stop `pnpm dev:web` now.

The page (`apps/web/src/components/connect-page.tsx`):

- reads `api.mcp.getAuthRequest` and shows the client name, marked as unchecked, and what each scope allows;
- for a device-flow request (an agent that was only given the URL), shows the code and enables **Allow** only after you tick that it matches what the agent shows;
- without `?request=`, asks for the code and finds the request with `api.mcp.findAuthRequest`;
- calls `api.mcp.authorize`, then returns you to the agent;
- is owner-only through the GitHub sign-in (`OwnerGate`), and refuses to render inside a frame.

![The consent page in light and dark](design/app-mcp-consent.png)

### Environment

| Variable | Value | Set now |
| --- | --- | --- |
| `SITE_URL` | `http://localhost:3000`. Also where sign-in returns to | Yes |
| `MCP_CONSENT_URL` | Optional. Defaults to `${SITE_URL}/connect` | Not needed |
| `LIFEOS_OWNER_GITHUB_ID` | Avi's GitHub id | Yes |
| `LIFEOS_OWNER_USER_ID` | Optional. Defaults to `owner` | Not needed |
| `OURA_CLIENT_ID` | Oura application client id. Required before Connect Oura or a live Oura read | Set on the deployment, never in git |
| `OURA_CLIENT_SECRET` | Oura application client secret | Set on the deployment, never in git |
| `OURA_REFRESH_TOKEN` | Optional. Existing Oura refresh token. The first read imports it into `ouraConnection` | Set on the deployment, never in git |

If the web app ever gets a public HTTPS host, set `MCP_CONSENT_URL` to `https://<host>/connect` and add the host to `SITE_URL`. Then connecting works from any device, not only the Mac.

## Grok

If the Grok client can send an `Authorization` header, use an API key as for Claude Code. If it can only take a URL, it uses the device flow: it shows a link and a code, you approve on the consent page with `pnpm dev:web` running, and it gets a one-hour token with no refresh. That means approving again each hour, so prefer an API key for Grok.
