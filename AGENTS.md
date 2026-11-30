# AGENTS.md

Instructions for coding agents working on this repository. Read this before changing code. Most rules below are enforced by `node --test`; breaking one usually turns a green suite red.

## 0. Orientation

- **What this is**: `dsh-tasks`, a DeepSeek Harness (DSH) plugin. A Host half (`index.js` + `lib/*.js`) and a Web client half (`client.js`). It adds a cross-session work-item board.
- **Stack**: plain ESM JavaScript. Node.js ≥ 22.19. Zero runtime dependencies. Tests use `node:test`.
- **No install or build step**: `node --test` from the repo root runs everything.
- **Language**: identifiers and JSDoc types are English; most comments, UI strings, and test names are Chinese. Keep comments in the language of the code around them. UI strings live in the inline `zh` / `en` dictionaries in `client.js`.
- **Formatting**: 2-space indent, single quotes, no semicolons, no trailing commas in short lists. Match the file you edit.

## 1. The invariant that matters

An agent has exactly two openings into the list: **propose** a new item, and **claim** one finished. Neither creates, neither closes.

- Creation, status changes, confirmation, rejection, and deletion are **human-only**.
- `lib/tools.js` must never call `service.create`, `service.setStatus`, `service.confirmComplete`, `service.rejectClaim`, `service.remove`, `service.acceptProposal`, `service.dismissProposal`, or `service.start`. Tests spy on the service and scan the source for the `service.*` forms; adding a call fails the suite.
- `lib/routes.js` must never expose `propose`, `claimComplete`, or `note`; those are agent-only. The panel must not be able to write either queue.
- `task_complete` returns a claim, never a completion. Its result must never say `status: 'done'`.

If a change would let an agent create or close an item, stop: that is the product decision, not an implementation detail.

## 2. Layout

| Path | Responsibility |
|---|---|
| `index.js` | Host entry. `resolveConfig`, `DEFAULTS`, wiring, `GUIDANCE` prompt section, `VERSION`. |
| `lib/model.js` | Pure state rules over one document. **Actor gates live here.** No filesystem. |
| `lib/service.js` | The single write path. Every mutation goes through it. Actor is fixed per method, never a caller argument that can lie. |
| `lib/store.js` | One JSON document, atomic writes (temp + fsync + rename), in-process promise chain + cross-process lock file. |
| `lib/routes.js` | HTTP surface for the panel (`/api/dsh-tasks`). Human side only. |
| `lib/tools.js` | The eight `task_*` tools: schemas, execution, rendering, workspace resolution. |
| `lib/report.js` | Pure aggregation for `task_report` and `GET /report`. |
| `lib/due.js` | Pure due-state and reminder-list rules. |
| `client.js` | The browser panel: one plain script that registers itself through `window.__ModuleLoader__.load`. Contains its own `zh` / `en` dictionaries. |
| `cordis.patch.yml` | Bundle patch; inserts exactly one loader row (`id: dsh-tasks`). |
| `locale/*.json` | Plugin-manager display metadata (`meta.title`, `meta.description`). |
| `test/*.test.mjs` | 400+ tests. |

`docs/superpowers/specs/2026-11-26-dsh-tasks-design.md` is the original design rationale; read it before questioning the two gates or the data model. `docs/DETAIL.md` is a short Chinese overview of the shipped behavior.

## 3. Domain model

A task record (stored in `tasks.json`):

```js
{
  id: 't_xxxxxxxx', title, description,
  workspaceId: string | null, workspacePath: string,
  status: 'open' | 'doing' | 'done' | 'cancelled',
  createdAt, createdBy, updatedAt, updatedBy,
  startedAt: number | null,          // first start only; never overwritten
  doneAt: number | null,             // set on confirmation; cleared on cancel/reopen
  cancelledAt: number | null,        // set when status becomes cancelled; cleared otherwise
  confirmedBy: 'human' | null,
  dueAt: string | null,              // 'YYYY-MM-DD' or full ISO
  tags: string[],
  sessions: [{ sessionId, at, kind: 'launch' | 'link' }],
  items: [{ id, text, doneAt, doneBy, createdAt, position }],
  completion: { summary, artifacts, sessionId, at } | null,
  review: { pending: true, at, by: 'agent', sessionId, summary, artifacts } | null,
  activity: [{ at, by: 'human' | 'agent', kind, summary? }]
}
```

Rules that are easy to get wrong:

- **`status` is never derived from sub-items.** Ticking every sub-item is not the same act as a person finishing the work.
- `review` is a pending claim; `completion` is a confirmed result. `confirmComplete` copies one into the other and clears `review`. `rejectClaim` only clears `review`; the status does not move.
- A claim on a `done` or `cancelled` item is refused **before any write**, so a refused call leaves no trace.
- `startTask` only promotes `open` → `doing`; it never drags a finished item back. `startedAt` is written only when null.
- `cancelledAt` is read by the report, not `updatedAt` (a later note would move the cancellation into the wrong week). Pre-v2 records fall back to `updatedAt`.
- Deleting moves the whole record into `doc.archived`; it does not destroy it.
- Limits: title 200, description 10 000, item text 500, summary/note 2 000, tags 20, items 200, activity 50 by default.

