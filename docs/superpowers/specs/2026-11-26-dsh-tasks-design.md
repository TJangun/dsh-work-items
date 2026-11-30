# dsh-tasks 设计文档：工作项、工作区绑定与一键开工

**日期：** 2026-11-26
**状态：** 待评审
**前身：** `tj_note`（一个本地 Tauri 桌面悬浮便签应用；本文只借用它的记录模型与交互，不复用任何代码）
**取代：** `dsh-global-todo`（安装于当前 profile，见 §11）

---

## 1. 背景与已定决策

`tj_note` 是 macOS 上的悬浮便签：多张置顶透明窗口、每张便签里是一串待办、每条待办独立入库并记录创建与完成时间、App 内置一个 axum HTTP 服务把历史记录吐给系统浏览器做「复盘」。

它的价值不在窗口，而在这三件事：**一条记录 = 一行**、**创建/完成时间都留着**、**完成不删除**。它的外置形态（多窗口、托盘、独立 HTTP 服务、外置浏览器复盘页）在 DSH 里全都不需要——DSH 本身就有界面。

最初的设想是"把便签搬进 DSH 的对话框旁边"。评审后定位改成下面这条更窄、更有用的链：

> **便捷地创建一项工作 → 绑定工作区 → 一键开工（新会话已就位、输入框已填好）→ 留下时间戳 → 出周报。**

因此本文描述的产品是「工作项（task）」管理器，而不是「随身待办清单（todo）」：一条工作项通常对应一次开工、一段对话、一件有头有尾的事；一天开两三项，而不是记三十条。

### 决策记录

| 决策 | 结论 | 理由 |
|---|---|---|
| 是否做成 DSH 插件 | 是 | 内置界面，无外置服务、无窗口管理 |
| 核心功能 | todo 管理 + 工作区绑定 + 对话绑定 | 用户明确要求 |
| 绑定对象 | **工作区为主，会话为次** | 一条工作项常常需要新开对话，绑工作区能直接降低开工成本 |
| 时间戳 | 全保留（`createdAt` 写一次永不改） | 周报/日报的数据基础 |
| 与 `dsh-global-todo` 的关系 | **取代**，最终卸载它 | 两个清单会让 Agent 重复写入，两个清单都会烂 |
| 界面形态 | 左栏全局页 + 会话内轻入口（+ 右侧栏页签） | 同时满足"管理"和"聊天时看得见" |
| **谁能创建** | **只有人**。Agent 只能提交「待创建提案」 | 一条需求后期可能拆给多个 agent 并行做，任何单一会话的 agent 都不能代表用户确认一条需求 |
| **谁能完成** | **只有人**。Agent 只能提交「完成声明」 | 同上：并行的多个 agent 里，谁都没有资格结案 |
| **作用域** | 全局（跨工作区）；面板只有「工作区筛选」，没有「本工作区」这个伪概念 | 用户要的是「全部工作区」的任务盘，工作区只是过滤维度 |
| 首版是否做提醒 | 否，v3 | 提醒是独立机制（定时器 + 通知权限），不该阻塞开工链路 |

---

## 2. 目标与非目标

### 目标

1. 建一条工作项的成本接近零：面板里一行回车；或者让 Agent 提一条提案、人在面板上一键接受。
2. 工作项必须能绑定到一个或多个 DSH 工作区（`workspaceId`），并能从工作项**一键开工**。
3. 开工产生的会话与工作项**双向可达**：面板 → 会话，会话 → 面板。
4. 完整保留 `createdAt / startedAt / updatedAt / doneAt` 与 activity 轨迹，供后续日报、周报、自动总结使用。
5. **创建与完成是两个闸门，且都只在人手里**：Agent 只能提「待创建提案」和「完成声明」，两者都必须由人确认才落库/结案。
6. 人点面板、人点开工、Agent 调工具，走同一个写入路径；区别只在**权限**，不在实现。
7. 一条工作项可以对应多个会话（同一需求拆给多个 agent 并行），所有关联会话都可追溯。

### 为什么"创建"也要由人

一条需求的生命周期里，Agent 只看到自己那一段。今天一个会话做的判断，明天可能被拆给三个会话并行；如果允许 Agent 建条目，面板里就会出现"某个已经关掉的会话以为自己懂了用户想要什么"的残留，而没有人能对它负责。完成同理：并行的多个 agent 里，任何一个说"做完了"都不等于这件事完了。

所以：**`tasks[]` 里每一条都出自人之手，每一条的 `done` 都出自人之手**。Agent 的入口是两个提案队列，不是写入。

### 非目标（本文档范围内永不做）

- 多机同步、云备份、冲突合并
- 重复规则提醒（RRULE）、日历视图
- 富媒体嵌入、图片
- 跨工作区拖拽、任务依赖图
- 图表渲染（周报交给 Agent 写叙事，见 §8.6）
- 悬浮卡片浮层（`shell.overlay` 只用于提醒 toast）
- **Agent 直接创建或结案**（不是暂缓，是永不做）

### 借用但明确删掉的 `global_todo` 概念

`seq`、`captureSource`、`inboxReason`、`evidence`、`steps`、`trash`、`prioritySource`、`suggestedPriority`、`lastDispatch`、`sync`。

---

## 3. 机制依据（已核实的 DSH 接口）

