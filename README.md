# dsh-tasks

**给 DeepSeek Harness 的跨会话工作项盘：建条目、开工、结案，全部由人拍板。**  
**A cross-session work-item board for DeepSeek Harness: people create, start, and close; agents propose and claim.**

[中文](#中文) · [English](#english)

---

## 中文

### 这是什么

`dsh-tasks` 是 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（下称 DSH）的一个插件。它给左栏加一个「工作项」入口：一条工作项就是一件有头有尾的事。把它绑到一个工作区，点行上的「开工」，DSH 会在那个工作区里建好会话、打开它，并把标题、描述和还没勾完的子项预填进输入框。

它和 DSH 内置的 `todo_write` 不是一回事：`todo_write` 是单个会话自己的计划，会话结束就没了；工作项是**跨会话**的，关掉 DSH 再打开还在，人和 Agent 看到的是同一份清单。

### 两道闸门

这是整个插件的设计核心：

- **创建**：只有人能建。Agent 只能提交「提案」，进面板的「待创建」，人接受后才变成工作项。
- **结案**：只有人能确认完成。Agent 只能提交「完成声明」，进「待确认」，人点头后才变成已完成。

为什么？一条需求可能被拆给多个会话并行做，而任何单个会话都只看得见自己那一段。如果允许 Agent 直接建或直接结案，面板里就会出现没人能负责的条目。

### 现在能做什么（v5）

- **面板**：新建、改描述与子项、勾选、删除；五档视图（进行中 / 待创建 / 待确认 / 已完成 / 总结）；顶栏按工作区筛选；详情抽屉里有子项键盘流、关联会话和活动时间线。
- **一键开工**：行上「开工」→ 建会话、打开、预填草稿。首次开工时间会留下，重复开工不覆盖。
- **到点提醒**：面板顶部一条提醒条，逾期与当天到期分色；可选浏览器系统通知，权限只在你点「开启通知」时请求。
- **总结**：选一个闭区间（首尾都算），看新建 / 开工 / 完成 / 取消 / 存活与存量，按天、按工作区两张纯文本表；一键把一段凝练简报塞进新会话，让 Agent 写叙事总结（优先落在名为 `summary` 的工作区）。
- **多工作区**：一条工作项可以**同时涉及几个项目**（跨项目的活很常见）。行上的工作区格是一个**复选面板**：勾一个不关闭、可以连着勾几个；列表第一位是**主工作区**，开工就在那里开会话。挂会话时会自动把该对话所属的工作区并进来。
- **「新建」先看挂了谁**：本会话挂载了工作项时，Agent 的「建一条新的」默认**加到那条的子项里**（不是新工作项）；确实是一件独立的事，才用 `kind:"task"` 提一条新的等你点头。
- **多会话协作**：同一条工作项可以挂多个会话；每个会话只报自己那一段的进展与完成。
- **Agent 工具**：8 个 `task_*` 工具，见下表。
- **本地数据**：一个 JSON 文档，原子写入、跨进程加锁，重启不丢。

### 安装

要求：带 Web GUI 的 DSH、Node.js ≥ 22.19。

1. 克隆仓库：

   ```bash
   git clone https://github.com/TJangun/dsh-work-items.git
   ```

2. 在 DSH 里打开 **插件**（Plugins）→ **添加插件**（Add plugin），选择克隆下来的目录。
3. 重启 DSH，或开一个新会话。
4. 左栏出现「工作项」（英文界面为 **Work items**）。

仓库名是 `dsh-work-items`；插件包名与 loader id 仍是 `dsh-tasks`（数据路径与路由沿用它，避免搬动已有清单）。这个包以**本地目录**方式安装，不发布到 npm（`package.json` 里是 `private: true`）。DSH 链接的是这个目录，改完文件重启即可生效。

### 配置

在 profile 的 `cordis.patch.yml` 里改 `dsh-tasks` 这一行：

```yaml
- insert:
    - id: dsh-tasks
      name: 'dsh-tasks'
      config:
        storePath: ''
        guidance: true
        toolGroups: 'all'
        activityLimit: 50
        notify: false
```

| 键 | 默认 | 说明 |
|---|---|---|
| `storePath` | `''` | 数据文件位置；空串表示 `<DSH_HOME>/dsh-tasks/tasks.json` |
| `guidance` | `true` | 是否给 Agent 注入一段使用指南 |
| `toolGroups` | `'all'` | `all` / `core`（6 个日常工具）/ `none` |
| `activityLimit` | `50` | 每条工作项保留多少条时间线（1–500） |
| `notify` | `false` | 是否允许对新出现的逾期项发一次系统通知 |

**注意**：这一行覆盖 config 是**整体替换**，不是深合并。要保留的键必须重新写全——尤其是 `notify`，漏掉它就会静默变回默认值。

### Agent 能做什么

| 工具 | 作用 | 边界 |
|---|---|---|
| `task_propose` | 提一条新工作项提案 | 只进「待创建」，人接受才建 |
| `task_list` | 列工作项；`withProposals` 可自查本会话提过的提案 | 只读 |
| `task_get` | 读全文：描述、子项、会话、最近 10 条时间线 | 只读 |
| `task_update` | 改描述 / 工作区 / 标签 / 截止时间，追加子项、勾子项 | 传 `status` 会整条被拒 |
| `task_note` | 追加一条进展 | 只追加，不改描述 |
| `task_complete` | 提交完成声明 | 只进「待确认」，状态不变 |
| `task_link_session` | 把当前会话挂到工作项，并并进该会话所属的工作区 | 已挂过不会重复；主工作区不变 |
| `task_report` | 按天、按工作区的聚合，写周报用 | 只读；完成数只算人确认过的 |

### 数据与隐私

- 数据只在本机：`<DSH_HOME>/dsh-tasks/tasks.json`（默认 `~/.dsh/dsh-tasks/tasks.json`）。
- 插件不向任何外部服务发请求；没有遥测，也没有云同步。
- 停用或卸载插件不会删数据；想清空就删掉那个文件。
- 存储是单文档原子写入（临时文件 + fsync + rename），并带跨进程锁。

### 开发

```bash
node --test
```

零运行时依赖，只要 Node ≥ 22.19。

| 路径 | 内容 |
|---|---|
| `index.js` | Host 入口：配置解析、装配、prompt 指南 |
| `lib/model.js` | 纯函数状态规则（闸门在这里） |
| `lib/service.js` | 唯一写入路径，actor 由方法固定 |
| `lib/store.js` | JSON 文档、原子写入、锁 |
| `lib/routes.js` | 面板用 HTTP 面（只有人这一侧） |
| `lib/tools.js` | 8 个 Agent 工具 |
| `lib/report.js`、`lib/due.js` | 周报与到期判定，纯函数 |
| `client.js` | 浏览器面板（单文件） |
| `cordis.patch.yml` | bundle patch，只插一行 loader 条目 |

更细的设计见 [docs/DETAIL.md](docs/DETAIL.md)、[设计 spec](docs/superpowers/specs/2026-11-26-dsh-tasks-design.md)，以及 [AGENTS.md](AGENTS.md)（给改代码的 Agent）。提交者身份规范见 [docs/COMMIT-IDENTITY.md](docs/COMMIT-IDENTITY.md)；`git config core.hooksPath .githooks` 可启用随仓库提供的检查钩子。

### 已知限制

- 子项能勾选，但不能单独指派给某个人或某个会话。
- 两个人同时改同一份清单是后写覆盖（还没有 `expectedUpdatedAt` 乐观锁）。
- 提醒只在面板打开时运行，没有后台推送。
- 没有多机同步或云备份。

### 状态

当前版本 `0.1.0`（开发里程碑 v4）。`node --test` 覆盖模型、存储、路由、工具和客户端 bundle。

---

## English

### What it is

`dsh-tasks` is a plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). It adds a **Work items** entry to the sidebar. One work item is one piece of work with a beginning and an end. Bind it to a workspace and press **Start**: DSH creates a session in that workspace, opens it, and prefills the title, description, and unchecked sub-items into the composer.