## 4. Write path and actors

Three groups of service methods:

- **Human-only**: `create`, `setStatus`, `start`, `confirmComplete`, `rejectClaim`, `remove`, `acceptProposal`, `dismissProposal`.
- **Agent-only**: `propose`, `claimComplete`.
- **Either** (actor is recorded): `patch`, `setItems`, `linkSession`, `unlinkSession`, `note`.

Routes pin the actor to `'human'`; tools pin it to `'agent'`. `applyPatch` refuses `status` for both: for an agent it is `needs-human`, for a person it is `bad-request` (status has its own operation). Do not add a `status` field to the update path.

Reads (`list`, `get`, `listProposals`, `report`) go straight to `store.read()`; they intentionally do not join the write chain or take the lock. Atomic rename makes unlocked reads safe.

## 5. Storage

- Default file: `<DSH_HOME>/dsh-tasks/tasks.json` (`DSH_HOME` defaults to `~/.dsh`). `config.storePath` wins when non-empty.
- Document shape: `{ version: 1, tasks: [], proposals: [], archived: [] }`.
- Unknown/older fields are tolerated; a document newer than `STORE_VERSION` is `store-corrupt` rather than silently downgraded.
- `normalizeDoc` / `normalizeTask` drop unusable records instead of throwing on one bad row.
- Never read-modify-write outside `store.mutate`; the lock and serialization only protect mutations.
- A stale lock (older than 10 s) is reclaimed. Reads may see the old or new file, never a partial one.

## 6. HTTP surface

Registered as one prefix route at `/api/dsh-tasks`; the browser calls document-relative `api/dsh-tasks/...` because the GUI sets `<base href="./">`. The handler finds the prefix at its first occurrence, so the page can be mounted under any base path.

18 rows: `GET /list`, `GET /get`, `POST /create`, `PATCH /update`, `POST /status`, `POST /started`, `POST /confirm`, `POST /reject-claim`, `POST /items`, `POST /link-session`, `DELETE /unlink-session`, `DELETE /remove`, `GET /proposals`, `POST /proposal/accept`, `POST /proposal/dismiss`, `GET /workspaces`, `GET /due`, `GET /report`.

- Success: `{ ok: true, data }`. Failure: `{ ok: false, error: { code, message } }`.
- Error codes map to statuses in `STATUS_OF`: `bad-request` 400, `not-found` 404, `needs-human` 403, store failures 500, `store-locked` / `workspace-unavailable` 503. Body limit 1 MiB → 413.
- `/due` and `/report` must delegate to `lib/due.js` / `lib/report.js`. Do not re-derive those rules in the route or the client.
- `/workspaces` proxies the Host `workspaceRegistry`; if the profile has none, answer 503 and keep the rest working.

## 7. Agent tools

Registration order is pinned by tests: `task_propose`, `task_list`, `task_get`, `task_update`, `task_note`, `task_complete`, `task_link_session`, `task_report`.

| Tool | Key behavior |
|---|---|
| `task_propose` | Requires `title` (≤200) and non-empty `reason`. Workspace is explicit `workspaceId` or inferred from the caller's cwd. Never creates a task. |
| `task_list` | Default `status: active` = open + doing; `all` means everything; limit defaults 20, caps at 50; sorted by `updatedAt` desc. `withProposals` adds only **this session's** proposals. |
| `task_get` | Full record with the last 10 activity entries. |
| `task_update` | Editable: description, workspace, tags, dueAt, checklist. Sub-items are **merged**: `addItems` appends, `upTickItemIds` ticks only named ids; unknown ids fail the whole call. `status` in the input rejects everything with `needs-human`. Unknown workspace clears `workspacePath` rather than keeping a stale one. |
| `task_note` | Appends an activity entry; does not touch `description`. |
| `task_complete` | Submits a claim (`summary` required, artifacts max 20). Status is unchanged; never reports `done`. |
| `task_link_session` | Links the current session; idempotent; fails without a session id. |
| `task_report` | Default range is the last 7 UTC days ending today. `done` counts only human-confirmed items; `alive` means "existed before the range ended and was not finished by then". |

Tool failures are values, never exceptions: `{ ok: false, code, message }`. Keep that contract; a thrown error would kill the model's turn instead of letting it recover.

`toolGroups: 'core'` registers exactly `propose`, `list`, `get`, `update`, `note`, `complete`. `GUIDANCE` may only name tools in that core set — otherwise a `core` deployment teaches the model to call something that is not registered.

## 8. Rules that are easy to break