以下全部来自本机安装版本（客户端包 `0.2.2-rc.5`、`@deepseek-ai/dsh-agent-preset` 附带的 dsh-doc 参考）的源码与 README，**不是**凭记忆。落地时若宿主版本升级，需重新核对。

| 能力 | 接口 | 出处 |
|---|---|---|
| 工作区里开会话 + 预填输入框 | `ctx.uiWorkspace.startSession(workspaceId?, { prompt, clearPreviousDraft, whenDraftExists, agentPreset })` | `dsh-client-ui-workspace/src/client/navigation.ts:337`；服务名 `uiWorkspace`（同文件 `super(ctx, 'uiWorkspace')`） |
| 跳到已有会话 | `ctx.uiWorkspace.openSession(sessionId)` | 同上 `navigation.ts:91` |
| 工作区列表（客户端） | `ctx.workspaces.list.getSnapshot()` → `{ workspaceId, path, title, sessionIds }[]` | `dsh-api-workspace-controller/src/types.ts:18` |
| 草稿初始化语义 | `{ prompt?, clearPreviousDraft?, whenDraftExists?: 'replace'\|'append'\|'keep' }` | `dsh-client-ui-conversation/src/client/contract/input.ts:242` |
| 直接建会话（发送模式） | `ctx.remote.session.create({ workspaceId }) → { sessionId }` | `dsh-api-session-controller/src/commands.ts:120` |
| 建会话（客户端服务） | `ctx.sessions.create({ workspaceId }) → SessionId` | `dsh-api-session-controller/src/client/contract/sessions.ts:49` |
| 持有会话引用 | `ctx.sessions.retain(sessionId, { source }) → { binding, ready, release() }` | 同上 `sessions.ts:25` |
| 给已存在的会话预填草稿 | `ctx.conversation.input.requestDraftInitialization(binding, options) → 'applied' \| 'preserved' \| 'blocked'` | `dsh-client-ui-conversation/src/client/input/hub.ts:85` |
| 发出消息 | `ctx.remote.session.prompt({ sessionId, content })` | 同上 |
| 左栏全局入口 | `ctx.slots.register({ name: 'sidebar.panellist', id, order, label })` + `main` 键控槽（同 id） | `dsh-client-ui-sidebar/README.md`「Global panel entries」 |
| 输入框上方一条 | `conversation.input.dock`（session 域 list，owner `InputZone = { session: SessionSnapshot, input: InputState }`） | `dsh-client-ui-conversation/src/client/contract/slots.ts:305` |
| 会话头按钮 | `conversation.session.header.actions` | 槽位枚举（同包 `apply.ts`） |
| 右侧栏页签 | `ctx.sidebarRightTabs.register({ id, kind, title, guide })` + `slots.register({ name: 'sidebar.right.pane.tab', key: id })`，body 用 `useTabInfo()` | `dsh-client-ui-sidebar-right/README.md`「Extension seats」 |
| Host HTTP 路由 | `ctx.webServer.register({ kind: 'exact'\|'prefix', path, handler(req,res) \| resource(Request) })` | `dsh-host-webserver/src/index.ts:52` |
| 注册 Agent 工具 | `ctx.inject(['tools'], c => c.tools.register({ name, description, parameters, execute }))` | 社区插件 `dsh-global-todo/lib/index.js:703` |
| 工具调用来源 | `execute(args, exec)` → `exec.agent.session.header.cwd`、`exec.agent.id` | `dsh-global-todo/lib/tools.js:314` |
| Host 工作区查询 | `ctx.workspaceRegistry.list() / get(workspaceId)` → `.path`、`.id` | `dsh-workspace/README.md` |
| prompt 段落 | `ctx.systemPrompt.section({ name, order, text })` | `dsh-system-prompt/README.md:59` |
| 客户端打包格式 | `window.__ModuleLoader__.load({ id, factory: (require) => … })`，手写、零构建 | `dsh-super-kanban/client.js`（同 profile 已装） |

**未核实**：本会话没有 `cordis_inspect_query` 工具，因此上述槽位的**实时注册选项与 props** 未做运行时检查。v0 落地第一步应先用 Inspect 或宿主源码复核 `sidebar.panellist` 的注册形状与 `useTabInfo()` 的返回字段。

---

## 4. 数据模型

单文件 JSON，一条工作项就是一个纯对象（无 class、无 Date、无 undefined），保证能手改、能 diff。

