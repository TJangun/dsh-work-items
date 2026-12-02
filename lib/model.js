/**
 * dsh-tasks model: pure functions over one document.
 *
 * Every mutation takes `{ actor }` and refuses the sides it does not own. That
 * gate lives here, once, so a route, a panel click and a tool call cannot drift
 * into different rules:
 *
 *  - a person creates, edits, changes status, confirms, rejects and removes;
 *  - an agent proposes, claims completion, ticks sub-items, links and notes.
 *  - linking / unlinking a session is open to both, and recorded either way.
 *
 * Nothing here touches the filesystem.
 *
 * @module dsh-tasks/model
 */

import { randomBytes } from 'node:crypto'

/** Failure with a code the service maps to a status or a tool result. */
export class TaskError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TaskError'
    this.code = code
  }
}

const TITLE_MAX = 200
const DESCRIPTION_MAX = 10_000
const ITEM_TEXT_MAX = 500
const SUMMARY_MAX = 2000
const TAGS_MAX = 20
const ITEMS_MAX = 200
const ACTIVITY_DEFAULT = 50
const STATUSES = new Set(['open', 'doing', 'done', 'cancelled'])

const hex = (n) => randomBytes(n).toString('hex')
export const newTaskId = () => `t_${hex(4)}`
export const newProposalId = () => `p_${hex(4)}`
export const newItemId = () => `i_${hex(4)}`

const bad = (message) => { throw new TaskError('bad-request', message) }
const needHuman = (what) => { throw new TaskError('needs-human', `${what} 只能由人操作`) }

function requireHuman(actor, what) {
  if (actor !== 'human') needHuman(what)
}

function requireAgent(actor, what) {
  if (actor !== 'agent') needHuman(what)
}

/**
 * Actors are a closed set with a fixed spelling. Anything else is a caller bug,
 * not a permission problem, so it is `bad-request` rather than `needs-human`.
 */
function requireActor(actor, what) {
  if (actor !== 'human' && actor !== 'agent') bad(`${what}的 actor 必须是 human 或 agent`)
}

function text(value, { max = TITLE_MAX, field = '文本', trim = true, allowEmpty = false } = {}) {
  if (typeof value !== 'string') bad(`${field} 必须是字符串`)
  const out = trim ? value.trim() : value
  if (!allowEmpty && out === '') bad(`${field} 不能为空`)
  if (out.length > max) bad(`${field} 超过 ${max} 字符`)
  return out
}

function tags(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim()))].slice(0, TAGS_MAX)
}

const idOr = (value, fallback) => (typeof value === 'string' && value !== '' ? value : fallback)
const strOr = (value) => (typeof value === 'string' ? value : '')

function pushActivity(task, entry, limit = ACTIVITY_DEFAULT) {
  task.activity.push(entry)
  // Keep the newest `limit` entries; a limit of 0 keeps none.
  const max = Number.isInteger(limit) && limit >= 0 ? limit : ACTIVITY_DEFAULT
  if (task.activity.length > max) task.activity.splice(0, task.activity.length - max)
}

function findTask(doc, id) {
  const task = doc.tasks.find((t) => t.id === id)
  if (task === undefined) throw new TaskError('not-found', `工作项 ${id} 不存在`)
  return task
}

function findProposal(doc, id) {
  const proposal = doc.proposals.find((p) => p.id === id)
  if (proposal === undefined) throw new TaskError('not-found', `提案 ${id} 不存在`)
  if (proposal.state !== 'pending') bad(`提案 ${id} 已处理`)
  return proposal
}

/**
 * Shape one checklist. `doneBy` is left as the caller gave it (or null) so the
 * caller decides who is credited; see `setItems`, which owns that inference.
 */
function normalizeItems(items) {
  if (!Array.isArray(items)) bad('items 必须是数组')
  if (items.length > ITEMS_MAX) bad(`子项最多 ${ITEMS_MAX} 条`)
  return items.map((item, index) => {
    if (item === null || typeof item !== 'object') bad('子项必须是对象')
    const id = idOr(item.id, newItemId())
    const doneAt = Number.isFinite(item.doneAt) ? item.doneAt : null
    return {
      id,
      text: text(item.text, { max: ITEM_TEXT_MAX, field: '子项文本', allowEmpty: true, trim: false }),
      doneAt,
      // Not ticked, nothing to credit; ticked, keep whatever the caller said.
      doneBy: doneAt === null ? null : idOr(item.doneBy, null),
      createdAt: Number.isFinite(item.createdAt) ? item.createdAt : 0,
      position: index,
    }
  })
}

