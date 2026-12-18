/**
 * Agent-facing tools.
 *
 * Eight `task_*` tools. The prefix keeps them apart from DSH's built-in
 * `todo_write` (the agent's own per-session plan — a different thing with a
 * different owner) and from any other plugin's `todo_*` namespace.
 *
 * **The gate is the point of this file.** An agent has exactly two openings
 * into the work-item list: it can *propose* a new item and it can *claim* one
 * finished. Neither creates, neither closes. Everything else here reads, or
 * edits content a person could edit too. `create` / `setStatus` /
 * `confirmComplete` / `remove` are human-only in the service (spec §6.2) and
 * this module must never name them — a test greps the source for them.
 *
 * Zero dependencies: plain JSON Schema, no `@deepseek-ai/*` import, so the
 * definitions are registerable by any Host version that takes the documented
 * { name, description, parameters, output } shape.
 *
 * Failures are ordinary tool values — `{ ok: false, code, message }` — never
 * exceptions, so a bad id gives the model something to act on instead of
 * killing the turn.
 *
 * @module dsh-tasks/tools
 */

import path from 'node:path'

import { newItemId, workspacesOf } from './model.js'

// --------------------------------------------------------------- constants

/** Registration order. Tests pin it, so a reorder is a deliberate change. */
export const TOOL_NAMES = Object.freeze([
  'task_propose',
  'task_list',
  'task_get',
  'task_update',
  'task_note',
  'task_complete',
  'task_link_session',
  'task_report',
])

/**
 * Which tools a deployment gets. `core` is the day-to-day set (about 1k tokens
 * of schema per turn); `all` adds the two collaboration tools. The spec's
 * `toolGroups` uses three values, and `none` needs no list here.
 */
export const TOOL_GROUPS = Object.freeze({
  core: Object.freeze(['task_propose', 'task_list', 'task_get', 'task_update', 'task_note', 'task_complete']),
})

/** Limits the model cannot see from the schema alone (no min/max keywords). */
const TITLE_MAX = 200
const LIMIT_DEFAULT = 20
const LIMIT_MAX = 50
const ACTIVITY_KEEP = 10

const statusFilter = ['open', 'doing', 'done', 'cancelled', 'active', 'all']

// ------------------------------------------------------------------ shapes

/**
 * The compact row `task_list` returns. Deliberately not the whole record: the
 * activity trail is the biggest field and the least useful in a list, and a
 * model that gets handed it reads noise instead of status.
 */
const TASK_ROW = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '工作项 id，其它工具都用它' },
    title: { type: 'string' },
    status: { type: 'string', enum: ['open', 'doing', 'done', 'cancelled'] },
    workspacePath: { type: 'string', description: '主工作区的路径；空串表示还没绑' },
    workspaces: {
      type: 'array',
      items: {
        type: 'object',
        properties: { workspaceId: { type: 'string' }, path: { type: 'string' } },
        required: ['workspaceId', 'path'],
        additionalProperties: false,
      },
      description: '涉及的多个工作区，第一个是主工作区（开工在那里）',
    },
    createdAt: { type: 'integer', description: '创建时间（epoch 毫秒）' },
    startedAt: { oneOf: [{ type: 'integer' }, { type: 'null' }], description: '首次开工时间' },
    doneAt: { oneOf: [{ type: 'integer' }, { type: 'null' }], description: '被用户确认完成的时间' },
    itemProgress: {
      type: 'object',
      properties: { done: { type: 'integer' }, total: { type: 'integer' } },
      required: ['done', 'total'],
      additionalProperties: false,
    },
    reviewPending: { type: 'boolean', description: 'true 表示有 Agent 声明完成、用户还没确认' },
  },
  required: ['id', 'title', 'status', 'workspacePath', 'workspaces', 'createdAt', 'startedAt', 'doneAt', 'itemProgress', 'reviewPending'],
  additionalProperties: false,
}

/**
 * One proposal this session filed. `state` answers the only question the model
 * has —「提的东西现在怎么样了」: pending waits for a person, accepted became a
 * task (`taskId`), dismissed was refused.
 */
const PROPOSAL_ROW = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    state: { type: 'string', enum: ['pending', 'accepted', 'dismissed'] },
    createdAt: { type: 'integer', description: '提交时间（epoch 毫秒）' },
    taskId: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '被接受后建出的工作项 id；否则 null' },
  },
  required: ['id', 'title', 'state', 'createdAt', 'taskId'],
  additionalProperties: false,
}

const ITEM = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    text: { type: 'string' },
    doneAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    doneBy: { oneOf: [{ type: 'string' }, { type: 'null' }], description: '谁勾的：human / agent' },
    position: { type: 'integer' },
  },
  required: ['id', 'text', 'doneAt', 'doneBy', 'position'],
  additionalProperties: false,
}

const ACTIVITY = {
  type: 'object',
  properties: {
    at: { type: 'integer' },
    by: { type: 'string', enum: ['human', 'agent'] },
    kind: { type: 'string' },
    summary: { type: 'string' },
  },
  required: ['at', 'by', 'kind'],
  additionalProperties: false,
}

const LINK = {
  type: 'object',
  properties: {
    kind: { type: 'string', description: 'url / file / image' },
    value: { type: 'string' },
    title: { type: 'string' },
  },
  required: ['value'],
  additionalProperties: false,
}