```js
task {
  id: string,                  // 't_' + 8 hex，文件内唯一
  title: string,               // 1–200 字符，trim
  description: string,         // 0–10000 字符，Markdown-ish 纯文本
  workspaceId: string | null,  // 主绑定；null = 未安排
  workspacePath: string,       // 冗余快照，工作区被删也能回看；'' 表示未知
  status: 'open' | 'doing' | 'done' | 'cancelled',   // 只由人迁移
  createdAt: number,           // epoch ms，写一次永不改
  createdBy: 'human',          // 恒为 human（见 §2）
  updatedAt: number,
  updatedBy: 'human' | 'agent',
  startedAt: number | null,    // 第一次开工时间（再开工不覆盖）
  doneAt: number | null,       // 只由人确认完成时写入
  confirmedBy: 'human' | null, // 完成确认者；done 时必有值
  dueAt: string | null,        // ISO-8601，v3 才用于提醒；纯日期按本地当天结束算（见 §8.6）
  tags: string[],              // ≤ 20 个，去重
  sessions: [{                 // 开工/关联过的会话，按时间升序；可多条（并行 agent）
    sessionId: string,
    at: number,
    kind: 'launch' | 'link',   // launch = 由本插件开工；link = 人挂上去
  }],
  items: [{                    // tj_note 那套键盘流子项
    id: string,
    text: string,              // ≤ 500 字符，单行
    doneAt: number | null,     // null = 未完成；时间戳 = 勾选时刻
    doneBy: 'human' | 'agent', // 子项可由 agent 勾选；主项不行
    createdAt: number,
    position: number,          // 0-based
  }],
  completion: {                // 人确认完成时落库；reopen 时清空
    summary: string,
    artifacts: [{ kind: 'file'|'url', value: string, title?: string }],
    sessionId: string,         // 提交该声明的工作
    at: number,                // 人确认的时刻
  } | null,
  review: {                    // Agent 的完成声明，等待人处理
    pending: boolean,          // true = 待确认；人确认/退回后置 null
    at: number,
    by: 'agent',
    sessionId: string,         // 哪个会话声称做完了
    summary: string,
    artifacts: [{ kind: 'file'|'url', value: string, title?: string }],
  } | null,
  activity: [{ at: number, by: 'human'|'agent', kind: string, summary?: string }],
}
```

提案与工作项分开存：提案不是工作项，它的存在只说明"某个会话认为这里该有一条"，等人处理。

```js
proposal {
  id: string,                  // 'p_' + 8 hex
  title: string,
  description: string,
  workspaceId: string | null,  // 由 Agent 的 cwd 反查得到，可被人在接受时改
  workspacePath: string,
  reason: string,              // 为什么建议记这条（一句话）
  sessionId: string,           // 哪个会话提的
  cwd: string,
  createdAt: number,
  by: 'agent',
  state: 'pending' | 'accepted' | 'dismissed',
  resolvedAt: number | null,
  taskId: string | null,       // accepted 时指向新建的 task
}
```

**activity 的 kind 取值（闭集）：** `created`、`updated`、`status`、`started`、`done`、`reopened`、`linked`、`noted`、`archived`、`proposed`、`proposal-accepted`、`proposal-dismissed`、`claim-requested`、`claim-dismissed`。每条保留最近 50 条。

**不变量（测试必须覆盖）：**

1. `createdAt` 只在创建时写入，任何更新路径都不得改写。
2. `status: 'done'` 的记录永不自动删除；只有显式删除才移除，移除记 `activity: archived`。
3. **任何非 `human` 调用都无法创建 `task`**——`create()` 只接受人触发的路由；Agent 唯一的入口是 `propose()`。
4. **`status` 迁移只接受 `actor: 'human'`**；Agent 调用 `status` 变更一律返回 `{ ok:false, code:'needs-human' }`。
5. `done` 只能由人产生；`doneAt` 与 `confirmedBy` 在 `status !== 'done'` 时恒为 `null`。
6. `review.pending === true` 时 `status` 不变（仍是 `doing`），人确认后才落 `done`。
7. `sessions` 只追加不删；`startedAt` 只取第一次 `launch` 的时间。
8. `items[].doneAt` 来回切换都写 activity；`doneBy` 随勾选者变化。

---

## 5. 存储

- 路径：`$DSH_HOME/dsh-tasks/tasks.json`，可由 `config.storePath` 覆盖。
- 文档形状：`{ version: 1, tasks: [...], proposals: [...], archived: [...] }`。
- **原子写**：写 `tasks.json.<pid>.<ts>.tmp` → `fsync` → `rename()` 覆盖。崩溃只会留下旧文件或新文件。
- **串行化**：所有变更走同一条 promise 链 + 一个锁文件，保证读-改-写不被并发覆盖（工具调用、面板保存、两个 Host 进程都算）。
- **宽容加载**：缺 `id` 或 `title` 的记录丢弃；未知 `status` 回落到 `open`；其余条目照常存活。
- **失败要响**：JSON 解析失败或 `version` 超前时抛 `store-corrupt` 并**拒绝写入**——静默重建会毁掉唯一一份数据。
- 不引入 SQLite：单机、千级记录、能手改能 diff，和同类插件保持一致。

---

## 6. Host 半

### 6.1 结构

```
index.js          入口：apply(ctx, config)，串联下面几块
lib/store.js      读写 + 原子写 + 锁
lib/model.js      纯函数：创建/打补丁/状态迁移/不变量校验
lib/service.js    唯一写入路径（工具与路由共用）
lib/routes.js     HTTP 面（webServer.register）
lib/tools.js      7 个工具定义
lib/report.js     聚合查询（日报/周报数据形状）
lib/migrate.js    global_todo → dsh-tasks 迁移
```

### 6.2 服务方法

每个方法都带一个显式的 `actor: 'human' | 'agent'`，由**调用来源**决定，不由参数决定：