/**
 * The creation time for a new task: the caller's `createdAt` when it is an
 * honest past timestamp (importing old records must keep their real age, or the
 * weekly report counts them as this week's), otherwise `now`.
 *
 * A bad value is ignored rather than rejected: a migration should not lose a
 * whole record over one malformed timestamp.
 */
function createdAtFor(input, now) {
  const given = input.createdAt
  return Number.isInteger(given) && given <= now ? given : now
}

/** One workspace reference as stored on a task. */
const WORKSPACES_MAX = 20

/**
 * Normalize a task's workspace list.
 *
 * 一条工作项可以**涉及**多个工作区（跨项目的事很常见）。存的是有序、去重的
 * `[{ id, path }]`；`id` 为空的一律丢掉。顺序有意义：**第一个是主工作区**，
 * 开工就在那里开会话。
 *
 * 兼容三种输入：`{id,path}` 对象、裸 id 字符串、以及老记录（只有
 * `workspaceId` / `workspacePath` 两个字段）。
 */
export function normalizeWorkspaces(raw, fallback = {}) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const entry of list) {
    const id = typeof entry === 'string' ? entry.trim() : idOr(entry?.id ?? entry?.workspaceId, null)
    if (id === null) continue
    if (out.some((item) => item.id === id)) continue
    const path = typeof entry === 'string' ? '' : strOr(entry?.path ?? entry?.workspacePath)
    out.push({ id, path })
    if (out.length >= WORKSPACES_MAX) break
  }
  if (out.length > 0) return out
  const single = idOr(fallback.workspaceId, null)
  return single === null ? [] : [{ id: single, path: strOr(fallback.workspacePath) }]
}

/** The workspace list a task carries, tolerating records written before it existed. */
export function workspacesOf(task) {
  return normalizeWorkspaces(task?.workspaces, task ?? {})
}

/**
 * Write a list back onto the task, keeping the single-workspace mirror in step.
 *
 * `workspaceId` / `workspacePath` 仍是"主工作区"（第一个）的镜像：开工、Agent
 * 工具、报表分组、旧客户端都还在读它们。镜像与列表必须由同一处产生，否则两边
 * 迟早对不上。
 */
export function setWorkspaces(task, list) {
  const normalized = normalizeWorkspaces(list)
  task.workspaces = normalized
  task.workspaceId = normalized.length > 0 ? normalized[0].id : null
  task.workspacePath = normalized.length > 0 ? normalized[0].path : ''
  return task
}

/** New work item. Human only. */
export function createTask(doc, input, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireHuman(actor, '创建工作项')
  if (input === null || typeof input !== 'object') bad('缺少工作项内容')
  const title = text(input.title, { field: '标题' })
  const description = input.description === undefined
    ? ''
    : text(input.description, { max: DESCRIPTION_MAX, field: '描述', allowEmpty: true, trim: false })
  const task = {
    id: newTaskId(),
    title,
    description,
    // 列表与单字段镜像一律由 `setWorkspaces` 在下面写入，避免两处各写一份。
    workspaces: [],
    workspaceId: null,
    workspacePath: '',
    status: 'open',
    createdAt: createdAtFor(input, now),
    createdBy: 'human',
    updatedAt: now,
    updatedBy: 'human',
    startedAt: null,
    doneAt: null,
    // 取消时间。`updatedAt` 是"最后修改"，不是"取消"：取消之后写一条 note 就会把它
    // 推到今天。周报要按**取消**分周，所以跟 `doneAt` 对称地单独记一份。
    cancelledAt: null,
    confirmedBy: null,
    dueAt: idOr(input.dueAt, null),
    tags: tags(input.tags),
    sessions: [],
    items: Array.isArray(input.items) ? normalizeItems(input.items) : [],
    completion: null,
    review: null,
    activity: [],
  }
  setWorkspaces(task, normalizeWorkspaces(input.workspaces, input))
  // 只给了路径、没给工作区 id：列表里放不下这种绑定，但路径本身是条信息，
  // 不能因为"规范化"就把它丢了。
  if (task.workspaces.length === 0) task.workspacePath = strOr(input.workspacePath)
  pushActivity(task, { at: now, by: 'human', kind: 'created' }, activityLimit)
  doc.tasks.push(task)
  return task
}

