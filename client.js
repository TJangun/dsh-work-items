/**
 * dsh-tasks — client half.
 *
 * Self-registering lazy factory for `window.__ModuleLoader__`. Constraints kept
 * on purpose:
 *
 *  - only `react` is required; no other Harness client package is imported;
 *  - colours come from `--dsw-alias-*` tokens so both themes work;
 *  - everything is registered inside `apply` through `ctx.slots.inject` /
 *    `ctx.effect`, each of which hands back a disposer;
 *  - the data channel is the host's document-relative `api/dsh-tasks/*`;
 *  - every visible string comes from the inline dictionaries below, chosen by
 *    `resolveLang(ctx)` — the bundle cannot read `locale/*.json`, so the two
 *    dictionaries are duplicated here on purpose.
 *
 * The locale namespace is registered with the host's locale runtime so the
 * dictionaries are inspectable by the shell, but rendering never depends on
 * that registration succeeding: `resolveLang` falls back to Chinese when the
 * locale service is missing or answers a shape this file does not know.
 *
 * @module dsh-tasks/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-tasks',

  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useCallback, useRef } = React

    const SLOT_ID = 'dsh-tasks/tasks'
    /**
     * 右侧栏那个「把这段对话挂到工作项」页签的三样 id，必须是同一个值：
     * 页签类型的 `id`、body 槽位的 `key`、以及会话头按钮 `openTab` 的那个 `kind`。
     */
    const LINK_TAB_ID = 'dsh-tasks/panel'
    const LINK_TAB_KIND = 'dsh-tasks'
    const LOCALE_NS = 'dsh-tasks'
    const API = 'api/dsh-tasks'

    // ------------------------------------------------------- inline dictionaries

    const zh = {
      'entry.label': '工作项',
      'panel.title': '工作项',
      'panel.create': '新建工作项',
      'panel.placeholder': '新工作项，回车保存',
      'panel.add': '添加',
      'panel.loading': '正在读取工作项…',
      'panel.retry': '重试',
      'row.markDone': '标记为完成',
      'row.markOpen': '标记为未完成',
      'row.awaitingReview': '待你确认',
      'row.jumpToReview': '去待确认里看',
      'row.delete': '删除',
      'row.start': '开工',
      'row.starting': '开工中…',
      'row.workspace': '工作区：{title}',
      'launch.workspaceRequired': '先给这条工作项选一个工作区',
      'launch.recordFailed': '会话已创建（{sessionId}），但记账失败：{reason}',
      'launch.failed': '开工失败：{message}',
      'launch.noSessions': '这个页面里没有会话服务，无法开工',
      'launch.partial': '已开工，但会话没有预填草稿（{mode}）',
      'launch.unavailableDone': '这条工作项已经结束，不能再开工',
      'workspace.label': '工作区',
      'workspace.any': '全部',
      'workspace.noneFilter': '未安排',
      'workspace.unassigned': '待安排',
      'workspace.none': '（未知工作区）',
      'workspace.empty': '宿主还没有工作区，先在左侧添加一个项目目录',
      // 改完工作区后那一条从当前筛选里走了：说清去了哪、在哪个筛选下看不到它。
      'workspace.movedOut': '已改到「{name}」，在「{filter}」筛选下看不到它',
      'workspace.movedOutJump': '切到「{name}」',
      // v6 行上的多选面板：一个按钮展开成浮层，勾选即时生效、面板不关。
      'workspace.panel': '这条工作项挂在哪些工作区',
      'workspace.done': '完成',
      'workspace.primary': '主',
      'workspace.primaryTitle': '主工作区：开工用它开',
      'workspace.more': '，另有 {n} 个',
      'proposals.accept': '接受',
      'proposals.dismiss': '驳回',
      'proposals.reason': '理由：{reason}',
      'proposals.session': '来自会话 {id}',
      'view.label': '视图',
      'view.active': '进行中',
      'view.queue': '待创建',
      'view.review': '待确认',
      'view.done': '已完成',
      'view.count': '，{n} 条待处理',
      'view.empty.active': '没有在进行中的工作项。按「＋」建一条。',
      'view.empty.queue': '没有待创建的提案。Agent 提的提案会出现在这里，等你接受或驳回。',
      'view.empty.review': '没有待确认的完成声明。',
      'view.empty.done': '还没有已完成的工作项。',
      'review.summary': '完成声明：{summary}',
      'review.session': '来自会话 {id}',
      'review.noSummary': '（没有附说明）',
      'review.confirm': '确认完成',
      'review.reject': '退回',
      'detail.claims': '{n} 个会话声称完成，其中 {m} 条待你合并',
      'error.write': '操作失败：{message}',
      'error.read': '读取失败：{message}',
      'error.writeThenRead': '操作失败：{write}；随后读取也失败：{read}',
      'boundary.title': '面板出错了：{message}',

      // v3 到期提醒条：面板内、列表上方，一条也不浮在上面。
      'due.label': '到期提醒',
      'due.overdue': '逾期 {days} 天',
      'due.overdueToday': '逾期',
      'due.today': '今天到期',
      'due.upcoming': '即将到期',
      'due.ack': '知道了',
      'due.more': '+{n}',
      'due.notify': '开启通知',
      'due.notifyDenied': '浏览器没有给通知权限',
      'due.notifyBody': '{title} · {state}',

      // v3/v4「总结」视图：纯文本，不做图表（spec §2）。数字全部来自
      // `GET /report`（口径在 lib/report.js），这里只管怎么显示。
      // 显示名是「总结」；key 前缀仍是 `week`（原因见 `VIEW_KEYS` 上的注释）。
      'view.week': '总结',
      'week.loading': '正在统计…',
      'week.created': '新建',
      'week.started': '开工',
      'week.done': '完成',
      'week.cancelled': '取消',
      'week.stock': '存量：进行中 {n}',
      'week.alive': '存活 {n}',
      'week.aliveHint': '到区间末尾仍未结束的工作项',
      'week.scope': '统计范围：全部工作区',
      'week.empty': '这段时间还没有动静',
      'week.idle': '选一个时间范围，点「生成总结」',
      'week.col.date': '日期',
      'week.col.workspace': '工作区',
      'week.col.alive': '存活',
      'week.range.from': '从',
      'week.range.to': '到',
      'week.range.generate': '生成总结',
      'week.range.invalid': '「从」不能晚于「到」',
      'week.table.day': '按天',
      'week.table.workspace': '按工作区',
      'week.write': '让 Agent 写总结',
      'week.writing': '正在开写总结的会话…',
      'week.noSessions': '这个页面里没有会话服务，写不了总结',
      // v5：写总结的会话落在哪个工作区。**要说出来**：默认工作区与 summary
      // 工作区对人来说不是一回事，认不出时更得说清、并告诉他该建一个。
      'week.written': '已在新会话里写好总结草稿（工作区：{name}）',
      'week.writtenDefault': '已在新会话里写好总结草稿（默认工作区）',
      'week.failed': '写总结失败：{message}',
      'week.noSummaryWorkspace': '未找到名为 summary 的工作区，总结会落到默认工作区',
      // v4 Task 3：交给 Agent 的那段简报。**只给聚合与标题**——整份 report JSON
      // （每条会话、产出、activity）又长又吵，Agent 要的是"这段时间有哪些事"。
      // 每行 ≤1200 字符，形状见 `buildSummaryPrompt`。
      'week.prompt.title': '请总结 {from} 至 {to} 的工作（闭区间，首尾都算）。',
      'week.prompt.numbers': '数字：新建 {created} · 开工 {started} · 完成 {done} · 取消 {cancelled} · 到期末仍未结束 {alive}',
      'week.prompt.alive': '仍在进行（{n}）：{titles}',
      'week.prompt.done': '已完成（{n}）：{titles}',
      'week.prompt.cancelled': '已取消（{n}）：{titles}',
      'week.prompt.more': '……还有 {n} 条',
      'week.prompt.ask': '要求：不超过 150 字，先一句话结论，再列 2-3 条要点，不要复述数字。',

      // 会话 ↔ 工作项：会话头上的一个入口，右侧栏里的一个页签。
      'header.link': '工作项',
      'header.linkTitle': '把这段对话挂到工作项',
      'link.title': '把这段对话挂到工作项',
      'link.loading': '正在读工作项…',
      'link.empty': '还没有工作项。先去工作项面板建一条。',
      'link.action': '挂到这',
      'link.linked': '已挂',
      'link.linking': '挂上中…',
      'link.unlink': '取消挂',
      'link.unlinking': '取消中…',
      'link.unlinkFailed': '取消挂载失败：{message}',
      'link.failed': '挂上失败：{message}',
      'link.noSession': '无法确定当前会话，这条页签不知道该挂哪个对话。换个对话再试。',
      'link.session': '当前对话：{id}',

      // 详情抽屉。键名 `activity.*` 的取值来自 `kind`（见 `activityLabel`）；
      // model.js 里真正会落盘的是 claim-requested / claim-dismissed 与
      // proposal-accepted，其余（含 brief 列的 claimed/status）留给旧数据与 v2。
      'detail.description': '描述',
      'detail.descriptionPlaceholder': '补一句这件事的背景…',
      'detail.noDescription': '还没有描述。',
      'detail.hint': '失焦或 ⌘/Ctrl+Enter 保存',
      'detail.items': '子项（{done}/{total}）',
      'detail.itemsEmpty': '还没有子项。回车加一行。',
      'detail.itemPlaceholder': '子项，回车加一行',
      'detail.addItem': '加一条子项',
      'detail.removeItem': '删除这条子项',
      'detail.sessions': '会话（{n}）',
      'detail.sessionsEmpty': '还没有会话',
      'detail.activity': '时间线',
      'detail.activityEmpty': '还没有记录',
      'detail.expand': '展开详情',
      'detail.collapse': '收起详情',
      'detail.summary.human': '你',
      'detail.summary.agent': 'Agent',
      'detail.itemHint': '回车加一行，空行退格删除，↑/↓ 换行',
      'detail.itemTicked': '勾选 {id}',
      'detail.itemUnticked': '取消 {id}',
      'activity.created': '创建',
      'activity.updated': '修改',
      'activity.status': '状态变更',
      'activity.started': '开工',
      'activity.done': '完成',
      'activity.linked': '挂上会话',
      'activity.unlinked': '取消挂载会话',
      'activity.noted': '备注',
      'activity.claimed': '声称完成',
      'activity.archived': '归档',
      'activity.claim-requested': '声称完成',
      'activity.claim-dismissed': '完成声明被退回',
      'activity.proposal-accepted': '由提案创建',
    }

    const en = {
      'entry.label': 'Work items',
      'panel.title': 'Work items',
      'panel.create': 'New work item',
      'panel.placeholder': 'New work item, press Enter to save',
      'panel.add': 'Add',
      'panel.loading': 'Loading work items…',
      'panel.retry': 'Retry',
      'row.markDone': 'Mark as done',
      'row.markOpen': 'Mark as not done',
      'row.awaitingReview': 'Awaiting your confirmation',
      'row.jumpToReview': 'See it under Awaiting confirmation',
      'row.delete': 'Delete',
      'row.start': 'Start',
      'row.starting': 'Starting…',
      'row.workspace': 'Workspace: {title}',
      'launch.workspaceRequired': 'Pick a workspace for this work item first',
      'launch.recordFailed': 'Session {sessionId} was created, but recording it failed: {reason}',
      'launch.failed': 'Could not start: {message}',
      'launch.noSessions': 'This page has no session service, so it cannot start anything',
      'launch.partial': 'Started, but the session has no prefilled draft ({mode})',
      'launch.unavailableDone': 'This work item is already closed and cannot be started',
      'workspace.label': 'Workspace',
      'workspace.any': 'All',
      'workspace.noneFilter': 'Unassigned',
      'workspace.unassigned': 'Unassigned',
      'workspace.none': '(unknown workspace)',
      'workspace.empty': 'No workspaces yet — add a project folder in the sidebar first',
      'workspace.movedOut': 'Moved to {name}; it is not visible under the {filter} filter',
      'workspace.movedOutJump': 'Show {name}',
      'workspace.panel': 'Workspaces this item is bound to',
      'workspace.done': 'Done',
      'workspace.primary': 'Main',
      'workspace.primaryTitle': 'Main workspace: starting opens a session here',
      'workspace.more': ', {n} more',
      'proposals.accept': 'Accept',
      'proposals.dismiss': 'Dismiss',
      'proposals.reason': 'Why: {reason}',
      'proposals.session': 'From session {id}',
      'view.label': 'Views',
      'view.active': 'In progress',
      'view.queue': 'Proposed',
      'view.review': 'Awaiting confirmation',
      'view.done': 'Done',
      'view.count': ', {n} waiting',
      'view.empty.active': 'Nothing in progress. Press + to add one.',
      'view.empty.queue': 'No pending proposals. What an agent proposes lands here for you to accept or dismiss.',
      'view.empty.review': 'No completion claims waiting for you.',
      'view.empty.done': 'Nothing is done yet.',
      'review.summary': 'Claim: {summary}',
      'review.session': 'From session {id}',
      'review.noSummary': '(no summary given)',
      'review.confirm': 'Confirm done',
      'review.reject': 'Send back',
      'detail.claims': '{n} sessions claimed completion, {m} awaiting your merge',
      'error.write': 'Action failed: {message}',
      'error.read': 'Could not load: {message}',
      'error.writeThenRead': 'Action failed: {write}; then loading also failed: {read}',
      'boundary.title': 'Panel crashed: {message}',

      // v3 reminder bar: inside the panel, above the list — never a floating layer.
      'due.label': 'Due soon',
      'due.overdue': '{days} days overdue',
      'due.overdueToday': 'Overdue',
      'due.today': 'Due today',
      'due.upcoming': 'Due soon',
      'due.ack': 'Got it',
      'due.more': '+{n}',
      'due.notify': 'Turn on notifications',
      'due.notifyDenied': 'The browser did not grant notification permission',
      'due.notifyBody': '{title} · {state}',

      // v3/v4 summary view: a plain-text report, no charts (spec §2). Every number
      // comes from `GET /report` (the rules live in lib/report.js). The display
      // name is "Summary"; the key prefix stays `week` (see the note beside
      // `VIEW_KEYS`).
      'view.week': 'Summary',
      'week.loading': 'Counting…',
      'week.created': 'Created',
      'week.started': 'Started',
      'week.done': 'Done',
      'week.cancelled': 'Cancelled',
      'week.stock': 'In progress: {n}',
      'week.alive': 'Still open: {n}',
      'week.aliveHint': 'Work items still unfinished when the range ended',
      'week.scope': 'Scope: all workspaces',
      'week.empty': 'Nothing happened in this range',
      'week.idle': 'Pick a date range, then press Generate',
      'week.col.date': 'Date',
      'week.col.workspace': 'Workspace',
      'week.col.alive': 'Open',
      'week.range.from': 'From',
      'week.range.to': 'To',
      'week.range.generate': 'Generate',
      'week.range.invalid': 'From cannot be later than To',
      'week.table.day': 'By day',
      'week.table.workspace': 'By workspace',
      'week.write': 'Have an agent write the summary',
      'week.writing': 'Opening a session for the summary…',
      'week.noSessions': 'This page has no session service, so it cannot write the summary',
      // v5: say which workspace the summary session lands in.
      'week.written': 'The summary draft is in a new session (workspace: {name})',
      'week.writtenDefault': 'The summary draft is in a new session (default workspace)',
      'week.failed': 'Could not write the summary: {message}',
      'week.noSummaryWorkspace': 'No workspace named summary was found, so summaries go to the default workspace',
      // v4 Task 3: the brief an agent gets. Aggregates and titles only.
      'week.prompt.title': 'Summarize the work from {from} to {to} (inclusive range, both ends).',
      'week.prompt.numbers': 'Numbers: created {created} · started {started} · done {done} · cancelled {cancelled} · still open at the end {alive}',
      'week.prompt.alive': 'Still open ({n}): {titles}',
      'week.prompt.done': 'Done ({n}): {titles}',
      'week.prompt.cancelled': 'Cancelled ({n}): {titles}',
      'week.prompt.more': '…and {n} more',
      'week.prompt.ask': 'Requirements: at most 150 words. One-sentence conclusion first, then 2-3 bullet points. Do not restate the numbers.',

      // Session ↔ work item: one entry in the session header, one sidebar tab.
      'header.link': 'Work item',
      'header.linkTitle': 'Link this conversation to a work item',
      'link.title': 'Link this conversation to a work item',
      'link.loading': 'Loading work items…',
      'link.empty': 'No work items yet. Create one in the work items panel first.',
      'link.action': 'Link here',
      'link.linked': 'Linked',
      'link.linking': 'Linking…',
      'link.unlink': 'Unlink',
      'link.unlinking': 'Unlinking…',
      'link.unlinkFailed': 'Could not unlink: {message}',
      'link.failed': 'Could not link: {message}',
      'link.noSession': 'This tab cannot tell which conversation it belongs to. Switch to another conversation and try again.',
      'link.session': 'This conversation: {id}',

      // Detail drawer. The `activity.*` keys are looked up by `kind`; an
      // unknown kind renders as itself (see `activityLabel`).
      'detail.description': 'Description',
      'detail.descriptionPlaceholder': 'What is this about?',
      'detail.noDescription': 'No description yet.',
      'detail.hint': 'Saves on blur or ⌘/Ctrl+Enter',
      'detail.items': 'Sub-items ({done}/{total})',
      'detail.itemsEmpty': 'No sub-items yet. Press Enter to add one.',
      'detail.itemPlaceholder': 'Sub-item, Enter for a new row',
      'detail.addItem': 'Add a sub-item',
      'detail.removeItem': 'Remove this sub-item',
      'detail.sessions': 'Sessions ({n})',
      'detail.sessionsEmpty': 'No sessions yet',
      'detail.activity': 'Timeline',
      'detail.activityEmpty': 'Nothing recorded yet',
      'detail.expand': 'Show details',
      'detail.collapse': 'Hide details',
      'detail.summary.human': 'You',
      'detail.summary.agent': 'Agent',
      'detail.itemHint': 'Enter adds a row, Backspace removes an empty one, ↑/↓ move',
      'detail.itemTicked': 'Ticked {id}',
      'detail.itemUnticked': 'Unticked {id}',
      'activity.created': 'Created',
      'activity.updated': 'Edited',
      'activity.status': 'Status changed',
      'activity.started': 'Started',
      'activity.done': 'Done',
      'activity.linked': 'Session linked',
      'activity.unlinked': 'Session unlinked',
      'activity.noted': 'Note',
      'activity.claimed': 'Claimed done',
      'activity.archived': 'Archived',
      'activity.claim-requested': 'Claimed done',
      'activity.claim-dismissed': 'Claim sent back',
      'activity.proposal-accepted': 'Created from a proposal',
    }

    const DICTS = { zh, en }

    /**
     * Resolve the active language defensively: the locale snapshot shape is the
     * host's business, and an unrecognised value must fall back, not throw.
     *
     * @param {object} [ctx]
     * @returns {'zh' | 'en'}
     */
    function resolveLang(ctx) {
      try {
        const locale = service(ctx, 'locale')
        const snapshot = locale?.getLocale?.() ?? locale?.getSnapshot?.()
        const raw = snapshot?.active ?? snapshot?.locale ?? snapshot?.id ?? snapshot?.language ?? snapshot?.current ?? ''
        const text = typeof raw === 'string' ? raw.toLowerCase() : ''
        if (text.startsWith('zh')) return 'zh'
        if (text.startsWith('en')) return 'en'
      } catch {
        /* fall through to the default */
      }
      // No readable snapshot: the plugin is documented in Chinese first, so
      // Chinese is the fallback rather than the host's English default.
      return 'zh'
    }

    /**
     * @param {'zh' | 'en'} lang
     * @param {string} key
     * @param {Record<string, string | number>} [params]
     * @returns {string}
     */
    function translate(lang, key, params) {
      let out = DICTS[lang]?.[key] ?? DICTS.zh[key] ?? key
      for (const [name, value] of Object.entries(params ?? {})) {
        out = out.replace(`{${name}}`, String(value))
      }
      return out
    }

    const activeLang = () => resolveLang(ctxRef.current)
    const t = (key, params) => translate(activeLang(), key, params)

    /**
     * The ctx of the last `apply`. `apply` runs once per plugin life, and the
     * slot occupants are rendered long after, so the reference is kept here
     * rather than threaded through props.
     */
    let ctxRef = { current: undefined }

    /**
     * 读一个宿主服务。
     *
     * cordis 的 ctx 是个代理：**没在 `inject` 里声明的服务，取属性会抛**
     * （`cannot get property "uiWorkspace" without inject`），而不是返回
     * `undefined`。所以 `ctx?.uiWorkspace` 救不了——`?.` 保护不了"取值本身
     * 就抛"的情况。`ctx.get(name)` 才是安全取值：服务不在这个组合里就答
     * `undefined`。
     *
     * 反过来把服务写进 `inject` 也不行：精简组合缺一个服务就会让插件**整个
     * 不激活**（面板直接消失），而我们只在用户点击时才需要它们。
     *
     * @param {object} [ctx]
     * @param {string} name
     * @returns {unknown} 服务实例，或 `undefined`
     */
    function service(ctx, name) {
      try {
        return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
      } catch {
        // 连 `ctx.get` 都不是函数或它自己抛了：当作没有这个服务。
        return undefined
      }
    }

    /**
     * 等宿主能力就绪再干活。
     *
     * **不要在 `apply` 里 `service(ctx, name)` 一下就当结论**：我们的客户端插件
     * 完全可能比 `ui-sidebar-right` 先激活，那一刻 `sidebarRight` 还是 undefined，
     * 而它随后就出现了 —— 一次性的快照会让"会话头按钮"和"右侧栏页签"永远不注册
     * （用户实测：对话页上的按钮就是不见了）。
     *
     * `ctx.inject` 是响应式的：能力出现才回调；宿主/测试替身没有 `inject` 时退回
     * 一次性判断，行为与以前一致。
     */
    function whenReady(ctx, names, run) {
      try {
        if (typeof ctx?.inject === 'function') {
          ctx.inject(names, run)
          return
        }
      } catch {
        /* 探测失败就按"没有"处理 */
      }
      if (names.every((name) => service(ctx, name) !== undefined)) run(ctx)
    }

    // ------------------------------------------------------------------ HTTP

    const request = async (path, init) => {
      let response
      try {
        response = await fetch(`${API}/${path}`, { cache: 'no-store', ...init })
      } catch (reason) {
        // A network failure is still a user-visible failure: surface it with the
        // path so the message says which call broke, not just "Failed to fetch".
        throw new Error(`${path}: ${String(reason?.message ?? reason)}`)
      }
      const body = await response.json().catch(() => null)
      if (body === null || body.ok !== true) {
        const detail = body?.error?.message || body?.error?.code || `HTTP ${response.status}`
        throw new Error(detail)
      }
      return body.data
    }

    const api = {
      list: () => request('list'),
      // 把一段对话挂到一条工作项上。actor 由 Host 固定成 human（见 routes.js）：
      // 这个写只能由**人**点出来的按钮发起，页面里没有别的入口。
      linkSession: (id, sessionId, workspace = undefined) => request(`link-session?id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // v6：带上这段对话所属的工作区，Host 会把它**并进**这条工作项的列表
        // （已存在不重复加，也不动主工作区）。算不出工作区就不带这两个字段，
        // 请求与以前一字不差。
        body: JSON.stringify(workspace === null || workspace === undefined
          ? { sessionId }
          : { sessionId, workspaceId: workspace.id, workspacePath: workspace.path }),
      }),
      // 挂错了要能摘。同样只由人点出来的按钮发起；会话 id 走 body（与挂上对称），
      // 工作项 id 走查询串。
      unlinkSession: (id, sessionId) => request(`unlink-session?id=${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }),
      proposals: () => request('proposals'),
      // The Host's workspace registry, proxied by our own surface. It answers
      // 503 when there is no registry at all, so every caller must tolerate a
      // failure here without losing the task list.
      workspaces: () => request('workspaces'),
      // 到期提醒。判定在 Host（`lib/due.js`），这里只把**用户自己的时钟**递过去：
      // Host 可能在别的时区，问"现在到期了吗"的人用的是他眼前的时钟。
      // `leadMs` 必须显式给：Host 那边缺省 0，只报已经逾期的，「今天到期」不出现。
      // 读失败由调用方吞掉（提醒条读不到就不显示，不进错误横幅）。
      due: (now) => request(`due?now=${encodeURIComponent(String(now))}&leadMs=${DUE_LEAD_MS}`),
      // 总结。v4 起区间由人**选**（两个日期输入，「生成总结」触发）：`from` / `to`
      // 是 `YYYY-MM-DD`，Host 的 `resolveRange` 把它们各归成整天（闭区间，首尾都算）。
      // 不带区间就是不传参数、走 Host 的缺省 7 天——浏览器不自己算一套天数。
      // 纯读，没有第二条写路径。
      report: (range) => request(`report${summaryRangeQuery(range) === '' ? '' : `?${summaryRangeQuery(range)}`}`),
      // The detail drawer's four blocks come from the row object itself: `list`
      // already returns whole documents (description / items / sessions /
      // activity). `GET /get` exists and answers the same document, but calling
      // it on expand would add a request and a second loading state per row for
      // data the panel already holds.
      create: (input) => request('create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
      update: (id, fields) => request(`update?id=${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(fields),
      }),
      status: (id, status) => request(`status?id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status }),
      }),
      // 子项是整份清单替换（spec §4）：客户端算好下一份，Host 负责合法性校验。
      items: (id, items) => request(`items?id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ items }),
      }),
      remove: (id) => request(`remove?id=${encodeURIComponent(id)}`, { method: 'DELETE' }),
      // 两个「关闸」动作（spec §8.4）：确认完成把 agent 的完成声明变成 done，
      // 退回只清掉声明、状态仍是 doing。两者都是人的动作，都有路由；
      // `claimComplete` / `propose` 没有路由，客户端根本发不出那种写。
      confirm: (id) => request(`confirm?id=${encodeURIComponent(id)}`, { method: 'POST' }),
      rejectClaim: (id) => request(`reject-claim?id=${encodeURIComponent(id)}`, { method: 'POST' }),
      // 开工记账：会话已经由 `sessions.create` 建好，这里只是把 id 交给 Host。
      started: (id, sessionId) => request(`started?id=${encodeURIComponent(id)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }),
      acceptProposal: (id) => request('proposal/accept', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      }),
      dismissProposal: (id) => request('proposal/dismiss', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id }),
      }),
    }

    /** Every action funnels here so no failure is swallowed silently. */
    const message = (reason) => String(reason?.message ?? reason)

    // ------------------------------------------------------------- workspaces

    /** Where the top bar remembers the workspace filter. */
    const WORKSPACE_KEY = 'dsh-tasks.workspace'
    /**
     * The "unassigned" filter's value.
     *
     * A sentinel, not `''`: `''` has to mean "no filter" (the whole board), and a
     * filter value is also what a new work item is bound to — so "unassigned"
     * needs a spelling of its own. The leading underscores keep it out of the
     * way of any real workspace id the Host hands out.
     */
    const UNASSIGNED = '__none__'

    /**
     * localStorage is not always usable: a sandboxed frame or a profile with
     * storage disabled throws on access, not just on write. The panel must keep
     * working without remembering anything, so both directions are guarded and
     * a failure is simply "not persisted".
     */
    function readStored(key) {
      try {
        const value = window?.localStorage?.getItem(key)
        return typeof value === 'string' ? value : ''
      } catch {
        return ''
      }
    }

    function writeStored(key, value) {
      try {
        window?.localStorage?.setItem(key, value)
      } catch {
        /* not persisted, nothing else changes */
      }
    }

    const readStoredWorkspace = () => readStored(WORKSPACE_KEY)
    const writeStoredWorkspace = (id) => writeStored(WORKSPACE_KEY, id)

    // ------------------------------------------------------------------ 视图
    //
    // 视图（五档）与工作区筛选（三档）是**正交**的两件事：视图决定"看哪一类
    // 事"，筛选决定"看哪个工作区"。所以两者都作用在同一份 `tasks` 上，叠加
    // 而不是互相覆盖。
    //
    // 第五档 `week` 是个例外，而且是刻意的：总结是**全盘**的一份，不随工作区
    // 筛选缩小（它回答的是"这段时间我扛了哪些事"，不是"这个工作区做了什么"），
    // 也不读 `tasks`——数字来自 `GET /report`，点「生成总结」才拉。

    /** Where the top bar remembers which view is shown. */
    const VIEW_KEY = 'dsh-tasks.view'
    /**
     * The five views, in the order the top bar renders them.
     *
     * ⚠️ `'week'` is **not a typo and not a leftover**: v4 renamed this view's
     * 显示名 to 「总结」 / "Summary", but the key stays `'week'`. It is the value
     * already written into `localStorage['dsh-tasks.view']` on every machine that
     * has opened this panel — renaming it would silently drop those users back to
     * 「进行中」 with their preference gone. Key ≠ label is deliberate; the thing
     * to change when the wording changes is the `view.week` dictionary entry.
     */
    const VIEW_KEYS = Object.freeze(['active', 'queue', 'review', 'done', 'week'])
    /** The default view: what the board is for on a normal day. */
    const DEFAULT_VIEW = 'active'

    /**
     * The stored view, checked against the five that exist.
     *
     * An unrecognised value (an older version, a hand-edited key) falls back to
     * the default rather than rendering nothing: a view is a lens, and a broken
     * lens must not leave the board blank.
     *
     * @returns {'active' | 'queue' | 'review' | 'done' | 'week'}
     */
    function readStoredView() {
      const value = readStored(VIEW_KEY)
      return VIEW_KEYS.includes(value) ? value : DEFAULT_VIEW
    }

    const writeStoredView = (view) => writeStored(VIEW_KEY, view)

    // ------------------------------------------------------------- 到期提醒
    //
    // 判定（谁逾期、谁今天到期）只有一份，在 `lib/due.js`，经 `GET /due` 拿。
    // 这个 bundle 不能 import `lib/`，所以**不在客户端重写规则**：这里只有
    // "怎么显示"的部分——截断、天数、哪些已经"知道了"。

    /** 提前一天开始提醒：Host 缺省 0，只报逾期的，「今天到期」永远出不来。 */
    const DUE_LEAD_MS = 24 * 3_600_000
    /** 60 秒重算一次：跨过午夜要自己变，但不值得更密。 */
    const DUE_TICK_MS = 60_000
    /** 一行最多几条，其余折成 `+N`。 */
    const DUE_SHOWN = 2
    /** 标题超过这么多个字就截断（按字符数，不按像素）。 */
    const DUE_TITLE_MAX = 24
    /** 「知道了」记在这里：`{ [id]: dueAt }`。 */
    const DUE_ACK_KEY = 'dsh-tasks.dueAck'

    /**
     * 截断一条标题。按 **code point** 数，不按 UTF-16 单元：一个 emoji 或生僻字
     * 占两个单元，按 `slice` 数会在中间劈开。
     */
    function truncateTitle(title) {
      const text = typeof title === 'string' ? title : ''
      const chars = Array.from(text)
      return chars.length <= DUE_TITLE_MAX ? text : `${chars.slice(0, DUE_TITLE_MAX).join('')}…`
    }

    /**
     * 逾期多久说人话：按**整天**算，不足一天算「逾期」。
     *
     * 用 `overdueMs`（Host 按同一个 `now` 算出来的）而不是自己拿 `Date.now()`
     * 再减一次：那样两边的时钟一有偏差，数字就会和判定对不上。
     */
    const overdueLabel = (item, lang) => {
      const days = Math.floor((Number(item?.overdueMs) || 0) / 86_400_000)
      return days >= 1
        ? translate(lang, 'due.overdue', { days })
        : translate(lang, 'due.overdueToday')
    }

    /**
     * 一条提醒的「为什么提醒你」：逾期多久 / 今天到期 / 即将到期。
     *
     * 四档必须各有说法：面板自己的 `leadMs` 是 24h，通常见不到 `upcoming`，但
     * `/due` 接受更大的 `leadMs`——那时把明天才到期的事说成「今天到期」就是撒谎。
     * `none` 与认不出的状态不显示任何字样。
     */
    const dueStateLabel = (item, lang) => {
      switch (item?.state) {
        case 'overdue': return overdueLabel(item, lang)
        case 'today': return translate(lang, 'due.today')
        case 'upcoming': return translate(lang, 'due.upcoming')
        default: return ''
      }
    }

    /**
     * 读「知道了」的记录。结构要是坏的（手改过、别的版本写的），就当没记过：
     * 提醒条是**提示**，一份坏掉的历史清单不该让它消失。
     *
     * @returns {Map<string, string>} `id → dueAt`
     */
    function readDueAck() {
      const ack = new Map()
      const raw = readStored(DUE_ACK_KEY)
      if (raw === '') return ack
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        return ack
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return ack
      for (const [id, dueAt] of Object.entries(parsed)) {
        if (typeof id === 'string' && id !== '' && typeof dueAt === 'string') ack.set(id, dueAt)
      }
      return ack
    }

    const writeDueAck = (ack) => writeStored(DUE_ACK_KEY, JSON.stringify(Object.fromEntries(ack)))

    /**
     * 还是否要提醒：同一条的 `dueAt` 没变就不提了，**变了就重新提**——
     * 往后挪了是"新的截止时间"，往前挪了更是要紧事。
     */
    const stillAcked = (ack, item) => ack.get(item?.id) === item?.dueAt

    /**
     * 挂载后不再重复提醒的那几条：同一条工作项只要 dueAt 没变，就不再进提醒条。
     *
     * 返回新数组，不动入参（调用方把它存进 state）。
     */
    function unackedItems(items, ack) {
      const list = Array.isArray(items) ? items : []
      return list.filter((item) => item !== null && typeof item === 'object'
        && typeof item.id === 'string' && !stillAcked(ack, item))
    }

    /**
     * Is this a completion **claim** waiting for a person (spec §8.4)?
     *
     * `review` is nullable and `pending` is a flag, not a status: a row enters
     * this queue only when the agent claimed completion and nobody has acted
     * yet. Callers use this instead of reading `task.review` directly so the
     * "pending is not done" rule has exactly one implementation.
     *
     * @param {object} task
     * @returns {boolean}
     */
    const reviewPending = (task) => task?.review?.pending === true

    /**
     * How many sessions have claimed this item done and **not been sent back**
     * (spec §8.4).
     *
     * `review` only ever keeps the **last** claim — `model.claimComplete` overwrites
     * it — so the earlier sessions are visible nowhere but the activity trail.
     * Counting the trail alone is not enough: `rejectClaim` clears `review` but
     * leaves the `claim-requested` entry behind, so a claim that was already sent
     * back would keep being counted as "awaiting your merge" forever. The trail
     * pairs them up one for one (every `claimComplete` writes exactly one
     * `claim-requested`, every `rejectClaim` exactly one `claim-dismissed`), so the
     * open claims are:
     *
     *     n = |claim-requested| - |claim-dismissed|
     *
     * One rejection cancels out one claim. `m` in the drawer's line is `n - 1`: the
     * current `review` is the newest of those still-open claims and is the only one
     * 「确认完成」 can take, so the rest are the ones waiting to be merged.
     *
     * @param {object} task
     * @returns {number} 0 when nothing is open (no claim, or all of them rejected);
     *   1 for the ordinary case; n > 1 when several sessions still stand.
     */
    const claimCount = (task) => {
      if (!reviewPending(task)) return 0
      const entries = Array.isArray(task.activity) ? task.activity : []
      let n = 0
      for (const entry of entries) {
        if (entry?.kind === 'claim-requested') n += 1
        else if (entry?.kind === 'claim-dismissed') n -= 1
      }
      // The current `review` is one open claim even if its activity entry was
      // trimmed out of the trail (activity is capped), so the floor is 1 — not 0.
      return Math.max(n, 1)
    }

    /**
     * Which rows one view holds (the proposal queue has no task rows: see
     * `getQueueView`'s `queue` branch).
     *
     * `done` is exactly `status === 'done'` and nothing else. A row with a
     * pending claim is deliberately **never** in `done`: the claim is not a
     * completion (spec §8.4), and the one row that is both done *and* still
     * carrying a stale `review` belongs to `done` — its status is the truth.
     *
     * `active` excludes anything waiting for confirmation, so no row is ever
     * listed in two views at once.
     *
     * @param {Array<object>} tasks
     * @param {'active' | 'queue' | 'review' | 'done' | 'week'} view
     * @returns {Array<object>} a new array; never throws on bad input
     */
    function getQueueView(tasks, view) {
      const list = Array.isArray(tasks) ? tasks.filter((task) => task !== null && typeof task === 'object') : []
      // `week` is not a slice of the board: it is `GET /report`, fetched when the
      // view opens. It holds no task rows, so the list stays empty here.
      if (view === 'week') return []
      if (view === 'review') return list.filter((task) => task.status !== 'done' && reviewPending(task))
      if (view === 'done') return list.filter((task) => task.status === 'done')
      if (view === 'active') return list.filter((task) => task.status !== 'done' && task.status !== 'cancelled' && !reviewPending(task))
      // `queue` holds proposals, which are not tasks: the panel asks
      // `api.proposals()` for those instead.
      return []
    }

    /** `active` in the task sense (`getQueueView` 的那一档)，行上的徽标要靠它区分工作项与提案。 */
    const splitsActive = (task) => getQueueView([task], 'active').length === 1

    /**
     * The board under one filter: `''` is everything, `UNASSIGNED` is the items
     * with no workspace, anything else is that exact workspace.
     *
     * A filter value the registry no longer lists matches nothing rather than
     * widening to "all": a stale filter must not silently show another
     * workspace's items.
     *
     * @param {Array<object>} tasks
     * @param {string} filter
     * @returns {Array<object>} a new array only when it actually filters
     */
    function filterByWorkspace(tasks, filter) {
      const list = Array.isArray(tasks) ? tasks : []
      const value = typeof filter === 'string' ? filter : ''
      if (value === '') return list
      if (value === UNASSIGNED) return list.filter((task) => unassigned(task))
      // v6：一条工作项可以挂多个工作区，「挂载那个工作区的时候」= 它在这个列表里。
      // 只认列表不认镜像：镜像永远是第一个，按镜像筛会把其余几个筛丢。
      return list.filter((task) => taskWorkspaces(task).some((item) => item.id === value))
    }

    /**
     * 一条工作项挂在哪些工作区，形状统一成 `[{ id, path }]`。
     *
     * 三种输入都要认，否则同一条数据会在面板的不同地方显示成不同的事：
     *  - Host 给的 `workspaces`（v6 起每一条都带）；
     *  - 老数据只有 `workspaceId` / `workspacePath`：当成"只挂这一个"；
     *  - `workspaces: []` 但镜像还在（老 Host 的 `PATCH` 回包、测试替身）：仍算绑着。
     *
     * @param {object} task
     * @returns {Array<{ id: string, path: string }>} 新数组；没有工作区时是 `[]`
     */
    function taskWorkspaces(task) {
      const raw = Array.isArray(task?.workspaces) ? task.workspaces : []
      const seen = new Set()
      const out = []
      const push = (id, path) => {
        if (typeof id !== 'string' || id === '' || seen.has(id)) return
        seen.add(id)
        out.push({ id, path: typeof path === 'string' ? path : '' })
      }
      for (const item of raw) {
        if (item !== null && typeof item === 'object') push(item.id, item.path)
        // 只写 id 的简写也认：面板自己的乐观合并就是按这个形状来的。
        else push(item, '')
      }
      push(task?.workspaceId, task?.workspacePath)
      return out
    }

    /**
     * 这条工作项显示成哪一行字：`待安排` / 一个标题 / `标题 +N`。
     *
     * `+N` 是**其余**的个数（挂一个时没有 `+0`），N 只数列表里真正认得出的项：
     * 按钮上放不下的部分，悬停里看得全。
     *
     * @param {Array<{ id: string, path: string }>} list `taskWorkspaces` 的结果
     * @param {Array<{ workspaceId: string, title: string, path: string }>} workspaces 注册表
     * @returns {{ shown: string, title: string }}
     */
    function workspaceSummary(list, workspaces) {
      const items = Array.isArray(list) ? list : []
      const none = t('workspace.unassigned')
      if (items.length === 0) return { shown: none, title: t('row.workspace', { title: none }) }
      // 悬停用完整标题（注册表里没有这个工作区时退回 id 的前 8 位，与顶栏一个口径）。
      const full = (item) => (isKnownWorkspace(workspaces, item.id)
        ? workspaceLabel(workspaces, item.id)
        : workspaceFallback(item.id))
      const primary = full(items[0])
      const extra = items.length - 1
      return {
        shown: truncate(extra > 0 ? `${primary} +${extra}` : primary, ROW_LABEL_MAX),
        // 悬停看全：主工作区完整标题，挂多个时说明还有几个。
        title: t('row.workspace', {
          title: extra > 0 ? `${primary}${t('workspace.more', { n: extra })}` : primary,
        }),
      }
    }

    /**
     * 一段路径（一般是一个会话的 `cwd`）落在哪个工作区里。
     *
     * 会话是从某个目录开的，那个目录就是"这段对话属于哪个项目"的答案。两条规则，
     * **命中即返回**：
     *  1. 精确相等（`path` 归一化之后）——注册表里就是它；
     *  2. 否则取**最长**的那个前缀路径 `P`，条件是 `cwd === P || cwd.startsWith(P + '/')`。
     *     必须落在分隔符上：`/repo/ab` 不是 `/repo/a` 的子目录。
     *
     * 最长而不是"列表里第一个"，因为工作区常常是嵌套的（`/repo/a` 与 `/repo/a/b`）：
     * 从 `/repo/a/b/src` 开出来的会话属于 `/repo/a/b`。
     *
     * @param {Array<{ workspaceId?: string, path?: string }>} workspaces
     * @param {string} cwd
     * @returns {{ id: string, path: string } | null} 对不上就是 null（不是猜一个）
     */
    function workspaceOfCwd(workspaces, cwd) {
      const rows = (Array.isArray(workspaces) ? workspaces : [])
        .filter((item) => item !== null && typeof item === 'object'
          && typeof item.workspaceId === 'string' && item.workspaceId !== ''
          && typeof item.path === 'string')
      const want = normalizePath(cwd)
      if (want === '') return null
      const answer = (row) => ({ id: row.workspaceId, path: row.path })
      const exact = rows.find((row) => normalizePath(row.path) === want)
      if (exact !== undefined) return answer(exact)
      let best = null
      let bestLength = -1
      for (const row of rows) {
        const base = normalizePath(row.path)
        if (base === '' || base === '/') continue
        if (!want.startsWith(`${base}/`)) continue
        if (base.length > bestLength) {
          best = row
          bestLength = base.length
        }
      }
      return best === null ? null : answer(best)
    }

    /** 路径比较前的归一化：去掉重复与结尾的斜杠。非字符串答 `''`。 */
    function normalizePath(path) {
      if (typeof path !== 'string') return ''
      const text = path.trim().replace(/\/{2,}/g, '/')
      return text.length > 1 ? text.replace(/\/+$/, '') : text
    }

    /** `null`, `''` and a missing field all mean the same thing on the wire. */
    const unassigned = (task) => typeof task?.workspaceId !== 'string' || task.workspaceId === ''

    /**
     * The stored filter, checked against what the registry currently lists.
     *
     * A remembered workspace that is gone (deleted, or the registry is down)
     * falls back to "all": the select has no option for it, and a `<select>`
     * whose value matches no option renders as the first one — which would say
     * "all" while the list was still filtered on the missing id.
     *
     * @param {string} stored
     * @param {Array<{ workspaceId: string }>} workspaces
     * @returns {string}
     */
    function resolveFilter(stored, workspaces) {
      const value = typeof stored === 'string' ? stored : ''
      if (value === '' || value === UNASSIGNED) return value
      return isKnownWorkspace(workspaces, value) ? value : ''
    }

    /**
     * Title of one workspace; the id is not a name a person can read.
     *
     * An id the registry does not know (its workspace was deleted, or the
     * registry itself is unavailable) falls back to a short form of the id, not
     * to「（未知工作区）」: an id is still true whatever the registry says.
     *
     * @param {Array<{ workspaceId: string, title: string, path: string }>} workspaces
     * @param {string} id
     * @returns {string} empty for "no workspace", a readable fallback for an unknown id
     */
    function workspaceLabel(workspaces, id) {
      if (typeof id !== 'string' || id === '') return ''
      const list = Array.isArray(workspaces) ? workspaces : []
      const found = list.find((item) => item?.workspaceId === id)
      const title = found?.title
      return typeof title === 'string' && title !== '' ? title : workspaceFallback(id)
    }

    /**
     * 一个筛选值读给人看的名字（顶栏下拉的选项名，也是提示里那个「在哪个筛选下」）。
     *
     * @param {string} filter  '' | UNASSIGNED | workspaceId
     * @param {Array<{ workspaceId: string, title: string, path: string }>} workspaces
     * @returns {string}
     */
    function filterLabel(filter, workspaces) {
      const value = typeof filter === 'string' ? filter : ''
      if (value === '') return t('workspace.any')
      if (value === UNASSIGNED) return t('workspace.noneFilter')
      return workspaceLabel(workspaces, value)
    }

    /**
     * 顶栏下拉、行上按钮与行上悬停共用的回退写法：`workspaceId` 的前 8 位。
     *
     * 比「（未知工作区）」有用得多：这一条工作项到底绑的是哪个工作区，id 是最
     * 后一个还成立的事实，而且与顶栏下拉里那个选项是同一个写法。
     */
    const workspaceFallback = (id) => (typeof id === 'string' ? id.slice(0, 8) : '') || t('workspace.none')

    /** 这个 id 在注册表里吗：不在的那个值要自己补一个下拉选项。 */
    const isKnownWorkspace = (workspaces, id) => (Array.isArray(workspaces) ? workspaces : [])
      .some((item) => item?.workspaceId === id)

    // ------------------------------------------------------- 总结专用工作区
    //
    // 人单独建了一个 `summary` 工作区，希望"所有总结都在一个工作区里"。这里只
    // 认**标题/路径**，不认 id：那个 UUID 属于这台机器，写死会让插件在别人的
    // profile 里失效。也不拿中文标题去猜（「工作总结」不等于 summary）——猜错
    // 会把总结塞进一个不相干的工作区，比落回默认工作区更难发现。
    const SUMMARY_WORKSPACE_NAME = 'summary'

    /** 一段路径的最后一段（忽略结尾的斜杠），没有就答 `''`。 */
    function pathTail(path) {
      const text = typeof path === 'string' ? path.replace(/\/+$/, '') : ''
      if (text === '') return ''
      const at = text.lastIndexOf('/')
      return at < 0 ? text : text.slice(at + 1)
    }

    /**
     * 总结专用工作区：按标题/路径匹配，认不出就返回 `''`（不要瞎猜）。
     *
     * 优先级，**命中即返回**：
     *  1. `title` 去掉首尾空格后等于 `summary`（大小写不敏感）；
     *  2. `title` 包含 `summary`（多条取**列表里最靠前**的那条，不排序）；
     *  3. `path` 的最后一段等于 `summary`（同上，取最靠前）；
     *  4. 都不命中 → `''`。
     *
     * 一个没有 `workspaceId` 的工作区不算命中：给了 id 也没法用它开会话，
     * 那就是空答案——既不因为它跳过排在前面的候选，也不给它返一个 `undefined`。
     *
     * @param {Array<{ workspaceId?: string, title?: string, path?: string }>} workspaces
     * @returns {string} summary 工作区的 `workspaceId`，或 `''`
     */
    function summaryWorkspaceId(workspaces) {
      const list = Array.isArray(workspaces) ? workspaces : []
      const rows = list.filter((item) => item !== null && typeof item === 'object')
      /** 第一条满足 `test` 且带 id 的工作区；`''` = 没有。列表顺序就是优先级。 */
      const firstWith = (test) => {
        for (const row of rows) {
          if (typeof row.workspaceId !== 'string' || row.workspaceId === '') continue
          if (test(row)) return row.workspaceId
        }
        return ''
      }
      const title = (row) => (typeof row.title === 'string' ? row.title.trim().toLowerCase() : '')
      const exact = firstWith((row) => title(row) === SUMMARY_WORKSPACE_NAME)
      if (exact !== '') return exact
      const contains = firstWith((row) => title(row).includes(SUMMARY_WORKSPACE_NAME))
      if (contains !== '') return contains
      return firstWith((row) => pathTail(row.path).toLowerCase() === SUMMARY_WORKSPACE_NAME)
    }

    /**
     * Keep a label inside its slot: a workspace title is arbitrary text and the
     * row has no room for it. The full text goes on the element's `title`.
     *
     * @param {unknown} text
     * @param {number} n
     * @returns {string}
     */
    function truncate(text, n) {
      const value = typeof text === 'string' ? text : String(text ?? '')
      const limit = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
      if (limit === 0 || value.length <= limit) return value
      return `${value.slice(0, limit)}…`
    }

    // ------------------------------------------------------- 详情：纯函数部分

    /**
     * 详情抽屉的四块内容（描述 / 子项 / 会话 / 时间线）**全部来自行对象本身**：
     * Host 的 `GET /list` 返回的是完整文档，这四块都在里面。所以展开一行只读
     * 本地状态，`GET /get` 在 v1 里不被面板调用（见 `api` 上的注释）。
     *
     * 下面的纯函数是这一块的骨架，都在 `__test` 上导出：一个受控输入组件的
     * 每个判断（哪一行是空的、回车插在哪、退格该不该删）都能脱离浏览器验证。
     */

    const isBlank = (value) => typeof value !== 'string' || value.trim() === ''

    /** 子项 id 由客户端发（model 认 `item.id`），一行一个，不重复用。 */
    const newItemId = () => `i_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`

    const itemList = (items) => (Array.isArray(items) ? items.filter((item) => item !== null && typeof item === 'object') : [])

    /**
     * 子项编辑器 → `POST /items` 的清单。
     *
     * 两件事只在这里做，因此不会在别处被漏掉：
     *  - **空行在提交前裁掉**（v0 的规则）：不让一条只有空格的子项进库；
     *  - **`position` 重排**成 0..n-1：删除中间一行后，后面的位置不能留洞。
     *
     * `id` / `doneAt` / `doneBy` / `createdAt` 原样带上：勾选状态与"谁勾的"是
     * Host 记账与 `setItems` 归因的依据，客户端无权改写。
     *
     * 注意这里**没有** `status`：勾完所有子项不等于这件事做完（spec §4），
     * 主项状态只能由人在主列表上改。
     *
     * @param {Array<object>} items
     * @returns {Array<{ id: string, text: string, doneAt: number | null, doneBy: string | null, createdAt: number, position: number }>}
     */
    function itemsPayload(items) {
      return itemList(items)
        .filter((item) => !isBlank(item.text))
        .map((item, position) => ({
          id: typeof item.id === 'string' && item.id !== '' ? item.id : newItemId(),
          text: item.text.trim(),
          doneAt: Number.isFinite(item.doneAt) ? item.doneAt : null,
          doneBy: Number.isFinite(item.doneAt) && typeof item.doneBy === 'string' ? item.doneBy : null,
          createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
          position,
        }))
    }

    /**
     * 子项里的回车：**在后面插一行空的**，不是一律追加到末尾——在一串子项中间
     * 回车，想写的是"这一条后面还有一条"。
     *
     * @param {Array<object>} items
     * @param {number} index  回车所在行；越界一律当末尾
     * @returns {{ items: Array<object>, focus: number }} `focus` 是新行下标
     */
    function nextItemsAfterEnter(items, index) {
      const list = itemList(items).slice()
      const at = Number.isInteger(index) && index >= 0 && index < list.length ? index + 1 : list.length
      const created = { id: newItemId(), text: '', doneAt: null, doneBy: null, createdAt: 0 }
      list.splice(at, 0, created)
      return { items: list, focus: at }
    }

    /**
     * 子项里的退格。
     *
     *  - 本行有内容：什么都不做（替用户删字不是这里该干的事）；
     *  - 空行**且是最后一行**：整行删掉，焦点回到上一行；
     *  - 空行在**中间**：不删（否则后面那一行会被搬到上面来，不像文本编辑），
     *    但焦点挪到上一行末尾——按退格的人想回到上面那一条继续说，让它什么
     *    都不发生是最差的回应。
     *
     * @param {Array<object>} items
     * @param {number} index
     * @returns {{ items: Array<object>, focus: number, remove: boolean } | null}
     *   null = 不拦默认行为
     */
    function nextItemsAfterBackspace(items, index) {
      const list = itemList(items)
      if (!Number.isInteger(index) || index < 0 || index >= list.length) return null
      if (!isBlank(list[index].text)) return null
      const last = index === list.length - 1
      if (!last) {
        // 中间的空行：保留这一行，只把光标交给上一行（`focus` 是目标行下标）。
        return index === 0 ? null : { items: list, focus: index - 1, remove: false }
      }
      const next = list.filter((_item, at) => at !== index)
      return { items: next, focus: next.length === 0 ? -1 : Math.min(index, next.length - 1), remove: true }
    }

    /**
     * 时间线用本地时间显示。`toLocaleString` 在测试环境（最小假 Date）或某些
     * 沙箱里会缺席，所以先看它是不是函数；不在就退到 ISO 串——**宁可显示得难看，
     * 也不要让一条 activity 把整个详情块炸掉**。
     *
     * @param {unknown} at  毫秒时间戳
     * @returns {string}
     */
    function formatWhen(at) {
      if (!Number.isFinite(at)) return ''
      const date = new Date(at)
      try {
        if (typeof date.toLocaleString === 'function') return date.toLocaleString('zh-CN')
        if (typeof date.toISOString === 'function') return date.toISOString()
      } catch {
        /* 落到底下的 String() */
      }
      return String(at)
    }

    /** 会话在行上的短名：前 8 位，够认人又不撑破一行。 */
    const shortSession = (id) => (typeof id === 'string' ? id.slice(0, 8) : '')

    // --------------------------------------------------------------- 总结视图
    //
    // 总结是 `GET /report` 的一整份数据（`lib/report.js` 算好、`service.report`
    // 交出来）。这里**不做任何统计**：一个日期归哪天、什么算"完成"、缺省几天，
    // 全在 Host 那一份里。浏览器只回答"怎么写给人看"。
    //
    // 平面文本，不做图表（spec §2）：五个数字 + 两张表。下面的纯函数在 `__test`
    // 上导出，形状坏掉的答卷（手改过的库、旧版本的 Host）也不会让面板炸掉。

    /** 工作区名在表里最多几个字，超了截断（全名在 `title` 里）。 */
    const WEEK_WORKSPACE_MAX = 16

    // ------------------------------------------------------- 时间范围（v4）
    //
    // 总结的范围由人**选**，不是猜的：两个 `type=date` 输入，点「生成总结」才
    // 读。默认最近 7 个日历日（含今天）——与 Host 的 `resolveRange` 同一个口径，
    // 所以不选也是一进来最可能想要的那一段。

    /** 选过的范围记在这里：`{"from":"YYYY-MM-DD","to":"YYYY-MM-DD"}`。 */
    const RANGE_KEY = 'dsh-tasks.range'
    /** 默认范围几个日历日（含今天）。 */
    const RANGE_DAYS = 7

    /** 一个 `YYYY-MM-DD`，且真的是那天（`2026-02-30` 不算）。 */
    function isDayText(value) {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
      const ms = Date.parse(`${value}T00:00:00.000Z`)
      return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value
    }

    /**
     * 默认范围：最近 `RANGE_DAYS` 个日历日，**含今天**。
     *
     * 按 UTC 日切（与 `lib/report.js` 一致），并且走 `toISOString`：`new Date()`
     * 加时区偏移在这台机器上算出的"今天"和 Host 算的可能是两天，两边数字就对不上。
     */
    function defaultSummaryRange(now = Date.now()) {
      const at = Number.isFinite(now) ? now : Date.now()
      const day = (ms) => new Date(ms).toISOString().slice(0, 10)
      return { from: day(at - (RANGE_DAYS - 1) * 86_400_000), to: day(at) }
    }

    /** 区间合法 = 两端都是日期、且 `from <= to`（闭区间：同一天合法）。 */
    function isSummaryRangeValid(range) {
      return isDayText(range?.from) && isDayText(range?.to) && range.from <= range.to
    }

    /** `GET /report` 的查询串；没有区间就是空串（Host 的缺省 7 天）。 */
    function summaryRangeQuery(range) {
      return isSummaryRangeValid(range)
        ? `from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`
        : ''
    }

    /**
     * 存过的范围。任何一点坏（不是 JSON、缺一半、不是日期）都当**没存过**：
     * 一个半信半疑的区间会发出一份人没选过的总结，比回到默认值糟得多。
     */
    function readStoredRange() {
      const raw = readStored(RANGE_KEY)
      if (raw === '') return null
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        return null
      }
      return isSummaryRangeValid(parsed) ? { from: parsed.from, to: parsed.to } : null
    }

    const writeStoredRange = (range) => {
      if (!isSummaryRangeValid(range)) return
      writeStored(RANGE_KEY, JSON.stringify({ from: range.from, to: range.to }))
    }

    /** 进这一档时输入框里的值：存过就用存的，否则默认七天。 */
    const initialSummaryRange = () => readStoredRange() ?? defaultSummaryRange()

    /** 总结里那四个**事件**数：`[{ key, value }]`，顺序固定，面板与 Agent 的简报共用。 */
    function weekTotals(report) {
      const totals = report?.totals !== null && typeof report?.totals === 'object' ? report.totals : {}
      return ['created', 'started', 'done', 'cancelled'].map((key) => {
        const raw = totals[key]
        // 负数与 `'x'` 都算 0：这是个计数，不是用户能改的字段。
        const value = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
        return { key, value }
      })
    }

    /**
     * `2026-11-24` → `11-24`。
     *
     * 按**字符串**切，不经 `Date`：Host 已经按 UTC 切好了天（`lib/report.js`），
     * 再 `new Date()` 一次会让同一个日期在 +08 的机器上显示回前一天。
     */
    function formatWeekDay(date) {
      const text = typeof date === 'string' ? date : ''
      const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(text)
      return match === null ? text : `${match[2]}-${match[3]}`
    }

    /** 工作区的显示名：注册表里的标题，不在注册表里就退到路径尾段。 */
    function weekWorkspaceName(row, workspaces) {
      const id = typeof row?.workspaceId === 'string' ? row.workspaceId : ''
      const known = workspaceLabel(workspaces, id)
      if (known !== '') return known
      const tail = weekPathTail(row?.workspacePath)
      return tail === '' ? t('workspace.none') : tail
    }

    /** `workspacePath` 的最后一段——比一个 id 好认。 */
    function weekPathTail(path) {
      const text = typeof path === 'string' ? path : ''
      const parts = text.split(/[\\/]/).filter((part) => part !== '')
      return parts.length === 0 ? '' : parts[parts.length - 1]
    }

    /** 一周里有没有动静：四个数都是 0 就是没有。 */
    const weekIsIdle = (report) => weekTotals(report).every((item) => item.value === 0)

    /** 供给「让 Agent 写总结」的简报，也是空态的判据（一句话说清这段时间）。 */
    function weekSummaryLine(report) {
      if (weekIsIdle(report)) return t('week.empty')
      const [created, started, done, cancelled] = weekTotals(report).map((item) => item.value)
      const range = report?.range !== null && typeof report?.range === 'object' ? report.range : {}
      return [
        typeof range.from === 'string' && typeof range.to === 'string' ? `${range.from} ~ ${range.to}` : '',
        `${t('week.created')} ${created}`,
        `${t('week.started')} ${started}`,
        `${t('week.done')} ${done}`,
        `${t('week.cancelled')} ${cancelled}`,
      ].filter((part) => part !== '').join(' · ')
    }

    /**
     * 简报里的标题预算。
     *
     * 这两个数是**上限**，不是目标：Agent 要靠标题判断"这条做了什么"，切掉半句
     * 它就写不出具体内容（最初的 20 字 / 8 条砍过头，用户实测反馈"提示词也缩略"）。
     * 现在放宽到 80 字、40 条——真实工作项几乎不会被截（实测 10 条 + 完整标题 ≈ 500 字符），
     * 远小于把整份 report JSON 塞进去的体积。
     */
    const TITLE_BUDGET = 80
    const ROW_LIMIT = 40

    /** 简报里的一条标题：去空白、超 `TITLE_BUDGET` 字截断加 `…`（按字符，不按字节）。 */
    function summaryTitle(task) {
      const text = typeof task?.title === 'string' ? task.title.replace(/\s+/g, ' ').trim() : ''
      return truncate(text, TITLE_BUDGET)
    }

    /**
     * 交给 Agent 的那段简报（纯函数，`node --test` 里直接验）。
     *
     * **只给聚合与标题**：四个事件数 + 存活数，再按「仍在进行 / 已完成」两组列
     * 标题。整份 report JSON 既不进 prompt 也留不下来——每条的会话、产出、
     * `activity` 对"写一段总结"毫无用处，只会让 prompt 又长又吵。
     *
     * 分组与取舍的规矩：
     *  - 「仍在进行」= `aliveAtEnd`（到区间末尾仍未结束）。**`noEvents` 的存活项
     *    必须列**：区间内一点动静都没有、却还欠着的事，正是这份总结最值钱的部分。
     *  - 「已完成」= 其余进了总结的项。仍在进行排在前——那才是人最需要催的。
     *  - 超过 `ROW_LIMIT` 条只列前 8 条 + 一行余额；因为「仍在进行」先取名额，
     *    被截断时先丢的是已完成那一组。
     *  - 某一组一条都没有就整行省掉（不写「仍在进行（0）：」）。
     *
     * 日期取 `range.from` / `range.to` 的**前 10 位**：它们是 ISO 串，切片就是当天。
     *
     * @param {object} report `GET /report` 的返回（脏数据也不该抛）
     * @returns {string}
     */
    function buildSummaryPrompt(report) {
      const range = report?.range !== null && typeof report?.range === 'object' ? report.range : {}
      const day = (value) => (typeof value === 'string' ? value.slice(0, 10) : '')
      const named = (Array.isArray(report?.tasks) ? report.tasks : []).filter((task) => summaryTitle(task) !== '')
      // 三组，不是一个"已完成"大筐：已取消的项**不是**完成项，混进去会让
      // 「已完成（7）」和「完成 6」对不上账（用户实测发现过）。
      const open = []
      const done = []
      const cancelled = []
      for (const task of named) {
        if (task.aliveAtEnd === true) open.push(task)
        else if (task.status === 'cancelled') cancelled.push(task)
        else done.push(task)
      }

      // 名额分配：正常情况三组全列（ROW_LIMIT 很宽）；真的超了才按「仍在进行 →
      // 已完成 → 已取消」优先，并保证后两组各留 1 个名额——一整组凭空消失比多列
      // 几条更糟。
      const groups = [
        { key: 'week.prompt.alive', items: open },
        { key: 'week.prompt.done', items: done },
        { key: 'week.prompt.cancelled', items: cancelled },
      ]
      const total = groups.reduce((sum, group) => sum + group.items.length, 0)
      let budget = ROW_LIMIT
      const quotas = new Map()
      if (total <= ROW_LIMIT) {
        for (const group of groups) quotas.set(group.key, group.items.length)
      } else {
        // 先给后两组各留一个位置（它们更容易被"仍在进行"挤掉）。
        for (const group of groups.slice(1)) {
          if (group.items.length > 0) {
            quotas.set(group.key, 1)
            budget -= 1
          }
        }
        for (const group of groups) {
          const used = quotas.get(group.key) ?? 0
          const take = Math.min(group.items.length - used, Math.max(budget, 0))
          quotas.set(group.key, used + take)
          budget -= take
        }
      }
      const shown = groups.reduce((sum, group) => sum + Math.min(group.items.length, quotas.get(group.key) ?? 0), 0)
      const hidden = total - shown

      const totals = weekTotals(report)
      const reportedAlive = Number.isFinite(report?.totals?.alive) ? Math.floor(report.totals.alive) : 0
      const heading = (key, items) => {
        if (items.length === 0) return null
        const listed = items.slice(0, quotas.get(key) ?? 0).map(summaryTitle)
        return t(key, { n: items.length, titles: listed.join(' / ') })
      }

      return [
        t('week.prompt.title', { from: day(range.from), to: day(range.to) }),
        t('week.prompt.numbers', {
          created: totals[0].value,
          started: totals[1].value,
          done: totals[2].value,
          cancelled: totals[3].value,
          alive: Math.max(reportedAlive, open.length),
        }),
        ...groups.map((group) => heading(group.key, group.items)),
        hidden > 0 ? t('week.prompt.more', { n: hidden }) : null,
        t('week.prompt.ask'),
      ].filter((part) => part !== null).join('\n')
    }

    /**
     * 「让 Agent 写总结」：走**已有的**开工链路开一个会话，只是不记账。
     *
     * 与 `launchTask` 的同与不同，都是刻意的：
     *  - 同：`sessions.create` → `retain` → `uiWorkspace.openSession` →
     *    `requestDraftInitialization` → `release`，一步顺序都不换；
     *  - 不同：目标不是工作项，所以**不写 `POST /started`**，也不改任何状态。
     *    总结不是一件事，它没有状态可改——这也是"不为它新增写路径"的落点。
     *
     * `workspaceId` 缺省（`''`）时不传该字段，落到**宿主侧** `session.create` 的默认工作区
     * （本插件不猜那个默认值是什么）：总结是全局的，不应该因为顶栏筛选在某个工作区就绑进去。
     *
     * @param {{ workspaceId?: string }} target
     * @param {{ sessions: object, uiWorkspace: object, conversation?: object }} deps
     * @returns {Promise<{ ok: true, sessionId: string, mode: string }
     *   | { ok: false, code: string, message: string }>}
     */
    async function launchWeekReport(prompt, { workspaceId = '' } = {}, { sessions, uiWorkspace, conversation } = {}) {
      if (sessions === null || sessions === undefined || typeof sessions.create !== 'function') {
        return { ok: false, code: 'create-failed', message: t('week.noSessions') }
      }
      let sessionId
      try {
        sessionId = await sessions.create(workspaceId === '' ? {} : { workspaceId })
      } catch (reason) {
        return { ok: false, code: 'create-failed', message: message(reason) }
      }
      let reference
      try {
        reference = sessions.retain(sessionId, { source: 'dshTasks' })
        // 与 `launchTask` 同一个理由：没人接的 rejection 会变成一条看不懂的错误。
        reference?.ready?.catch?.(() => {})
        await reference?.ready
        uiWorkspace.openSession(sessionId)
        const applied = conversation?.input?.requestDraftInitialization?.(reference?.binding, {
          prompt,
          whenDraftExists: 'keep',
        })
        return { ok: true, sessionId, mode: applied === DRAFT_BLOCKED ? 'opened-without-draft' : 'draft' }
      } catch (reason) {
        return { ok: false, code: 'open-failed', message: message(reason) }
      } finally {
        try {
          reference?.release?.()
        } catch {
          /* 收尾失败不改写结果 */
        }
      }
    }

    /**
     * `t()` answers with the key itself when it has no entry. `activity.*` is
     * looked up by a `kind` that comes from stored data, so "the answer is still
     * the key" is the signal that this kind is unknown and must show as itself.
     *
     * @param {string} key
     * @param {Record<string, string | number>} [params]
     * @returns {string | null} null when the dictionary has no such key
     */
    function translatedOrNull(key, params) {
      const text = t(key, params)
      return text === key ? null : text
    }

    /**
     * 子项勾选 / 取消那两条 activity 的 `summary` 形状（`lib/model.js` 里 `setItems`
     * 写的）：`item <id> ticked` / `item <id> unticked`。
     *
     * 两条都记 `kind: 'updated'`，而 untick 的 `by` 是**操作者**（没有勾选者可记），
     * 所以只读 kind + by 会把取消看成"人勾的"。这里按词分流，把它们显示成
     * 「勾选 / 取消」而不是把英文 summary 原样吐给用户。
     *
     * `endsWith` 而不是 `includes`：`unticked` 里含 `ticked`。
     */
    const ITEM_SWITCH = /^item (\S+) (ticked|unticked)$/

    /**
     * 时间线条目的一句人话：字典里有就用字典（未知 kind 原样显示），后面拼上
     * 记录人的称呼与 `summary`（Host 存的是 id 或自由文本，这里不解释它）。
     *
     * @param {{ kind?: string, by?: string, summary?: string }} entry
     * @returns {string}
     */
    function activityLabel(entry) {
      const kind = typeof entry?.kind === 'string' ? entry.kind : ''
      const heading = kind === '' ? null : translatedOrNull(`activity.${kind}`)
      const who = typeof entry?.by === 'string' && entry.by !== ''
        ? (translatedOrNull(`detail.summary.${entry.by}`) ?? entry.by)
        : ''
      const raw = typeof entry?.summary === 'string' ? entry.summary : ''
      const summary = itemSwitchLabel(raw) ?? raw
      // 没有 kind（旧数据 / 未知形状）时至少要把 summary 显示出来。
      const parts = [heading ?? kind, summary, who].filter((part) => part !== '' && part !== null)
      return parts.length === 0 ? String(entry?.kind ?? '') : parts.join(' · ')
    }

    /**
     * 子项切换那一句：字典 `detail.itemTicked` / `detail.itemUnticked`，保留 id。
     * 不是这种 summary 就答 `null`，调用方原样显示。
     *
     * @param {string} summary
     * @returns {string | null}
     */
    function itemSwitchLabel(summary) {
      const match = ITEM_SWITCH.exec(summary)
      if (match === null) return null
      const key = match[2] === 'unticked' ? 'detail.itemUnticked' : 'detail.itemTicked'
      return t(key, { id: match[1] })
    }

    // ------------------------------------------------------------------ 开工

    /** 会话已经打开、只是没预填草稿时记的 `mode`；其余失败都带 `code`。 */
    const DRAFT_BLOCKED = 'blocked'

    /**
     * 开工：建会话 → 记账 → 打开会话 → 预填草稿 → 放引用。
     *
     * 顺序是硬约束（spec §8.3）：先建会话，成功了才让 Host 记账。反过来一旦建
     * 会话失败，库里就留下一条"假装进行中"的记录。所以这里把 `api.started` 放在
     * `create` 之后。记账失败时状态没变（重试即可），但**会话仍然要打开**：它真的
     * 存在，不打开就等于把用户刚付的那一步扔掉。
     *
     * 三个浏览器服务（`sessions` / `uiWorkspace` / `conversation`）由调用方传进来：
     * Host 没有它们，测试也用假替身。本函数不写 UI 状态，失败原样返回，由调用方
     * 决定怎么显示 `message`。
     *
     * @param {object} task  工作项（至少 `id` / `title` / `workspaceId`）
     * @param {{ sessions: object, uiWorkspace: object, conversation?: object }} ctx
     * @param {{ started: (id: string, sessionId: string) => Promise<unknown> }} api
     * @returns {Promise<{ ok: true, sessionId: string, mode: string }
     *   | { ok: false, code: string, message: string }>}
     */
    async function launchTask(task, { sessions, uiWorkspace, conversation } = {}, api) {
      if (!task?.workspaceId) {
        return { ok: false, code: 'workspace-required', message: t('launch.workspaceRequired') }
      }
      // 这个组合里压根没有会话服务（精简部署、嵌入式页面）：说清楚，别让
      // `undefined.create` 变成一句 "Cannot read properties of undefined"。
      if (sessions === null || sessions === undefined || typeof sessions.create !== 'function') {
        return { ok: false, code: 'create-failed', message: t('launch.noSessions') }
      }
      let sessionId
      try {
        // 可能复用该工作区里的空白会话，以返回值为准（spec §8.3 第 1 步）。
        sessionId = await sessions.create({ workspaceId: task.workspaceId })
      } catch (reason) {
        return { ok: false, code: 'create-failed', message: message(reason) }
      }
      try {
        await api.started(task.id, sessionId)
      } catch (reason) {
        // 会话已经建出来了，但工作项状态没动（仍是 open）：如实说清楚，别假装开工。
        //
        // 会话是**真的**，只是账没记上——不把它打开，用户手里就只有一个 id，
        // 没有任何入口，这次建会话白费了。所以先打开，再报记账失败；打开本身
        // 失败也吞掉（那只是让这个入口回退成纯文本，失败原因仍然是记账）。
        try {
          uiWorkspace?.openSession?.(sessionId)
        } catch {
          /* 打不开就只剩文本：消息里还有 id */
        }
        return {
          ok: false,
          code: 'record-failed',
          message: t('launch.recordFailed', { sessionId, reason: message(reason) }),
        }
      }
      const prompt = draftFor(task)
      let reference
      try {
        reference = sessions.retain(sessionId, { source: 'dshTasks' })
        // 立刻给 `ready` 挂一个吞掉 rejection 的 handler：下面虽然 await 它，
        // 但真实宿主的 `ready` 也可能在别处被放到、或者我们根本没走到 await
        // 就被放引用——那时一个没人接的 rejection 会变成浏览器里一条没人看得懂的
        // 错误（Node 下还会把进程带走）。
        reference?.ready?.catch?.(() => {})
        await reference?.ready
        uiWorkspace.openSession(sessionId)
        const applied = conversation?.input?.requestDraftInitialization?.(reference?.binding, {
          prompt,
          whenDraftExists: 'keep',
        })
        // 草稿壳还没就绪：会话已经打开了，只是没预填，这仍算开工成功。
        return { ok: true, sessionId, mode: applied === DRAFT_BLOCKED ? 'opened-without-draft' : 'draft' }
      } catch (reason) {
        return { ok: false, code: 'open-failed', message: message(reason) }
      } finally {
        // 引用计数必须放回去，否则会话永远被这个面板钉住。
        //
        // 收尾**绝不允许抛**：`finally` 里抛出的异常会顶掉上面已经 `return` 的
        // 那个值，用户可以拿到的中文结果就成了一句英文的 "... is not a function"。
        // 放引用失败最坏是把这个会话多钉一会儿，远不如"把结果换掉"严重。
        try {
          reference?.release?.()
        } catch {
          /* 收尾失败不改写开工结果 */
        }
      }
    }

    /** 工作项 → 首条草稿文本：标题、描述、未勾完的子项。 */
    function draftFor(task) {
      const lines = [String(task?.title ?? '')]
      if (task?.description) lines.push('', String(task.description))
      const items = (task?.items ?? []).filter((item) => item?.doneAt === null || item?.doneAt === undefined)
      if (items.length > 0) lines.push('', ...items.map((item) => `- ${String(item?.text ?? '')}`))
      return lines.join('\n')
    }

    /**
     * 一张 `id → DOM` 的常驻表，给行间键盘流用（`↑`/`↓` 要把焦点挪到另一行）。
     *
     * 用 `useRef(Map)` 而不是"每条工作项一个 `useRef`"（那需要 hooks 数量随数据
     * 变，违反 hooks 规则），也不是每次渲染新建对象（那会让上一轮挂的 ref 全部
     * 失效）。`useRef` 不在这份 bundle 导出的 hooks 里，所以退一步用
     * **无 setter 的 `useState`**：值本身永不替换，只往里增删。
     */
    function useRowRefs() {
      const [refs] = useState(() => new Map())
      return refs
    }

    // ------------------------------------------------------------- components
    //
    // 下面这一大块的读法：
    //   1. `Glyph` / `RowWorkspace` —— 小控件，各自只管一件事；
    //   2. `Row` —— 一行工作项：可聚焦容器（行内键盘）+ 展开按钮 + 详情；
    //   3. `Detail` —— 详情抽屉的四块（描述 / 子项 / 会话 / 时间线）；
    //   4. `PanelBoundary` / `PanelBody` / `Panel` —— 面板本体与它的装配。

    /** Sidebar glyph. The shell passes `size` and `active`. */
    function Glyph(props) {
      const size = props?.size ?? 16
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': 'true',
      },
      h('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 3.2 }),
      h('path', { d: 'M7.5 9.5h4.5M7.5 13h9M7.5 16.5h6' }))
    }

    /** Width budget for a workspace title shown inside a row. */
    // 行上放得下的字数上限。它只是**上限**，真正的截断交给下面的 CSS
    // `maxWidth + ellipsis`：中英文同字数宽度差很多，按字数切会一边太紧一边浪费。
    const ROW_LABEL_MAX = 24

    /**
     * 这条工作项挂在哪些工作区，作为一个按钮 + 浮层面板。
     *
     * v6 起一条工作项可以挂**多个**工作区（用户原话：「允许多选……不需要你勾选
     * 一个之后它又自动关闭」），所以这里不再用原生 `<select>`：选中即关闭的下拉
     * 天生做不到"勾第二、第三个"。
     *
     * 三条约定：
     *  - 每勾一下**立刻**提交整份列表（`PATCH /update` 带 `workspaces`），面板不关；
     *  - 列表顺序就是勾选顺序，**第一位是主工作区**（行尾标「主」，开工用它开）；
     *    勾掉第一位，剩下第一个自动顺延；
     *  - 「未安排」等于清空（`workspaces: []`）。
     *
     * 关闭只有三个入口：「完成」、`Escape`、点面板外部。都只改这一格的 `open`，
     * 不发请求——勾选本身已经落库了。
     */
    function RowWorkspace({ task, workspaces, busy, onChange }) {
      const [open, setOpen] = useState(false)
      const boxRef = useRef(null)
      const list = taskWorkspaces(task)
      const primary = list[0]?.id ?? ''
      const summary = workspaceSummary(list, workspaces)
      const registry = Array.isArray(workspaces) ? workspaces : []
      const buttonStyle = {
        border: 'none', background: 'transparent', cursor: busy ? 'default' : 'pointer',
        color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: 12,
        // 宽一点，长工作区名不再显示一半：先给 200px 的余量，超出才用省略号。
        maxWidth: 200, display: 'inline-block', overflow: 'hidden',
        textOverflow: 'ellipsis', whiteSpace: 'nowrap', verticalAlign: 'middle',
        // 面板窄的时候让它先让位（标题是主体），但保底 48px，否则会长成一个点。
        flexShrink: 1, minWidth: 48,
      }

      /**
       * 点外面就收起。监听挂在 `document` 的 `mousedown` 上（不是按钮的 `blur`：
       * 点浮层里的复选框也会让按钮失焦，那一瞬间收起就再也勾不了第二项）。
       * 只在面板开着时挂，卸载 / 收起时摘掉。
       */
      useEffect(() => {
        if (!open) return undefined
        const onDown = (event) => {
          const box = boxRef.current
          const target = event?.target
          if (box !== null && box !== undefined && target !== null && target !== undefined
            && typeof box.contains === 'function' && box.contains(target)) return
          setOpen(false)
        }
        const doc = globalThis.document
        if (doc === undefined || doc === null || typeof doc.addEventListener !== 'function') return undefined
        doc.addEventListener('mousedown', onDown)
        return () => doc.removeEventListener?.('mousedown', onDown)
      }, [open])

      const trigger = h('button', {
        type: 'button',
        disabled: busy,
        // 稳定的钩子：标题、id 都可能变，测试与样式都靠它认这一格。
        'data-workspace': primary,
        // 悬停要看**完整标题**：钮上仍可能被宽度截断，人想知道的是"这条属于哪个项目"，
        // 不是它的 uuid。
        title: summary.title,
        'aria-haspopup': 'true',
        'aria-expanded': open,
        onClick: () => setOpen((value) => !value),
        style: buttonStyle,
      }, summary.shown)

      if (!open) return trigger

      const idOf = (workspace) => (typeof workspace?.workspaceId === 'string' ? workspace.workspaceId : '')
      const known = new Set(registry.map(idOf))
      // 绑过但注册表里已经没有的工作区（被删了 / 注册表答不出来）：给它自己一行，
      // 否则它还在列表里却无处可勾、也取消不掉。
      const orphans = list.map((item) => item.id).filter((id) => !known.has(id))
      const options = [
        ...registry.map((workspace) => ({
          id: idOf(workspace),
          title: typeof workspace.title === 'string' && workspace.title !== ''
            ? workspace.title
            : workspaceFallback(idOf(workspace)),
        })),
        ...orphans.map((id) => ({ id, title: workspaceFallback(id) })),
      ].filter((option) => option.id !== '')
      // 同名的工作区肉眼分不开：标题重复时才把 id 前 8 位补进悬停。
      const titleCounts = new Map()
      for (const option of options) titleCounts.set(option.title, (titleCounts.get(option.title) ?? 0) + 1)

      /** 这一项在注册表里的路径（查不到就沿用列表里已有的那个）。 */
      const optionPath = (id) => {
        const found = registry.find((workspace) => idOf(workspace) === id)
        return typeof found?.path === 'string' ? found.path : (list.find((item) => item.id === id)?.path ?? '')
      }

      /** 勾 / 取消：下一份列表整份交给面板（面板发 `PATCH`），面板不关。 */
      const toggle = (id, checked) => {
        if (busy) return
        const next = checked
          ? (list.some((item) => item.id === id) ? list : [...list, { id, path: optionPath(id) }])
          : list.filter((item) => item.id !== id)
        onChange(task, next)
      }

      const rowOf = (id, title) => {
        const at = list.findIndex((item) => item.id === id)
        const checked = at >= 0
        return h('label', {
          key: `opt:${id}`,
          'data-workspace-row': id,
          style: {
            display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px',
            fontSize: 12, cursor: busy ? 'default' : 'pointer', borderRadius: 6,
            color: 'var(--dsw-alias-label-primary, inherit)',
          },
        },
        h('input', {
          type: 'checkbox',
          'data-workspace-option': id,
          checked,
          disabled: busy,
          onChange: (event) => toggle(id, event?.target?.checked === true),
          style: { margin: 0, flexShrink: 0 },
        }),
        h('span', {
          style: {
            flex: 1, minWidth: 0, overflow: 'hidden',
            textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          },
          title: (titleCounts.get(title) ?? 0) > 1 ? `${title} · ${id.slice(0, 8)}` : title,
        }, title),
        // 第一位就是主工作区：开工（建会话）用它开，其余几个只表示"这件事也涉及"。
        at === 0
          ? h('span', {
            title: t('workspace.primaryTitle'),
            style: { flexShrink: 0, fontSize: 11, color: 'var(--dsw-alias-label-tertiary, inherit)' },
          }, t('workspace.primary'))
          : null)
      }

      // 未绑定就是勾着「未安排」：勾它 = 清空整张表（`workspaces: []`）。
      const noneRow = h('label', {
        key: 'opt:none',
        'data-workspace-row': '',
        style: {
          display: 'flex', alignItems: 'center', gap: 6, padding: '4px 8px', fontSize: 12,
          cursor: busy ? 'default' : 'pointer', borderRadius: 6,
          color: 'var(--dsw-alias-label-tertiary, inherit)',
        },
      },
      h('input', {
        type: 'checkbox',
        'data-workspace-option': '',
        checked: list.length === 0,
        disabled: busy,
        onChange: (event) => {
          if (event?.target?.checked === true && !busy) onChange(task, [])
        },
        style: { margin: 0, flexShrink: 0 },
      }),
      h('span', { style: { flex: 1, minWidth: 0 } }, t('workspace.unassigned')))

      const box = h('div', {
        ref: boxRef,
        role: 'group',
        'aria-label': t('workspace.panel'),
        'aria-expanded': true,
        style: {
          position: 'absolute', top: '100%', right: 0, marginTop: 4,
          // 280px 上限：行上的格子很窄，浮层还是要能读完整标题。
          width: 'max-content', minWidth: 160, maxWidth: 280,
          padding: 4, borderRadius: 8,
          zIndex: 40,
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
          border: '1px solid var(--dsw-alias-border-l2, transparent)',
          boxShadow: '0 6px 20px var(--dsw-alias-border-l2, transparent)',
          color: 'var(--dsw-alias-label-primary, inherit)',
        },
        // 行本身有 `onKeyDown`（↑/↓ 走行间、Enter 开工）：浮层里的方向键不该跳行。
        onKeyDown: (event) => {
          if (event?.key === 'Escape') {
            event.stopPropagation?.()
            setOpen(false)
          }
        },
      },
      options.map((option) => rowOf(option.id, option.title)),
      noneRow,
      h('div', { style: { display: 'flex', justifyContent: 'flex-end', padding: '4px 8px 2px' } },
        h('button', {
          type: 'button',
          'data-workspace-done': '1',
          onClick: () => setOpen(false),
          style: {
            padding: '2px 10px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-l2, transparent)',
            background: 'var(--dsw-alias-bg-layer-2, transparent)',
            color: 'var(--dsw-alias-label-primary, inherit)',
          },
        }, t('workspace.done'))))

      // 浮层相对按钮定位：外层是行里的一个 inline 盒子（`position: relative`），
      // 按钮原样留在行上，浮层挂在它下面，不参与行的排布。
      return h('span', {
        style: { position: 'relative', display: 'inline-flex', alignItems: 'center', minWidth: 0, maxWidth: 200 },
      }, trigger, box)
    }

    /**
     * 一行工作项。展开后（`open`）在这一行**下面**渲染 `Detail`，而不是弹窗：
     * 详情里改的东西（描述、子项）和行上的状态是同一份数据，拉到别处看会让
     * "我刚才改的是哪条"变成一个问题。
     *
     * 行本身是一个可聚焦的容器（`tabIndex=0` + `ref`），键盘流全在行上：
     * `↑`/`↓` 走行间焦点、`Enter` 开工、`⌘⇧X` 切换完成、`Escape` 收起详情。
     * 这些键**只在这个容器里**处理（不是全局监听，避免和宿主抢键），并且一律
     * 先看事件是不是从输入框/文本域/下拉里冒上来的——是就整段让出去，否则在
     * 输入框里按 ↓ 会跳走焦点、按 Enter 会莫名其妙开工。
     */
    function Row({
      task, workspaces, onToggle, onRemove, onWorkspace, onStart, onLaunchFailed, onOpenReview,
      busy, starting, open, onExpand, onMove, onClose, onItems, onDescription, onSaveRequest,
      onUnlinkSession,
    }) {
      const done = task.status === 'done'
      // 这一行的完成声明还挂着（等一个人拍板）。它不是完成态：勾选框不渲染，
      // 徽标写「待你确认」，与 `done` 用完全不同的视觉（spec §8.4）。
      const pending = reviewPending(task)
      // 开工只对还没结束的事有意义：done / cancelled 开工后 `/started` 也会 200
      // （`startTask` 只把 open 推成 doing，其余状态原样返回），于是一次误点会
      // 静默"成功"而状态没变——用户以为又开工了。所以这两态直接置灰。
      const finished = task.status === 'done' || task.status === 'cancelled'
      const expandable = typeof onExpand === 'function'
      const chevron = !expandable ? '·' : (open ? '▾' : '▸')

      /**
       * 行上的键盘。`isFromField` 是这里唯一的判断：光标在可编辑控件里时，
       * 方向键 / Enter / 退格都属于那个控件。
       */
      const keyDown = (event) => {
        if (isFromField(event?.target)) return
        const key = event?.key
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          event.preventDefault?.()
          onMove?.(task, key === 'ArrowDown' ? 1 : -1)
          return
        }
        if (key === 'Escape') {
          if (open && typeof onClose === 'function') {
            event.preventDefault?.()
            onClose(task)
          }
          return
        }
        if (key === 'Enter') {
          // 已经结束的工作项上回车什么都不做：开工按钮也是灰的。
          if (finished) return
          event.preventDefault?.()
          onStart(task)
          return
        }
        const plain = (event?.metaKey === true || event?.ctrlKey === true) && !event?.altKey
        if (plain && event?.shiftKey === true && (key === 'x' || key === 'X')) {
          event.preventDefault?.()
          onToggle(task)
        }
      }

      const row = h('div', {
        role: 'listitem',
        tabIndex: 0,
        'data-row': task.id,
        onKeyDown: keyDown,
        style: {
          display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px',
          borderBottom: open ? 'none' : '1px solid var(--dsw-alias-border-l1, transparent)',
        },
      },
      h('button', {
        type: 'button',
        disabled: !expandable,
        // 无障碍：读屏要靠它知道这一行能不能展开、现在是开还是关。
        'aria-expanded': expandable ? open === true : undefined,
        'aria-label': open ? t('detail.collapse') : t('detail.expand'),
        'data-expand': task.id,
        onClick: () => onExpand?.(task),
        style: {
          width: 16, padding: 0, border: 'none', background: 'transparent',
          cursor: expandable ? 'pointer' : 'default', fontSize: 10,
          color: 'var(--dsw-alias-label-tertiary, inherit)',
        },
      }, chevron),
      // 勾选框只在"人自己结案"有意义的地方出现（spec §8.4）：待确认的行不渲染
      // 它——那件事能不能算完要由「确认完成」回答，不能靠一个勾选框绕过闸门。
      pending
        ? null
        : h('button', {
          type: 'button',
          disabled: busy,
          'aria-label': done ? t('row.markOpen') : t('row.markDone'),
          'aria-pressed': done,
          onClick: () => onToggle(task),
          style: {
            width: 20, height: 20, borderRadius: 6, cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-l2, currentColor)',
            background: done ? 'var(--dsw-alias-brand-primary, currentColor)' : 'transparent',
            color: done ? 'var(--dsw-alias-label-on-color, transparent)' : 'inherit',
          },
        }, done ? '✓' : ''),
      h('span', {
        style: {
          // `minWidth: 0` 是必需的：flex 项默认 `min-width: auto`，标题不写它就
          // 不肯缩到内容宽度以下，行内的长工作区名会把整行顶出边界。
          flex: 1, minWidth: 0, fontSize: 14,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          textDecoration: done ? 'line-through' : 'none',
          opacity: done ? 0.6 : 1,
          color: 'var(--dsw-alias-label-primary, inherit)',
        },
      }, task.title),
      itemProgress(task) === null
        ? null
        : h('span', {
          style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, inherit)' },
          'data-progress': task.id,
        }, itemProgress(task)),
      // 「待你确认」是一枚**可点**的徽标：点了跳到「待确认」视图。文案纪律（spec
      // §8.4）说死了这里只能这么写——不能有 ✓、不能有删除线、不能写"已完成"。
      // 待确认的行本来就不进「进行中」，所以这里不会和「确认完成」按钮重复出现。
      pending
        ? h('button', {
          type: 'button',
          'data-review-badge': task.id,
          title: t('row.jumpToReview'),
          onClick: () => onOpenReview?.(task),
          style: {
            padding: 0, border: 'none', background: 'transparent', cursor: 'pointer',
            fontSize: 12, color: 'var(--dsw-alias-state-warn-primary, currentColor)',
          },
        }, t('row.awaitingReview'))
        : null,
      h(RowWorkspace, { task, workspaces, busy, onChange: onWorkspace }),
      // 开工是人的动作（spec §8.3）。没有工作区就没有"在哪开"，置灰而不是隐藏：
      // 一行能开工的工作项旁边出现一个说不清的缺口比按钮灰着更难懂。
      h('button', {
        type: 'button',
        disabled: busy || !task.workspaceId || starting || finished,
        title: finished
          ? t('launch.unavailableDone')
          : (task.workspaceId ? t('row.start') : t('launch.workspaceRequired')),
        'aria-label': t('row.start'),
        onClick: () => onStart(task),
        style: {
          padding: '2px 8px', fontSize: 12, borderRadius: 6, cursor: busy || !task.workspaceId ? 'default' : 'pointer',
          border: '1px solid var(--dsw-alias-border-l2, transparent)',
          background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
        },
      }, starting ? t('row.starting') : t('row.start')),
      h('button', {
        type: 'button',
        disabled: busy,
        'aria-label': t('row.delete'),
        onClick: () => onRemove(task),
        style: {
          border: 'none', background: 'transparent', cursor: 'pointer',
          color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: 12,
        },
      }, t('row.delete')))

      if (!open || !expandable) return row
      return h('div', { key: task.id, style: { borderBottom: '1px solid var(--dsw-alias-border-l1, transparent)' } },
        row,
        h(Detail, {
          task,
          busy,
          onItems,
          onDescription,
          onSaveRequest,
          // 「取消挂」走面板的 `run()`：写失败与随后的读失败合成一条消息，落在
          // 面板自己的错误条上（与确认 / 退回同一套）。详情只拿得到 sessionId，
          // 工作项就是这一行，在这里绑上。
          onUnlinkSession: typeof onUnlinkSession === 'function'
            ? (sessionId) => onUnlinkSession(task.id, sessionId)
            : undefined,
          // 开工失败由面板自己报到错误条上；详情里的会话区只负责"点开"，
          // 所以这里拿到的是同一个 start 处理器。
          onOpenSession: (sessionId) => {
            const ui = service(ctxRef.current, 'uiWorkspace')
            if (ui === null || ui === undefined || typeof ui.openSession !== 'function') return false
            try {
              ui.openSession(sessionId)
              return true
            } catch (reason) {
              // 打开失败不能让整块面板炸掉：交给面板的错误条说一句。
              onLaunchFailed?.(message(reason))
              return false
            }
          },
          canOpenSession: canOpenSession(service(ctxRef.current, 'uiWorkspace')),
        }))
    }

    /**
     * 「待确认」里那一条的完成声明：一句 summary、来源会话前 8 位、声明时刻。
     *
     * 它**不是**这一行本身（那一行照常由 `Row` 渲染），而是紧贴在行上面的一小块，
     * 免得同一件事在页面上出现两次。`data-queue` 是这条闸门的锚点。
     *
     * 文案纪律（spec §8.4）：这一块不放任何完成态的视觉（✓ / 删除线 /「已完成」），
     * 第一句就是「待你确认」，后面只跟完成**声明**本身。
     */
    function reviewRow(task) {
      if (!reviewPending(task)) return null
      const review = task.review
      const summary = typeof review.summary === 'string' && review.summary.trim() !== ''
        ? review.summary
        : t('review.noSummary')
      const sessionId = shortSession(review.sessionId) || shortSession(
        [...(Array.isArray(task.sessions) ? task.sessions : [])].reverse().find((s) => typeof s?.sessionId === 'string')?.sessionId,
      )
      return h('div', {
        key: `${task.id}-review`,
        'data-queue': task.id,
        style: {
          margin: '0 16px', padding: '8px 10px', fontSize: 12, borderRadius: 8,
          border: '1px solid var(--dsw-alias-border-l1, transparent)',
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
          color: 'var(--dsw-alias-label-tertiary, inherit)',
          display: 'flex', flexDirection: 'column', gap: 2,
        },
      },
      // 第一句先把状态说清楚：这是「待你确认」的完成声明，不是完成。
      h('span', { style: { color: 'var(--dsw-alias-state-warn-primary, currentColor)', fontWeight: 600 } },
        t('row.awaitingReview')),
      h('span', null, t('review.summary', { summary })),
      h('span', null, [
        sessionId === '' ? null : t('review.session', { id: sessionId }),
        formatWhen(review.at),
      ].filter((part) => part !== null && part !== '').join(' · ')))
    }

    /**
     * 「确认完成」与「退回」——人在完成闸门上的两个回答（spec §8.4）。
     *
     * 两个都走面板的 `run()`：写失败与随后读失败由它合成一条消息，这里只管
     * 按钮长什么样。
     */
    function ReviewActions({ task, busy, onConfirm, onReject }) {
      const button = (label, key, onClick, primary) => h('button', {
        [key]: task.id,
        type: 'button',
        disabled: busy,
        onClick: () => onClick(task),
        style: {
          padding: '2px 8px', fontSize: 12, borderRadius: 6, cursor: busy ? 'default' : 'pointer',
          border: '1px solid var(--dsw-alias-border-l2, transparent)',
          background: primary ? 'var(--dsw-alias-bg-layer-1, transparent)' : 'transparent',
          color: primary ? 'var(--dsw-alias-label-primary, inherit)' : 'var(--dsw-alias-label-tertiary, inherit)',
        },
      }, label)
      return h('div', {
        style: {
          display: 'flex', justifyContent: 'flex-end', gap: 8,
          padding: '6px 16px 0', marginTop: -4,
        },
      },
      button(t('review.reject'), 'data-reject', onReject, false),
      button(t('review.confirm'), 'data-confirm', onConfirm, true))
    }

    /** 行上的 `2/5`；没有子项就不占位置。 */
    function itemProgress(task) {
      const items = Array.isArray(task?.items) ? task.items : []
      if (items.length === 0) return null
      return `${items.filter((item) => item?.doneAt !== null && item?.doneAt !== undefined).length}/${items.length}`
    }

    /** `uiWorkspace.openSession` 存在且是函数时，会话才会显示成按钮。 */
    function canOpenSession(uiWorkspace) {
      return uiWorkspace !== null && uiWorkspace !== undefined && typeof uiWorkspace.openSession === 'function'
    }

    /**
     * 事件是不是从"要自己收键"的控件里冒上来的。
     *
     * 不用 `instanceof` / `matches`：测试与 SSR 里没有真实的 `HTMLElement`，
     * 一个标签名判断在任何环境下都成立，而这里要防的正是"在输入框里按方向键
     * 结果焦点跳走了"。
     */
    const FIELD_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])
    function isFromField(target) {
      if (target === null || target === undefined) return false
      const tag = typeof target.tagName === 'string' ? target.tagName.toUpperCase() : ''
      if (FIELD_TAGS.has(tag)) return true
      // 宿主自己的富文本 / 下拉也可能落在这里。
      if (target.isContentEditable === true) return true
      const role = typeof target.getAttribute === 'function' ? target.getAttribute('role') : ''
      return role === 'textbox' || role === 'combobox'
    }

    /**
     * 输入法正在合成（中文/日文用 Enter 确认候选词）时的那次按键，不属于编辑器。
     *
     * Chrome / Safari 在合成期会给 `isComposing=true` 或 `keyCode=229`；React 的
     * 合成事件要把 `nativeEvent` 一起看。两处都判，是因为不同浏览器/不同阶段
     * （候选词确认的那一下）只带其中一个标记。
     */
    function isComposingEvent(event) {
      if (event === null || event === undefined) return false
      if (event.isComposing === true || event.keyCode === 229) return true
      const native = event.nativeEvent
      return native !== null && native !== undefined
        && (native.isComposing === true || native.keyCode === 229)
    }

    // ------------------------------------------------------- 详情抽屉（四块）

    /**
     * 展开着的那一条工作项的编辑器状态：`{ description, items, focus, saved }`。
     *
     * 一次只展开一条（见 `PanelBody.expanded`），所以这里最多一两条记录；关掉
     * 详情时由 `PanelBody` 清掉对应那条，重新展开会从行对象重新取初值。
     */
    const detailDrafts = {}

    /**
     * 子项输入框上的"第几行"属性。
     *
     * 它既是渲染时写的属性，也是找元素用的选择器——**同一份**来源，所以不会
     * 出现"渲染写 index、查询拿 id"这种只在真实浏览器里才暴露的错配。
     */
    const DETAIL_FOCUS_ATTR = 'data-focus-item'

    /**
     * 第 `index` 个子项输入框的选择器与它的属性值。
     *
     * @param {number} index
     * @returns {string} CSS 选择器
     */
    function detailItemFocusSelector(index) {
      return `[${DETAIL_FOCUS_ATTR}="${index}"]`
    }

    /**
     * 详情抽屉：描述 / 子项 / 会话 / 时间线。四块的数据都来自行对象本身
     * （`GET /list` 返回的就是完整文档），不发额外请求。
     *
     * 收起 / 重新展开**不丢**未保存的编辑：收起前由 `PanelBody` 先让这里把描述
     * flush 下去（`onSaveRequest`），写成功才收起。同一份数据只有一条保存语义，
     * 与勾选 / 增删子项走的是同一条链——不会偷偷攒着一份看不见的草稿，也不会
     * 静默丢掉用户刚敲的那一版。
     */
    function Detail({
      task, busy, onItems, onDescription, onOpenSession, canOpenSession: canOpen, onSaveRequest,
      onUnlinkSession,
    }) {
      const taskId = typeof task?.id === 'string' ? task.id : ''

      /**
       * 编辑器状态**挂在这条工作项上**（`detailDrafts`），而不是挂在组件实例里。
       *
       * 原因：受控输入的值一旦在组件实例里，就必须同时管住三件事——实例身份
       * 在行前插/删时会不会串、面板每 160ms 一次的轮询重渲染会不会把草稿冲掉、
       * 写盘后的刷新会不会把它改回去。这一版把它们压成一条规则：**同一时间只有
       * 一条工作项展开**，所以"当前草稿"就是一份，跟随 `taskId` 换而不是跟随组件
       * 实例换。宿主（React）在实例之间怎么复用无关紧要，值不会错位。
       */
      const draft = detailDrafts[taskId] ?? (detailDrafts[taskId] = {
        description: typeof task.description === 'string' ? task.description : '',
        // 行对象上的 `description` 是这一版的起点：内容没变就不写。
        saved: typeof task.description === 'string' ? task.description : '',
        items: itemList(task.items).slice(),
        focus: -1,
        // 有一次描述保存在飞：用来挡重复提交，不是水位线。
        sending: false,
      })
      const description = draft.description
      const items = draft.items
      /**
       * 草稿住在 `detailDrafts` 里（跟着工作项，不跟着组件实例），但**写它必须
       * 触发一次重渲染**。
       *
       * 这不是"顺手加一下"：React 处理完一个 input 事件后，会把 DOM 的值恢复成
       * 当前 props 里的 `value`。这些输入是受控的（`value={draft.description}`），
       * 所以只改一个普通对象、不 setState，React 就认为"值没变"，把用户刚敲的字
       * 还原回去——表现是光标能进、敲一个字立刻消失，输入法连候选都组不出来。
       * 以前它看起来能用，是因为别的更新（轮询、写盘后的 reload）偶尔碰巧重渲染了。
       */
      const [, bumpDraft] = useState(0)
      const setDescription = (next) => { draft.description = next; bumpDraft((n) => n + 1) }
      const setItems = (next) => { draft.items = next; bumpDraft((n) => n + 1) }
      const setFocusIndex = (next) => { draft.focus = next; bumpDraft((n) => n + 1) }
      // 焦点要落在目标行的**末尾**还是行首：退格是"回到上面那一条继续说"，
      // 回车是"新起一条"，两者不一样。
      const setFocusAtEnd = (next) => { draft.focusAtEnd = next >= 0 }
      const focusIndex = draft.focus
      /**
       * 描述的水位线是**服务端那一版**，不是用户敲的那一版。
       *
       * Host 会规整描述（比如首尾空白、长度上限），所以写成功之后，`reload()`
       * 带回来的 `task.description` 可能跟用户敲的字符串不同。如果水位线记的是
       * 用户敲的那串，下一次失焦就会拿"规整后的值 vs 用户原串"判定为"又变了"，
       * 于是重复发一次同一个写入。
       *
       * 所以：成功 → 水位线换成 `task.description`（服务端返回的那一版）；
       * 失败 → 水位线退回上次已知的服务端值，让"下一次失焦再试一次"是有意的
       * 重试，而不是水位线错位。
       */
      const saveDescription = async () => {
        const serverValue = typeof task.description === 'string' ? task.description : ''
        // 已经有内容在飞：等它回来，别叠第二次。
        if (draft.sending !== false) return draft.sending
        // 编辑器里的内容与最后一次已知的服务端值一样：没什么可写的。
        if (description === draft.saved) return true
        const sending = description
        // `sending` 既当"在飞"的标记，也当那一趟的 promise：子项的写入要**排在
        // 它后面**（见 `pushItems`），否则 reload 赶在 PATCH 前面回来，用户刚敲的
        // 描述就被当成已保存、静默退回服务端那一版。
        draft.sending = (async () => {
          try {
            // 保存函数交还的是 reload 之后的那一版：`task` 是这次渲染的快照，
            // 它上面的 description 永远是写之前的值。
            const fresh = await onDescription(task, sending)
            // `onDescription` 走的是面板的 `run()`：它把写失败记进错误条、自己
            // **不抛**。所以"成没成"只能从返回值读——`ok === false` 就是没写进去，
            // 这一趟必须如实回答 `false`，否则收起详情的守卫会以为落库了、把草稿删掉。
            if (fresh?.ok === false) {
              draft.saved = serverValue
              return false
            }
            // 保存**只更新水位线，不动编辑器**。
            //
            // 编辑器里的内容归用户：保存走一趟再回来，中间用户可能继续敲、
            // 也可能点了别处（失焦）。任何"把编辑器设成服务端那一版"的写法，都会
            // 在某些时序下用旧文本盖掉用户刚写的字——这正是"失焦后内容变回去"
            // 那条反馈。服务端的回声只用来判断"下次还需不需要再写"（`saved`），
            // 不用来改写用户眼前的东西。
            // 水位线记**这次发出去的那一版**：它和编辑器里的内容一致，所以
            // "内容没变就不再写"这条判断成立；服务端可能把它裁掉空白，但那不影响
            // 判断（再比一次也不会相等地变化），也不会把用户眼前的字改掉。
            draft.saved = sending
            return true
          } catch {
            // 没写进去：水位线退回服务端上一次的值。**这是有意的重试**——下一次
            // 失焦会再发一次同一个改动，而不是把没写成功的编辑当成已保存。
            draft.saved = serverValue
            return false
          } finally {
            draft.sending = false
          }
        })()
        return draft.sending
      }

      /**
       * 把这条详情的 flush 入口交给面板：收起（或换一条展开）之前，面板要先把
       * 未保存的描述写下去。
       *
       * 面板只知道"哪一条要收起"，不知道 textarea 里现在是什么、上一次写进去的
       * 是哪一个版本——那份"水位线"在 `saveDescription` 手里。所以交出的是**同一个
       * 函数**：收起路径与勾选子项用的是同一条 flush 链，而不是各写一份。
       *
       * 每次渲染都重新登记：闭包要落到最新的草稿上（`task` 是这一版的快照）。
       */
      if (typeof onSaveRequest === 'function') onSaveRequest(taskId, saveDescription)

      /**
       * 子项的每一次写入都先**把描述写下去**。
       *
       * 勾选 / 删一行会立刻 `POST /items` → `run()` → `reload()`。如果这一刻描述
       * 还有一版没保存，reload 回来的 `task.description` 就是服务端那一版，草稿里
       * 被当成了"已保存"——用户刚改的描述静默丢失。所以顺序固定：先 flush 描述，
       * 再动子项。
       *
       * 描述写失败时**不做**子项写入：`run()` 的 reload 一样会冲掉那份草稿，两条
       * 都发出去只是把丢失换了个顺序。失败由 `saveDescription` 自己在错误条上报。
       */
      const pushItems = async (next) => {
        const saved = await saveDescription()
        if (saved === false) return
        setItems(next)
        setFocusIndex(-1)
        // 勾选 / 增删都立即落库：清单是这条工作项的真实状态，不是草稿。
        void onItems(task, itemsPayload(next))
      }

      const tick = (index) => {
        if (busy) return
        const at = items[index]
        const ticked = at.doneAt === null || at.doneAt === undefined
        const next = items.map((item, position) => (position === index
          ? {
            ...item,
            doneAt: ticked ? Date.now() : null,
            // 勾上与退回谁做的是 Host 记的账；客户端只把"这次是人勾的"说清楚。
            doneBy: ticked ? 'human' : null,
          }
          : item))
        pushItems(next)
      }

      /**
       * 子项输入框失焦：和勾选 / 增删是**同一条**链——先把描述写下去，再提交子项。
       *
       * 只调 `onItems` 的话，`run()` 后面的 reload 会带着服务端那一版描述回来、
       * 把草稿冲掉：用户刚在描述框里改的那一版就这么没了（`pushItems` 正是为了
       * 这件事才先 flush）。
       */
      const blurItem = () => {
        pushItems(items)
      }

      const itemKeyDown = (event, index) => {
        // 输入法用回车确认候选词：这不是"加一行"，也不该被 preventDefault 吃掉。
        if (isComposingEvent(event)) return
        const key = event?.key
        if (key === 'Enter') {
          // 回车 = 加一行空子项并把焦点送过去；**不**提交空行（空行在 payload 里被裁掉）。
          event.preventDefault?.()
          const next = nextItemsAfterEnter(items, index)
          setItems(next.items)
          setFocusIndex(next.focus)
          return
        }
        if (key === 'Backspace') {
          const next = nextItemsAfterBackspace(items, index)
          if (next === null) return
          event.preventDefault?.()
          setItems(next.items)
          // 焦点落到上一行末尾（"接回上面那一条说"），不只把光标丢在这一行行首。
          setFocusIndex(next.focus)
          setFocusAtEnd(next.focus)
          return
        }
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          // 子项之间挪焦点：把键吃掉，别让它冒到行上（行会把焦点挪到别的行）。
          event.preventDefault?.()
          const to = index + (key === 'ArrowDown' ? 1 : -1)
          if (to >= 0 && to < items.length) setFocusIndex(to)
        }
      }

      const editItem = (index, text) => {
        setItems(items.map((item, position) => (position === index ? { ...item, text } : item)))
      }

      const removeItem = (index) => {
        if (busy) return
        pushItems(items.filter((_item, position) => position !== index))
      }

      const addItem = () => {
        const next = nextItemsAfterEnter(items, items.length - 1)
        setItems(next.items)
        setFocusIndex(next.focus)
      }

      const descriptionKeyDown = (event) => {
        // 描述是多行的：裸 Enter 必须留给换行；⌘/Ctrl+Enter 才是"保存"。
        if (event?.key !== 'Enter') return
        if (event.metaKey !== true && event.ctrlKey !== true) return
        event.preventDefault?.()
        void saveDescription()
      }

      // 焦点是副作用，只能在提交之后动：渲染期间碰 DOM，React 会警告，而且在
      // 伪造的测试渲染器里根本不该发生。`focusIndex` 就是"下一次提交把焦点放到
      // 哪一行"，放完就清掉，所以重渲染不会一直抢焦点。
      //
      // 选择器与渲染时的属性名必须是**同一个**（`detailItemFocusSelector`）：
      // 两边各写一遍的话，一边是下标、一边是 id 这种错配不会被任何断言抓到。
      useEffect(() => {
        if (focusIndex < 0) return
        try {
          const element = window?.document?.querySelector?.(detailItemFocusSelector(focusIndex))
          element?.focus?.()
          // 光标放到末尾：`setSelectionRange` 在 input[type=text] 上是有的，
          // 拿不到就算了（焦点本身已经对了）。
          if (draft.focusAtEnd && typeof element?.setSelectionRange === 'function') {
            const end = String(element.value ?? '').length
            element.setSelectionRange(end, end)
          }
        } catch {
          /* 拿不到焦点不影响可用：键盘流的方向键仍然能挪 */
        }
      }, [focusIndex, items.length])

      const doneCount = items.filter((item) => item.doneAt !== null && item.doneAt !== undefined).length
      const sessions = Array.isArray(task.sessions) ? task.sessions : []
      // 时间线倒序：Host 追加写入，所以反过来就是"最近在上"。
      const activity = (Array.isArray(task.activity) ? task.activity : []).slice().reverse()
      // spec §8.4：多个会话声称完成时，`review` 只留最后一条，前面几条只在时间线里
      // 留下 `claim-requested`。详情里得把这件事说出来——否则人以为只有一个会话说了。
      // 只有一条时（绝大多数情况）不显示，免得每一条待确认都多一行噪音。
      const claims = claimCount(task)

      return h('div', {
        'data-detail': task.id,
        style: {
          padding: '4px 12px 12px 38px', display: 'flex', flexDirection: 'column', gap: 12,
          fontSize: 12, color: 'var(--dsw-alias-label-primary, inherit)',
        },
      },
      // ---- 多个会话声称完成
      claims <= 1 ? null : h('div', {
        'data-claims': task.id,
        style: {
          padding: '4px 8px', borderRadius: 8, fontSize: 12,
          border: '1px solid var(--dsw-alias-border-l1, transparent)',
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
          color: 'var(--dsw-alias-state-warn-primary, currentColor)',
        },
      }, t('detail.claims', { n: claims, m: claims - 1 })),
      // ---- 描述
      h('div', { 'data-block': 'description' },
        h('div', { style: BLOCK_HEADING }, t('detail.description')),
        h('textarea', {
          value: description,
          'aria-label': t('detail.description'),
          placeholder: t('detail.descriptionPlaceholder'),
          rows: 3,
          disabled: busy,
          onChange: (event) => setDescription(event.target.value),
          onBlur: () => { void saveDescription() },
          onKeyDown: descriptionKeyDown,
          style: {
            width: '100%', boxSizing: 'border-box', padding: '6px 8px', fontSize: 13,
            borderRadius: 8, resize: 'vertical', fontFamily: 'inherit',
            border: '1px solid var(--dsw-alias-border-l2, transparent)',
            background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
          },
        }),
        h('div', { style: { marginTop: 4, color: 'var(--dsw-alias-label-tertiary, inherit)' } },
          description === '' ? t('detail.noDescription') : t('detail.hint'))),

      // ---- 子项
      h('div', { 'data-block': 'items' },
        h('div', { style: BLOCK_HEADING }, t('detail.items', { done: doneCount, total: items.length })),
        items.length === 0
          ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)' } }, t('detail.itemsEmpty'))
          : items.map((item, index) => h('div', {
            key: item.id,
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0' },
          },
          h('input', {
            type: 'checkbox',
            checked: item.doneAt !== null && item.doneAt !== undefined,
            disabled: busy,
            'data-id': item.id,
            'aria-label': item.text === '' ? t('detail.itemPlaceholder') : item.text,
            onChange: () => tick(index),
          }),
          h('input', {
            type: 'text',
            value: item.text,
            'data-item': item.id,
            [DETAIL_FOCUS_ATTR]: index,
            'aria-label': t('detail.itemPlaceholder'),
            placeholder: t('detail.itemPlaceholder'),
            disabled: busy,
            autoFocus: focusIndex === index,
            onChange: (event) => editItem(index, event.target.value),
            onKeyDown: (event) => itemKeyDown(event, index),
            // 文本失焦才提交；回车/退格只改本地清单。
            onBlur: () => { void blurItem() },
            style: {
              flex: 1, padding: '2px 6px', fontSize: 13, borderRadius: 6,
              border: 'none', background: 'transparent', color: 'inherit',
            },
          }),
          h('button', {
            type: 'button',
            disabled: busy,
            'aria-label': t('detail.removeItem'),
            onClick: () => removeItem(index),
            style: {
              border: 'none', background: 'transparent', cursor: busy ? 'default' : 'pointer',
              color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: 12,
            },
          }, '×'))),
        h('button', {
          type: 'button',
          disabled: busy,
          onClick: addItem,
          style: {
            marginTop: 4, padding: '2px 8px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-l2, transparent)',
            background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
          },
        }, t('detail.addItem')),
        h('div', { style: { marginTop: 4, color: 'var(--dsw-alias-label-tertiary, inherit)' } }, t('detail.itemHint'))),

      // ---- 会话
      //
      // 每条会话右边一个小的「取消挂」：挂错了要能摘。它和左边那段文字是**两条**
      // 独立的按钮——能点开会话的那一段仍然是"点开"，不是"摘掉"，两个动作不能
      // 挤进同一次点击里。
      h('div', { 'data-block': 'sessions' },
        h('div', { style: BLOCK_HEADING }, t('detail.sessions', { n: sessions.length })),
        sessions.length === 0
          ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)' } }, t('detail.sessionsEmpty'))
          : sessions.map((session) => {
            const id = typeof session?.sessionId === 'string' ? session.sessionId : ''
            const when = formatWhen(session?.at)
            // 拿不到 `uiWorkspace` 就只是文本：一个点了没反应的按钮比不显示更糟。
            const label = [shortSession(id), when].filter((part) => part !== '').join(' · ')
            return h('div', {
              key: id,
              'data-session-row': id,
              style: { display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0' },
            },
            canOpen
              ? h('button', {
                type: 'button',
                title: id,
                onClick: () => onOpenSession?.(id),
                style: {
                  flex: 1, minWidth: 0, display: 'block', padding: 0, border: 'none',
                  background: 'transparent', cursor: 'pointer', fontSize: 12, color: 'inherit',
                  textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                },
              }, label)
              : h('div', { title: id, style: { flex: 1, minWidth: 0 } }, label),
            // 没有处理函数（理论上不该发生）就不给这个按钮，而不是给一个点了没反应的。
            typeof onUnlinkSession !== 'function' || id === ''
              ? null
              : h('button', {
                type: 'button',
                'data-unlink': id,
                disabled: busy,
                'aria-label': t('link.unlink'),
                title: t('link.unlink'),
                onClick: () => onUnlinkSession(id),
                style: {
                  flex: 'none', padding: '0 6px', fontSize: 12, borderRadius: 6,
                  cursor: busy ? 'default' : 'pointer',
                  border: 'none', background: 'transparent',
                  color: 'var(--dsw-alias-label-tertiary, inherit)',
                },
              }, t('link.unlink')))
          })),

      // ---- 时间线
      h('div', { 'data-block': 'activity' },
        h('div', { style: BLOCK_HEADING }, t('detail.activity')),
        activity.length === 0
          ? h('div', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)' } }, t('detail.activityEmpty'))
          : activity.map((entry, index) => h('div', {
            key: `${entry?.at ?? index}:${index}`,
            'data-kind': typeof entry?.kind === 'string' ? entry.kind : '',
            title: formatWhen(entry?.at),
            style: { padding: '2px 0', color: 'var(--dsw-alias-label-tertiary, inherit)' },
          }, [formatWhen(entry?.at), activityLabel(entry)].filter((part) => part !== '').join(' · ')))))
    }

    /** 详情里每一块的标题：同一份样式，不在四处各写一遍。 */
    const BLOCK_HEADING = {
      marginBottom: 4,
      color: 'var(--dsw-alias-label-tertiary, inherit)',
    }

    /**
     * Keep a crash inside this panel.
     *
     * The shell supervises slot entries: a component that throws while
     * rendering is retired from its cell, which a user experiences as a blank
     * panel that never comes back. Containing our own failures turns that into
     * a visible message with a retry button.
     */
    class PanelBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
        this.retry = this.retry.bind(this)
      }

      static getDerivedStateFromError(error) {
        return { error }
      }

      componentDidCatch(error) {
        try {
          console.error('[dsh-tasks] panel render failed', error)
        } catch {
          /* logging must never throw */
        }
      }

      retry() {
        this.setState({ error: null })
      }

      render() {
        const { error } = this.state
        if (error !== null) {
          return h('div', { style: { padding: 16, fontSize: 13, color: 'var(--dsw-alias-state-error-primary, inherit)' } },
            h('span', { role: 'alert' }, t('boundary.title', { message: message(error) })),
            h('button', { type: 'button', onClick: this.retry, style: { marginLeft: 8 } }, t('panel.retry')))
        }
        return h(this.props.component, this.props.componentProps)
      }
    }

    /**
     * 面板顶部的到期提醒条（v3）。
     *
     * 它**在面板里面**、列表上方，不是浮层：v3 不引入 overlay。状态和列表是同一
     * 页上的两件事，提醒条只是最先看见的那一行。
     *
     * 三件事各自独立，任何一件坏了都不该让另外两件坏掉：
     *  - 读 `/due`：失败就不渲染（提醒条是提示，不是错误）；
     *  - 「知道了」：写 localStorage，同一 `id` 同一 `dueAt` 不再提示；
     *  - 系统通知（可选）：权限请求**只在人点「开启通知」时**发生。
     *
     * @param {object} props
     * @param {(now: number) => Promise<{ items?: object[], notify?: boolean }>} props.load
     * @param {(taskId: string) => void} props.onOpen  点一条 → 展开那条的详情
     * @param {(message: string) => void} props.onError 通知被拒 → 写给页面上的错误横幅
     */
    function DueBar({ load, onOpen, onError }) {
      // 已经算好的那一批（Host 算的，已剔除"知道了"的）。
      const [items, setItems] = useState([])
      const [, bump] = useState(0)
      // 每轮重读都换一次"世代"，好让「知道了」之后重新过滤：ack 存在
      // localStorage 里，不是 React state。
      const ack = useRef(readDueAck())

      // 定时器与它自己最近一次的结果放在同一个 ref 里：effect 只跑一次，
      // 定时器却要读到**最新**的 notify/items。
      const live = useRef({ items: [], notify: false, sent: new Set() })

      useEffect(() => {
        let alive = true
        let timer = null
        const read = async () => {
          // 页面在后台就不必算：省电，也没人在看。
          if (globalThis.document?.hidden === true) return
          let payload
          try {
            payload = await load(Date.now())
          } catch {
            // 读失败：这一条不渲染。绝不写进错误横幅——其他读取可能正好是好的，
            // 而"到期提醒没读到"不是用户当下需要处理的事。
            return
          }
          if (!alive) return
          const next = unackedItems(payload?.items, ack.current)
          live.current = { items: next, notify: payload?.notify === true, sent: live.current.sent }
          setItems(next)
          // 只对**新出现**的逾期项发通知；同一 id 同一 dueAt 只发一次（内存里记）。
          const notifications = globalThis.Notification
          if (live.current.notify && typeof notifications === 'function'
            && notifications.permission === 'granted') {
            for (const item of next) {
              if (item.state !== 'overdue') continue
              const key = `${item.id}@${item.dueAt}`
              if (live.current.sent.has(key)) continue
              live.current.sent.add(key)
              try {
                void new notifications(truncateTitle(item.title), {
                  body: t('due.notifyBody', { title: item.title, state: dueStateLabel(item, activeLang()) }),
                })
              } catch {
                /* 通知失败不影响提醒条本身 */
              }
            }
          }
        }
        void read()
        timer = setInterval(() => { void read() }, DUE_TICK_MS)
        // 卸载即清：一个没人看的面板不该每 60 秒发一次请求。
        return () => {
          alive = false
          if (timer !== null && timer !== undefined) clearInterval(timer)
        }
        // `load` 每次渲染都是新函数（面板的函数不 memo），这个 effect 只该跑一次。
      }, [])

      const ackAll = () => {
        const next = new Map(ack.current)
        for (const item of items) next.set(item.id, item.dueAt)
        ack.current = next
        writeDueAck(next)
        setItems([])
        bump((value) => value + 1)
      }

      /** 权限请求只能由这次点击触发——挂载时绝不自动问。 */
      const enableNotifications = async () => {
        const notifications = globalThis.Notification
        if (typeof notifications !== 'function') return
        try {
          const answer = await notifications.requestPermission()
          // 拿到了就立刻补发这一批：它们是在"没权限"的时候出现的。
          if (answer === 'granted') live.current.sent = new Set()
          // 被拒（或这次点了「不允许」）必须说出来：什么都没发生，用户只会反复
          // 点同一个按钮。`due.notifyDenied` 一直在字典里，只是没人用。
          if (answer !== 'granted') onError(t('due.notifyDenied'))
          bump((value) => value + 1)
        } catch {
          // 请求本身抛错（浏览器策略、非安全上下文）：同样不能沉默。
          onError(t('due.notifyDenied'))
        }
      }

      // 没有要提醒的：整条不渲染（`return null`），列表的位置不发出一条空白。
      if (items.length === 0) return null

      const lang = activeLang()
      const shown = items.slice(0, DUE_SHOWN)
      const rest = items.length - shown.length
      // 这一批里有没有逾期的：有就按错误色，只有"今天到期"就用警示色。
      const tone = items.some((item) => item.state === 'overdue')
        ? 'var(--dsw-alias-state-error-primary, currentColor)'
        : 'var(--dsw-alias-state-warn-primary, currentColor)'
      const notifications = globalThis.Notification
      const canNotify = typeof notifications === 'function'
        && notifications.permission !== 'granted'

      return h('div', {
        role: 'status',
        'data-block': 'due',
        'aria-label': t('due.label'),
        style: {
          display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8,
          margin: '0 16px 8px', padding: '6px 10px', fontSize: 12, borderRadius: 8,
          border: `1px solid ${tone}`, color: tone,
          background: 'var(--dsw-alias-bg-layer-1, transparent)',
        },
      },
      h('span', { style: { color: 'inherit', opacity: 0.9 } }, t('due.label')),
      shown.map((item) => h('button', {
        key: item.id,
        type: 'button',
        'data-due-item': item.id,
        // 每条一种颜色：逾期的红，今天到期的黄。混在一批里也分得清。
        style: {
          padding: '1px 6px', fontSize: 12, borderRadius: 999, cursor: 'pointer',
          border: '1px solid currentColor', background: 'transparent',
          color: item.state === 'overdue'
            ? 'var(--dsw-alias-state-error-primary, inherit)'
            : 'var(--dsw-alias-state-warn-primary, inherit)',
        },
        onClick: () => onOpen(item.id),
      }, `${truncateTitle(item.title)} · ${dueStateLabel(item, lang)}`)),
      rest > 0
        ? h('span', { 'data-due-rest': rest, style: { color: 'inherit' } }, t('due.more', { n: rest }))
        : null,
      h('span', { style: { flex: 1 } }),
      canNotify
        ? h('button', {
          type: 'button',
          'data-due': 'notify',
          onClick: () => { void enableNotifications() },
          style: {
            padding: '2px 8px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-l2, transparent)',
            background: 'transparent', color: 'var(--dsw-alias-label-tertiary, inherit)',
          },
        }, t('due.notify'))
        : null,
      h('button', {
        type: 'button',
        'data-due': 'ack',
        onClick: ackAll,
        style: {
          padding: '2px 8px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
          border: '1px solid var(--dsw-alias-border-l2, transparent)',
          background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
        },
      }, t('due.ack')))
    }

    // ------------------------------------------------------------ 「总结」视图
    //
    // 一块纯文本的总结：五个数 + 两张表（spec §2 明说不做图表）。
    //
    // 拉取时机只有一个：**点「生成总结」**。它不在面板挂载时读（总结是偶尔看
    // 一眼的东西），也不在进这一档时读——范围是人选的，自动发一次请求等于回答
    // 一个没人问的问题。离开再回来连请求都不发：屏幕上是上一次生成的那一份，
    // 范围也还是那一个；要更新就再点一次按钮。
    //
    // 数字不在这里算，也不在工作区筛选下缩小：它回答的是"这段时间我扛了哪些事"。

    /** 一张总结表：表头一行 + 每个日期/工作区一行，纯文本单元格。 */
    function WeekTable({ id, caption, head, rows }) {
      return h('table', {
        'data-week': id,
        'aria-label': caption,
        style: {
          width: '100%', marginTop: 12, borderCollapse: 'collapse', fontSize: 12,
          fontVariantNumeric: 'tabular-nums',
        },
      },
      h('caption', {
        style: { textAlign: 'left', padding: '0 0 4px', color: 'var(--dsw-alias-label-tertiary, inherit)' },
      }, caption),
      h('thead', null,
        h('tr', null, head.map((cell, at) => h('th', {
          key: String(at),
          scope: 'col',
          style: {
            textAlign: at === 0 ? 'left' : 'right', fontWeight: 500, padding: '4px 0',
            color: 'var(--dsw-alias-label-tertiary, inherit)',
            borderBottom: '1px solid var(--dsw-alias-border-l1, transparent)',
          },
        }, cell)))),
      h('tbody', null, rows.map((row, at) => h('tr', {
        key: String(at),
        'data-week-row': at,
        style: { borderBottom: '1px solid var(--dsw-alias-border-l1, transparent)' },
      }, row.map((cell, column) => h('td', {
        key: String(column),
        title: column === 0 ? cell.title : undefined,
        style: { textAlign: column === 0 ? 'left' : 'right', padding: '4px 0' },
      }, cell.text))))))
    }

    /** 一个单元格：短文本 + 完整文本（放 `title` 里）。 */
    const weekCell = (text, title) => ({ text: String(text), title: typeof title === 'string' && title !== '' ? title : undefined })

    /** 一个日期输入：原生 `<input type="date">`（不自己画日历）。 */
    function RangeInput({ which, value, onPick, min, max }) {
      return h('label', {
        style: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 12 },
      },
      h('span', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)' } }, t(`week.range.${which}`)),
      h('input', {
        type: 'date',
        'data-range': which,
        value,
        // 两端的下限/上限互指：当选了一个区间，另一个日历里就点不出反转的那天。
        // 原生 `min`/`max` 只是提示，`isSummaryRangeValid` 才是判据（有人手敲）。
        min: typeof min === 'string' && min !== '' ? min : undefined,
        max: typeof max === 'string' && max !== '' ? max : undefined,
        onChange: (event) => onPick(which, event?.target?.value ?? ''),
        style: {
          // 32px 高：与同级按钮一样够手指点（原生 date 输入的内容盒很矮，
          // 只给 padding 仍然会落到 24px 以下，所以把高度钉死）。
          boxSizing: 'border-box', minHeight: 32, height: 32,
          padding: '4px 8px', fontSize: 12, borderRadius: 8,
          border: '1px solid var(--dsw-alias-border-l2, transparent)',
          background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
        },
      }))
    }

    /**
     * 总结那一块的内容。**只读 props，不持有状态**：范围、拉取、失败、重试都在
     * `PanelBody` 里——「让 Agent 写总结」要的是这一份数据，按钮却在顶栏，
     * 两处都读得到同一个 `week`，才不会有第二份。
     *
     * 范围那一行在**四种画面里都在**：选不了范围，这一档就没法用。数字只在
     * `ready` 之后出现——没生成过就没有数字可显示，一份全 0 的表会读成一个结论。
     *
     * @param {object} props
     * @param {{ phase: 'idle' | 'loading' | 'ready' | 'error', report: object | null, error: string }} props.week
     * @param {{ from: string, to: string }} props.range 输入框里当前的值（不一定生成过）
     * @param {(which: 'from' | 'to', value: string) => void} props.onPickRange
     * @param {() => void} props.onGenerate
     * @param {() => void} props.onRetry
     * @param {Array<{ workspaceId: string, title: string, path: string }>} props.workspaces
     * @param {string} [props.summaryWorkspace] 认出的总结工作区 id（`''` = 没认出）
     */
    function WeekView({ week, range, onPickRange, onGenerate, onRetry, workspaces, summaryWorkspace = '' }) {
      const current = range ?? defaultSummaryRange()
      const valid = isSummaryRangeValid(current)
      // 生成中按钮不能连点；范围非法时也不能（`disabled` 是给读屏和键盘的，
      // 点击路径在 `generateSummary` 里还要再挡一次——disabled 挡不住一切）。
      const busy = week.phase === 'loading'
      const pick = typeof onPickRange === 'function' ? onPickRange : () => {}
      const generate = typeof onGenerate === 'function' ? onGenerate : () => {}

      /** 范围那一行：从 / 到 / 生成总结（以及非法时的一行提示）。 */
      const rangeRow = h('div', { 'data-week': 'range' },
        h('div', {
          role: 'group',
          'aria-label': t('week.range.generate'),
          style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 },
        },
        h(RangeInput, { which: 'from', value: current.from, onPick: pick, max: current.to }),
        h(RangeInput, { which: 'to', value: current.to, onPick: pick, min: current.from }),
        h('button', {
          type: 'button',
          'data-summary-action': 'generate',
          disabled: busy || !valid,
          onClick: () => { if (!busy && valid) generate() },
          style: {
            minHeight: 32, padding: '4px 12px', fontSize: 12, borderRadius: 8,
            cursor: busy || !valid ? 'default' : 'pointer',
            border: '1px solid var(--dsw-alias-border-l2, transparent)',
            background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
            opacity: busy || !valid ? 0.5 : 1,
          },
        }, t('week.range.generate'))),
        // 非法区间**不发请求**：一行提示说清是哪个方向反了。
        valid
          ? null
          : h('p', {
            'data-week': 'range-invalid',
            role: 'alert',
            style: {
              margin: '6px 0 0', fontSize: 12,
              color: 'var(--dsw-alias-state-error-primary, inherit)',
            },
          }, t('week.range.invalid')))

      if (week.phase === 'loading') {
        return h('div', { 'data-week': 'body', style: { padding: '0 16px 16px' } },
          rangeRow,
          h('p', {
            'data-week': 'loading',
            style: { margin: '16px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary, inherit)' },
          }, t('week.loading')))
      }
      if (week.phase === 'error') {
        return h('div', { 'data-week': 'body', style: { padding: '0 16px 16px' } },
          rangeRow,
          h('div', {
            role: 'alert',
            'data-week': 'error',
            style: {
              display: 'flex', alignItems: 'center', gap: 8, marginTop: 16,
              fontSize: 12, color: 'var(--dsw-alias-state-error-primary, inherit)',
            },
          },
          h('span', { style: { flex: 1 } }, t('error.read', { message: week.error })),
          h('button', {
            type: 'button',
            'data-week-retry': 'true',
            onClick: onRetry,
            style: {
              // 32px 高：命中区够手指点（同级的小按钮也一样）。
              minHeight: 32, padding: '4px 12px', fontSize: 12, borderRadius: 8, cursor: 'pointer',
              border: '1px solid var(--dsw-alias-border-l2, transparent)',
              background: 'transparent', color: 'inherit',
            },
          }, t('panel.retry'))))
      }

      if (week.phase !== 'ready') {
        // 还没生成过（`idle`）：只有范围选择器，没有数字、没有表。
        // 一块全是 0 的表会被读成"这段时间什么都没有"——那是个结论，而这里还
        // 没有任何数据支持它。
        return h('div', { 'data-week': 'body', style: { padding: '0 16px 16px' } },
          rangeRow,
          h('p', {
            'data-week': 'idle',
            style: { margin: '16px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary, inherit)' },
          }, t('week.idle')))
      }
      const report = week.report ?? {}
      const totals = weekTotals(report)
      const raw = report?.totals !== null && typeof report?.totals === 'object' ? report.totals : {}
      const days = (Array.isArray(report?.byDay) ? report.byDay : [])
        .filter((row) => row !== null && typeof row === 'object')
      const groups = (Array.isArray(report?.byWorkspace) ? report.byWorkspace : [])
        .filter((row) => row !== null && typeof row === 'object')
      const count = (value) => (Number.isFinite(value) && value > 0 ? String(Math.floor(value)) : '0')

      return h('div', { 'data-week': 'body', style: { padding: '0 16px 16px' } },
        rangeRow,

        // 四个大数字 + 两个小字：存量（当前进行中）与存活（到区间末尾仍未结束）。
        // 后两个是**不同的问题**：存量与区间无关，存活是这份区间的答案。
        h('div', {
          style: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 16, marginTop: 12 },
        },
        h('div', {
          role: 'group',
          'aria-label': weekSummaryLine(report),
          style: { display: 'flex', gap: 20 },
        }, totals.map((item) => h('div', {
          key: item.key,
          style: { display: 'flex', flexDirection: 'column', gap: 2 },
        },
        h('span', {
          'data-total': item.key,
          // unitless, as CSS wants for a ratio (a number becomes `px` in React)
          style: { fontSize: 22, lineHeight: '1.1', color: 'var(--dsw-alias-label-primary, inherit)' },
        }, String(item.value)),
        h('span', {
          style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, inherit)' },
        }, t(`week.${item.key}`))))),
        h('span', {
          // 「存活」是这份区间的核心数字，所以与四个事件数并排、字号一样大。
          'data-alive': 'summary',
          title: t('week.aliveHint'),
          style: {
            display: 'flex', flexDirection: 'column', gap: 2,
            fontSize: 22, lineHeight: '1.1', color: 'var(--dsw-alias-label-primary, inherit)',
          },
        }, t('week.alive', { n: count(raw.alive) })),
        h('span', {
          'data-stock': 'doing',
          style: { marginLeft: 'auto', fontSize: 12, color: 'var(--dsw-alias-label-tertiary, inherit)' },
        }, t('week.stock', { n: count(raw.doing) }))),

        // 总结是全盘的：顶栏的工作区筛选**不**作用于它，所以明说一句。
        h('p', {
          'data-week': 'scope',
          style: { margin: '8px 0 0', fontSize: 12, color: 'var(--dsw-alias-label-tertiary, inherit)' },
        }, t('week.scope')),

        // v5：没认出 summary 工作区时**常驻**一句——写完才说"落到默认工作区"
        // 太晚，人会以为是哪里配错了。认出时这行不出现：那时落到哪是显而易见的。
        summaryWorkspace === ''
          ? h('p', {
            'data-week': 'noworkspace',
            style: { margin: '4px 0 0', fontSize: 12, color: 'var(--dsw-alias-label-tertiary, inherit)' },
          }, t('week.noSummaryWorkspace'))
          : null,

        weekIsIdle(report)
          ? h('p', {
            'data-week': 'empty',
            style: { margin: '16px 0 0', fontSize: 13, color: 'var(--dsw-alias-label-tertiary, inherit)' },
          }, t('week.empty'))
          : [
            h(WeekTable, {
              key: 'byDay',
              id: 'byDay',
              caption: t('week.table.day'),
              // `存活` 这一列**一直在**：按天藏一列会让人以为表格结构变了，而
              // 没有存活项的那天写 0 本身就是答案。
              head: [t('week.col.date'), t('week.created'), t('week.started'), t('week.done'), t('week.col.alive')],
              rows: days.map((row) => [
                weekCell(formatWeekDay(row.date), row.date),
                weekCell(count(row.created)),
                weekCell(count(row.started)),
                weekCell(count(row.done)),
                weekCell(count(row.alive)),
              ]),
            }),
            h(WeekTable, {
              key: 'byWorkspace',
              id: 'byWorkspace',
              caption: t('week.table.workspace'),
              head: [t('week.col.workspace'), t('week.created'), t('week.done')],
              rows: groups.map((row) => {
                const name = weekWorkspaceName(row, workspaces)
                // 表里放截断过的名字，`title` 放认得出的那个：路径尾段比 id 有用。
                const full = weekPathTail(row.workspacePath) || name
                return [
                  weekCell(truncate(name, WEEK_WORKSPACE_MAX), full),
                  weekCell(count(row.created)),
                  weekCell(count(row.done)),
                ]
              }),
            }),
          ])
    }

    function PanelBody() {
      const [tasks, setTasks] = useState([])

      // 最新一版的列表。`task` 是某次渲染的快照；写完之后要读到 reload 带回来
      // 的那一版（Host 可能规整过描述/子项），所以另存一份可读的引用。
      /**
       * `setTasks()` 只是排队，写函数的 `await` 返回时 React 还没重渲染，所以
       * 光有 `tasksRef` 也不够：它要等下一帧才更新。`reload` 在成功后把读回来的
       * 列表同步记进 `freshTasksRef`，写完之后就从这里取"服务端那一版"。
       */
      const [proposals, setProposals] = useState([])
      const [title, setTitle] = useState('')
      const [error, setError] = useState('')
      /** 成功提示走独立通道：红色错误条 + 「重试」按钮会被读成失败。 */
      const [notice, setNotice] = useState('')
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(false)
      // 正在开工的那一条（'' = 没有）。单独一个状态而不是复用 `busy`：开工要建
      // 会话、开页面，比一次 PATCH 慢得多，按钮该说"开工中…"而不是整盘发呆。
      const [starting, setStarting] = useState('')
      // The Host may have no registry at all (the route answers 503). An empty
      // list is the honest rendering then: nothing to bind to, no error banner.
      const [workspaces, setWorkspaces] = useState([])
      // The one workspace filter on the top bar, and also what a new item is
      // bound to: `''` = all, `UNASSIGNED` = unassigned, else a workspaceId.
      // Persisted, so the board comes back the way it was left. Anything the
      // registry no longer lists settles to `''` once the registry answers
      // (see `resolveFilter`), never to a filter with no option behind it.
      //
      // 只存**用户自己的选择**：注册表答不出来时本帧显示的是回落后的「全部」，
      // 但那不是一次选择，所以不写进这里、也不写回 localStorage——回落只是
      // 这一次渲染的值（见下面的 `effectiveFilter`）。
      const [chosen, setChosen] = useState(readStoredWorkspace)
      // 顶栏那组视图（进行中 / 待创建 / 待确认 / 已完成）。它和工作区筛选是两件
      // 正交的事：视图挑"看哪一类"，筛选挑"看哪个工作区"，两者叠在同一个列表上。
      // 同样是持久化的偏好，存的是**用户的选择**，读回来先校验（见 `readStoredView`）。
      const [view, setView] = useState(readStoredView)
      // The last rebind that moved an item out of the visible list. It is shown
      // until the filter changes or the user dismisses it: a row that silently
      // disappears looks like it was deleted.
      const [movedOut, setMovedOut] = useState(null)
      // 选过的时间范围（`{ from, to }`，两个 `YYYY-MM-DD`）。与 `week` 分开存：
      // 输入框里的值可以**比屏幕上那份报告新**——改完日期但还没点「生成总结」时，
      // 范围是新的、数字还是旧的。合成一个 state 就得在报告里再记一份范围。
      // 初值从 localStorage 来（坏掉就默认七天，见 `readStoredRange`）。
      const [summaryRange, setSummaryRange] = useState(initialSummaryRange)
      // 「总结」那一档的数据。**只在点「生成总结」时拉**（见 `generateSummary`）：
      // 范围是人选的，自动发一次请求等于回答一个没人问的问题。四个 phase 就是
      // 四种画面：idle「选一个范围，点生成」/ loading「正在统计…」/ ready 五个数 +
      // 两张表 / error 错误 + 重试。挂载、进这一档、离开再回来都不换 phase——
      // 屏幕上留着的仍是上一次生成的那一份。
      const [week, setWeek] = useState({ phase: 'idle', report: null, error: '' })
      // 正在开写总结的会话（顶栏那个按钮的"进行中"），与一次 PATCH 的 `busy` 分开。
      const [weekWriting, setWeekWriting] = useState(false)
      // 展开着详情的那一条（'' = 都收着）。一次只展开一条：详情很高，两条同时
      // 打开会让列表变得找不到北。
      const [expanded, setExpanded] = useState('')
      // 行间键盘流要能把焦点"放"到另一行上，所以每行一个 DOM ref，
      // 顺序与 `visible` 一致。map 是常驻的键：重渲染不会换对象、也不随行数缩水。
      const rowRefs = useRowRefs()
      const [, bumpLang] = useState(0)

      /**
       * 最新的任务列表，以及"最近一次 `reload()` 真正读回来"的那份。
       *
       * 两个都必须用 `useRef`（**稳定的同一个对象**），不能用 `{ current: tasks }`：
       * `reload` 是 `useCallback(…, [])`，只在首次渲染创建一次，它闭包捕获的是
       * **第一帧**那个对象。每帧新建对象的写法会让 reload 往一个没人读的旧盒子里
       * 写入，而读的那一方拿到的永远是它自己那一帧的旧快照 —— 表现就是写完再读，
       * 读到的是写之前的值（失焦保存把编辑器打回上一版）。
       */
      const tasksRef = useRef(tasks)
      tasksRef.current = tasks
      const freshTasksRef = useRef(tasks)

      /**
       * Read both lists. Never touches the error banner: it reports the outcome
       * and the caller decides what the user sees, so a failed read can never
       * overwrite the message about a failed write (or the reverse).
       *
       * @returns {Promise<{ ok: boolean, message: string }>}
       */
      const reload = useCallback(async () => {
        try {
          const [nextTasks, nextProposals] = await Promise.all([api.list(), api.proposals()])
          // 明确转成数组再交出去：Host 的 `data` 若是别的可迭代物（或 `null`），
          // 直接塞进 state 会让后续的 `.filter` 悄悄炸掉，而错误条上没有一句话。
          const taskList = Array.isArray(nextTasks) ? nextTasks : []
          const proposalList = Array.isArray(nextProposals) ? nextProposals : []
          setTasks(taskList)
          setProposals(proposalList)
          // 同步记一份给"写完之后读回"用：state 要等到下一次渲染才可见。
          freshTasksRef.current = taskList
          return { ok: true, message: '' }
        } catch (reason) {
          return { ok: false, message: message(reason) }
        } finally {
          setLoading(false)
        }
      }, [])

      /** Mount, and the banner's own retry: both are pure reads. */
      const refresh = useCallback(async () => {
        const read = await reload()
        setError(read.ok ? '' : t('error.read', { message: read.message }))
      }, [reload])

      /**
       * The registry is a convenience, not data: without it the panel still
       * lists and edits work items, it just cannot name a workspace. So a
       * failure here degrades to an empty list instead of the error banner.
       */
      const loadWorkspaces = useCallback(async () => {
        try {
          const next = await api.workspaces()
          setWorkspaces(Array.isArray(next) ? next : [])
        } catch {
          setWorkspaces([])
        }
      }, [])

      useEffect(() => { void refresh() }, [refresh])
      useEffect(() => { void loadWorkspaces() }, [loadWorkspaces])

      /**
       * 读一份总结（区间由调用方给）。
       *
       * 每次都**先**换成 loading：`重试` 连点、离开又回来都会走到这里，上一份
       * 数字留在屏幕上等人以为已经刷新过了，那才是更坏的谎。令牌（`weekSeq`）
       * 让落后到达的旧答案作废：两次读竞速时，先发出的那个不许覆盖后发出的。
       */
      const weekSeq = useRef(0)
      const loadWeek = useCallback(async (range) => {
        // 非法区间**不发请求**：按钮已经禁用了，走到这儿只可能是别处调错。
        if (!isSummaryRangeValid(range)) return
        weekSeq.current += 1
        const seq = weekSeq.current
        setWeek({ phase: 'loading', report: null, error: '' })
        try {
          const report = await api.report(range)
          if (seq !== weekSeq.current) return
          setWeek({ phase: 'ready', report, error: '' })
        } catch (reason) {
          if (seq !== weekSeq.current) return
          setWeek({ phase: 'error', report: null, error: message(reason) })
        }
      }, [])

      /**
       * 「生成总结」：拿**输入框里当前**的区间去读一次。
       *
       * 挂载、进这一档、离开再回来都不调用它——见 `week` 的注释。范围非法时
       * 不发请求（按钮的 `disabled` 是给人和读屏的，这里是给代码的）。
       */
      const generateSummary = () => {
        if (!isSummaryRangeValid(summaryRange)) return
        void loadWeek(summaryRange)
      }

      /**
       * 改一个日期：只动本地状态并落盘，**不发请求**。
       *
       * 每敲一下日历就发一次请求会让人挑不完范围：先生成一个合法的中间状态，
       * 再生成想要的那个，中间那份既慢又让人以为已经定下来了。所以改完就停，
       * 「生成总结」才是唯一的开关。
       */
      const pickSummaryRange = (which, value) => {
        const next = { ...summaryRange, [which]: typeof value === 'string' ? value : '' }
        setSummaryRange(next)
        // 只有合法的区间才落盘：半截的 `{from: '2026-11-', to: ...}` 下次进来
        // 也没法用，写进去只会让"恢复上次"变成一个谜。
        writeStoredRange(next)
      }

      // 记住的正是这一档时，挂载**不**拉：屏幕上是"选一个范围，点生成"。

      // 直接从这里推出来（不在 effect 里再写一次 state）：回落是**这一帧**的显示
      // 值，不是一次新的选择。注册表一答出 `chosen` 就自己回来。
      /**
       * Settle a remembered filter against the registry once it answers.
       *
       * A filter whose workspace is gone has no option behind it, and a
       * `<select>` whose value matches no option renders as its first one — it
       * would claim "all" while the list was still filtered on the missing id.
       * Falling back here means that can never be the state the panel renders.
       *
       * Nothing settles against an empty registry: that is either "no
       * workspaces at all" or "the read failed", and neither is evidence that
       * the remembered workspace is gone.
       *
       * The fallback is **this render only** — it is deliberately not written
       * back. A registry that cannot answer is frequently a temporary state (a
       * failed read, a restart, a directory that is briefly invisible), and
       * persisting the fallback would erase the user's choice for good, with no
       * way back and nothing said. localStorage is written only when the user
       * picks a filter (`chooseFilter`).
       *
       * `chosen` is the user's own value — never the fallback — so the fallback
       * cannot erase it: the moment the registry answers again, the panel is
       * back on the remembered workspace without anything having been written.
       */
      const settled = resolveFilter(chosen, workspaces)
      // 启动那一刻注册表还没答出来（答的是 `[]`）：这一次渲染要回落成「全部」，
      // 否则一个没有选项的 `<select>` 会说自己选了「全部」而列表还筛着。
      const booting = workspaces.length === 0 && chosen !== '' && !isKnownWorkspace(workspaces, chosen)
      const effectiveFilter = booting ? resolveFilter('', workspaces) : settled

      // Re-render on a language switch. The subscription is defensive: a throw
      // inside an effect gets the slot entry retired by the shell.
      useEffect(() => {
        const locale = service(ctxRef.current, 'locale')
        if (locale === null || locale === undefined || typeof locale.subscribe !== 'function') return undefined
        let previous = resolveLang(ctxRef.current)
        try {
          return locale.subscribe(() => {
            const next = resolveLang(ctxRef.current)
            if (next !== previous) {
              previous = next
              bumpLang((value) => value + 1)
            }
          })
        } catch (reason) {
          try {
            console.error('[dsh-tasks] locale subscribe failed', reason)
          } catch {
            /* logging must never throw */
          }
          return undefined
        }
      }, [])

      /**
       * Show the outcome of one write plus the read that followed it.
       *
       * Both are reported together on purpose: if the write failed and the reload
       * also failed, showing only the read failure would hide the fact that the
       * action was rejected — the click would look like it did nothing. Every
       * write entry point goes through here so the two can never drift apart.
       *
       * @param {string} failure  '' when the write succeeded
       */
      const report = useCallback(async (failure) => {
        const read = await reload()
        if (failure !== '' && !read.ok) {
          setError(t('error.writeThenRead', { write: failure, read: read.message }))
        } else if (failure !== '') {
          // The read succeeded, but it only proves the *read* worked.
          setError(t('error.write', { message: failure }))
        } else if (!read.ok) {
          setError(t('error.read', { message: read.message }))
        } else {
          setError('')
        }
      }, [reload])

      /**
       * One write, then one read.
       *
       * Both outcomes are collected before anything is shown: when the write and
       * the following read both fail, the banner must name both. Showing only
       * the read failure would hide the fact that the action itself was
       * rejected — the user would think their click did nothing.
       */
      const run = useCallback(async (action) => {
        setBusy(true)
        let writeFailure = ''
        try {
          await action()
        } catch (reason) {
          writeFailure = message(reason)
        } finally {
          setBusy(false)
        }
        await report(writeFailure)
        // 失败已经报在错误条上了（这里**依旧不抛**：别的调用点靠它吞错）。但写成功
        // 与否必须能被调用方看见——`saveDescription` 要靠它决定"这份草稿到底落库了
        // 没有"，收起详情的守卫又靠那个答案决定收不收起。
        return writeFailure === ''
      }, [reload])

      /**
       * The filter is also the default binding for a new item: filtering on a
       * workspace then adding two items should not need two extra clicks. The
       * "unassigned" filter binds nothing, and so does "all" — there is no
       * workspace to infer, and guessing one would be worse than asking.
       */
      const newItemWorkspace = () => {
        if (effectiveFilter === '' || effectiveFilter === UNASSIGNED) return {}
        const found = workspaces.find((item) => item.workspaceId === effectiveFilter)
        return found === undefined
          ? {}
          : { workspaceId: found.workspaceId, workspacePath: found.path }
      }

      const submit = (event) => {
        event.preventDefault()
        const trimmed = title.trim()
        if (trimmed === '' || busy) return
        void run(async () => {
          await api.create({ title: trimmed, ...newItemWorkspace() })
          setTitle('')
        })
      }

      const toggle = (task) => {
        if (busy) return
        const next = task.status === 'done' ? 'open' : 'done'
        void run(() => api.status(task.id, next))
      }

      const remove = (task) => {
        if (busy) return
        void run(() => api.remove(task.id))
      }

      const accept = (proposal) => {
        if (busy) return
        void run(() => api.acceptProposal(proposal.id))
      }

      const dismiss = (proposal) => {
        if (busy) return
        void run(() => api.dismissProposal(proposal.id))
      }

      /**
       * 人拍板：确认这条完成声明 → `done`（spec §8.4 第三行）。
       *
       * 走 `run()` 而不是自己发请求再自己报错：写失败与随后的读失败要合成
       * 一条消息，这条链只在 `run()` 里有一份。
       */
      const confirmClaim = (task) => {
        if (busy) return
        void run(() => api.confirm(task.id))
      }

      /** 人拍板：退回这条完成声明 → `review` 清空、`status` 仍是 doing。 */
      const rejectClaim = (task) => {
        if (busy) return
        void run(() => api.rejectClaim(task.id))
      }

      /**
       * 详情抽屉里那条会话的「取消挂」（会话区里的按钮只给出 sessionId，
       * 工作项就是这一条）。
       *
       * 同样走 `run()`：写失败和随后的读失败合成一条消息、落在错误条上，然后
       * 由那一次 reload 把 `sessions` 换成服务端的那一版——详情区的数据本来
       * 就从行对象来，改写它没有第二条通道。
       */
      const unlinkDetailSession = (taskId, sessionId) => {
        if (busy) return
        void run(() => api.unlinkSession(taskId, sessionId))
      }

      /**
       * 把一条工作项改挂到**这几个**工作区（v6：多选；空数组 = 未安排）。
       *
       * 整份列表交给 Host（`PATCH /update` 的 `workspaces` 是整表替换）：
       * 顺序就是主工作区的顺位，客户端不排也不补。`path` 取自注册表而不是拼出来，
       * 这样软链 / 重新归一化过的工作区仍然能用。
       *
       * 仍然只发这一次写：勾选面板上每勾一下就是一次完整的"现在是这些"，不是
       * 一串增量——中途失败也不会留下一个只加不减的半份列表。
       */
      const bindWorkspace = (task, next) => {
        if (busy) return
        const byId = (id) => workspaces.find((item) => item.workspaceId === id)
        const wanted = (Array.isArray(next) ? next : [])
          .map((item) => {
            const id = typeof item === 'string' ? item : item?.id
            if (typeof id !== 'string' || id === '') return null
            const found = byId(id)
            return { id, path: typeof found?.path === 'string' ? found.path : (typeof item?.path === 'string' ? item.path : '') }
          })
          .filter((item) => item !== null)
          .filter((item, at, all) => all.findIndex((other) => other.id === item.id) === at)
        const fields = { workspaces: wanted }
        const before = effectiveFilter
        void run(async () => {
          // The PATCH answer is the row's new truth, so apply it **now**. Waiting
          // for the reload that follows makes the change look ignored (and the
          // row's own picker still shows the old value, because it closes over
          // the task it was opened from). The reload then reconciles.
          const updated = await api.update(task.id, fields)
          if (updated !== null && typeof updated === 'object' && typeof updated.id === 'string') {
            // 列表与镜像以**这次写**为准：`taskWorkspaces` 会把残留的 `workspaceId`
            // 当成"还挂着一个"，拿旧行去合并的话，刚勾掉的第一个会从后面冒回来。
            // 其余字段仍按 Host 的回答合并（Host 的 `workspaces` 就是这一份）。
            setTasks((list) => list.map((item) => (item?.id === updated.id
              ? { ...item, ...updated, workspaces: wanted, workspaceId: wanted[0]?.id ?? null, workspacePath: wanted[0]?.path ?? '' }
              : item)))
          }
          // Did that swap move the row out of what the user is looking at?
          const after = taskWorkspaces({ ...task, workspaces: wanted })
          if (before !== '' && filterByWorkspace([{ ...task, workspaces: wanted, workspaceId: after[0]?.id ?? null }], before).length === 0) {
            setMovedOut({ id: task.id, to: after[0]?.id ?? null })
          }
        })
      }

      /**
       * 一键开工：先在这个工作区里建会话，再让 Host 记账，最后打开会话。
       *
       * 顺序与降级链都在 `launchTask` 里（spec §8.3）；这里只做两件事：把面板上的
       * 三个浏览器服务递进去，以及把失败原因显示到错误条。`launchTask` 不碰
       * UI 状态，所以错误条只有这一个写入点。
       */
      const start = (task) => {
        if (busy || starting) return
        // disabled 只是 UI 约定；处理器自己也不对已结束的工作项开工。
        if (task.status === 'done' || task.status === 'cancelled') return
        setStarting(task.id)
        void (async () => {
          let outcome
          try {
            outcome = await launchTask(task, {
              sessions: service(ctxRef.current, 'sessions'),
              uiWorkspace: service(ctxRef.current, 'uiWorkspace'),
              conversation: service(ctxRef.current, 'conversation'),
            }, api)
          } catch (reason) {
            // launchTask 自己捕获一切；走到这里说明它本身崩了，也要说出来。
            outcome = { ok: false, code: 'internal', message: message(reason) }
          } finally {
            setStarting('')
          }
          // 失败要如实显示，且与 `run()` 同一约定：开工失败 + 随后读取也失败时，
          // 两条原因都要留在错误条里。非 draft 的两种成功也如实显示——"已开工但
          // 没预填"不该看起来和完全成功一样。
          if (!outcome.ok) {
            await report(t('launch.failed', { message: outcome.message }))
            return
          }
          await report(outcome.mode !== 'draft' ? t('launch.partial', { mode: outcome.mode }) : '')
        })()
      }

      /**
       * The top bar's choice is a preference (it survives a reload) and the
       * default binding for new items, so changing it also clears the
       * moved-out notice: it was about a filter the user has just left.
       */
      const chooseFilter = (next) => {
        setChosen(next)
        setMovedOut(null)
        writeStoredWorkspace(next)
      }

      /**
       * 切视图：只改这一档偏好，**一个请求都不发**。
       *
       * 前四档的数据早就在 `tasks` / `proposals` 里了；「总结」那一档的区间是
       * 人选的，进来时发请求等于替人决定看哪一段。所以进这一档只把上一次生成的
       * 结果和区间原样摆回来，要新的再点「生成总结」。
       */
      const chooseView = (next) => {
        if (!VIEW_KEYS.includes(next)) return
        setView(next)
        writeStoredView(next)
      }

      // 行上的「待你确认」徽标点过来的入口。同一个动作，两个触发点。
      const openReviewView = () => chooseView('review')

      /**
       * 提醒条上点一条 → 展开那条的详情。
       *
       * 复用列表行自己的 `expanded`：打开的是**同一个**抽屉，不是第二份。切到
       * 进行中那一档再展开——提醒的都是一条还没做完的事，点在「已完成」里
       * 展开一条本来就不该出现。详情里的草稿由 `toggleExpand` 走同一条 flush。
       */
      const openTask = (taskId) => {
        const task = tasks.find((item) => item?.id === taskId)
        if (task === undefined) return
        if (view !== 'active') chooseView('active')
        if (expanded === taskId) return
        // 已经展开着另一条：先落库那一条的描述再换（与 `toggleExpand` 同一约定）。
        if (expanded !== '') {
          const openId = expanded
          void (async () => {
            if (!await flushDetail(openId)) return
            delete detailDrafts[openId]
            setExpanded(taskId)
          })()
          return
        }
        setExpanded(taskId)
      }

      /**
       * 「让 Agent 写总结」：把这一份总结塞进一段 prompt，走**已有的**开工链路
       * 开一个会话。不是工作项，所以**不写 `POST /started`**、不改任何状态——
       * 总结没有状态可改，这也是"不为它新增写路径"的落点。
       *
       * 按钮只在 `phase === 'ready'` 时出现（没有结果就没有东西可写），所以这里
       * 不再自己补一次读：v4 起那份数据只能由「生成总结」带进 `week.report`。
       *
       * v5：会话落到**总结工作区**里（`summaryWorkspaceId(workspaces)`），这样
       * 所有总结都在一个工作区。认不出就退回宿主默认工作区——**不让按钮失败**，
       * 只是把"落到哪"说出来。
       */
      const writeWeekReport = () => {
        if (weekWriting) return
        setWeekWriting(true)
        void (async () => {
          const report = week.report
          if (week.phase !== 'ready' || report === null) {
            setWeekWriting(false)
            setError(t('week.idle'))
            return
          }
          // 读这一帧的注册表：它是"现在有哪些工作区"的唯一来源，按钮不额外发请求。
          const target = summaryWorkspaceId(workspaces)
          let outcome
          try {
            outcome = await launchWeekReport(buildSummaryPrompt(report), { workspaceId: target }, {
              sessions: service(ctxRef.current, 'sessions'),
              uiWorkspace: service(ctxRef.current, 'uiWorkspace'),
              conversation: service(ctxRef.current, 'conversation'),
            })
          } catch (reason) {
            outcome = { ok: false, code: 'internal', message: message(reason) }
          } finally {
            setWeekWriting(false)
          }
          if (!outcome.ok) {
            // 与开工同一条错误条：失败原因要留着，别让它只变成一个没反应的按钮。
            setError(t('week.failed', { message: outcome.message }))
            return
          }
          if (outcome.mode !== 'draft') {
            setError(t('launch.partial', { mode: outcome.mode }))
            return
          }
          // 说清落到哪：认出工作区就报它的名字，认不出就说"默认工作区"。
          // 走 notice 而不是 error：这是成功，不该渲染成红色告警 + 重试按钮。
          setNotice(target === ''
            ? t('week.writtenDefault')
            : t('week.written', { name: workspaceLabel(workspaces, target) }))
        })()
      }

      //
      // 「待创建」不从这里取行：提案不是工作项（它们还没有工作项的身份），
      // 所以那一档筛的是 `proposals`，工作区筛选对它不适用。
      const inView = getQueueView(tasks, view)
      const visible = filterByWorkspace(inView, effectiveFilter)
      // 计数徽标：待创建 = 还挂着的提案（`GET /proposals` 只回 pending），
      // 待确认 = 这一档视图里的行数——**同一个划分**，徽标上的数不会和列表对不上。
      // 徽标是全盘的数，不随工作区筛选缩小：它回答的是"有多少事等我"，不是
      // "在这个工作区里有多少"。
      const reviewCount = getQueueView(tasks, 'review').length
      const viewCount = { active: 0, queue: proposals.length, review: reviewCount, done: 0 }

      /**
       * 行间移动焦点。只在"这一行确实在列表里"时移动：筛选切换后某一行的 index
       * 可能已经越界，跳到一个不存在的元素上会静默丢掉焦点（键盘用户就卡住了）。
       *
       * @param {object} task
       * @param {1 | -1} delta
       */
      const moveFocus = (task, delta) => {
        const at = visible.findIndex((item) => item.id === task.id)
        if (at < 0) return
        const next = visible[at + delta]
        if (next === undefined) return
        const element = rowRefs.get(next.id)
        if (element !== null && element !== undefined && typeof element.focus === 'function') {
          try {
            element.focus()
          } catch {
            /* 元素已经不在文档里：下一次渲染会重新挂 ref */
          }
        }
      }

      /**
       * 每条展开着的详情"把描述写下去"的入口（`taskId → saveDescription`）。
       *
       * 详情每次渲染都重新登记自己那一版（闭包落到最新的草稿上），面板收起前
       * 从这里取。与 `rowRefs` 同一个做法：一份常驻的 Map，不触发重渲染。
       */
      const detailFlushers = useRowRefs()
      const settleDetailDraft = (taskId, saveDescription) => {
        detailFlushers.set(taskId, saveDescription)
      }

      /**
       * 关掉一条详情，但**先把它未保存的描述写下去**。
       *
       * 与勾选 / 增删子项是同一条语义：`pushItems` 先 flush 描述再动子项，这里
       * 先 flush 再收起草稿——否则用户在 textarea 里敲的那一版只活在草稿里，
       * 收起之后被 `delete` 掉，静默丢失，还没有任何提示。
       *
       * 写失败就**不收起**：`saveDescription` 已经把原因写进错误条了，收起来
       * 只会让用户以为写进去了。这也不是死锁——内容不变的下一次收起不会再发
       * 请求，照常收起。
       *
       * @returns {Promise<boolean>} 这条详情现在能不能收起
       */
      const flushDetail = async (taskId) => {
        const save = detailFlushers.get(taskId)
        if (typeof save !== 'function') return true
        let written = false
        try {
          written = (await save()) !== false
        } catch {
          // 写失败时面板已经报过错；异常不许从这里漏成一次未处理的 rejection。
          written = false
        }
        // 写失败就**留着这个入口**：下次再收起还要用它重试（同一条内容不会再写，
        // `saveDescription` 的水位线已经是服务端那一版）。成功才放掉。
        if (written) detailFlushers.delete(taskId)
        return written
      }

      /**
       * 展开 / 收起一条。收起（含换一条展开）前先 flush 那一条的描述：重新展开
       * 要看到的是**真的**写进去的那一版。
       */
      const toggleExpand = (task) => {
        if (expanded === task.id) {
          closeDetail(task)
          return
        }
        if (expanded === '') {
          setExpanded(task.id)
          return
        }
        // 换一条展开：先落库旧的那一条，成功才换。失败就留在原地。
        void (async () => {
          const openId = expanded
          if (!await flushDetail(openId)) return
          delete detailDrafts[openId]
          setExpanded(task.id)
        })()
      }

      /**
       * 收起详情：先 flush 描述、丢掉草稿，再**把焦点还给这一行**。
       *
       * 不还给行的话，焦点会留在那个刚被卸载的 textarea 上，浏览器把它交给
       * `<body>`——键盘用户按了下 Escape 之后就"丢"了，下一次 Tab 从页面开头
       * 开始。副作用写在状态更新之后（不是写进 `setExpanded` 的函数体里：
       * updater 必须是纯的，React 可能调用它多次）。
       */
      const closeDetail = (task) => {
        void (async () => {
          if (!await flushDetail(task.id)) return
          delete detailDrafts[task.id]
          setExpanded('')
          const element = rowRefs.get(task.id)
          try {
            element?.focus?.()
          } catch {
            /* 拿不到就把焦点留在原地，不影响收起 */
          }
        })()
      }

      /**
       * 写完之后**把读回来的那一版交还给调用方**。
       *
       * `run()` 已经把新数据放进了 `tasks`，但 `task` 这个对象是上一次渲染的
       * 快照：详情里的编辑器拿它当"服务端那一版"，就会永远看到写之前的描述，
       * 于是下一次失焦又判定成"变了"、再写一遍。所以保存函数返回 reload 之后
       * 这条工作项的**真实行对象**（可能已经被 Host 规整过）。
       *
       * `ok` 带上这次写到底成没成：`run()` 不会抛，所以"失败"只能由返回值表达。
       * 行对象字段一个不少地留在返回值的顶层（别的调用点照旧当行对象用），只多一个
       * `ok`。
       *
       * @returns {Promise<object>} 保存之后的那一版（含 `ok`）；没读回来时退回原对象
       */
      const writeAndReadBack = async (task, action) => {
        const ok = await run(action)
        // 兜底对象也带 `ok: true`：写成功但还没读回来的那一下，`?? task` 出来的
        // 是**旧的**行对象，直接返回它会被当成"失败"。
        // 先看最近一次 reload 的结果，再看这一帧的快照：前者才是写完之后的世界。
        const data = freshTasksRef.current.find((item) => item?.id === task.id)
          ?? tasksRef.current.find((item) => item?.id === task.id)
          ?? { ...task, ok: true }
        return { ...data, ok: ok !== false }
      }

      /**
       * 描述保存：`PATCH /update` 只带 `description`。调用方（详情里的 textarea）
       * 已经在失焦 / ⌘Enter 时决定要不要调，这里只负责发请求与报错。
       */
      const saveDescription = (task, description) => writeAndReadBack(
        task,
        () => api.update(task.id, { description }),
      )

      /**
       * 子项保存：`POST /items` 整份替换。
       *
       * 勾完所有子项**不**碰主项状态（v0 的规则，spec §4）：子项是清单，完成是
       * 人对整件事的判断，两者不是同一个动作。
       */
      const saveItems = (task, items) => writeAndReadBack(
        task,
        () => api.items(task.id, items),
      )

      const loadingRow = loading
        ? h('p', { style: { padding: '24px 16px', fontSize: 13, opacity: 0.6 } }, t('panel.loading'))
        : null

      /**
       * 出错的那一行：原因 + 「重试」。
       *
       * 它渲染在 loading 早退**之前**。挂载时 `setTasks` 与 `setError` 是同一次
       * 提交里先后落下的，首屏读失败时 `loading` 那一版和错误横幅是同一帧：横幅
       * 若排在早退之后，用户看到的就是一个永远"正在读取…"的面板——没有原因，
       * 也没有能点的按钮，唯一留下的是那条错误本身却谁也看不见。
       */
      // 成功提示：不是 alert（读屏不该报警），没有重试按钮，用成功色。
      const noticeRow = notice === ''
        ? null
        : h('div', {
          'data-week': 'written',
          style: {
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '0 16px', fontSize: 12, marginBottom: 8,
            color: 'var(--dsw-alias-state-success-primary, inherit)',
          },
        },
        h('span', { style: { flex: 1 } }, notice))

      const errorRow = error === ''
        ? null
        : h('div', {
          role: 'alert',
          style: {
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '0 16px', fontSize: 12, marginBottom: 8,
            color: 'var(--dsw-alias-state-error-primary, inherit)',
          },
        },
        h('span', { style: { flex: 1 } }, error),
        h('button', { type: 'button', disabled: busy, onClick: () => { void refresh() } }, t('panel.retry')))

      // 宿主一个工作区都没有：开工按钮会一直灰着，原因只在 hover 的 title 里。
      // 一句解释放在新建表单下面，指向唯一能解决它的人（用户自己去加目录）。
      const noWorkspaceRow = workspaces.length === 0
        ? h('p', {
          'data-block': 'workspace-empty',
          style: { margin: '8px 0 0', fontSize: 12, opacity: 0.7 },
        }, t('workspace.empty'))
        : null

      /**
       * 「已改到「X」，在「Y」筛选下看不到它」+ 一个把它拉回视野的按钮。
       *
       * 改到别的工作区之后那一行就不在当前筛选里了，凭空消失看起来像被删了。
       * 这一条只是**提示**，不是错误：颜色用 label-tertiary，不进错误横幅。
       */
      /** 当前这一档是「总结」：它不显示任何工作项列表的部件（见下面的 return）。 */
      const isWeek = view === 'week'

      const movedOutRow = movedOut === null || movedOut.to === null || movedOut.to === undefined
        ? null
        : h('div', {
          'data-block': 'workspace-moved',
          style: {
            display: 'flex', alignItems: 'center', gap: 8,
            padding: '0 16px', fontSize: 12, marginBottom: 8,
            color: 'var(--dsw-alias-label-tertiary, inherit)',
          },
        },
        h('span', { style: { flex: 1 } }, t('workspace.movedOut', {
          name: workspaceLabel(workspaces, movedOut.to),
          filter: filterLabel(effectiveFilter, workspaces),
        })),
        h('button', {
          type: 'button',
          'data-jump': movedOut.to,
          onClick: () => chooseFilter(movedOut.to),
        }, t('workspace.movedOutJump', { name: workspaceLabel(workspaces, movedOut.to) })))

      /**
       * 「待创建」那一档的列表：一条提案一个卡片，四样东西缺一不可（spec §8.1）——
       * 标题、理由、来源会话前 8 位、提出时间。两个动作是**人**的回答：接受 →
       * `POST /proposal/accept`（HOST 此刻才真正 `create`），驳回 → `dismiss`。
       *
       * 这一档不看工作区筛选：提案还不是工作项，工作区绑定是接受时才定的事。
       */
      const proposalList = h('div', { role: 'list' },
        proposals.map((proposal) => {
          const sessionId = shortSession(proposal?.sessionId)
          const reason = typeof proposal?.reason === 'string' && proposal.reason.trim() !== '' ? proposal.reason : ''
          return h('div', {
            key: proposal.id,
            'data-proposal': proposal.id,
            role: 'listitem',
            style: {
              display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8,
              padding: '8px 16px', fontSize: 13,
              borderBottom: '1px solid var(--dsw-alias-border-l1, transparent)',
            },
          },
          h('div', { style: { flex: 1, display: 'flex', flexDirection: 'column', gap: 2 } },
            h('span', { style: { fontSize: 14, color: 'var(--dsw-alias-label-primary, inherit)' } }, proposal?.title),
            reason === ''
              ? null
              : h('span', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)' } }, t('proposals.reason', { reason })),
            h('span', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)', fontSize: 12 } },
              [
                sessionId === '' ? null : t('proposals.session', { id: sessionId }),
                formatWhen(proposal?.createdAt),
              ].filter((part) => part !== null && part !== '').join(' · '))),
          h('button', {
            type: 'button',
            disabled: busy,
            'data-proposal-accept': proposal.id,
            onClick: () => accept(proposal),
            style: {
              padding: '2px 8px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
              border: '1px solid var(--dsw-alias-border-l2, transparent)',
              background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
            },
          }, t('proposals.accept')),
          h('button', {
            type: 'button',
            disabled: busy,
            'data-proposal-dismiss': proposal.id,
            onClick: () => dismiss(proposal),
            style: {
              padding: '2px 8px', fontSize: 12, borderRadius: 6, cursor: 'pointer',
              border: '1px solid var(--dsw-alias-border-l2, transparent)',
              background: 'transparent', color: 'var(--dsw-alias-label-tertiary, inherit)',
            },
          }, t('proposals.dismiss')))
        }))

      // 空态只在"读完了、确实是空的"时出现：还在读的时候说"没有"，会让人以为
      // 事情丢了（列表随后又冒出来）。
      const viewEmptyRow = loading || (view === 'queue' ? proposals.length > 0 : visible.length > 0)
        ? null
        : h('p', {
          'data-empty': view,
          style: {
            margin: '0 16px 12px', padding: '16px 0', fontSize: 13,
            color: 'var(--dsw-alias-label-tertiary, inherit)',
          },
        }, t(`view.empty.${view}`))

      return h('div', {
        style: {
          padding: '16px 0', height: '100%', overflow: 'auto',
          color: 'var(--dsw-alias-label-primary, inherit)',
          background: 'var(--dsw-alias-bg-base, transparent)',
        },
      },
      h('div', { style: { padding: '0 16px 12px' } },
        h('h2', { style: { fontSize: 16, margin: '0 0 8px' } }, t('panel.title')),
        // One control, three meanings: what the board is filtered on now, and
        // what the next new item is bound to. The main panel is a page of its
        // own and belongs to no workspace, so there is no "current workspace"
        // notion to switch between — only a filter.
        h('div', {
          style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, fontSize: 12 },
        },
        h('label', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h('span', { style: { color: 'var(--dsw-alias-label-tertiary, inherit)' } }, t('workspace.label')),
          h('select', {
            'aria-label': t('workspace.label'),
            // Settled against the registry (see `resolveFilter`), so the value
            // always has an option behind it: a `<select>` whose value matches
            // none falls back to showing the first option.
            value: effectiveFilter,
            onChange: (event) => chooseFilter(event.target.value),
            style: {
              maxWidth: 280, padding: '2px 6px', fontSize: 12, borderRadius: 6,
              border: '1px solid var(--dsw-alias-border-l2, transparent)',
              background: 'var(--dsw-alias-bg-layer-1, transparent)',
              color: 'inherit',
            },
          },
          h('option', { value: '' }, t('workspace.any')),
          h('option', { value: UNASSIGNED }, t('workspace.noneFilter')),
          workspaces.map((workspace) => h('option', {
            key: workspace.workspaceId,
            value: workspace.workspaceId,
          }, workspace.title === '' ? workspaceFallback(workspace.workspaceId) : workspace.title))))),
        // 顶栏第二组：四档视图。两个队列带计数徽标——它回答的是"有多少事等我"，
        // 所以数的是**全盘**，不随工作区筛选缩小（筛选只缩小列表）。
        h('div', {
          role: 'group',
          'aria-label': t('view.label'),
          style: { display: 'flex', alignItems: 'center', gap: 4, marginBottom: 8, fontSize: 12 },
        }, VIEW_KEYS.map((key) => {
          const current = key === view
          const count = viewCount[key] ?? 0
          // 徽标只在两个队列上出现（进行中 / 已完成没有"等我处理"的含义）。
          const badge = (key === 'queue' || key === 'review') && count > 0 ? count : 0
          const label = t(`view.${key}`)
          return h('button', {
            key,
            type: 'button',
            'data-view': key,
            'aria-pressed': current,
            // 读屏读到的句子比"待确认 2"清楚：它说的是"有两条等你拍板"。
            'aria-label': badge > 0 ? `${label}${t('view.count', { n: badge })}` : label,
            onClick: () => chooseView(key),
            style: {
              padding: '3px 10px', fontSize: 12, borderRadius: 999, cursor: 'pointer',
              border: `1px solid ${current ? 'var(--dsw-alias-brand-primary, currentColor)' : 'var(--dsw-alias-border-l2, transparent)'}`,
              background: current ? 'var(--dsw-alias-bg-layer-1, transparent)' : 'transparent',
              color: current ? 'var(--dsw-alias-label-primary, inherit)' : 'var(--dsw-alias-label-tertiary, inherit)',
            },
          }, label, badge > 0
            ? h('span', {
              style: { marginLeft: 4, color: 'var(--dsw-alias-state-warn-primary, currentColor)' },
            }, `(${badge})`)
            : null)
        })),
        // 「让 Agent 写总结」：只在总结这一档出现，顶栏右侧，与视图页签同一行。
        // 走的是现有开工链路的只读版本（`launchWeekReport`）：建会话、开页面、
        // 预填草稿，**不写任何路由**。读失败时不出现——没有数据可写。
        isWeek && week.phase === 'ready'
          ? h('button', {
            type: 'button',
            disabled: weekWriting,
            'data-week-action': 'write',
            onClick: writeWeekReport,
            style: {
              marginLeft: 'auto', padding: '3px 10px', fontSize: 12, borderRadius: 999,
              cursor: weekWriting ? 'default' : 'pointer',
              border: '1px solid var(--dsw-alias-border-l2, transparent)',
              background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
            },
          }, weekWriting ? t('week.writing') : t('week.write'))
          : null,
        // A row that left the visible list says where it went; the button takes
        // the user there, so "it vanished" is never the last word.
        movedOutRow,
        // 总结这一档没有"新建"：它不是列表，表单会让"这一页是工作项盘"重新变得模糊。
        isWeek ? null : h('form', { onSubmit: submit, style: { display: 'flex', gap: 8 } },
          h('input', {
            value: title,
            placeholder: t('panel.placeholder'),
            'aria-label': t('panel.create'),
            onChange: (event) => setTitle(event.target.value),
            style: {
              flex: 1, padding: '6px 10px', fontSize: 14, borderRadius: 8,
              border: '1px solid var(--dsw-alias-border-l2, transparent)',
              background: 'var(--dsw-alias-bg-layer-1, transparent)',
              color: 'inherit',
            },
          }),
          h('button', {
            type: 'submit',
            disabled: busy,
            style: {
              padding: '6px 12px', fontSize: 13, borderRadius: 8, cursor: 'pointer',
              border: '1px solid var(--dsw-alias-border-l2, transparent)',
              background: 'var(--dsw-alias-bg-layer-1, transparent)', color: 'inherit',
            },
          }, t('panel.add')))),
      // 到期提醒条：面板内、列表上方。没有到期项时它自己 `return null`，这里
      // 不留空位。总结那一档不提醒：它回答的是"这段时间扛了什么"，不是"现在该干吗"。
      isWeek ? null : h(DueBar, { load: api.due, onOpen: openTask, onError: setError }),
      // 成功提示在前、错误横幅在后：两者互斥，但顺序固定，读者不必猜哪个先。
      noticeRow,
      // 错误横幅紧跟在顶栏之后、列表之前：它属于这一整页，不属于某一块。
      errorRow,
      // 「总结」不是工作项列表的一档：新建表单、提醒条、工作区空态、空态行、
      // 任务行都不出现。一页只讲一件事——这段时间我扛着哪些事。
      week === null ? null : noWorkspaceRow,
      // 一格视图一句话：空着的是这一档的常态（待确认常常是 0），不该读成"坏了"。
      isWeek ? null : viewEmptyRow,
      // 待创建：提案列表只在那一档渲染（不再是常驻在工作项上方的旧区块）——
      // 一页只讲一件事，也免得"待创建"的计数和工作项行混在一起看。
      view === 'queue' ? proposalList : null,
      // 总结本体的四种画面都在 `WeekView` 里（idle / loading / error + 重试 / 数据）。
      isWeek
        ? h(WeekView, {
          week,
          range: summaryRange,
          onPickRange: pickSummaryRange,
          onGenerate: generateSummary,
          onRetry: generateSummary,
          workspaces,
          // 与写总结时用的是**同一个**判断，所以"落到哪"和那行提示不会打架。
          summaryWorkspace: summaryWorkspaceId(workspaces),
        })
        : null,
      h('div', { role: 'list' },
        (() => {
          if (isWeek) return null
          if (loading) return loadingRow
          if (view === 'queue') return null
          if (visible.length === 0) {
            return h('p', { style: { padding: '24px 16px', opacity: 0.6, fontSize: 13 } }, t(`view.empty.${view}`))
          }
          return visible.map((task) => h('div', {
            key: task.id,
            // 行本体是 Row 渲染的；外面这层只负责把 ref 挂到真实 DOM 上，
            // 这样 `↑`/`↓` 要聚焦的就是这一行本身。
            ref: (element) => { rowRefs.set(task.id, element) },
            style: { display: 'contents' },
          },
          // 待确认那一档里每一行都带「确认完成 / 退回」（spec §8.4）：两个动作
          // 就是人在这条闸门上的全部回答，别的行不需要看见它们。
          reviewRow(task),
          reviewPending(task) ? h(ReviewActions, {
            task,
            busy,
            onConfirm: confirmClaim,
            onReject: rejectClaim,
          }) : null,
          h(Row, {
            task,
            workspaces,
            onToggle: toggle,
            onRemove: remove,
            onWorkspace: bindWorkspace,
            onStart: start,
            onLaunchFailed: setError,
            onOpenReview: openReviewView,
            busy,
            starting: starting === task.id,
            open: expanded === task.id,
            onExpand: toggleExpand,
            onMove: moveFocus,
            onClose: closeDetail,
            onItems: saveItems,
            onDescription: saveDescription,
            onSaveRequest: settleDetailDraft,
            onUnlinkSession: unlinkDetailSession,
          })))
        })()))
    }

    /** Slot occupant: the locale wrapper owns the ctx reference and the boundary. */
    function Panel() {
      return h(PanelBoundary, { component: PanelBody, componentProps: {} })
    }

    // ---------------------------------------- 会话 ↔ 工作项（会话域的两个槽位）
    //
    // 用户的原话是「工作项和对话是两张皮」。这一块把它们缝起来：会话头上一
    // 个入口，右侧栏里一个页签，把**这段**对话挂到某条工作项上。
    //
    // 两个槽位在会话域里，宿主给的东西不一样（都按宿主源码抄）：
    //  - `conversation.session.header.actions`：组件 props 里直接有 `sessionId`；
    //  - `sidebar.right.pane.tab`：唯一的实参是 `useTabInfo`，会话 / 页签都在
    //    它回的那份信息里（`sessionId` 在顶层）。
    // 所以按钮的 sessionId 用不上，而页签必须从 `useTabInfo` 里取——取不到
    // （`undefined`、`null`、抛）才退回 `props.sessionId`，再取不到就只说
    // 一句"无法确定当前会话"，不崩、也不装知道。

    /** 页签里最多列几条：一条一行，再多也翻不动。 */
    const LINK_LIMIT = 20

    /** 这个页签上那个小按钮的样式：（挂到这 / 取消挂）两个方向共用。 */
    const linkButtonStyle = (disabled) => ({
      padding: '2px 10px', fontSize: 12, borderRadius: 6,
      cursor: disabled ? 'default' : 'pointer',
      border: '1px solid var(--dsw-alias-border-l2, transparent)',
      background: disabled ? 'transparent' : 'var(--dsw-alias-bg-layer-1, transparent)',
      color: disabled ? 'var(--dsw-alias-label-tertiary, inherit)' : 'inherit',
    })

    /**
     * 一条工作项上有没有**这段**对话。
     *
     * `sessions` 里既有一键开工记的，也有以前挂过的，一律按 `sessionId` 认。
     *
     * @param {object} task
     * @param {string} sessionId
     * @returns {boolean}
     */
    function hasSession(task, sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      const list = Array.isArray(task?.sessions) ? task.sessions : []
      return list.some((entry) => entry?.sessionId === sessionId)
    }

    /**
     * 从宿主给的上下文里找出"当前会话"。
     *
     * 宿主把页签 body 当组件渲染，`useTabInfo` 是它的第一实参——React 组件拿到的
     * 却是 props，所以两种形状都认（见下面）。`tab.sessionId` 与顶层 `sessionId`
     * 也两种都认；`useTabInfo()` 抛（页签还没提交）只是"没拿到"。
     * 都拿不到才退回 `props.sessionId`（会话头那种形状）。
     *
     * @param {object} [props]
     * @returns {string} '' 表示不知道
     */
    function currentSessionId(props) {
      // 宿主把页签 body 作为组件渲染，`useTabInfo` 是给它的**第一实参**；组件
      // 拿到的 props 里则有一份同名副本。React 组件只能收到 props，所以这里
      // 从 props 读，若宿主改成直接调用（`LinkPanel(useTabInfo, props)`）也认。
      const reader = typeof props?.useTabInfo === 'function' ? props.useTabInfo : props?.['0']
      let found = ''
      try {
        const info = typeof reader === 'function' ? reader() : undefined
        const raw = info?.sessionId ?? info?.tab?.sessionId
        if (typeof raw === 'string') found = raw
      } catch {
        /* 页签还没提交：当作没拿到 */
      }
      if (found !== '') return found
      const fallback = props?.sessionId
      return typeof fallback === 'string' ? fallback : ''
    }

    /**
     * 列表里该显示哪些行。
     *
     * 只留**还在进行**的：已完成的不该出现在「挂到哪一条」里，已完成的那条挂了
     * 也不会有下文。划分直接复用主面板那一个（`getQueueView(…, 'active')`），
     * 所以两张界面不会各有一套"什么算进行中"。坏数据在 `getQueueView` 里已经
     * 被挡掉了。
     *
     * @param {unknown} tasks  `GET /list` 的整份结果
     * @returns {Array<object>} 最多 `LINK_LIMIT` 条
     */
    const linkRows = (tasks) => getQueueView(tasks, 'active')
      .filter((task) => typeof task.id === 'string')
      .slice(0, LINK_LIMIT)

    /**
     * 一条工作项一行：标题 + 工作区 + 一个按钮。
     *
     * 按钮是**一个**、两个方向：没挂的时候写「挂到这」，已经挂着这段对话就写
     * 「取消挂」。两边都可点——挂错了要能摘，正是这个入口存在的理由（以前它写
     * 着「已挂」并禁用，于是挂上去就再也下不来了）。
     */
    function LinkRow({
      task, workspaces, sessionId, linking, unlinking, onLink, onUnlink, disabled,
    }) {
      const linked = hasSession(task, sessionId)
      const busy = linking === task.id || unlinking === task.id
      const label = linking === task.id
        ? t('link.linking')
        : (unlinking === task.id
          ? t('link.unlinking')
          : (linked ? t('link.unlink') : t('link.action')))
      const workspace = unassigned(task) ? t('workspace.unassigned') : workspaceLabel(workspaces, task.workspaceId)
      return h('div', {
        'data-link-row': task.id,
        role: 'listitem',
        style: {
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '6px 0', fontSize: 13,
          borderBottom: '1px solid var(--dsw-alias-border-l1, transparent)',
        },
      },
      h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 } },
        h('span', {
          title: String(task.title ?? ''),
          style: {
            color: 'var(--dsw-alias-label-primary, inherit)', overflow: 'hidden',
            textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          },
        }, String(task.title ?? '')),
        h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, inherit)' } }, workspace)),
      h('button', {
        type: 'button',
        // `data-link` 说明这一行属于哪条工作项（测试与宿主都能按它定位），
        // `aria-label` 就是按钮上那个词——行里已经写着标题，重复它只会更吵。
        'data-link': task.id,
        'aria-label': label,
        'aria-disabled': disabled || busy ? true : undefined,
        disabled: disabled || busy,
        onClick: () => { if (!busy && !disabled) (linked ? onUnlink : onLink)(task) },
        style: linkButtonStyle(disabled),
      }, label))
    }

    /**
     * 把一条工作项上的某个会话**本地**摘掉：挂上 / 取消挂之后先改这一份，
     * 再让服务端的说法在后台对账。
     *
     * 与「改绑工作区立即生效」同一条约定：等重读回来，按钮会停在旧的那一版上，
     * 看起来像没点。只动 `sessions`，其余字段原样（`startedAt` / `status` 本来
     * 就不该被这一步碰到）。
     *
     * @param {Array<object>} list
     * @param {string} taskId
     * @param {string} sessionId
     * @returns {Array<object>}
     */
    const withoutSession = (list, taskId, sessionId) => (Array.isArray(list) ? list : []).map((task) => {
      if (task?.id !== taskId) return task
      const sessions = Array.isArray(task.sessions)
        ? task.sessions.filter((entry) => entry?.sessionId !== sessionId)
        : []
      return { ...task, sessions }
    })

    /** 反过来：本地先给这一条加上这个会话（形状照 `linkSession` 写进去的那一条）。 */
    const withSession = (list, taskId, sessionId) => (Array.isArray(list) ? list : []).map((task) => {
      if (task?.id !== taskId) return task
      const sessions = Array.isArray(task.sessions) ? task.sessions : []
      if (sessions.some((entry) => entry?.sessionId === sessionId)) return task
      return { ...task, sessions: [...sessions, { sessionId, at: Date.now(), kind: 'link' }] }
    })

    /**
     * 页签本体：把**这段**对话挂到一条工作项上，或者从上面摘下来。
     *
     * 宿主给的第一参数是 `useTabInfo`；拿不到它（或它答不出会话）就退回
     * `props.sessionId`。两条路都没有时**不猜**——问一下用户，说清为什么。
     *
     * 读失败不吞：错误条就在列表上方，原因原样给人看，再给一个「重试」。
     */
    function LinkPanel(props) {
      const sessionId = currentSessionId(props)
      const [tasks, setTasks] = useState([])
      const [workspaces, setWorkspaces] = useState([])
      const [loading, setLoading] = useState(false)
      const [error, setError] = useState('')
      const [linking, setLinking] = useState('')
      const [unlinking, setUnlinking] = useState('')

      /**
       * 读一遍：工作项是必须的，工作区注册表是加分项——宿主没有它时行上
       * 退回写 id 前 8 位（与主面板同一个口径），不该因此报错。
       */
      const reload = useCallback(async () => {
        if (sessionId === '') return
        setLoading(true)
        let failure = ''
        try {
          // 右侧栏页签只想要"还在做的事"。注意 `GET /list?status=` 是**精确匹配**
          // 四个状态之一（open / doing / done / cancelled），没有 `active` 这个
          // 值——传它只会稳定地得到空列表。所以这里整份读回来，再由 `linkRows`
          // 用与主面板同一个划分（`getQueueView(…, 'active')`）挑出该挂的那些。
          setTasks(linkRows(await api.list()))
        } catch (reason) {
          failure = message(reason)
          setTasks([])
        }
        try {
          const registry = await api.workspaces()
          setWorkspaces(Array.isArray(registry) ? registry : [])
        } catch {
          setWorkspaces([])
        }
        setError(failure === '' ? '' : t('error.read', { message: failure }))
        setLoading(false)
      }, [sessionId])

      useEffect(() => { void reload() }, [reload])

      /**
       * 挂上 / 取下：写完先改本地那一行（不等 reload），再在后台按服务端的
       * 说法对账。写失败原样报在错误条上，本地不改——界面不能先假装成功。
       */
      const link = async (task) => {
        if (sessionId === '' || linking !== '' || unlinking !== '') return
        setLinking(task.id)
        try {
          // 用户需求：「如果挂载了对话的话，这个地方可以自动添加对话所属的工作区。」
          // 会话从哪个目录开的，就是它所属的工作区；算不出来就照旧只带 sessionId。
          const updated = await api.linkSession(task.id, sessionId, sessionWorkspace())
          setTasks((list) => withSession(list, task.id, sessionId))
          setError('')
          if (updated === null || typeof updated !== 'object') await reload()
        } catch (reason) {
          setError(t('link.failed', { message: message(reason) }))
        } finally {
          setLinking('')
        }
      }

      /**
       * 当前这段对话的工作区：`sessions.list.getSnapshot().byId[id].cwd` 配上
       * 注册表的最长前缀（`workspaceOfCwd`）。
       *
       * 任何一步拿不到（这个页面没有会话服务、会话不在快照里、没有 cwd、对不上
       * 任何工作区）都答 `null`——挂会话本身仍然要做，只是不带工作区。这里**绝不抛**：
       * 一个算不出的工作区不该让「挂到这」变成"点了没反应"。
       *
       * @returns {{ id: string, path: string } | null}
       */
      const sessionWorkspace = () => {
        try {
          const sessions = service(ctxRef.current, 'sessions')
          const snapshot = sessions?.list?.getSnapshot?.()
          const cwd = snapshot?.byId?.[sessionId]?.cwd
          return workspaceOfCwd(workspaces, cwd)
        } catch {
          return null
        }
      }

      const unlink = async (task) => {
        if (sessionId === '' || linking !== '' || unlinking !== '') return
        setUnlinking(task.id)
        // 服务端说成了之后，松手与改那一行是**同一个提交**里的两笔（React 会把
        // 同一次微任务里的 setState 合并），所以界面上直接是「挂到这」，中间
        // 不会闪出一版「取消中…」。
        try {
          await api.unlinkSession(task.id, sessionId)
          setUnlinking('')
          setTasks((list) => withoutSession(list, task.id, sessionId))
          setError('')
        } catch (reason) {
          setUnlinking('')
          setError(t('link.unlinkFailed', { message: message(reason) }))
        }
      }

      const titleRow = h('h2', { style: { fontSize: 15, margin: '0 0 8px' } }, t('link.title'))

      // 不知道是哪个对话：这一页什么都做不了，如实说一句就够。
      if (sessionId === '') {
        return h('div', {
          'data-link-panel': 'no-session',
          style: {
            padding: 16, height: '100%', overflow: 'auto', fontSize: 13,
            color: 'var(--dsw-alias-label-primary, inherit)',
            background: 'var(--dsw-alias-bg-base, transparent)',
          },
        },
        titleRow,
        h('p', {
          role: 'status',
          style: { margin: 0, color: 'var(--dsw-alias-label-tertiary, inherit)' },
        }, t('link.noSession')))
      }

      const contact = h('p', {
        'data-link-session': sessionId,
        style: {
          margin: '8px 0 0', fontSize: 12,
          color: 'var(--dsw-alias-label-tertiary, inherit)',
        },
      }, t('link.session', { id: shortSession(sessionId) }))

      return h('div', {
        'data-link-panel': 'ready',
        style: {
          padding: 16, height: '100%', overflow: 'auto', fontSize: 13,
          color: 'var(--dsw-alias-label-primary, inherit)',
          background: 'var(--dsw-alias-bg-base, transparent)',
        },
      },
      titleRow,
      error === ''
        ? null
        : h('div', {
          role: 'alert',
          style: {
            display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8,
            fontSize: 12, color: 'var(--dsw-alias-state-error-primary, inherit)',
          },
        },
        h('span', { style: { flex: 1 } }, error),
        h('button', { type: 'button', disabled: loading, onClick: () => { void reload() } }, t('panel.retry'))),
      loading && tasks.length === 0
        ? h('p', { style: { margin: 0, opacity: 0.6 } }, t('link.loading'))
        : null,
      !loading && error === '' && tasks.length === 0
        ? h('p', {
          'data-link-empty': '',
          style: { margin: 0, color: 'var(--dsw-alias-label-tertiary, inherit)' },
        }, t('link.empty'))
        : null,
      h('div', { role: 'list' }, tasks.map((task) => h('div', {
        key: task.id,
        style: { display: 'contents' },
      }, h(LinkRow, {
        task,
        workspaces,
        sessionId,
        linking,
        unlinking,
        onLink: link,
        onUnlink: unlink,
      })))),
      contact)
    }

    /** 右侧栏页签的那个小按钮：一个带标题的按钮，点了开页签。 */
    function LinkHeaderAction(props) {
      return h('button', {
        type: 'button',
        'data-dsh-tasks-header': '',
        title: t('header.linkTitle'),
        'aria-label': t('header.linkTitle'),
        onClick: () => {
          try {
            // 现取而不是注册时快照：侧栏可能比我们晚激活。
            const right = service(ctxRef.current, 'sidebarRight')
            if (typeof right?.openTab === 'function') {
              right.openTab(LINK_TAB_KIND)
              return
            }
            // 没有右侧栏：打开主面板。按钮写的是"工作项"，就该到工作项去。
            service(ctxRef.current, 'layout')?.selectPanel?.(SLOT_ID)
          } catch (reason) {
            try {
              console.warn('[dsh-tasks] openTab failed', reason)
            } catch {
              /* logging must never throw */
            }
          }
        },
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 4, height: 28,
          padding: '0 8px', fontSize: 13, borderRadius: 6, cursor: 'pointer',
          color: 'var(--dsw-alias-label-primary, inherit)',
          background: 'transparent', border: 'none',
        },
      }, t('header.link'))
    }

    /**
     * 右侧栏页签类型 + body。
     *
     * `sidebarRightTabs.register` 说的是"有这样一种页签"，`sidebar.right.pane.tab`
     * 里那一条才是它长什么样。**两个都要能力在**：没有类型，body 注册了也打不开
     * （`openTab` 会抛 "no tab type is registered"）；没有 body，页签打开是空的。
     * 所以缺 `sidebarRightTabs` 时这一整块都不注册。
     *
     * @param {object} ctx
     */
    function registerLinkTab(ctx) {
      // 能力**真没有**时这一整块都不注册（注册一个打不开的类型比没有更糟）；
      // 但"此刻还没出现"不等于没有 —— 交给 `whenReady` 等它出现。
      whenReady(ctx, ['sidebarRightTabs'], (readyCtx) => {
        readyCtx.effect(() => {
          const tabs = service(readyCtx, 'sidebarRightTabs')
          if (tabs === undefined || typeof tabs.register !== 'function') return () => {}
          return tabs.register({
            id: LINK_TAB_ID,
            kind: LINK_TAB_KIND,
            title: () => t('panel.title'),
            guide: [{
              id: 'tasks',
              title: () => t('panel.title'),
              description: () => t('guide.description'),
            }],
          })
        }, 'dsh-tasks: sidebar tab definition')
        // body 与类型同生共死：类型不在时 `openTab` 会抛，body 也就没有意义。
        readyCtx.slots.inject('sidebar.right.pane.tab', () => readyCtx.slots.register(
          { name: 'sidebar.right.pane.tab', key: LINK_TAB_ID, locale: LOCALE_NS },
          LinkPanel,
        ))
      })
    }

    /**
     * 会话头那个「工作项」按钮。
     *
     * 没有 `sidebarRight` 就**不注册**：按钮唯一的作用是 `openTab`，没有它按钮
     * 点了什么也不会发生——那比没有按钮更糟。注册了的话，组件 props 里就是宿主
     * 给的 `sessionId`（会话域），这个按钮用不上它，但那一层不归我们决定。
     *
     * @param {object} ctx
     */
    function registerLinkHeader(ctx) {
      // **无条件注册**：能不能干活取决于点击那一刻宿主有没有 `sidebarRight`，
      // 而 `apply` 那一刻的答案可能只是"还没激活"。没有右侧栏时点它打开主面板——
      // 按钮始终指向"工作项"，不做死键。
      ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register(
        { name: 'conversation.session.header.actions', id: 'dsh-tasks/link', locale: LOCALE_NS },
        LinkHeaderAction,
      ))
    }

    return {
      inject: ['slots', 'locale', 'layout'],

      // Pure helpers, reachable from `node --test` without a browser.
      __test: {
        workspaceLabel, truncate, launchTask, draftFor, filterByWorkspace, filterLabel,
        // v6：一条工作项可以挂多个工作区。列表归一化 / 那一行字 / cwd → 工作区
        // 都是纯函数，挂在 `__test` 上就能不碰浏览器验。
        taskWorkspaces, workspaceSummary, workspaceOfCwd,
        UNASSIGNED, resolveFilter, unassigned,
        readStoredWorkspace, writeStoredWorkspace,
        readStoredView, writeStoredView, VIEW_KEYS, reviewPending, getQueueView, splitsActive,
        // 总结：纯函数在 `node --test` 里直接验，视图本身挂面板验。
        weekTotals, formatWeekDay, weekSummaryLine, weekIsIdle, buildSummaryPrompt,
        summaryTitle, TITLE_BUDGET, ROW_LIMIT,
        weekWorkspaceName, weekPathTail, launchWeekReport, WEEK_WORKSPACE_MAX,
        // v5：写总结的会话落进哪个工作区（认不出答 ''，退回宿主默认）。
        summaryWorkspaceId, pathTail,
        // v4：时间范围（默认七天 / 合法性 / 查询串 / localStorage 形状）。
        defaultSummaryRange, isSummaryRangeValid, summaryRangeQuery,
        readStoredRange, writeStoredRange, initialSummaryRange, isDayText, RANGE_DAYS,
        // 视图本体也导出：`node --test` 能单独挂它，渲染结果(表格结构/空态)脱离面板可验。
        WeekView, WeekTable,
        itemsPayload, nextItemsAfterEnter, nextItemsAfterBackspace, formatWhen, shortSession, activityLabel,
        DETAIL_FOCUS_ATTR, detailItemFocusSelector,
        // 会话 ↔ 工作项：两个纯函数 + 页签 body（`node --test` 单独挂它）。
        currentSessionId, hasSession, linkRows, LinkPanel,
        LINK_TAB_ID, LINK_TAB_KIND, LINK_LIMIT,
      },

      apply(ctx) {
        ctxRef = { current: ctx }

        // The host locale runtime gets the dictionaries so the shell can see
        // them; rendering does not depend on this succeeding (see resolveLang).
        ctx.effect(() => {
          try {
            const locale = service(ctx, 'locale')
            if (locale === null || locale === undefined) return () => {}
            if (typeof locale.register !== 'function') return () => {}
            const dispose = locale.register(LOCALE_NS, DICTS)
            return () => dispose?.()
          } catch (reason) {
            try {
              console.warn('[dsh-tasks] locale register failed', reason)
            } catch {
              /* logging must never throw */
            }
            return () => {}
          }
        }, 'dsh-tasks: dictionaries')

        // The sidebar entry id must equal the main panel key: that is how the
        // shell connects a click on the icon to the central panel.
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: SLOT_ID, order: 90, label: () => t('entry.label'), locale: LOCALE_NS },
          Glyph,
        ))
        ctx.slots.inject('main', () => ctx.slots.register(
          { name: 'main', key: SLOT_ID, locale: LOCALE_NS },
          Panel,
        ))

        // --------------------------------- 会话 ↔ 工作项（两项可选能力）
        //
        // `sidebarRight` / `sidebarRightTabs` 都只有部分组合才有，而它们不能写进
        // `inject`：缺一个会让插件整个不激活（面板直接消失）。所以在这里**问**
        // 一次，缺什么就少注册什么——缺两项就什么都不注册，插件其余功能照常。
        // 读服务一律走 `service(ctx, name)`：cordis 对未 inject 的服务取属性会抛。
        registerLinkTab(ctx)
        registerLinkHeader(ctx)
      },
    }
  },
})