| 方法 | actor |
|---|---|
| `create` | 仅 `human`（面板 / 路由） |
| `propose` | 仅 `agent`（工具） |
| `acceptProposal` / `dismissProposal` | 仅 `human` |
| `setStatus`（含 `done` / `reopen` / `cancel`） | 仅 `human` |
| `claimComplete` | 仅 `agent`（写 `review`，不动 `status`） |
| `confirmComplete` / `rejectClaim` | 仅 `human` |
| `applyPatch`（标题/描述/工作区/标签/dueAt） | 两者皆可，记 `updatedBy` |
| `setItems`（子项增删改与勾选） | 两者皆可，记 `items[].doneBy` |
| `linkSession` | 两者皆可 |
| `note` | 两者皆可 |
| `list` / `get` / `report` / `listProposals` | 只读 |
| `remove` | 仅 `human` |

`actor` 判断只有一处（服务入口），路由和工具都不自己判权限——避免出现"面板能删、工具也能删"的漏口。

每个方法返回结果或一个**带原因的显式失败**（`{ ok: false, code, message }`），不抛裸异常给 UI/工具。权限不足的 code 统一为 `needs-human`。

### 6.3 HTTP 面

一个 `prefix` 路由挂在 `/api/dsh-tasks`，内部按 method + path 分发。客户端用**文档相对路径**（`api/dsh-tasks/...`）调用，因为 Web GUI 可能挂在子路径下（`<base href="./">`）。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/list?status=&workspaceId=&q=&scope=workspace\|all` | 列表；`scope=workspace` 需带 `sessionId` 以解析当前工作区 |
| GET | `/get?id=` | 单条 |
| POST | `/create` | 新建（仅人） |
| PATCH | `/update?id=` | 部分更新 |
| POST | `/status?id=` | 状态迁移（仅人） |
| POST | `/confirm?id=` | 确认完成（仅人） |
| POST | `/reject-claim?id=` | 退回完成声明（仅人） |
| POST | `/items?id=` | 覆盖子项列表（面板保存用） |
| POST | `/link-session?id=` | 关联会话 |
| GET | `/proposals` | 待创建提案列表 |
| POST | `/proposal/accept` | 接受提案 → 建工作项（仅人） |
| POST | `/proposal/dismiss` | 驳回提案（仅人） |
| GET | `/report?from=&to=` | 聚合 |
| GET | `/workspaces` | 工作区列表（代理 `workspaceRegistry`，避免客户端直连 Remote） |
| GET | `/session-workspace?sessionId=` | 当前会话所属工作区（dock 条的 scope 解析） |

所有写路由在服务端**默认 `actor: 'human'`**，`propose` / `claimComplete` 不暴露成 HTTP 路由——它们只由 Agent 工具调用，客户端拿不到这个口子。

请求体上限 1 MiB；错误码用真状态码（400/404/413/500），响应体统一 `{ ok, data? , error? }`。

### 6.4 Agent 工具（7 个）

Agent 的工具集里**没有"建"和"结案"**，只有提案、查询、编辑、声明、记录。

| 工具 | 作用 | 要点 |
|---|---|---|
| `task_propose` | 提交一条「待创建提案」 | 用 `exec.agent.session.header.cwd` 反查 `workspaceRegistry` 预填 `workspaceId`/`workspacePath`；返回 `{ ok, proposalId, message: '已提交，等待用户在面板确认' }`。**不建工作项** |
| `task_list` | 查询工作项 | `status` / `workspaceId` / `q` / `limit`；默认只返回活跃项；返回体含 `id`。`withProposals: true` 时附带本会话待决提案的状态 |
| `task_update` | 改标题/描述/工作区/标签/dueAt/子项 | 记 `updatedBy: 'agent'`；**不能改 `status`**（返回 `needs-human`） |
| `task_note` | 追加进展记录 | 追加式，不改 description |
| `task_complete` | 提交完成声明 | **必填 `summary`**，可选 `artifacts`；写 `review`，`status` 不变；返回体明确写"待用户确认，尚未完成" |
| `task_link_session` | 把当前会话挂到某条工作项 | 并行 agent 场景下，让每条工作项都能追溯到所有做过它的会话 |
| `task_report` | 聚合 | `{ from, to }` → 按天/工作区的结构化数据，供 Agent 写周报 |

**工具命名**沿用 `task_*` 前缀，与 DSH 内置 `todo_write`（本会话计划）明确区分。

**工具描述里必须写明**："你不能创建工作项，也不能把工作项标记为完成；你只能提案和声明。"——这条不是文档，是模型唯一会读到的约束。

### 6.5 prompt 指南

注册一段 `systemPrompt.section`（order 取一个外部贡献的合理值，如 9000），讲四件事：

1. **你有两个提案入口，没有写入入口**：想要一条新工作项 → `task_propose`；认为某条做完了 → `task_complete`。两者都只是提交，不要让用户以为已经生效。
2. **什么时候值得提案**：用户交办了一件需要来回几轮、需要产出交付物、或需要跨会话跟进的事。提案的 `reason` 要一句话说清"为什么这件事值得记"。
3. **什么时候不要提案**：一次就能答完的问题、闲聊、纯查询；「要不要做 X」这类待拍板的问题应直接在对话里问，而不是变成一条待处理提案。
4. **并行场景**：如果一条工作项有多个会话参与，各自只报自己那一段，不要替别的会话断言整体完成。

`config.guidance: false` 可整段关掉（工具仍可用）。

---

## 7. 界面

### 7.1 左栏「工作项」+ 整页（主场）

- 入口：`sidebar.panellist` 注册一行（`id` 与 `main` 键控槽一致，如 `dsh-tasks/tasks`）。
- 页面结构：
  - 顶栏第一行：**工作区筛选**（`全部` / `未安排` / 某个具体工作区）、搜索框、「＋ 新建」。
  - **不再有「本工作区 / 全部」两档切换**：主面板是独立页面，不属于任何会话，「本工作区」在这里是伪概念。该概念只保留给会话域入口（v2 的 `conversation.input.dock` 与右侧栏页签），那里才有「当前会话的工作区」。
  - 顶栏第二行：视图切换（按工作区 / 待安排 / 待创建 / 待确认 / 已完成）。「待创建」「待确认」带计数徽标。
  - 主体：按工作区分组的行列表。每行 = 勾选框 + 标题 + 工作区徽标 + 子项 `2/5` + 最近会话标题 + 「开工」按钮。
  - 点行展开详情：描述（可编辑）、子项清单、会话历史、activity 时间线。
- 视觉：**只用宿主主题 token（`--dsw-alias-*`）**，间距/字号/行模式照抄宿主同类列表页。不做彩色毛玻璃。

### 7.2 输入框上方一条（`conversation.input.dock`）

> 已被用户否决并于 fcf03d6 移除（实际使用后认为无用）。不要按本文实现。

一条窄条，两行结构：

```
┌──────────────────────────────────────────────┐
│ [ 本工作区 | 全部 ]                    ＋    │   ← 作用域切换（segmented，滑动指示器）
│ ☐ 修好登录态过期的问题      ⏎ 开工           │   ← 最多 3 条
│ ☐ 给周报加工作区维度                         │
└──────────────────────────────────────────────┘
```

- **两档作用域**：
  - `本工作区`：当前会话 `cwd` → `/session-workspace` 解析出所属工作区 → 该工作区下 `status ∈ {open, doing}` 的项。解析不到工作区时该档隐藏，只留 `全部`。
  - `全部工作区`：跨工作区全部活跃项，按 `updatedAt` 倒序。
- **切换动效**：指示器在 160–200ms 内滑到目标档；内容做同向的轻微位移 + 淡入淡出（新内容从指示器移动方向进入）。`prefers-reduced-motion` 下只做瞬时切换，不加位移。
- 切换选择**持久化**（`localStorage`，键按 profile）：同一次浏览里面板与 dock 共用同一个偏好，默认取 `本工作区`。
- 最多显示 `config.dockMaxItems` 条（默认 3），空则不渲染（`return null`）。
- 点条目 → `ctx.layout.selectPanel('dsh-tasks/tasks')` 切到该面板并定位，不做行内编辑。行内只允许一个动作：`⏎ 开工`；勾选完成只在面板里做（避免在聊天流里误点结案）。

### 7.3 会话头 📝 → 右侧栏页签

- `sidebarRightTabs.register({ id: 'dsh-tasks/panel', kind: 'tasks', title, guide: [{ id: 'tasks', title, description, icon }] })`。
- body 用 `useTabInfo()` 拿到 tab/session，渲染"工作项列表 + 把当前会话挂到某条工作项"；顶部同样有两档作用域切换（与面板共用同一个持久化偏好，动效一致）。
- 该页签允许浮窗（`destination: 'float'`），作为"悬浮便签感"的免费替代。

### 7.4 键盘

页签与面板内（不是全局快捷键，避免和宿主冲突）：`↑/↓` 选行、`Enter` 开工、`⌘⇧X` 切换完成、`Backspace`（空子项）删行、`Escape` 收起详情。

---

## 8. 关键流程

### 8.1 创建（只有人能创建）

工作项只从人的动作产生，三个入口共用 `service.create({ actor: 'human' })`：

1. 面板「＋」或 dock 条的「＋」：只需标题；`workspaceId` 可空（进「待安排」）。dock 里新建时预填当前会话的工作区。
2. 面板里「从当前对话摘录」：取当前会话标题 + 用户最后一条消息首行作为标题，建一条 `open` 项并 `linkSession`。
3. **接受 Agent 的提案**：Agent 调 `task_propose` 后，提案落进「待创建」；人在面板上点「接受」→ 才真正 `create`，点「编辑后接受」→ 可先改标题/工作区/描述。

提案 → 工作项的转换里，`createdAt` 取**接受时刻**（不是提案时刻），并在 activity 里记一条 `proposal-accepted`（带原提案 id 与来源会话），这样周报里"这周新建了几条"统计的是人真正接受的工作项。

### 8.2 绑定工作区

- 面板下拉选（`/workspaces` 路由，显示标题 + 路径尾段）。
- Agent 提案时自动预填（`header.cwd` 精确匹配 `workspaceRegistry` 的 `path`；匹配不到则匹配最长前缀，避免 symlink 造成的不一致）；人在接受时可以改。
- 未绑定项在「待安排」里，开工前必须选工作区（开工按钮置灰并说明原因）。

### 8.3 开工（核心）

```
用户点「开工」（先校验 workspaceId 存在、路径有效，再改状态）
  1. sessionId = await ctx.sessions.create({ workspaceId })
       // 会复用该工作区里的空白会话，不保证新建；以返回值为准
  2. ref = ctx.sessions.retain(sessionId, { source: 'dshTasks' })
     await ref.ready
  3. status: open → doing；startedAt ??= now；sessions.push({ sessionId, at: now, kind: 'launch' })
  4. ctx.uiWorkspace.openSession(sessionId)          // 把会话显示出来
  5. 草稿模式（默认）：
       ctx.conversation.input.requestDraftInitialization(ref.binding, {
         prompt: `<标题>\n\n<描述>` + 子项清单,
         whenDraftExists: 'keep',
       })
     发送模式（config.launchMode = 'send'）：
       ctx.remote.session.prompt({ sessionId, content: [{ type: 'text', text }] })
  6. ref.release()