- **Version sync**: `index.js` `VERSION` must equal `package.json` `version`; a manifest test enforces it.
- **README milestone anchor**: the manifest test compares exactly one `### 现在能做什么（vN）` heading in the Chinese part of `README.md` with `## 现在能做什么（vN）` in `docs/DETAIL.md`, and requires it not to lag `VERSION`'s minor. Keep both headings in sync when the milestone moves.
- **Config row is whole-replacement**: a profile override replaces the entire `config` object. When adding a key, update `DEFAULTS`, `resolveConfig`, the sample in `cordis.patch.yml`, and the manifest test. Invalid values warn and fall back; they must not throw.
- **`notify` is strict**: only literal `true` enables it (`"yes"` and `1` mean false). Opening it only grants the capability; the browser permission request happens only when the user presses the button.
- **Client bundle cannot `import` `lib/`**: it ships separately. Today's only shared rule is what the Host answers through HTTP. Do not copy due/report logic into `client.js`.
- **Client styles use theme tokens only**: `--dsw-alias-*` from the documented set. Tests reject literal hex/rgb colors.
- **Both dictionaries**: `zh` and `en` must carry the same keys; new visible strings go into both.
- **No `@deepseek-ai/*` imports**: the plugin is dependency-free and must register through the documented `{ name, description, parameters, output }` shape.
- **Timezones differ on purpose**: `lib/report.js` cuts days on **UTC** boundaries; `lib/due.js` treats a plain `YYYY-MM-DD` as the end of that day in the **local** zone. Do not "unify" them.
- **`now` is injected**: pure functions and services take a clock; tests rely on it. Do not call `Date.now()` inside rules.
- **Sub-item ids**: the client sends `item.id`; the model accepts them. Ticking credits `doneBy`; unticking credits the actor.
- **Commit identity**: every commit must be authored and committed as `TJangun <91322917+TJangun@users.noreply.github.com>`. The hooks reject anything else, and CI checks every ref. Never push a branch whose history contains another identity. See `docs/COMMIT-IDENTITY.md`.

## 9. Change recipes

**Add a tool**
1. Add its name to `TOOL_NAMES` (registration order is tested).
2. Define it in `createTools` with a plain JSON Schema, `timeoutMs`, `isConcurrencySafe`, and an `output.render`.
3. Wrap service calls with `attempt()` so failures become `{ ok: false, code, message }`.
4. If the guidance will mention it, add it to the `core` group too.
5. Test the happy path, the human-gate refusal, and the rendered text.

**Add a route**
1. Add the row to `ROUTE_TABLE` and the handler to `routes`.
2. Pin the actor to `'human'` (or make it read-only).
3. If it needs new service logic, add a service method first; never let a route mutate `store` directly.
4. Test with a real `http.createServer` round trip, including the error status.

**Add a config key**
1. `DEFAULTS` + `resolveConfig` (warn and fall back on bad input).
2. The sample `config` in `cordis.patch.yml`.
3. The defaults assertion in `test/manifest.test.mjs`.
4. Document it in `README.md` (both languages) and, if relevant, `docs/DETAIL.md`.

**Add a task field**
1. `createTask` (and `applyPatch` if it is editable).
2. `toRow` / `toDetail` plus the schema in `lib/tools.js`; add it to `TASK_FULL` if agents should see it.
3. `buildReport` if it is a timestamp the report must count.
4. Tests for creation, update, and rendering.

**Change due or report rules**
Change only `lib/due.js` or `lib/report.js`, then run their tests. Both the panel (through `/due`, `/report`) and the tools read those modules; any duplicate rule is a bug.

## 10. Testing conventions

- `node --test` runs all `test/*.test.mjs`.
- Use `mkdtemp` temp directories for storage; never touch the real `~/.dsh`.
- Inject `now` so timestamps are deterministic.
- Route tests use a real HTTP server on port 0.
- Client tests load `client.js` with a `window.__ModuleLoader__` stand-in and a minimal React; they exercise the returned `__test` helpers and mounted panel bodies. They do not need a browser.
- Follow the local naming style: most test names are Chinese and name the failure, not just the function.

## 11. Before you call it done

1. `node --test` passes.
2. The two gates still hold: no new path lets an agent create, close, change status, or delete.
3. `VERSION` and `package.json` agree; new config keys appear in the sample and the docs.
4. New visible strings exist in both `zh` and `en`.
5. If behavior changed, update `README.md` (both languages) and `docs/DETAIL.md`.
6. No user data (`tasks.json`), `.backup/`, or temporary files are staged.

## 12. Publishing to GitHub

- The repository is MIT-licensed (`LICENSE`); keep the copyright line intact when redistributing.
- Bump `package.json` `version` and `index.js` `VERSION` together.
- Confirm the branch you push contains the commits you tested. Do not rely on a detached HEAD.
- The public branch is a curated snapshot. The local full-history branch is never pushed; the pre-push hook and CI both reject it because of the old identities in it.
- `private: true` only blocks npm publishing; it does not affect a public GitHub repository or local-directory installation.
- `files` in `package.json` is a packaging hint; a linked local directory ignores it, so do not rely on it to hide files from a local install.