This is not DSH's built-in `todo_write`. That is a single session's own plan and disappears with the session. Work items live **across sessions**: close DSH, come back, and the same list is there for both you and your agents.

### Two human gates

This is the point of the whole plugin:

- **Creation**: only a person can create an item. An agent can submit a proposal, which lands under **Proposed**; it becomes a work item only after you accept it.
- **Closing**: only a person can confirm completion. An agent can submit a completion claim, which lands under **Awaiting confirmation**; the item becomes done only after you confirm it.

Why? One request may be split across several sessions working in parallel, and any single session sees only its own part. If agents could create or close items directly, the board would fill with entries nobody can vouch for.

### What it does (v4)

- **Panel**: create, edit descriptions and sub-items, tick, delete; five views (In progress / Proposed / Awaiting confirmation / Done / Summary); workspace filter in the top bar; a detail drawer with a keyboard-first checklist, linked sessions, and an activity timeline.
- **One-click start**: **Start** on a row creates a session, opens it, and prefills the draft. The first start time is kept; starting again does not overwrite it.
- **Due reminders**: a reminder bar at the top of the panel, with distinct colors for overdue and due today. Optional desktop notifications; permission is requested only when you press **Turn on notifications**.
- **Summary**: pick an inclusive date range and see created / started / done / cancelled / still open, plus two plain-text tables by day and by workspace. One click puts a compact brief into a new session so an agent can write the narrative summary (preferring a workspace named `summary`).
- **Multi-workspace**: one work item can involve several projects at once. The workspace cell on a row is a checkbox panel: ticking one does not close it, so you can tick several; the first is the **primary** workspace, where **Start** opens the session. Linking a session also merges the workspace that session runs in (already-listed ones are not duplicated, and the primary stays put).
- **Multi-session collaboration**: one work item can link several sessions; each session reports only its own part.
- **Agent tools**: eight `task_*` tools, listed below.
- **Local data**: one JSON document, written atomically under a cross-process lock. Survives restarts.