const TASK_FULL = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
    workspaceId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    workspacePath: { type: 'string' },
    workspaces: {
      type: 'array',
      items: {
        type: 'object',
        properties: { workspaceId: { type: 'string' }, path: { type: 'string' } },
        required: ['workspaceId', 'path'],
        additionalProperties: false,
      },
    },
    status: { type: 'string', enum: ['open', 'doing', 'done', 'cancelled'] },
    dueAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    tags: { type: 'array', items: { type: 'string' } },
    createdAt: { type: 'integer' },
    createdBy: { type: 'string' },
    updatedAt: { type: 'integer' },
    updatedBy: { type: 'string' },
    startedAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    doneAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    confirmedBy: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    itemProgress: {
      type: 'object',
      properties: { done: { type: 'integer' }, total: { type: 'integer' } },
      required: ['done', 'total'],
      additionalProperties: false,
    },
    items: { type: 'array', items: ITEM },
    sessions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          at: { type: 'integer' },
          kind: { type: 'string', description: 'launch / link' },
        },
        required: ['sessionId', 'at', 'kind'],
        additionalProperties: false,
      },
    },
    // Newest ACTIVITY_KEEP entries only — an activity trail is unbounded.
    activity: { type: 'array', items: ACTIVITY },
    reviewPending: { type: 'boolean' },
    review: {
      oneOf: [
        {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            sessionId: { type: 'string' },
            at: { type: 'integer' },
          },
          required: ['summary', 'sessionId', 'at'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
      description: '待确认的完成声明：{ summary, sessionId, at }',
    },
    completion: {
      oneOf: [
        {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            sessionId: { type: 'string' },
            at: { type: 'integer' },
            artifacts: { type: 'array', items: LINK },
          },
          required: ['summary', 'sessionId', 'at', 'artifacts'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
  },
  required: ['id', 'title', 'status', 'workspacePath', 'workspaces', 'createdAt', 'items', 'sessions', 'activity', 'reviewPending'],
  additionalProperties: false,
}

const REPORT_ROW = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'string', enum: ['open', 'doing', 'done', 'cancelled'] },
    workspacePath: { type: 'string' },
    createdAt: { type: 'integer' },
    startedAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    doneAt: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    sessions: {
      type: 'array',
      items: {
        type: 'object',
        properties: { sessionId: { type: 'string' }, at: { type: 'integer' }, kind: { type: 'string' } },
        required: ['sessionId', 'at', 'kind'],
        additionalProperties: false,
      },
    },
    completion: {
      oneOf: [
        {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            artifacts: { type: 'array', items: LINK },
          },
          required: ['summary', 'artifacts'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
  },
  required: ['id', 'title', 'status', 'workspacePath', 'createdAt'],
  additionalProperties: false,
}

const FAILURE = {
  ok: { type: 'boolean' },
  code: { type: 'string', description: 'bad-request / not-found / needs-human / store-*' },
  message: { type: 'string', description: '给人和模型看的原因' },
}
const failureFields = ['ok', 'code', 'message']

// ----------------------------------------------------------------- helpers

/** The one rendering block type every tool answers with. */
const text = (value) => [{ type: 'text', text: value }]

const iso = (ms) => (Number.isInteger(ms) ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : '')

const STATUS_LABEL = { open: '未开始', doing: '进行中', done: '已完成', cancelled: '已取消' }

const str = (value) => (typeof value === 'string' ? value : '')
const numOrNull = (value) => (Number.isFinite(value) ? value : null)
const strOrNull = (value) => (typeof value === 'string' ? value : null)

/** Shape one task the way every tool answers with it, so no tool leaks a field. */
export function toRow(task) {
  const items = Array.isArray(task?.items) ? task.items : []
  return {
    id: str(task?.id),
    title: str(task?.title),
    status: str(task?.status) || 'open',
    workspacePath: str(task?.workspacePath),
    // 一条工作项可以涉及多个工作区；`workspacePath` 是主工作区的镜像。
    workspaces: workspacesOf(task).map((item) => ({ workspaceId: item.id, path: item.path })),
    createdAt: Number.isFinite(task?.createdAt) ? task.createdAt : 0,
    startedAt: numOrNull(task?.startedAt),
    doneAt: numOrNull(task?.doneAt),
    itemProgress: { done: items.filter((item) => item?.doneAt !== null && item?.doneAt !== undefined).length, total: items.length },
    // The claim flag is derived, not copied: a stored record with a half-built
    // `review` must still read as "waiting for a person" when it is one.
    reviewPending: task?.review?.pending === true,
  }
}

/** The whole record, minus the fields a caller cannot use. */
export function toDetail(task) {
  const row = toRow(task)
  const activity = Array.isArray(task?.activity) ? task.activity.slice(-ACTIVITY_KEEP) : []
  return {
    id: row.id,
    title: row.title,
    description: str(task?.description),
    workspaceId: strOrNull(task?.workspaceId),
    workspacePath: row.workspacePath,
    workspaces: row.workspaces,
    status: row.status,
    dueAt: strOrNull(task?.dueAt),
    tags: Array.isArray(task?.tags) ? task.tags.filter((tag) => typeof tag === 'string') : [],
    createdAt: row.createdAt,
    createdBy: str(task?.createdBy),
    updatedAt: Number.isFinite(task?.updatedAt) ? task.updatedAt : row.createdAt,
    updatedBy: str(task?.updatedBy),
    startedAt: row.startedAt,
    doneAt: row.doneAt,
    confirmedBy: strOrNull(task?.confirmedBy),
    itemProgress: row.itemProgress,
    items: (Array.isArray(task?.items) ? task.items : []).map((item, index) => ({
      id: str(item?.id),
      text: str(item?.text),
      doneAt: numOrNull(item?.doneAt),
      doneBy: strOrNull(item?.doneBy),
      position: Number.isInteger(item?.position) ? item.position : index,
    })),
    sessions: (Array.isArray(task?.sessions) ? task.sessions : []).map((session) => ({
      sessionId: str(session?.sessionId),
      at: Number.isFinite(session?.at) ? session.at : 0,
      kind: str(session?.kind),
    })),
    activity: activity.map((entry) => ({
      at: Number.isFinite(entry?.at) ? entry.at : 0,
      by: str(entry?.by),
      kind: str(entry?.kind),
      ...(typeof entry?.summary === 'string' ? { summary: entry.summary } : {}),
    })),
    reviewPending: row.reviewPending,
    review: task?.review?.pending === true
      ? {
          summary: str(task.review.summary),
          sessionId: str(task.review.sessionId),
          at: Number.isFinite(task.review.at) ? task.review.at : 0,
        }
      : null,
    completion: task?.completion === null || task?.completion === undefined
      ? null
      : {
          summary: str(task.completion.summary),
          sessionId: str(task.completion.sessionId),
          at: Number.isFinite(task.completion.at) ? task.completion.at : 0,
          artifacts: (Array.isArray(task.completion.artifacts) ? task.completion.artifacts : []).map((link) => ({
            kind: str(link?.kind),
            value: str(link?.value),
            title: str(link?.title),
          })),
        },
  }
}

/** The compact proposal row `task_list` returns with `withProposals`. */
function toProposalRow(proposal) {
  const state = str(proposal?.state)
  return {
    id: str(proposal?.id),
    title: str(proposal?.title),
    state: state === 'accepted' || state === 'dismissed' ? state : 'pending',
    createdAt: Number.isFinite(proposal?.createdAt) ? proposal.createdAt : 0,
    taskId: str(proposal?.taskId) === '' ? null : str(proposal.taskId),
  }
}

const PROPOSAL_LABEL = { pending: '待确认（等用户点头）', accepted: '已接受，已建为工作项', dismissed: '已被驳回' }

/** One readable line per proposal, with the one thing to do about it. */
export function proposalLine(proposal) {
  const tail = proposal.state === 'accepted' && proposal.taskId !== null
    ? ` → 工作项 id=${proposal.taskId}`
    : proposal.state === 'pending'
      ? '（还没生效，别当成已建的工作项）'
      : '（不要重复提同一条）'
  return `- ${proposal.title}  id=${proposal.id}  ${PROPOSAL_LABEL[proposal.state] ?? proposal.state}${tail}`
}

/** A one-line summary of a row: status, title, id, progress, claim flag. */
export function rowLine(row) {
  const parts = [`- [${STATUS_LABEL[row.status] ?? row.status}] ${row.title}`, `id=${row.id}`]
  if (row.itemProgress.total > 0) parts.push(`子项 ${row.itemProgress.done}/${row.itemProgress.total}`)
  if (row.workspacePath !== '') parts.push(row.workspacePath)
  // A pending claim is never rendered as settled: the model reads these lines
  // and would otherwise report the item as finished.
  if (row.reviewPending) parts.push('※ 待确认（Agent 声明完成，用户还没点头）')
  return parts.join('  ')
}

/**
 * Where a tool call came from.
 *
 * `execute(args, exec)` hands us the calling agent, so a proposal or a claim can
 * remember the session it came from and the directory it ran in.
 *
 * Every read is defensive: `exec` is optional and its shape belongs to the
 * Host, so anything unexpected degrades to "unknown origin", never to a throw.
 *
 * @param {unknown} exec
 * @returns {{ cwd: string, sessionId: string }}
 */
export function originOf(exec) {
  try {
    const agent = exec?.agent
    const cwd = typeof agent?.session?.header?.cwd === 'string' ? agent.session.header.cwd : ''
    const sessionId = typeof agent?.id === 'string' ? agent.id : ''
    return { cwd, sessionId }
  } catch {
    return { cwd: '', sessionId: '' }
  }
}

/** Normalize a workspace path for comparison: no trailing separator, no `..`. */
function normalizeDir(value) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  const resolved = path.resolve(value)
  return resolved.length > 1 && resolved.endsWith(path.sep) ? resolved.slice(0, -1) : resolved
}

/** Is `child` the same directory as `parent`, or inside it? */
function isInside(child, parent) {
  if (child === parent) return true
  return child.startsWith(parent.endsWith(path.sep) ? parent : `${parent}${path.sep}`)
}

/**
 * Which workspace a directory belongs to.
 *
 * Exact path match first (the common case: the session was opened in the
 * workspace root), then the **longest** prefix, so `/work/project/src` lands in
 * `/work/project` and not in `/work`. No registry, no match: no binding — an
 * unbound item belongs to「待安排」, which is honest, while a guessed binding
 * would file the work under someone else's project.
 *
 * @param {unknown} registry  the Host's `workspaceRegistry`, possibly absent
 * @param {string} cwd
 * @returns {{ workspaceId: string | null, workspacePath: string }}
 */
export function resolveWorkspace(registry, cwd) {
  const none = { workspaceId: null, workspacePath: '' }
  const dir = normalizeDir(cwd)
  if (dir === '') return none
  let items
  try {
    items = typeof registry?.list === 'function' ? registry.list() : undefined
  } catch {
    return none
  }
  if (!Array.isArray(items)) return none
  let best = null
  let bestLength = -1
  for (const item of items) {
    const workspacePath = normalizeDir(item?.path)
    if (workspacePath === '') continue
    if (!isInside(dir, workspacePath)) continue
    // Longest wins; on a tie the first listed one stays, so the answer does not
    // depend on the order of two identical paths.
    if (workspacePath.length > bestLength) {
      best = { workspaceId: typeof item?.id === 'string' && item.id !== '' ? item.id : null, workspacePath }
      bestLength = workspacePath.length
    }
  }
  if (best === null || best.workspaceId === null) return none
  return { workspaceId: best.workspaceId, workspacePath: best.workspacePath }
}

/** `'active'` is the default view: what is not finished yet. */
function statusesFor(status) {
  if (status === undefined || status === null || status === '' || status === 'active') return ['open', 'doing']
  if (status === 'all') return null
  return [status]
}

/**
 * The registry entry for one id, or `undefined`. A registry that is missing or
 * throws answers "not found" — never an exception on the way to a tool.
 *
 * Shared by `task_propose` and `task_update` so "what does this id mean for the
 * path" has exactly one answer (the review caught the two copies drifting).
 */
export function findWorkspace(registry, workspaceId) {
  const id = str(workspaceId)
  if (id === '') return undefined
  let items
  try {
    items = typeof registry?.list === 'function' ? registry.list() : undefined
  } catch {
    return undefined
  }
  if (!Array.isArray(items)) return undefined
  return items.find((item) => item?.id === id)
}

/**
 * Wrap a service call so a rejection becomes a normal tool result. The service
 * already answers failures with coded rejections (spec §6.2); this is the one
 * place that turns either into `{ ok: false, code, message }`.
 */
async function attempt(run) {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    return {
      ok: false,
      code: typeof error?.code === 'string' ? error.code : 'internal',
      message: String(error?.message ?? error ?? '未知错误'),
    }
  }
}

const failure = (code, message) => ({ ok: false, code, message })

// --------------------------------------------------------------- definitions

/**
 * @param {object} service  the single write path (./service.js)
 * @param {{
 *   workspaceRegistry?: unknown | (() => unknown),
 *   now?: () => number,
 * }} [options]  `workspaceRegistry` is the Host service used to name the
 *   caller's workspace (absent means proposals stay unbound); `now` is the
 *   clock used for timestamps this module stamps itself — inject it in tests so
 *   a sub-item's `doneAt` and the service's activity stamps read the same time
 * @returns {object[]} definitions ready for `ctx.tools.register`
 */
export function createTools(service, options = {}) {
  const workspaceRegistry = options.workspaceRegistry
  // A thunk lets the Host resolve a service that activates after tool
  // registration (DSH 0.3 workspaceRegistry initializes asynchronously).
  const registry = () => (typeof workspaceRegistry === 'function' ? workspaceRegistry() : workspaceRegistry)
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  const proposeTool = {
    name: 'task_propose',
    description:
      '提案：请用户新建一条工作项（「待创建」队列），由用户自己点头才成为工作项。'
      + '**你不能创建工作项，也不能把工作项标记为完成；你只能提案和声明。**'
      + '什么时候值得提：用户交办了一件要来回几轮、要产出交付物、或要跨会话跟进的事。'
      + '什么时候不要提：一次就能答完的问题、闲聊、纯查询；「要不要做 X」这种要人拍板的疑问'
      + '直接在对话里问，不要变成一条待处理提案。已经存在的工作项请用 task_list 找出来，别重复提。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: `一句话说清要做什么（最多 ${TITLE_MAX} 字）` },
        description: { type: 'string', description: '补充说明、验收标准、已知的坑（可选）' },
        reason: { type: 'string', description: '一句话说清**为什么这件事值得记**（必填）' },
        workspaceId: {
          type: 'string',
          description: '绑到哪个工作区；不传就按当前会话的工作目录自动推断',
        },
        kind: {
          type: 'string',
          enum: ['item', 'task'],
          description: 'item = 加到「本会话已挂载的工作项」的子项里（默认，当本会话挂了恰好一条时）；'
            + 'task = 提一条**独立**的新工作项进「待创建」。真是一件新事才用 task',
        },
        taskId: {
          type: 'string',
          description: 'kind=item 时加到哪条工作项；不传就用本会话挂载的那条（挂了多条时必须指定）',
        },
      },
      required: ['title', 'reason'],
      additionalProperties: false,
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string', description: 'item（加成了子项）或 task（提成了新工作项）' },
          proposalId: { type: 'string' },
          taskId: { type: 'string', description: 'kind=item 时，被加子项的那条工作项' },
          itemId: { type: 'string', description: 'kind=item 时新加的子项 id' },
          message: { type: 'string' },
          workspacePath: { type: 'string', description: '推断出的工作区路径；空串表示还没绑' },
          code: FAILURE.code,
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        if (value.ok !== true) return text(`没有记下来：${value.message}`)
        if (value.kind === 'item') {
          return text(`${value.message}\n工作项 id=${value.taskId} 子项 id=${value.itemId ?? ''}`.trim())
        }
        const where = value.workspacePath === '' ? '（未绑定工作区，等用户安排）' : `（${value.workspacePath}）`
        return text(`${value.message}${where}\n${value.proposalId ? `提案 id=${value.proposalId}` : ''}`.trim())
      },
    },
    async execute(args, exec) {
      const input = args ?? {}
      const title = str(input.title).trim()
      if (title === '') return failure('bad-request', '提案标题不能为空')
      if (title.length > TITLE_MAX) return failure('bad-request', `提案标题超过 ${TITLE_MAX} 字符`)
      const reason = str(input.reason).trim()
      if (reason === '') return failure('bad-request', 'reason 必填：一句话说清这件事为什么值得记')
      const origin = originOf(exec)
      // 「新建」先看这个会话挂了谁：挂了工作项，它多半是那件事的一部分，
      // 加子项比开一条新工作项更贴近人想要的东西。显式 `kind` 永远优先。
      const wanted = str(input.kind)
      const target = await attempt(async () => {
        const explicit = str(input.taskId)
        if (explicit !== '') return explicit
        if (origin.sessionId === '') return ''
        // `service.list` 只认具体状态（open/doing/...），`active` 不是它的取值；
        // 这里取全量再按"未结束"过滤，别指望它帮忙。
        const all = await service.list({})
        const linked = all.filter((task) => (
          (task.status === 'open' || task.status === 'doing')
          && Array.isArray(task.sessions)
          && task.sessions.some((item) => item.sessionId === origin.sessionId)
        ))
        if (linked.length === 1) return linked[0].id
        if (linked.length > 1) {
          throw Object.assign(
            new Error(`本会话挂了 ${linked.length} 条工作项（${linked.map((task) => task.id).join('、')}），请用 taskId 指定加到哪条`),
            { code: 'bad-request' },
          )
        }
        return ''
      })
      if (target.ok !== true) return target
      const asItem = wanted === 'item' || (wanted !== 'task' && target.value !== '')
      if (asItem) {
        const taskId = target.value
        if (taskId === '') {
          return failure('bad-request', '本会话没有挂载工作项；用 task_propose({kind:"task"}) 提一条新的，或先在面板里把会话挂到某条工作项')
        }
        const added = await attempt(async () => {
          const current = await service.get(taskId)
          const items = (Array.isArray(current.items) ? current.items : []).map((item) => ({
            id: item.id, text: item.text, doneAt: item.doneAt, doneBy: item.doneBy, createdAt: item.createdAt,
          }))
          const itemId = newItemId()
          items.push({ id: itemId, text: title, doneAt: null, doneBy: null, createdAt: now() })
          await service.setItems(taskId, items, 'agent')
          // 描述比一条子项能装的多：留在进展里，别把它压成一行。
          const description = str(input.description).trim()
          if (description !== '') {
            await service.note(taskId, `子项「${title}」的补充说明：${description}`, 'agent')
          }
          return { itemId, title: str(current.title) }
        })
        if (added.ok !== true) return added
        return {
          ok: true,
          kind: 'item',
          taskId,
          itemId: added.value.itemId,
          message: `已加到工作项「${added.value.title}」的子项里（不是新工作项；用户在面板里能看到）`,
        }
      }
      // An explicit id wins (with its path, or an empty path when the registry
      // does not know it — never a stale one); otherwise the registry names the
      // workspace from the caller's cwd.
      const resolved = str(input.workspaceId) !== ''
        ? { workspaceId: str(input.workspaceId), workspacePath: str(findWorkspace(registry(), input.workspaceId)?.path) }
        : resolveWorkspace(registry(), origin.cwd)
      const outcome = await attempt(() => service.propose({
        title,
        description: str(input.description),
        reason,
        workspaceId: resolved.workspaceId,
        workspacePath: resolved.workspacePath,
        cwd: origin.cwd,
        sessionId: origin.sessionId,
      }))
      if (outcome.ok !== true) return outcome
      return {
        ok: true,
        kind: 'task',
        proposalId: str(outcome.value?.id),
        message: '已提交，等待用户在面板里确认',
        workspacePath: resolved.workspacePath,
      }
    },
  }

  const listTool = {
    name: 'task_list',
    description:
      '列出工作项。默认只返回未结束的（未开始 + 进行中），按最近改动倒序。'
      + '分配给你的工作请先用它找到 id，再用 task_get 读全文。'
      + '行里的 reviewPending 为真表示有 Agent 声明完成、用户还没确认——那不算做完。'
      + '`withProposals: true` 时另附**本会话**提交过的提案及其状态（pending 还在等人点头、'
      + 'accepted 已变成工作项并给出 taskId、dismissed 已被驳回）——提完提案用它自查，别重复提。',
    parameters: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: statusFilter,
          description: '缺省 active（未开始 + 进行中）；也可以是 open / doing / done / cancelled / all',
        },
        workspaceId: { type: 'string', description: '只看某个工作区的工作项' },
        q: { type: 'string', description: '在标题、描述、标签里模糊匹配' },
        limit: { type: 'integer', description: `最多返回几条，默认 ${LIMIT_DEFAULT}，上限 ${LIMIT_MAX}` },
        withProposals: {
          type: 'boolean',
          description: '同时列出本会话提交过的提案及其状态；提案不等于工作项，要用户点头才生效',
        },
      },
      required: [],
      additionalProperties: false,
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          count: { type: 'integer' },
          limit: { type: 'integer' },
          tasks: { type: 'array', items: TASK_ROW },
          // Present only with `withProposals`: this session's own proposals and
          // what became of them. A model that cannot see "dismissed" files the
          // same idea again tomorrow, and a model that cannot see "accepted" keeps
          // wondering whether the item exists.
          proposals: { type: 'array', items: PROPOSAL_ROW },
          // `true` with `withProposals` when there is no session to attribute the
          // proposals to: the array is then empty because nobody can tell, not
          // because the session proposed nothing. (Zod-style strips unknown keys;
          // `additionalProperties: false` lets it through where it survives.)
          sessionUnknown: { type: 'boolean' },
          code: FAILURE.code,
          message: FAILURE.message,
        },
        required: ['ok', 'count', 'tasks'],
        additionalProperties: false,
      },
      render: (args, value) => {
        if (value.ok !== true) return text(`没有读到工作项：${value.message ?? value.code ?? '未知原因'}`)
        const lines = []
        if (value.count === 0) lines.push('没有符合条件的工作项。')
        else {
          lines.push(`${value.count} 条工作项：`)
          for (const row of value.tasks) lines.push(rowLine(row))
          const claims = value.tasks.filter((row) => row.reviewPending).length
          if (claims > 0) lines.push('', `※ 其中 ${claims} 条有 Agent 的完成声明，还等着用户确认。`)
        }
        const proposals = Array.isArray(value.proposals) ? value.proposals : []
        if (args?.withProposals === true) {
          lines.push('')
          // `proposals` 是空数组有两种完全不同的原因：真的没提过，和**没有会话
          // 可以判断"本会话"**。后者只能说"不知道"——把它说成「还没有提过」会让
          // 模型以为这次提的（如果它以为提过）丢了，然后重复提一份。
          if (value.sessionUnknown === true) lines.push('无法确定当前会话，不能列出你提过的提案。')
          else if (proposals.length === 0) lines.push('本会话还没有提过提案。')
          else {
            lines.push(`本会话的 ${proposals.length} 条提案：`)
            for (const proposal of proposals) lines.push(proposalLine(proposal))
          }
        }
        return text(lines.join('\n'))
      },
    },
    async execute(args, exec) {
      const input = args ?? {}
      const raw = input.limit
      const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, LIMIT_MAX) : LIMIT_DEFAULT
      const wantProposals = input.withProposals === true
      const origin = originOf(exec)
      const outcome = await attempt(async () => {
        const wanted = statusesFor(str(input.status))
        const collected = []
        // `list` takes one status at a time; the default view is two of them.
        for (const status of wanted ?? [undefined]) {
          const page = await service.list({
            status,
            workspaceId: str(input.workspaceId) || undefined,
            q: str(input.q) || undefined,
          })
          collected.push(...(Array.isArray(page) ? page : []))
        }
        const tasks = collected
        if (!wantProposals) return { tasks, proposals: null }
        // Only this session's own proposals: with no session there is no "mine",
        // and answering another session's proposals as ours would be a lie.
        const all = origin.sessionId === '' ? [] : await service.listProposals({ state: 'all' })
        const proposals = (Array.isArray(all) ? all : [])
          .filter((proposal) => proposal !== null && typeof proposal === 'object' && proposal.sessionId === origin.sessionId)
          .map(toProposalRow)
        return { tasks, proposals }
      })
      if (outcome.ok !== true) return outcome
      const rows = outcome.value.tasks
        .filter((task) => task !== null && typeof task === 'object')
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, limit)
        .map(toRow)
      const value = { ok: true, count: rows.length, limit, tasks: rows }
      if (outcome.value.proposals !== null) {
        value.proposals = outcome.value.proposals
        if (origin.sessionId === '') value.sessionUnknown = true
      }
      return value
    },
  }

  const getTool = {
    name: 'task_get',
    description:
      '读一条工作项的全文：描述、子项、关联会话、最近 10 条活动。'
      + '动手之前先读一遍，别只凭列表里的一行猜。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '工作项 id' } },
      required: ['id'],
      additionalProperties: false,
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          task: TASK_FULL,
          code: FAILURE.code,
          message: FAILURE.message,
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        if (value.ok !== true) return text(`读不到这条工作项：${value.message ?? value.code ?? '未知原因'}`)
        return text(detailText(value.task))
      },
    },
    async execute(args) {
      const id = str(args?.id)
      if (id === '') return failure('bad-request', '缺少工作项 id')
      const outcome = await attempt(() => service.get(id))
      if (outcome.ok !== true) return outcome
      return { ok: true, task: toDetail(outcome.value) }
    },
  }

  const updateTool = {
    name: 'task_update',
    description:
      '改一条工作项的描述 / 工作区 / 标签 / 截止时间，以及往子项清单里加项、勾项。'
      + '**改不了状态**：开工、结束、取消、删除都只能由用户在面板里做——'
      + '传 status 会整条被拒（needs-human），什么都不会改。'
      + '认为做完了请用 task_complete 提交完成声明。'
      + '子项是**合并**而不是覆盖：addItems 只会追加，upTickItemIds 只勾你点名的那些，其它子项原样保留。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '工作项 id' },
        description: { type: 'string', description: '整体替换描述（空串表示清空）' },
        workspaceId: { type: 'string', description: '改绑到**这一个**工作区（替换整张表）；多项目的事用 workspaceIds' },
        workspaceIds: {
          type: 'array',
          items: { type: 'string' },
          description: '这条工作项涉及的多个工作区（整表替换，顺序有意义：第一个是主工作区，开工在那里）。空数组表示清空',
        },
        tags: { type: 'array', items: { type: 'string' }, description: '整体替换标签' },
        dueAt: { type: 'string', description: '截止时间（ISO 日期：只写 `YYYY-MM-DD` 时按本地当天结束算，带时间则按那一刻算）；空串表示清空' },
        addItems: { type: 'array', items: { type: 'string' }, description: '追加的子项文字，一条一项' },
        upTickItemIds: { type: 'array', items: { type: 'string' }, description: '要勾上的子项 id（从 task_get 里取）' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          changed: { type: 'array', items: { type: 'string' } },
          itemProgress: { type: 'object', properties: { done: { type: 'integer' }, total: { type: 'integer' } }, required: ['done', 'total'], additionalProperties: false },
          code: FAILURE.code,
          message: FAILURE.message,
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        if (value.ok !== true) return text(`没有改成：${value.message ?? value.code ?? '未知原因'}`)
        if (value.changed.length === 0) return text('没有字段需要改。')
        const progress = value.itemProgress === undefined ? '' : `（子项 ${value.itemProgress.done}/${value.itemProgress.total}）`
        return text(`已改：${value.changed.join('、')}${progress}`)
      },
    },
    async execute(args) {
      const input = args ?? {}
      const id = str(input.id)
      if (id === '') return failure('bad-request', '缺少工作项 id')
      // Refused, not ignored: `status` is a human operation, and a tool that
      // quietly dropped it would let the model believe the item moved.
      if ('status' in input) {
        return failure('needs-human', '状态（开工 / 完成 / 取消）只能由人在面板里改；你只能用 task_complete 提交完成声明。整条更新未执行。')
      }
      const patch = {}
      if ('description' in input) patch.description = str(input.description)
      if (Array.isArray(input.workspaceIds)) {
        // 整表替换；路径从注册表补，查不到的留空串（与单字段同一个口径）。
        patch.workspaces = input.workspaceIds
          .filter((entry) => typeof entry === 'string' && entry.trim() !== '')
          .map((entry) => ({
            id: entry.trim(),
            path: str(findWorkspace(registry(), entry.trim())?.path),
          }))
      } else if ('workspaceId' in input) {
        patch.workspaceId = str(input.workspaceId)
        // The path always travels with the id. An id the registry does not know
        // clears it rather than keeping the old one: `{ workspaceId: 'w_gone',
        // workspacePath: '/work/a' }` is a record that contradicts itself, and
        // every reader (panel, report) would have to guess which half is true.
        patch.workspacePath = str(findWorkspace(registry(), patch.workspaceId)?.path)
      }
      if ('tags' in input) patch.tags = Array.isArray(input.tags) ? input.tags.filter((tag) => typeof tag === 'string') : []
      if ('dueAt' in input) patch.dueAt = str(input.dueAt)
      const additions = Array.isArray(input.addItems) ? input.addItems.filter((entry) => typeof entry === 'string') : []
      const ticks = Array.isArray(input.upTickItemIds) ? input.upTickItemIds.filter((entry) => typeof entry === 'string') : []
      const wantsItems = additions.length > 0 || ticks.length > 0

      const outcome = await attempt(async () => {
        const changed = []
        // Read the current checklist before writing anything: `setItems` replaces
        // the whole list, so merging is the caller's job and overwriting would
        // silently delete sub-items the model never saw. Reading first also means
        // a bad sub-item id fails the whole call, not just the half after it.
        let items = null
        if (wantsItems) {
          const current = await service.get(id)
          items = (Array.isArray(current.items) ? current.items : []).map((item) => ({ ...item }))
          const known = new Set(items.map((item) => item.id))
          const missing = ticks.filter((itemId) => !known.has(itemId))
          if (missing.length > 0) {
            throw Object.assign(
              new Error(`没有这些子项：${missing.join('、')}（先用 task_get 读一下）`),
              { code: 'bad-request' },
            )
          }
        }
        if (Object.keys(patch).length > 0) {
          await service.patch(id, patch, 'agent')
          const keys = Object.keys(patch).filter((key) => key !== 'workspacePath' && key !== 'workspaces')
          if (Array.isArray(patch.workspaces)) keys.push('workspaceIds')
          changed.push(...keys)
        }
        if (items !== null) {
          for (const entry of additions) items.push({ text: entry })
          // The injected clock, not `Date.now()`: the service stamps its activity
          // entries from its own `now`, and a tick written from a second clock
          // reads as "ticked at a different moment than the activity says".
          const tickNow = now()
          for (const item of items) {
            if (ticks.includes(item.id) && item.doneAt === null) {
              item.doneAt = tickNow
              item.doneBy = 'agent'
            }
          }
          await service.setItems(id, items, 'agent')
          changed.push('items')
        }
        const after = await service.get(id)
        return { changed, row: toRow(after) }
      })
      if (outcome.ok !== true) return outcome
      return {
        ok: true,
        changed: outcome.value.changed,
        itemProgress: outcome.value.row.itemProgress,
      }
    },
  }

  const noteTool = {
    name: 'task_note',
    description:
      '给一条工作项**追加**一条进展记录（追加式、不改历史、不改描述）。'
      + '用它报告：做到哪一步、卡在哪里、需要用户拍板什么。'
      + '不要为了报告进展去改写 description（那是用户自己的文字）。真的做完了用 task_complete。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '工作项 id' },
        text: { type: 'string', description: '进展内容（必填，一两句话）' },
      },
      required: ['id', 'text'],
      additionalProperties: false,
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          title: { type: 'string' },
          code: FAILURE.code,
          message: FAILURE.message,
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => (value.ok === true
        ? text(`已记一条进展：${value.title ?? ''}`)
        : text(`进展没记上：${value.message ?? value.code ?? '未知原因'}`)),
    },
    async execute(args) {
      const id = str(args?.id)
      const body = str(args?.text)
      if (id === '') return failure('bad-request', '缺少工作项 id')
      if (body.trim() === '') return failure('bad-request', 'text 必填：写清楚做到哪、卡在哪')
      const outcome = await attempt(() => service.note(id, body, 'agent'))
      if (outcome.ok !== true) return outcome
      return { ok: true, title: str(outcome.value?.title) }
    },
  }

  const completeTool = {
    name: 'task_complete',
    description:
      '提交「完成声明」：说明你做了什么、产出了什么。**这不是结案**——'
      + '声明只进用户面板的「待确认」队列，工作项状态不变，要用户点头才算完成。'
      + '**你不能把工作项标记为完成；你只能声明。**所以在回复里请说「已提交完成声明，待你确认」，'
      + '不要说「已完成」。'
      + '并行场景下只报你自己做的那一段，别替别的会话断言整体完成。'
      + 'summary 是必填的：它就是用户确认时看到的那段文字。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '工作项 id' },
        summary: { type: 'string', description: '完成说明：做了什么、结果如何、还有什么没做（必填）' },
        artifacts: {
          type: 'array',
          description: '产出与相关文档：本地绝对路径写 { kind: "file", value: "/abs/path", title }，网页写 { kind: "url", … }',
          items: LINK,
        },
      },
      required: ['id', 'summary'],
      additionalProperties: false,
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          reviewPending: { type: 'boolean', description: '恒为 true：声明已交给人，尚未确认' },
          status: { type: 'string', description: '声明后的工作项状态；永远不是 done' },
          sessionId: { type: 'string' },
          message: { type: 'string' },
          code: FAILURE.code,
        },
        required: ['ok', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        if (value.ok !== true) return text(`完成声明没有提交成功：${value.message}`)
        // The headline is the warning, not the success: this tool's whole job is
        // to make "I claimed it" impossible to read as "it is finished".
        return text([
          '※ 已提交完成声明——已进「待确认」队列，**待用户确认，尚未完成**。',
          `工作项状态仍是「${STATUS_LABEL[value.status] ?? value.status}」，用户确认后才会变成已完成。`,
          '回复用户时请照此说明，别写成「已完成」。',
        ].join('\n'))
      },
    },
    async execute(args, exec) {
      const input = args ?? {}
      const id = str(input.id)
      if (id === '') return failure('bad-request', '缺少工作项 id')
      const summary = str(input.summary)
      if (summary.trim() === '') return failure('bad-request', 'summary 必填：说明你做了什么、结果如何')
      const origin = originOf(exec)
      const artifacts = Array.isArray(input.artifacts)
        ? input.artifacts
          .filter((entry) => entry !== null && typeof entry === 'object' && str(entry.value) !== '')
          .map((entry) => ({ kind: str(entry.kind), value: str(entry.value), title: str(entry.title) }))
        : []
      const outcome = await attempt(() => service.claimComplete(id, {
        summary,
        artifacts,
        sessionId: origin.sessionId,
      }))
      if (outcome.ok !== true) return outcome
      const status = str(outcome.value?.status) || 'open'
      // The contract this tool promises is "a claim never reads as settled". The
      // model guard above refuses `done` / `cancelled`, so this branch should be
      // unreachable — kept anyway, because a service that loosened that guard
      // would otherwise hand the model the self-contradicting answer
      // `{ ok: true, reviewPending: true, status: 'done' }`, which review found.
      if (status === 'done' || status === 'cancelled') {
        return failure('bad-request', `工作项 ${id} 已是「${STATUS_LABEL[status] ?? status}」，无需再声明`)
      }
      return {
        ok: true,
        reviewPending: true,
        status,
        sessionId: origin.sessionId,
        message: '已提交完成声明，待用户确认——尚未完成',
      }
    },
  }

  const linkTool = {
    name: 'task_link_session',
    description:
      '把**当前会话**挂到一条工作项上。多条工作项一起推进、或一个工作项有多个会话参与时用它，'
      + '让每条工作项都能追溯到所有做过它的会话。已经挂过就不会重复。'
      + '能认出这段对话所属的工作区时，会把它一并并进工作项（已在列表里就不重复加，主工作区不变）。',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: '工作项 id' } },
      required: ['id'],
      additionalProperties: false,
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          sessionId: { type: 'string' },
          title: { type: 'string' },
          code: FAILURE.code,
          message: FAILURE.message,
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => (value.ok === true
        ? text(`已把会话 ${value.sessionId} 挂到「${value.title}」`)
        : text(`没有挂上：${value.message ?? value.code ?? '未知原因'}`)),
    },
    async execute(args, exec) {
      const id = str(args?.id)
      if (id === '') return failure('bad-request', '缺少工作项 id')
      const origin = originOf(exec)
      // Linking nothing would write an empty session row nobody can follow.
      if (origin.sessionId === '') return failure('bad-request', '这次调用没有会话 id，无法关联')
      // 会话从哪个目录开的，就是它所属的工作区——和人从面板里挂会话时同一条规则。
      // 认不出工作区就只挂会话，别猜一个。
      const workspace = resolveWorkspace(registry(), origin.cwd)
      const outcome = await attempt(() => service.linkSession(
        id,
        origin.sessionId,
        'agent',
        workspace.workspaceId === null
          ? null
          : { id: workspace.workspaceId, path: workspace.workspacePath },
      ))
      if (outcome.ok !== true) return outcome
      return { ok: true, sessionId: origin.sessionId, title: str(outcome.value?.title) }
    },
  }

  const reportTool = {
    name: 'task_report',
    description:
      '取一段时间的工作项聚合：按天、按工作区的创建 / 开工 / 完成数，加上每条工作项的会话与产出。'
      + '写周报时用它拿数据，不要凭记忆编。缺省是最近 7 天（含今天）。'
      + '完成数只算用户确认过的；Agent 的完成声明不算。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '起始日期（ISO，含当天）；缺省是 to 往前 6 天' },
        to: { type: 'string', description: '结束日期（ISO，含当天）；缺省是今天' },
      },
      required: [],
      additionalProperties: false,
    },
    timeoutMs: 5000,
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          range: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'], additionalProperties: false },
          totals: {
            type: 'object',
            properties: {
              created: { type: 'integer' }, started: { type: 'integer' }, done: { type: 'integer' },
              cancelled: { type: 'integer' }, open: { type: 'integer' }, doing: { type: 'integer' },
            },
            required: ['created', 'started', 'done', 'cancelled', 'open', 'doing'],
            additionalProperties: false,
          },
          byDay: {
            type: 'array',
            items: {
              type: 'object',
              properties: { date: { type: 'string' }, created: { type: 'integer' }, started: { type: 'integer' }, done: { type: 'integer' } },
              required: ['date', 'created', 'started', 'done'],
              additionalProperties: false,
            },
          },
          byWorkspace: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                workspaceId: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                workspacePath: { type: 'string' },
                created: { type: 'integer' },
                done: { type: 'integer' },
              },
              required: ['workspaceId', 'workspacePath', 'created', 'done'],
              additionalProperties: false,
            },
          },
          tasks: { type: 'array', items: REPORT_ROW },
          code: FAILURE.code,
          message: FAILURE.message,
        },
        required: ['ok'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        if (value.ok !== true) return text(`没有取到周报数据：${value.message ?? value.code ?? '未知原因'}`)
        return text(reportText(value))
      },
    },
    async execute(args) {
      const input = args ?? {}
      const options = {}
      if (str(input.from) !== '') options.from = str(input.from)
      if (str(input.to) !== '') options.to = str(input.to)
      const outcome = await attempt(() => service.report(options))
      if (outcome.ok !== true) return outcome
      const report = outcome.value ?? {}
      return {
        ok: true,
        range: { from: str(report.range?.from), to: str(report.range?.to) },
        totals: report.totals ?? { created: 0, started: 0, done: 0, cancelled: 0, open: 0, doing: 0, alive: 0 },
        byDay: Array.isArray(report.byDay) ? report.byDay : [],
        byWorkspace: Array.isArray(report.byWorkspace) ? report.byWorkspace : [],
        tasks: (Array.isArray(report.tasks) ? report.tasks : []).map((row) => ({
          id: str(row.id),
          title: str(row.title),
          status: str(row.status) || 'open',
          workspacePath: str(row.workspacePath),
          createdAt: Number.isFinite(row.createdAt) ? row.createdAt : 0,
          startedAt: numOrNull(row.startedAt),
          doneAt: numOrNull(row.doneAt),
          aliveAtEnd: row.aliveAtEnd === true,
          noEvents: row.noEvents === true,
          sessions: (Array.isArray(row.sessions) ? row.sessions : []).map((session) => ({
            sessionId: str(session?.sessionId),
            at: Number.isFinite(session?.at) ? session.at : 0,
            kind: str(session?.kind),
          })),
          completion: row.completion === null || row.completion === undefined
            ? null
            : {
                summary: str(row.completion.summary),
                artifacts: (Array.isArray(row.completion.artifacts) ? row.completion.artifacts : []).map((link) => ({
                  kind: str(link?.kind),
                  value: str(link?.value),
                  title: str(link?.title),
                })),
              },
        })),
      }
    },
  }

  return [proposeTool, listTool, getTool, updateTool, noteTool, completeTool, linkTool, reportTool]
}