/** Agent-proposed work item. Never creates a task. */
export function propose(doc, input, options) {
  const { actor, now = Date.now() } = options
  // 提案只能由 Agent 提：人想建就直接建，绕一圈提案没有意义。
  requireAgent(actor, '提交提案')
  if (input === null || typeof input !== 'object') bad('缺少提案内容')
  const proposal = {
    id: newProposalId(),
    title: text(input.title, { field: '提案标题' }),
    description: input.description === undefined
      ? ''
      : text(input.description, { max: DESCRIPTION_MAX, field: '提案描述', allowEmpty: true, trim: false }),
    workspaceId: idOr(input.workspaceId, null),
    workspacePath: strOr(input.workspacePath),
    reason: input.reason === undefined
      ? ''
      : text(input.reason, { max: 500, field: '理由', allowEmpty: true, trim: false }),
    sessionId: strOr(input.sessionId),
    cwd: strOr(input.cwd),
    createdAt: now,
    by: 'agent',
    state: 'pending',
    resolvedAt: null,
    taskId: null,
  }
  doc.proposals.push(proposal)
  return proposal
}

/** Human accepts a proposal; the resulting task is stamped at acceptance time. */
export function acceptProposal(doc, proposalId, overrides, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireHuman(actor, '接受提案')
  const proposal = findProposal(doc, proposalId)
  const input = {
    title: overrides?.title ?? proposal.title,
    description: overrides?.description ?? proposal.description,
    workspaceId: overrides?.workspaceId ?? proposal.workspaceId,
    workspacePath: overrides?.workspacePath ?? proposal.workspacePath,
  }
  const task = createTask(doc, input, { actor, now, activityLimit })
  proposal.state = 'accepted'
  proposal.resolvedAt = now
  proposal.taskId = task.id
  pushActivity(task, {
    at: now,
    by: 'human',
    kind: 'proposal-accepted',
    summary: [proposal.id, proposal.sessionId].filter(Boolean).join(' '),
  }, activityLimit)
  return task
}

/** Human dismisses a pending proposal. Never creates a task. */
export function dismissProposal(doc, proposalId, options) {
  const { actor, now = Date.now() } = options
  requireHuman(actor, '驳回提案')
  const proposal = findProposal(doc, proposalId)
  proposal.state = 'dismissed'
  proposal.resolvedAt = now
  return proposal
}

/**
 * Field edits. Both actors may edit content (spec §6.2): an agent can fix a
 * title or retag, but `status` is not one of the fields — that stays a human
 * operation (spec §6.4 `task_update`).
 */
export function applyPatch(doc, taskId, patch, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireActor(actor, '修改工作项')
  const task = findTask(doc, taskId)
  if (patch === null || typeof patch !== 'object') bad('缺少更新内容')
  if ('status' in patch) {
    // An agent asking for this is reaching for something it does not own; a
    // person is just using the wrong entry point (status has its own operation).
    if (actor === 'agent') needHuman('修改状态')
    bad('status 不能通过 applyPatch 修改，请使用状态操作')
  }
  if ('createdAt' in patch) bad('createdAt 不可修改')
  if ('title' in patch) task.title = text(patch.title, { field: '标题' })
  if ('description' in patch) {
    task.description = text(patch.description, { max: DESCRIPTION_MAX, field: '描述', allowEmpty: true, trim: false })
  }
  if ('workspaces' in patch) {
    setWorkspaces(task, patch.workspaces)
  } else if ('workspaceId' in patch) {
    // 老入口的语义是"绑到这**一个**"，所以它替换整张表，而不是只换主工作区。
    setWorkspaces(task, idOr(patch.workspaceId, null) === null
      ? []
      : [{ id: idOr(patch.workspaceId, null), path: strOr(patch.workspacePath) }])
  } else if ('workspacePath' in patch) {
    // 只给了 path：有主工作区就补在它身上（不动其它的），没有就记成 path-only。
    const list = workspacesOf(task)
    if (list.length > 0) {
      setWorkspaces(task, list.map((item, index) => (
        index === 0 ? { id: item.id, path: strOr(patch.workspacePath) } : item
      )))
    } else {
      task.workspacePath = strOr(patch.workspacePath)
    }
  }
  if ('dueAt' in patch) task.dueAt = idOr(patch.dueAt, null)
  if ('tags' in patch) task.tags = tags(patch.tags)
  task.updatedAt = now
  task.updatedBy = actor
  pushActivity(task, { at: now, by: actor, kind: 'updated' }, activityLimit)
  return task
}