### Install

Requires DSH with the Web GUI and Node.js ≥ 22.19.

1. Clone the repository:

   ```bash
   git clone https://github.com/TJangun/dsh-work-items.git
   ```

2. In DSH, open **Plugins** → **Add plugin** and choose the cloned directory.
3. Restart DSH or open a new session.
4. **Work items** appears in the sidebar.

The repository is `dsh-work-items`; the plugin package name and loader id remain `dsh-tasks`, so the data path and HTTP routes stay where they are. The package installs from a **local directory**; it is not published to npm (`package.json` keeps `private: true`). DSH links to that directory, so a restart picks up file changes.

### Configuration

Edit the `dsh-tasks` row in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: dsh-tasks
      name: 'dsh-tasks'
      config:
        storePath: ''
        guidance: true
        toolGroups: 'all'
        activityLimit: 50
        notify: false
```

| Key | Default | Meaning |
|---|---|---|
| `storePath` | `''` | Data file; empty means `<DSH_HOME>/dsh-tasks/tasks.json` |
| `guidance` | `true` | Inject a short usage guide into the agent's prompt |
| `toolGroups` | `'all'` | `all` / `core` (six everyday tools) / `none` |
| `activityLimit` | `50` | Activity entries kept per item (1–500) |
| `notify` | `false` | Allow one desktop notification for newly overdue items |

**Note**: a profile override **replaces** the whole config object; it is not a deep merge. Rewrite every key you want to keep — especially `notify`, which silently falls back to its default if omitted.

### What an agent can do

| Tool | Purpose | Boundary |
|---|---|---|
| `task_propose` | File a proposal for a new item | Lands under **Proposed**; only a person accepts it |
| `task_list` | List items; `withProposals` shows this session's proposals | Read-only |
| `task_get` | Full record: description, items, sessions, last 10 activity entries | Read-only |
| `task_update` | Edit description / workspace / tags / due date, append and tick items | Passing `status` rejects the whole call |
| `task_note` | Append a progress note | Append-only; never rewrites the description |
| `task_complete` | Submit a completion claim | Lands under **Awaiting confirmation**; status does not change |
| `task_link_session` | Link the current session to an item, merging the workspace that session runs in | Idempotent; the primary workspace stays put |
| `task_report` | Per-day and per-workspace aggregates for weekly reports | Read-only; counts only human-confirmed completions |

### Data and privacy

- Everything stays on your machine: `<DSH_HOME>/dsh-tasks/tasks.json` (default `~/.dsh/dsh-tasks/tasks.json`).
- The plugin contacts no external service. No telemetry, no cloud sync.
- Disabling or uninstalling the plugin does not delete data; delete that file to reset.
- Storage is one document written atomically (temp file + fsync + rename), guarded by a cross-process lock.

### Development

```bash
node --test
```

Zero runtime dependencies; Node ≥ 22.19 is enough.

| Path | Contents |
|---|---|
| `index.js` | Host entry: config normalization, wiring, prompt guidance |
| `lib/model.js` | Pure state rules (the gate lives here) |
| `lib/service.js` | The single write path; actor is fixed per method |
| `lib/store.js` | JSON document, atomic writes, locking |
| `lib/routes.js` | HTTP surface for the panel (human side only) |
| `lib/tools.js` | The eight agent tools |
| `lib/report.js`, `lib/due.js` | Reporting and due-date rules, pure functions |
| `client.js` | Browser panel (single file) |
| `cordis.patch.yml` | Bundle patch; inserts exactly one loader row |

Design notes are in Chinese: [docs/DETAIL.md](docs/DETAIL.md) and the [design spec](docs/superpowers/specs/2026-11-26-dsh-tasks-design.md). [AGENTS.md](AGENTS.md) is the English guide for coding agents. Commit identity rules live in [docs/COMMIT-IDENTITY.md](docs/COMMIT-IDENTITY.md); enable the bundled checks with `git config core.hooksPath .githooks`.

### Known limitations

- Sub-items can be ticked but not assigned to a person or session.
- Two people editing the same list is last-write-wins (no `expectedUpdatedAt` yet).
- Reminders only run while the panel is open; there is no background push.
- No multi-machine sync or cloud backup.

### Status

`0.1.0` (development milestone v4). `node --test` covers the model, store, routes, tools, and the client bundle.

## License

MIT © 2026 TJangun