/** The human-readable block `task_get` renders. */
function detailText(task) {
  const lines = [`${rowLine(toRow(task))}`]
  if (task.workspaceId !== null) lines.push(`工作区：${task.workspacePath || task.workspaceId}`)
  lines.push(`创建于 ${iso(task.createdAt)}`)
  if (task.dueAt !== null) lines.push(`截止：${task.dueAt}`)
  if (task.tags.length > 0) lines.push(`标签：${task.tags.map((tag) => `#${tag}`).join(' ')}`)
  if (task.description !== '') lines.push('', '描述：', task.description)
  if (task.items.length > 0) {
    lines.push('', '子项：')
    for (const item of task.items) {
      lines.push(`- [${item.doneAt === null ? ' ' : 'x'}] ${item.text}  id=${item.id}`)
    }
  }
  if (task.sessions.length > 0) {
    lines.push('', '会话：')
    for (const session of task.sessions) lines.push(`- ${session.sessionId}（${session.kind}，${iso(session.at)}）`)
  }
  if (task.review !== null) {
    lines.push('', `※ 待确认的完成声明（${iso(task.review.at)}）：`, task.review.summary)
  }
  if (task.completion !== null) {
    lines.push('', `已确认完成于 ${iso(task.completion.at)}`)
    if (task.completion.summary !== '') lines.push(task.completion.summary)
    for (const link of task.completion.artifacts) lines.push(`- ${link.title === '' ? link.value : `${link.title} — ${link.value}`}`)
  }
  if (task.activity.length > 0) {
    lines.push('', `最近 ${task.activity.length} 条活动：`)
    for (const entry of task.activity) lines.push(`- ${iso(entry.at)} ${entry.by} ${entry.kind}${entry.summary === undefined ? '' : ` ${entry.summary}`}`)
  }
  return lines.join('\n')
}

/** The human-readable block `task_report` renders. */
function reportText(value) {
  const totals = value.totals
  const lines = [
    `${value.range.from} ~ ${value.range.to}`,
    `新建 ${totals.created}、开工 ${totals.started}、确认完成 ${totals.done}、取消 ${totals.cancelled}`,
    `当前未开始 ${totals.open}、进行中 ${totals.doing}`,
    `到区间末尾仍未结束 ${totals.alive ?? 0}`,
  ]
  if (value.byDay.length > 0) {
    lines.push('', '按天：')
    for (const day of value.byDay) lines.push(`- ${day.date}  新建 ${day.created}  开工 ${day.started}  完成 ${day.done}`)
  }
  if (value.byWorkspace.length > 0) {
    lines.push('', '按工作区：')
    for (const space of value.byWorkspace) {
      lines.push(`- ${space.workspacePath || space.workspaceId || '（未绑定）'}  新建 ${space.created}  完成 ${space.done}`)
    }
  }
  if (value.tasks.length === 0) {
    lines.push('', '这段时间没有工作项的动向。')
  } else {
    lines.push('', `${value.tasks.length} 条工作项：`)
    for (const row of value.tasks) {
      const parts = [`- [${STATUS_LABEL[row.status] ?? row.status}] ${row.title}`]
      if (row.sessions.length > 0) parts.push(`会话 ${row.sessions.map((s) => s.sessionId).join('、')}`)
      if (row.completion !== null && row.completion.summary !== '') parts.push(`产出：${row.completion.summary}`)
      if (row.completion !== null && row.completion.artifacts.length > 0) {
        parts.push(`附件 ${row.completion.artifacts.map((link) => link.title || link.value).join('、')}`)
      }
      lines.push(parts.join('  '))
    }
  }
  return lines.join('\n')
}

/**
 * The subset a deployment registers.
 *
 * @param {object[]} definitions  from {@link createTools}
 * @param {string} mode  `all` / `core` / `none`; anything else means `all`
 * @returns {object[]}
 */
export function selectTools(definitions, mode) {
  const all = Array.isArray(definitions) ? definitions : []
  if (mode === 'none') return []
  if (mode === 'core') return all.filter((definition) => TOOL_GROUPS.core.includes(definition?.name))
  return all
}