/**
 * Replace the checklist. Ticking is allowed for both actors.
 *
 * Every tick/untick transition is written to activity, so `tick → untick → tick`
 * leaves three entries (spec §4 不变量 8). One act credits one author: the
 * sub-item's `doneBy` and the activity entry's `by` are the same value.
 *
 * The task's own status is never derived from the items: ticking every sub-item
 * is not the same act as a person finishing the work.
 */
export function setItems(doc, taskId, items, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  const task = findTask(doc, taskId)
  const before = new Map(task.items.map((item) => [item.id, item]))
  // Who gets credited for a tick: the caller's explicit `doneBy`, else this actor.
  // An item whose done/not-done state did not change keeps its old `doneBy`: a
  // person editing only the text passes the same `doneAt` back, and that must
  // not silently rewrite an agent's tick to `human`.
  const next = normalizeItems(items ?? []).map((item) => {
    const previous = before.get(item.id)
    const unchanged = previous !== undefined && (previous.doneAt !== null) === (item.doneAt !== null)
    if (unchanged) return { ...item, doneBy: previous.doneBy ?? null }
    return { ...item, doneBy: item.doneAt === null ? null : (item.doneBy ?? actor) }
  })
  const wasDone = new Map(task.items.map((item) => [item.id, item.doneAt !== null]))
  const nowDone = next.filter((item) => item.doneAt !== null)
  // A sub-item is "new" when it was not in the previous checklist at all; a new
  // one that arrives already ticked counts as a tick.
  const transitions = next
    .map((item) => ({ item, was: wasDone.get(item.id) }))
    .filter(({ item, was }) => (item.doneAt !== null) !== (was === true))
    .map(({ item }) => ({ item, direction: item.doneAt !== null ? 'ticked' : 'unticked' }))
  task.items = next
  task.updatedAt = now
  task.updatedBy = actor
  for (const { item, direction } of transitions) {
    // `by` credits the person/agent who **did** the act: the ticker on a tick,
    // the actor on an untick (nothing to credit). On an untick read on its own
    // that looks like "a human ticked it", so the summary says "unticked" —
    // `ticked` / `unticked` stay twins, one word apart, and the client's
    // timeline renders them as 勾选 / 取消 instead of echoing the raw string.
    pushActivity(task, {
      at: now,
      by: direction === 'ticked' ? item.doneBy : actor,
      kind: 'updated',
      // "勾上"/"取消"各用各的词，`ticked` 只出现在 tick 的那一条里——客户端
      // 因此可以照着 `endsWith('ticked')` 一条一条分（`unticked` 含 `ticked`
      // 子串，别用 includes）。
      summary: `item ${item.id} ${direction}`,
    }, activityLimit)
  }
  pushActivity(task, {
    at: now,
    by: actor,
    kind: 'updated',
    summary: `items ${nowDone.length}/${task.items.length}`,
  }, activityLimit)
  return task
}

/** Status changes. Human only. */
export function setStatus(doc, taskId, next, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireHuman(actor, '修改状态')
  if (!STATUSES.has(next)) bad(`未知状态 ${String(next)}`)
  const task = findTask(doc, taskId)
  if (task.status === next) return task
  let started = false
  if (next === 'doing') {
    // 第一次开工的时间；再一次开工不覆盖。
    if (task.startedAt === null) {
      task.startedAt = now
      started = true
    }
    // doneAt / confirmedBy 在 status !== 'done' 时恒为 null。
    task.doneAt = null
    task.confirmedBy = null
    task.completion = null
  } else if (next === 'done') {
    task.doneAt = now
    task.confirmedBy = 'human'
    task.review = null
    if (task.completion === null) {
      task.completion = { summary: '', artifacts: [], sessionId: '', at: now }
    }
  } else if (next === 'cancelled') {
    task.doneAt = null
    task.confirmedBy = null
    task.completion = null
    // 与 `doneAt` 对称：取消的时刻单独落一个时间戳，周报读它而不是 `updatedAt`。
    task.cancelledAt = now
  }
  // 只要**不是**落在 cancelled，"取消时间"就必须是 null（照 `doing` 分支里清
  // `doneAt` 的写法）：一条被重开的工作项不该还带着旧的取消时刻。放在这里、不放
  // 进 else，是因为 `doing` / `done` 那两支也不能漏。
  if (next !== 'cancelled') task.cancelledAt = null
  task.status = next
  task.updatedAt = now
  task.updatedBy = 'human'
  const kind = next === 'done' ? 'done' : (started ? 'started' : 'status')
  pushActivity(task, { at: now, by: 'human', kind, summary: next }, activityLimit)
  return task
}