```

三条约束：

- **先建会话、再改状态**。反过来一旦建会话失败，库里会留下一条"假装开工中"的记录。
- `source` 用插件自己的标签（`dshTasks`）。`SessionReferenceSourceMap` 是可声明合并的，运行期它只是引用计数用的键。
- **降级链（v1 落地时修正）**：第 5 步返回 `'blocked'` 时**不再**退回 `ctx.uiWorkspace.startSession` —— 那会在已经建好并记账的会话之外再开一个，Host 记的还是第一个，属于"更糟的假成功"。`blocked` 记为成功但 `mode: 'opened-without-draft'`（会话已打开，只是没预填，用户手打即可）。只有在 `retain/ready/openSession` 抛错（`open-failed`）时才考虑兜底，而那一档留到真实宿主验证后再决定；无论走哪条，都不要把失败说成"已开工"。
- 失败：`createFailed` 之类的通知由 `uiWorkspace` 自己弹，插件不重复提示；但要在 activity 里记 `status` 变更以便回滚。

### 8.4 完成与确认

| 谁发起 | 结果 |
|---|---|
| **人在面板点勾** | `status: done`、`doneAt = now`、`confirmedBy: 'human'`、`completion` 由人填（可空）；若存在 `review` 一并清掉 |
| **Agent 调 `task_complete`** | 只写 `review = { pending: true, at, by: 'agent', sessionId, summary, artifacts }`；**`status` 不变**（仍是 `doing`），`doneAt` 保持 `null` |
| **人点「确认完成」** | `status: done`、`doneAt = now`、`confirmedBy: 'human'`、`completion` 取自 `review`、`review = null` |
| **人点「退回」** | `review = null`，`status` 保持 `doing`，activity 记 `claim-dismissed` |

两条文案纪律：

- **"待确认"不是"已完成"**。任何界面都不得把 `review.pending` 渲染成完成态；徽标、行样式、列表分组一律用"待你确认"，与 `done` 用不同的视觉。
- **同一工作项收到多个会话的完成声明**（并行 agent 场景）时，`review` 保留最后一条、其余全部落进 activity（`claim-requested`），详情页显示"3 个会话声称完成，其中 2 条待你合并"。人确认的是**这件事**，不是某个会话的声明。

面板「待确认」视图用徽标计数；不占用 `sidebar.toggle.badge`（避免和宿主抢占）。

**子项权限（已确认的规则）：**

- Agent **可以**增删改子项文字，**可以**勾选子项；勾选记 `items[].doneBy = 'agent'`，行上显示"由 agent 勾选"（人勾的不显示）。
- Agent **不可以**把主项置为 `done`。
- 所有子项都被勾完时，面板**不自动**把主项置 `done`，只把该行标成"子项已全部勾选，待你确认完成"——自动完成会绕过闸门。

### 8.5 关联会话

- 人：dock / 页签里「挂到当前会话」→ `linkSession(taskId, sessionId)`，`kind: 'link'`。
- Agent：`task_link_session`，用于把当前会话挂到它参与过的工作项上。并行场景下这就是"谁做过这件事"的凭据。
- 同一会话重复挂不产生重复条目；`/get` 与详情页展示全部关联会话（标题按需从 `ctx.sessions.list` 补）。

### 8.6 周报

`task_report({ from, to })` 返回：

```js
{
  range: { from, to },
  totals: { created, started, done, cancelled },
  byDay: [{ date, created, started, done }],
  byWorkspace: [{ workspaceId, workspacePath, created, done }],
  tasks: [{ id, title, status, createdAt, startedAt, doneAt,
            sessions: [{ sessionId, title, at }],
            artifacts: [{ kind, value }] }],
}
```

插件不渲染图表、不写叙事。使用方式有二：

1. 定时任务（宿主 `schedule` 能力）开一个会话，让 Agent 调 `task_report` 并写成 Markdown 落到工作区。
2. 面板「本周」视图内一个「让 Agent 写周报」按钮：开新会话 + 草稿预填"请根据以下数据写本周周报"。数据由面板先取出塞进 prompt。

### 8.6.1 到期口径（v3 实现，唯一定义在 `lib/due.js`）

- 四档：`none` / `upcoming` / `today` / `overdue`；`done` / `cancelled` 恒为 `none`，不可解析的 `dueAt` 也是 `none`（坏日期当"没填"，不抛错）。
- **带时间**的 `dueAt`（ISO 含 `T`）按时刻比：`dueAt < now` → overdue；`now ≤ dueAt ≤ now + soonMs` → today；再远 → upcoming。`dueAt === now` 是 today，不是 overdue。
- **纯日期**的 `dueAt`（`YYYY-MM-DD`，无时间部分）按**日粒度**：视为**本地时区当天 23:59:59.999** 到期。当天整天都是 today，过了本地零点才 overdue。理由：用户填的是「哪天到期」，按 UTC 零点的时刻语义在 UTC+8 会让它从当天 08:00 起就逾期。
- `dueState` 是纯函数：`now` 只从参数来，不读时钟（本地时区的日期构造不读时钟）。
- `leadMs` 只决定"提前多久开始提醒"，不改变 `state`；`/due` 允许比面板默认更大的 `leadMs`，所以 `upcoming` 也必须有自己的文案（面板四档各有说法）。

### 8.7 多 agent 并行的预留（本期不实现）

用户明确预期：一条需求后期会被拆给多个 agent 同时做。正因为如此，"创建与结案只在人手里"不是保守，而是**让并行变简单**——多个 agent 不需要互相协调谁有权结案，它们各自报进度，人在一个地方点头。

本期的模型已经够支撑这件事：`sessions[]` 可多条、`items[].doneBy` 区分勾选者、`review` 接受多来源声明。以下是**只留位置、不做 UI** 的字段：

- `items[].sessionId?: string` —— 某条子项指派给哪个会话（未来的拆解动作）
- `items[].claim?: { at, sessionId, summary }` —— 子项级完成声明，人批量确认

明确不做：自动拆解需求、agent 之间传递任务、抢占式分配、子项级权限系统。

---

## 9. 配置（`cordis.patch.yml` 的 `config`）

```yaml
- insert:
    - id: dsh-tasks
      name: 'dsh-tasks'
      config:
        storePath: ''            # 空 = $DSH_HOME/dsh-tasks/tasks.json
        launchMode: 'draft'      # 'draft' | 'send'
        guidance: true           # 是否注入 prompt 指南
        toolGroups: 'all'        # 'all' | 'core' | 'none'
        activityLimit: 50
        dockMaxItems: 3
        defaultScope: 'workspace' # 'workspace' | 'all'，面板与 dock 的初始作用域