/**
 * 人按下「开工」后记账：状态转 doing、记首次开工时间、附上客户端已经建好的会话。
 *
 * 会话**由客户端先建好**再调这里（`sessions.create` 是浏览器服务，Host 没有），
 * 所以这里只认 id、不碰任何客户端状态。顺序反过来时，建会话一失败，库里就会
 * 留下一条"假装进行中"的记录（spec §8.3）。
 *
 * - `status` 只从 `open` 推到 `doing`：已完成的事不能被"再开一次工"拖回进行中；
 * - `startedAt` **只在为 null 时**写，`doneAt` 不碰；
 * - 同一个 `sessionId` 不重复进 `sessions`，但 activity 每次都记（重试留痕）。
 */
export function startTask(doc, taskId, { sessionId }, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireHuman(actor, '开工')
  const task = findTask(doc, taskId)
  const id = text(sessionId, { max: 200, field: '会话 id' })
  if (task.status === 'open') task.status = 'doing'
  if (task.startedAt === null) task.startedAt = now
  if (!task.sessions.some((s) => s.sessionId === id)) {
    task.sessions.push({ sessionId: id, at: now, kind: 'launch' })
  }
  task.updatedAt = now
  task.updatedBy = 'human'
  pushActivity(task, { at: now, by: 'human', kind: 'started', summary: id }, activityLimit)
  return task
}

/**
 * Agent claims the work is finished. Status is untouched.
 *
 * 已结案（done / cancelled）的项拒绝声明：那样写进去的 `review` 没有出口——
 * `confirmComplete` 见 `status === 'done'` 直接 return，`rejectClaim` 也不在
 * 任何路径上被自动调用，人只会看到一条点不掉的「待确认」。拒绝发生在**任何
 * 写入之前**，所以被拒的调用不留痕迹。
 */
export function claimComplete(doc, taskId, claim, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireAgent(actor, '提交完成声明')
  const task = findTask(doc, taskId)
  if (task.status === 'done') bad(`工作项 ${taskId} 已完成（用户已确认），无需再声明`)
  if (task.status === 'cancelled') bad(`工作项 ${taskId} 已取消，无需再声明；要重新开工请让用户改状态`)
  const summary = text(claim?.summary ?? '', { max: SUMMARY_MAX, field: '完成说明', allowEmpty: false, trim: false })
  task.review = {
    pending: true,
    at: now,
    by: 'agent',
    sessionId: strOr(claim?.sessionId),
    summary,
    artifacts: Array.isArray(claim?.artifacts) ? claim.artifacts.slice(0, 20) : [],
  }
  task.updatedAt = now
  task.updatedBy = 'agent'
  pushActivity(task, { at: now, by: 'agent', kind: 'claim-requested', summary }, activityLimit)
  return task
}

/** Human confirms the claim and closes the item. Already done? Nothing moves. */
export function confirmComplete(doc, taskId, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireHuman(actor, '确认完成')
  const task = findTask(doc, taskId)
  // Double-clicking "完成" must not push `doneAt` later: the weekly report reads
  // that timestamp as the moment the work actually got confirmed.
  if (task.status === 'done') return task
  const review = task.review
  task.status = 'done'
  task.doneAt = now
  task.confirmedBy = 'human'
  task.completion = {
    summary: review?.summary ?? '',
    artifacts: review?.artifacts ?? [],
    sessionId: review?.sessionId ?? '',
    at: now,
  }
  task.review = null
  task.updatedAt = now
  task.updatedBy = 'human'
  // Which door closed it. `review` is wiped just below, so without this the trail
  // can never again say whether this was a confirmed agent claim or a plain click.
  const summary = review && review.sessionId ? `confirmed claim from ${review.sessionId}` : 'confirmed manually'
  pushActivity(task, { at: now, by: 'human', kind: 'done', summary }, activityLimit)
  return task
}

/** Human sends a claim back; the item stays where it was. */
export function rejectClaim(doc, taskId, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireHuman(actor, '退回完成声明')
  const task = findTask(doc, taskId)
  task.review = null
  task.updatedAt = now
  task.updatedBy = 'human'
  pushActivity(task, { at: now, by: 'human', kind: 'claim-dismissed' }, activityLimit)
  return task
}

/** Both actors may link a session; `sessions` only ever grows. */
/**
 * Link a session to a task.
 *
 * 同一条工作项可能横跨几个项目，而"这段对话是在哪个目录跑的"是它天然的归属线索。
 * 所以挂会话时可以把该会话的工作区一起并进来（`workspace` 可选，去重）；已经
 * 在列表里的不重复加，也不改变主工作区的顺序——主工作区由人显式决定。
 */
export function linkSession(doc, taskId, sessionId, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT, workspace = null } = options
  const task = findTask(doc, taskId)
  const id = text(sessionId, { max: 200, field: '会话 id' })
  if (workspace !== null && workspace !== undefined) {
    const added = normalizeWorkspaces([workspace])
    if (added.length > 0 && !workspacesOf(task).some((item) => item.id === added[0].id)) {
      setWorkspaces(task, [...workspacesOf(task), added[0]])
      task.updatedAt = now
      task.updatedBy = actor
      pushActivity(task, { at: now, by: actor, kind: 'linked', summary: `workspace ${added[0].id}` }, activityLimit)
    }
  }
  if (task.sessions.some((s) => s.sessionId === id)) return task
  task.sessions.push({ sessionId: id, at: now, kind: 'link' })
  task.updatedAt = now
  task.updatedBy = actor
  pushActivity(task, { at: now, by: actor, kind: 'linked', summary: id }, activityLimit)
  return task
}

/**
 * 取消挂载：把这个 `sessionId` 的那一条从 `sessions` 里摘掉。两者皆可，与
 * `linkSession` 对称。
 *
 * 纪律：
 *
 * - **只摘一条**：同名会话出现两次（不该发生，但旧数据可能有）也只移一次；
 * - **幂等**：这个会话本来就不在，什么也不写、直接返回 task（不抛、不多一条
 *   activity、`updatedAt` 不变）——双击、重试、两个页面各点一次都答得一样安静；
 * - `startedAt` 不动：开工时间是一次历史事件，取消挂载不抹掉它；
 * - **不改 `status`**：一个 `doing` 且会话清空的工作项仍是 `doing`。状态只能人
 *   显式改，这里不替人做决定；调用方要看"现在还有没有会话"就读
 *   `task.sessions.length`（返回值就是 task 本身，没有为此加新字段）。
 *
 * @returns {object} 被改写的 task（幂等时与传入时是同一个对象、内容不变）
 */
export function unlinkSession(doc, taskId, sessionId, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  const task = findTask(doc, taskId)
  const id = text(sessionId, { max: 200, field: '会话 id' })
  const index = task.sessions.findIndex((s) => s.sessionId === id)
  if (index === -1) return task
  task.sessions.splice(index, 1)
  task.updatedAt = now
  task.updatedBy = actor
  pushActivity(task, { at: now, by: actor, kind: 'unlinked', summary: id }, activityLimit)
  return task
}

/** Both actors may leave a note. */
export function noteTask(doc, taskId, body, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  const task = findTask(doc, taskId)
  const summary = text(body, { max: SUMMARY_MAX, field: '进展内容', allowEmpty: false, trim: false })
  task.updatedAt = now
  task.updatedBy = actor
  pushActivity(task, { at: now, by: actor, kind: 'noted', summary }, activityLimit)
  return task
}

/** Human only. The whole record is kept in `archived` for later reference. */
export function removeTask(doc, taskId, options) {
  const { actor, now = Date.now(), activityLimit = ACTIVITY_DEFAULT } = options
  requireHuman(actor, '删除工作项')
  const index = doc.tasks.findIndex((t) => t.id === taskId)
  if (index === -1) throw new TaskError('not-found', `工作项 ${taskId} 不存在`)
  const [task] = doc.tasks.splice(index, 1)
  pushActivity(task, { at: now, by: 'human', kind: 'archived' }, activityLimit)
  doc.archived.push({ id: task.id, title: task.title, at: now, task })
  return task
}