```

未知取值要 `logger.warn` 并按默认值处理，不能静默失败。

**没有"关闭人工闸门"的配置项。** 创建与确认只能由人，这是产品规则而不是可调参数（见 §2）。

---

## 10. 错误处理

| 场景 | 处理 |
|---|---|
| `tasks.json` 解析失败 / version 超前 | 抛 `store-corrupt`，**拒写**，面板顶部红条 + 「打开文件位置」 |
| 锁文件陈旧（进程崩溃） | 超过 10s 视为过期并回收，记一条 warning |
| `webServer` 不存在（精简组合） | 插件仍加载，面板显示"当前组合无 HTTP 面"，工具照常可用 |
| `uiWorkspace` 不存在 | 「开工」按钮置灰并说明；工作项管理不受影响 |
| 工作区被删除（`path` 不存在） | 行上标「工作区已失效」，开工按钮置灰，提供"重新绑定" |
| `startSession` 因工作区未就绪失败 | 不改 `status`（先校验再改），提示重试 |
| 工具参数非法 | 返回 `{ ok:false, code:'bad-request', message }`，不抛异常 |
| Agent 试图创建或改 `status` | 返回 `{ ok:false, code:'needs-human' }`，并在 activity 里留一条 `updated` 拒绝记录（便于发现模型在越权） |
| 提案堆积（同一会话 10 分钟内提了 5 条以上） | 不拒绝（拒绝会让模型改用别的方式），但在面板「待创建」上提示"来自会话 xxx 的 5 条提案"，并允许一键全部驳回 |
| 并发写 | 串行链 + 锁文件，后到者重读后合并 |

---

## 11. 与 `dsh-global-todo` 的迁移

当前 profile 内数据：`$DSH_HOME/global-todo/todos.json`，`version 2`，**4 条 open、1 条 trash**。

`lib/migrate.js` 做一次性只读迁移：

| global_todo 字段 | dsh-tasks |
|---|---|
| `title` / `description` | 同名 |
| `status`（`open`/`doing`/`done`/`cancelled`） | 同名 |
| `createdAt` / `updatedAt` / `doneAt` | 同名 |
| `dueAt` / `tags` | 同名 |
| `originDir` | 反查 `workspaceRegistry` → `workspaceId` + `workspacePath`；查不到留空（进「待安排」） |
| `sessionId` / `originSessionId` | `sessions[]`，`kind: 'link'` |
| `notes` / `activity` | 各取最后 20 条，`kind: 'noted'` / `imported` |
| `review` / `completion` | 原样搬（若 pending 仍保留） |
| 其余字段 | 丢弃 |

迁移**只读源文件、不删除**；跑完输出一份报告（成功 N 条、因缺 title 跳过 M 条）。卸载 `dsh-global-todo` 由用户手动决定，插件不代劳。

---

## 12. 安全

- HTTP 面只服务本机页面：校验 `Origin`/`Host`（回环）或依赖 Host 的连接围栏；无凭据的本地进程请求一律拒绝写操作。
- 请求体上限 1 MiB，路径参数白名单校验，`id` 必须匹配 `^t_[0-9a-f]{8}$`。
- 不开 shell、不读工作区以外的文件；`artifacts` 里的文件路径仅作展示，访问时校验存在性。
- Client 半不读其它插件的 DOM/样式表，不追加 `document.body`。

---

## 13. 测试与验收

| 层 | 内容 |
|---|---|
| Host 单测（`node --test`） | store 原子写/锁/损坏拒写；model 的八条不变量（重点：`actor:'agent'` 调 `create`/`setStatus` 必须失败）；`applyPatch` 不改 `createdAt`；`claimComplete` 不动 `status`；report 聚合正确 |
| 路由测试 | 起一个内存 http server，覆盖 400/404/413 与 `{ok}` 形状；所有写路由默认 `actor: 'human'` |
| 工具测试 | 参数校验、`exec.agent` 缺失时降级为"未知来源"、提案自动带工作区、**越权调用被拒** |
| 客户端手测清单 | 见下方每期验收 |

**每期验收（必须在真实 GUI 里走一遍，不以"装上了"为准）：**

- v0：装好后新开会话 → 左栏出现「工作项」→ 建 3 条 → 重启 DSH → 数据还在。
- v1：任一条绑工作区 → 点开工 → 对话已打开、输入框已填好 → 面板显示 `doing` 与开工时间。
- v2：对 Agent 说"把这件事记一下" → 对话框里**没有**新工作项，面板「待创建」出现一条 → 接受后成为工作项且 `createdAt` 是接受时刻；Agent 调 `task_complete` → 面板出现「待你确认」且状态仍是 `doing` → 人确认后才变 `done`；dock 条的两档切换有动效，且 `本工作区` 与 `全部` 的条数不同。
- v3：到点提醒出现一次且只出现一次；`task_report` 跑出上周数据；迁移 4 条后与原清单逐条比对。

---

## 14. 分期

| 期 | 范围 | 交付物 |
|---|---|---|
| **v0** | 包骨架、store、model（含 actor 闸门）、service、`/api` 路由、左栏面板（增删改查） | 可安装、可重启、数据不丢；Agent 无法创建/结案已经被单测钉住 |
| **v1** | 工作区绑定、开工（草稿模式）、子项清单与键盘流、activity、面板/dock 的两档作用域与切换动效 | 完整"建 → 绑 → 开工"闭环 |
| **v2** | 7 个工具 + guidance + 提案队列（待创建）+ 完成声明队列（待确认）+ dock 条 + 右侧栏页签 + 挂会话 | Agent 只能提案/声明，人一键处理 |
| **v3** | 提醒、`task_report`、迁移命令、卸载 `dsh-global-todo` | 出第一份周报 |

每期结束都要更新本文档的"状态"与"机制依据"（宿主升级后接口可能变）。

---

## 15. 目录结构（规划）

```
tj_reminder/
├── package.json          # dsh.bundle.patch + dsh.client
├── cordis.patch.yml
├── index.js              # Host 入口（apply/inject/Config）
├── client.js             # 浏览器半（手写，__ModuleLoader__ 格式）
├── lib/                  # store / model / service / routes / tools / report / migrate
├── locale/{zh,en}.json   # meta.title / meta.description / UI 文案
├── icon.svg
├── docs/
│   ├── DETAIL.md         # 插件管理器详情页
│   └── superpowers/specs/2026-11-26-dsh-tasks-design.md
└── test/                 # node --test
```

---

## 16. 风险与待确认

| # | 风险 | 应对 |
|---|---|---|
| R1 | 槽位实时注册形状未经运行时检查 | v0 第一步用 Inspect 复核；若 `sidebar.panellist` 形状有变，先调整面板再写页面 |
| R2 | `ctx.uiWorkspace` 在精简组合里可能不存在 | 能力检测 + 按钮置灰 + 明确文案，不整个插件崩 |
| R3 | 第 5 步的时序：`openSession` 之后对话壳是否已能接收草稿（hub 只要求"持有 binding"，不要求已挂载，但未实测） | v1 第一步就在真实 GUI 里验证；`'blocked'` 或抛错时按 §8.3 的降级链走，功能不会断 |
| R4 | 面板工作量（列表/详情/键盘/筛选）容易失控 | v0 只做扁列表 + 详情抽屉；看板、筛选、搜索按 v2 再说 |
| R5 | 卸载 `global_todo` 后，本会话里已有的 `global_todo_*` 工具消失 | 迁移完成并验证一轮周报后再卸；卸载前把这份 spec 的迁移清单留档 |
| R6 | 两个 Host 进程同时写 | 锁文件 + 串行链；写冲突时后到者重读合并而不是覆盖 |
| R7 | 加了人工闸门后，Agent 可能"干脆不提了"，或用户嫌每次都要点接受很烦 | 提案的返回文案要明确"已提交，等你在面板确认"；面板「待创建」用徽标提醒；guidance 明确"该提就提，只是由人拍板"。若实测摩擦过大，可加"同类提案合并"（同一会话同一工作区只保留最新一条），但**不放开自动接受** |
| R8 | dock 两档切换的动效做过头会干扰输入（它就在输入框正上方） | 动效只做指示器滑动 + 内容淡入（≤200ms），不做位移弹跳；`prefers-reduced-motion` 直接关掉；切换后不抢焦点 |

R3 是唯一需要在 v1 开工前再确认一次的设计缺口，其余都有退路。

---

## 17. 附：为什么不是"再来一个便签"

tj_note 把"记录"当作目的；本插件把"记录"当作开工的凭据。差别体现在三处：每条记录必须有可执行的下一步（绑定工作区 → 开工）、**创建与完成都只能由人拍板**（Agent 只提案、只声明）、所有时间戳最终服务于一份周报。任何偏离这三点的需求，都应先判断它是否属于 §2 的非目标。
