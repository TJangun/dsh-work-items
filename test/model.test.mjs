import { test } from 'node:test'
import assert from 'node:assert/strict'
import { emptyDoc } from '../lib/store.js'
import * as model from '../lib/model.js'

const H = { actor: 'human', now: 1000 }
const A = { actor: 'agent', now: 2000 }
const doc = () => emptyDoc()
const make = (overrides = {}) => model.createTask(doc(), { title: '修登录', ...overrides }, H)

test('creating requires a human actor', () => {
  assert.throws(
    () => model.createTask(doc(), { title: 'x' }, A),
    (e) => e.code === 'needs-human',
  )
})

test('a new task is open, human-created, with createdAt from the call', () => {
  const task = make()
  assert.equal(task.status, 'open')
  assert.equal(task.createdBy, 'human')
  assert.equal(task.createdAt, 1000)
  assert.equal(task.doneAt, null)
  assert.equal(task.confirmedBy, null)
  assert.match(task.id, /^t_[0-9a-f]{8}$/)
  assert.equal(task.activity[0].kind, 'created')
})

test('titles are trimmed and validated', () => {
  assert.equal(make({ title: '  有空格  ' }).title, '有空格')
  assert.throws(() => model.createTask(doc(), { title: '   ' }, H), (e) => e.code === 'bad-request')
  assert.throws(() => model.createTask(doc(), { title: 'x'.repeat(201) }, H), (e) => e.code === 'bad-request')
})

test('applyPatch never rewrites createdAt and records the actor', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  // spec §6.2：applyPatch 两者皆可，记 updatedBy。
  const patched = model.applyPatch(d, task.id, { title: 'b' }, { actor: 'agent', now: 5000 })
  assert.equal(patched.title, 'b')
  assert.equal(patched.createdAt, 1000)
  assert.equal(patched.updatedBy, 'agent')
})

test('status transitions are human-only', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  assert.throws(() => model.setStatus(d, task.id, 'done', A), (e) => e.code === 'needs-human')
  const doing = model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1100 })
  assert.equal(doing.status, 'doing')
  assert.equal(doing.startedAt, 1100)
})

test('an agent completion claim leaves the status alone', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1100 })
  const claimed = model.claimComplete(d, task.id, { summary: '做完了', sessionId: 's1' }, A)
  assert.equal(claimed.status, 'doing')
  assert.equal(claimed.doneAt, null)
  assert.equal(claimed.review.pending, true)
  assert.equal(claimed.review.by, 'agent')
  assert.equal(claimed.review.sessionId, 's1')
  assert.equal(claimed.activity.at(-1).kind, 'claim-requested')
})

test('confirming a claim is human-only and fills completion', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1100 })
  model.claimComplete(d, task.id, { summary: 'done', sessionId: 's1' }, A)
  assert.throws(() => model.confirmComplete(d, task.id, A), (e) => e.code === 'needs-human')
  const confirmed = model.confirmComplete(d, task.id, { actor: 'human', now: 6000 })
  assert.equal(confirmed.status, 'done')
  assert.equal(confirmed.doneAt, 6000)
  assert.equal(confirmed.confirmedBy, 'human')
  assert.equal(confirmed.review, null)
  assert.equal(confirmed.completion.summary, 'done')
  assert.equal(confirmed.completion.sessionId, 's1')
})

test('rejecting a claim keeps the task where it was', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1100 })
  model.claimComplete(d, task.id, { summary: 'x', sessionId: 's1' }, A)
  const rejected = model.rejectClaim(d, task.id, { actor: 'human', now: 7000 })
  assert.equal(rejected.status, 'doing', '退回声明不能让工作项回到 open')
  assert.equal(rejected.review, null)
  assert.equal(rejected.activity.at(-1).kind, 'claim-dismissed')
})

test('a second claim is recorded in activity and replaces review', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.claimComplete(d, task.id, { summary: 'one', sessionId: 's1' }, A)
  const second = model.claimComplete(d, task.id, { summary: 'two', sessionId: 's2' }, { actor: 'agent', now: 3000 })
  assert.equal(second.review.sessionId, 's2')
  assert.equal(second.activity.filter((a) => a.kind === 'claim-requested').length, 2)
})

test('items carry who ticked them; agents may tick', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  const withItems = model.setItems(d, task.id, [
    { id: model.newItemId(), text: '子项 1', doneAt: null },
    { id: model.newItemId(), text: '子项 2', doneAt: null },
  ], { actor: 'human', now: 1200 })
  assert.equal(withItems.items.length, 2)
  const ticked = model.setItems(d, task.id, withItems.items.map((item, index) => (
    index === 0 ? { ...item, doneAt: 3000, doneBy: 'agent' } : item
  )), { actor: 'agent', now: 3000 })
  assert.equal(ticked.items[0].doneBy, 'agent')
  assert.equal(ticked.items[0].doneAt, 3000)
  assert.equal(ticked.status, 'open', 'ticking every item must not complete the task')
})

test('proposals are agent-only and never create a task', () => {
  const d = doc()
  assert.throws(() => model.propose(d, { title: 'x' }, H), (e) => e.code === 'needs-human')
  const proposal = model.propose(d, { title: 'x', reason: 'user asked' }, A)
  assert.equal(d.tasks.length, 0)
  assert.equal(d.proposals.length, 1)
  assert.equal(proposal.state, 'pending')
})

test('accepting a proposal creates a task stamped at acceptance time', () => {
  const d = doc()
  const proposal = model.propose(d, { title: 'x', workspaceId: 'w1' }, A)
  const task = model.acceptProposal(d, proposal.id, {}, { actor: 'human', now: 9000 })
  assert.equal(task.createdAt, 9000)
  assert.equal(task.workspaceId, 'w1')
  assert.equal(d.proposals[0].state, 'accepted')
  assert.equal(d.proposals[0].taskId, task.id)
  assert.equal(task.activity.at(-1).kind, 'proposal-accepted')
})

test('the activity trail is bounded', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  for (let i = 0; i < 80; i += 1) {
    model.noteTask(d, task.id, `n${i}`, { actor: 'agent', now: 1000 + i, activityLimit: 10 })
  }
  assert.equal(d.tasks[0].activity.length, 10)
  // brief 只断言了长度；截断方向也得钉住，否则"只留最旧 10 条"同样过检。
  assert.equal(d.tasks[0].activity.at(-1).summary, 'n79', '保留的是最近 N 条')
  assert.equal(d.tasks[0].activity[0].summary, 'n70')
})

// ---------------------------------------------------------------------------
// 闸门补测（brief 的 16 个用例之外）
//
// brief 列出的接口里，有几个"只有人能做"的动作没有被它的用例钉住：删除、退回
// 完成声明、接受/驳回提案、applyPatch 拒绝 status / createdAt。闸门是这个插件
// 唯一不可协商的东西，所以每条都单独钉一次。
// ---------------------------------------------------------------------------

const needsHuman = (e) => e.code === 'needs-human'
const badRequest = (e) => e.code === 'bad-request'

test('removing a task is human-only and keeps a tombstone', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  assert.throws(() => model.removeTask(d, task.id, A), needsHuman)
  assert.equal(d.tasks.length, 1, '被拒的删除不能真的删掉')
  const removed = model.removeTask(d, task.id, { actor: 'human', now: 4000 })
  assert.equal(d.tasks.length, 0)
  assert.equal(d.archived.length, 1)
  assert.equal(d.archived[0].id, removed.id)
  assert.equal(d.archived[0].task.id, removed.id, '整条工作项原样留档，供回溯')
  assert.equal(removed.activity.at(-1).kind, 'archived')
})

test('ticking every item still leaves the task open', () => {
  // brief 的「items」用例只勾了 2 个子项里的 1 个，而它的断言消息说的是
  // "ticking every item must not complete the task"——所以这里把全部勾满再验一次。
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  const items = [
    { id: model.newItemId(), text: '子项 1', doneAt: null },
    { id: model.newItemId(), text: '子项 2', doneAt: null },
  ]
  model.setItems(d, task.id, items, { actor: 'human', now: 1200 })
  const all = model.setItems(d, task.id, items.map((item) => ({ ...item, doneAt: 3000 })),
    { actor: 'agent', now: 3000 })
  assert.equal(all.items.filter((i) => i.doneAt !== null).length, 2)
  assert.equal(all.status, 'open')
  assert.equal(all.doneAt, null)
  assert.equal(all.confirmedBy, null)
})

test('every tick and untick writes its own activity entry', () => {
  // spec §4 不变量 8：items[].doneAt 来回切换都写 activity。
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  const item = { id: model.newItemId(), text: '子项', doneAt: null }
  const tickOf = (doneAt, options) => model.setItems(d, task.id, [{ ...item, doneAt }], options)
  const itemEntries = () => d.tasks[0].activity.filter((a) => a.summary?.startsWith(`item ${item.id}`))

  tickOf(3000, { actor: 'agent', now: 3000 })
  assert.equal(itemEntries().length, 1, '勾选写一条')
  tickOf(null, { actor: 'agent', now: 3100 })
  assert.equal(itemEntries().length, 2, '取消勾选也写一条')
  tickOf(3200, { actor: 'agent', now: 3200 })
  assert.equal(itemEntries().length, 3, '勾→取消→再勾 = 3 条，不是 2 条')
  assert.deepEqual(itemEntries().map((a) => a.summary),
    [`item ${item.id} ticked`, `item ${item.id} unticked`, `item ${item.id} ticked`])
  assert.equal(itemEntries().at(-1).at, 3200)
})

test('a tick credits one author in both the item and its activity entry', () => {
  // 省略 doneBy 时，子项的 doneBy 与 activity 的 by 必须是同一个人。
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  const itemId = model.newItemId()
  const items = [{ id: itemId, text: '子项', doneAt: null }]
  model.setItems(d, task.id, items, { actor: 'human', now: 1200 })

  const byAgent = model.setItems(d, task.id, [{ id: itemId, text: '子项', doneAt: 3000 }], A)
  assert.equal(byAgent.items[0].doneBy, 'agent', '缺省 doneBy 记本次 actor')
  const tick = d.tasks[0].activity.find((a) => a.summary === `item ${itemId} ticked`)
  assert.equal(tick.by, 'agent', 'activity 的作者与子项 doneBy 一致')

  // 取消勾选：没有勾选者，but the actor who unticked is recorded.
  const off = model.setItems(d, task.id, [{ id: itemId, text: '子项', doneAt: null }], A)
  assert.equal(off.items[0].doneBy, null)
  const untick = d.tasks[0].activity.at(-2)
  assert.equal(untick.summary, `item ${itemId} unticked`)
  assert.equal(untick.by, 'agent')

  // 调用方显式给 doneBy 时以它为准，activity 也跟着它。
  const explicit = model.setItems(d, task.id, [{ id: itemId, text: '子项', doneAt: 4000, doneBy: 'human' }],
    { actor: 'agent', now: 4000 })
  assert.equal(explicit.items[0].doneBy, 'human')
  assert.equal(d.tasks[0].activity.at(-2).by, 'human')
})

test('confirmComplete records where the completion came from, because review is wiped', () => {
  // 确认之后 `review` 被清空：不写进 activity，就再也查不到这次完成是「Agent 声称
  // 后被人确认」还是「人直接点的」。
  const d = doc()
  const claimed = model.createTask(d, { title: 'agent 做完的' }, H)
  model.claimComplete(d, claimed.id, { summary: '做完了', sessionId: 's_claim_42' }, A)
  const confirmed = model.confirmComplete(d, claimed.id, { actor: 'human', now: 6000 })
  assert.equal(confirmed.review, null)
  assert.equal(confirmed.activity.at(-1).kind, 'done')
  assert.match(confirmed.activity.at(-1).summary, /s_claim_42/)

  // 没有声明、人直接点完成：同一位置必须是 `confirmed manually`。
  const direct = model.createTask(d, { title: '人直接点的' }, H)
  const byHand = model.confirmComplete(d, direct.id, { actor: 'human', now: 7000 })
  assert.equal(byHand.activity.at(-1).kind, 'done')
  assert.equal(byHand.activity.at(-1).summary, 'confirmed manually')
})

test('setItems keeps doneBy when an item only has its text changed', () => {
  // agent 勾选 → 人只改文字、把同一个 doneAt 原样传回：doneBy 不能被静默改成 human。
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  const itemId = model.newItemId()
  model.setItems(d, task.id, [{ id: itemId, text: '子项', doneAt: null }], { actor: 'human', now: 1200 })
  const ticked = model.setItems(d, task.id, [{ id: itemId, text: '子项', doneAt: 3000 }], A)
  assert.equal(ticked.items[0].doneBy, 'agent')

  const edited = model.setItems(d, task.id,
    ticked.items.map((item) => ({ ...item, text: '子项（改了文字）' })),
    { actor: 'human', now: 4000 })
  assert.equal(edited.items[0].text, '子项（改了文字）')
  assert.equal(edited.items[0].doneAt, 3000)
  assert.equal(edited.items[0].doneBy, 'agent', '完成状态没变，勾选者不能被改写')

  // 状态真的变了才用本次 actor。
  const unticked = model.setItems(d, task.id, edited.items.map((item) => ({ ...item, doneAt: null })),
    { actor: 'human', now: 5000 })
  assert.equal(unticked.items[0].doneBy, null)
  const reticked = model.setItems(d, task.id, unticked.items.map((item) => ({ ...item, doneAt: 6000 })),
    { actor: 'human', now: 6000 })
  assert.equal(reticked.items[0].doneBy, 'human', '真的重新勾选，记本次 actor')
})

test('confirming twice does not move doneAt', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.claimComplete(d, task.id, { summary: 'x', sessionId: 's1' }, A)
  const first = model.confirmComplete(d, task.id, { actor: 'human', now: 6000 })
  const activityAfterFirst = first.activity.length
  const second = model.confirmComplete(d, task.id, { actor: 'human', now: 9000 })
  assert.equal(second.doneAt, 6000, '连点两次不能把完成时间改晚')
  assert.equal(second.updatedAt, 6000, '幂等：不写时间戳')
  assert.equal(second.activity.length, activityAfterFirst, '幂等：不写 activity')
  assert.equal(second.completion.at, 6000)
})

test('a completion claim is agent-only', () => {  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  assert.throws(() => model.claimComplete(d, task.id, { summary: 'x' }, H), needsHuman)
  assert.equal(task.review, null)
})

test('rejecting a claim is human-only', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.claimComplete(d, task.id, { summary: 'x', sessionId: 's1' }, A)
  assert.throws(() => model.rejectClaim(d, task.id, A), needsHuman)
  assert.equal(task.review.pending, true, '被拒的退回不能清掉声明')
})

test('accepting and dismissing proposals are human-only', () => {
  const d = doc()
  const proposal = model.propose(d, { title: 'x' }, A)
  // 自审口径：agent 不能把提案变成工作项，也不能自己撤销掉待处理的提案。
  assert.throws(() => model.acceptProposal(d, proposal.id, {}, A), needsHuman)
  assert.throws(() => model.dismissProposal(d, proposal.id, A), needsHuman)
  assert.equal(d.tasks.length, 0)
  assert.equal(proposal.state, 'pending')
  // 上面那条 agent 的拒绝，createTask 自己的闸门也会拦（acceptProposal 内部调它），
  // 所以要单独验"提案这一侧"的闸门：换一个非 human 的 actor，它不在 createTask
  // 的识别范围里，只有 acceptProposal 自己的检查能拒绝它。
  assert.throws(() => model.acceptProposal(d, proposal.id, {}, { actor: 'system', now: 2600 }), needsHuman)
  assert.equal(proposal.state, 'pending', '被拒的接受不能把提案标成 accepted')
  assert.equal(d.tasks.length, 0)
  // 直接断言"没建成工作项"：只断言抛错的话，先 createTask 再抛 needs-human 也能过检。
  const accepted = model.acceptProposal(d, proposal.id, {}, { actor: 'human', now: 8500 })
  assert.equal(d.tasks.length, 1, '人的接受必须真的建成一条工作项')
  assert.equal(d.tasks[0].id, accepted.id)
})

test('dismissing a proposal never creates a task', () => {
  const d = doc()
  const proposal = model.propose(d, { title: 'x' }, A)
  const dismissed = model.dismissProposal(d, proposal.id, { actor: 'human', now: 8000 })
  assert.equal(d.tasks.length, 0)
  assert.equal(dismissed.state, 'dismissed')
  assert.equal(dismissed.resolvedAt, 8000)
  assert.equal(dismissed.taskId, null)
})

test('a resolved proposal cannot be resolved twice', () => {
  const d = doc()
  const proposal = model.propose(d, { title: 'x' }, A)
  model.dismissProposal(d, proposal.id, { actor: 'human', now: 8000 })
  assert.throws(() => model.acceptProposal(d, proposal.id, {}, { actor: 'human', now: 9000 }), badRequest)
  assert.equal(d.tasks.length, 0, '驳回过的提案不能借接受来复活')
})

test('editing fields is open to both actors, but status is not editable this way', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  // spec §6.2：applyPatch 两者皆可；spec §6.4：agent 不能经 applyPatch 改 status。
  assert.throws(() => model.applyPatch(d, task.id, { status: 'done' }, A), needsHuman)
  assert.equal(task.status, 'open', '越权的 status 补丁不能顺手改掉状态')
  const byAgent = model.applyPatch(d, task.id, { title: 'agent 改的', tags: ['x'] }, A)
  assert.equal(byAgent.title, 'agent 改的')
  assert.equal(byAgent.updatedBy, 'agent')
  const byHuman = model.applyPatch(d, task.id, { title: 'human 改的' }, { actor: 'human', now: 3000 })
  assert.equal(byHuman.title, 'human 改的')
  assert.equal(byHuman.updatedBy, 'human')
  // actor 是闭集，拼错是调用方的 bug，不是权限问题。
  assert.throws(() => model.applyPatch(d, task.id, { title: 'z' }, { actor: 'system', now: 3500 }), badRequest)
  assert.equal(task.title, 'human 改的')
})

test('applyPatch refuses status and createdAt, and leaves createdAt alone on every path', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  // status 的错误码按 actor 分流：agent 是越权（needs-human），人是走错了入口（bad-request）。
  assert.throws(() => model.applyPatch(d, task.id, { status: 'done' }, A), needsHuman)
  assert.throws(() => model.applyPatch(d, task.id, { status: 'done' }, { actor: 'human', now: 3000 }), badRequest)
  assert.throws(() => model.applyPatch(d, task.id, { createdAt: 5 }, { actor: 'human', now: 3000 }), badRequest)
  assert.equal(task.status, 'open', '被拒的状态补丁不能顺手改掉状态')
  assert.equal(task.createdAt, 1000)
  model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1100 })
  model.setStatus(d, task.id, 'done', { actor: 'human', now: 1200 })
  model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1300 })
  model.setItems(d, task.id, [{ id: model.newItemId(), text: 'i', doneAt: 1400 }], { actor: 'agent', now: 1400 })
  model.claimComplete(d, task.id, { summary: 'x' }, { actor: 'agent', now: 1500 })
  model.rejectClaim(d, task.id, { actor: 'human', now: 1600 })
  model.noteTask(d, task.id, 'n', { actor: 'agent', now: 1700 })
  model.linkSession(d, task.id, 's9', { actor: 'human', now: 1800 })
  assert.equal(task.createdAt, 1000, 'createdAt 在任何路径下都写一次永不改')
})

test('startedAt is the first launch time and is never overwritten', () => {
  // spec §4 不变量 7：startedAt 只取第一次 launch 的时间。
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  assert.equal(model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1100 }).startedAt, 1100)
  model.setStatus(d, task.id, 'open', { actor: 'human', now: 1200 })
  assert.equal(model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1300 }).startedAt, 1100)
})

test('doneAt and confirmedBy are null whenever the status is not done', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.claimComplete(d, task.id, { summary: 'x' }, A)
  model.confirmComplete(d, task.id, { actor: 'human', now: 6000 })
  assert.equal(task.doneAt, 6000)
  const reopened = model.setStatus(d, task.id, 'doing', { actor: 'human', now: 6500 })
  assert.equal(reopened.doneAt, null, '重开必须清掉完成时间')
  assert.equal(reopened.confirmedBy, null)
})

// ------------------------------------ v2 评审必修 1：取消时间可回溯
//
// `kind: 'status'` 的 activity 事后分不清"取消"与任何别的状态改动，`updatedAt`
// 又会被无关写入（一条 note 就够）推后。所以取消要跟 `doneAt` 对称地落一个
// `cancelledAt`：转进 cancelled 写 now，转出去清 null。

test('setStatus to cancelled stamps cancelledAt, and leaving cancelled clears it', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  assert.equal(task.cancelledAt, null, '新建时没有取消时间')
  model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1100 })
  const cancelled = model.setStatus(d, task.id, 'cancelled', { actor: 'human', now: 1200 })
  assert.equal(cancelled.cancelledAt, 1200, '取消时要落 cancelledAt')
  assert.equal(cancelled.doneAt, null)

  // 重启之后 `updatedAt` 会被无关写入推后，`cancelledAt` 不动——这正是它能回溯的原因。
  model.noteTask(d, task.id, '记一笔', { actor: 'agent', now: 9000 })
  assert.equal(task.cancelledAt, 1200, 'note 不能改取消时间')
  assert.equal(task.updatedAt, 9000)

  // 从 cancelled 转出（无论转去哪）都要清成 null，否则周报会把旧取消时间一直算进去。
  for (const next of ['open', 'doing', 'done']) {
    const other = doc()
    const t = model.createTask(other, { title: 'b' }, H)
    model.setStatus(other, t.id, 'cancelled', { actor: 'human', now: 2000 })
    const moved = model.setStatus(other, t.id, next, { actor: 'human', now: 3000 })
    assert.equal(moved.cancelledAt, null, `cancelled → ${next} 必须清掉 cancelledAt`)
    assert.equal(moved.status, next)
  }
  // cancelled → cancelled 是空操作：时间不往后挪。
  const same = model.setStatus(d, task.id, 'cancelled', { actor: 'human', now: 9500 })
  assert.equal(same.cancelledAt, 1200)
})

// ------------------------------------------------------------ v1: 开工记账

test('startTask records a launch without losing the first startedAt', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a', workspaceId: 'w1' }, H)
  const started = model.startTask(d, task.id, { sessionId: 's1' }, { actor: 'human', now: 2000 })
  assert.equal(started.status, 'doing')
  assert.equal(started.startedAt, 2000)
  assert.deepEqual(started.sessions, [{ sessionId: 's1', at: 2000, kind: 'launch' }])
  assert.equal(started.activity.at(-1).kind, 'started')

  const again = model.startTask(d, task.id, { sessionId: 's2' }, { actor: 'human', now: 5000 })
  assert.equal(again.startedAt, 2000, '再次开工不覆盖第一次开工时间')
  assert.equal(again.sessions.length, 2)
})

test('startTask is human-only', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  assert.throws(() => model.startTask(d, task.id, { sessionId: 's1' }, A), (e) => e.code === 'needs-human')
})

test('startTask never pushes the same session twice and never revives a finished task', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a', workspaceId: 'w1' }, H)
  model.startTask(d, task.id, { sessionId: 's1' }, { actor: 'human', now: 2000 })
  // 同一个会话重复开工（双击）只多一条 activity，不多一条会话。
  const twice = model.startTask(d, task.id, { sessionId: 's1' }, { actor: 'human', now: 3000 })
  assert.equal(twice.sessions.length, 1)
  assert.equal(twice.activity.at(-1).summary, 's1')
  // done 不是 open：开工只把 open 推成 doing，别把已完成的事拖回进行中。
  model.setStatus(d, task.id, 'done', { actor: 'human', now: 4000 })
  const afterDone = model.startTask(d, task.id, { sessionId: 's2' }, { actor: 'human', now: 5000 })
  assert.equal(afterDone.status, 'done')
  assert.equal(afterDone.startedAt, 2000, 'startedAt 只在为 null 时写')
  assert.equal(afterDone.doneAt, 4000, '开工不碰完成时间')
})

test('startTask refuses an empty session id', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a', workspaceId: 'w1' }, H)
  for (const bad of ['', '   ', null, undefined, 42]) {
    assert.throws(
      () => model.startTask(d, task.id, { sessionId: bad }, { actor: 'human', now: 2000 }),
      (e) => e.code === 'bad-request',
      `sessionId=${String(bad)} 必须被拒`,
    )
  }
  // 被拒的调用不留痕：状态仍是 open、没有会话。
  assert.equal(task.status, 'open')
  assert.equal(task.sessions.length, 0)
})

test('startTask on a missing task is not-found', () => {
  const d = doc()
  assert.throws(
    () => model.startTask(d, 't_deadbeef', { sessionId: 's1' }, { actor: 'human', now: 2000 }),
    (e) => e.code === 'not-found',
  )
})

test('an untick says so in its summary, so the timeline cannot read it as a tick', () => {
  // untick 的 `by` 是操作者（不是勾选者），时间线若只读 kind + by 会看成"人勾的"。
  // summary 必须自己说清方向，且与 ticked 的写法对称。
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  const itemId = model.newItemId()
  model.setItems(d, task.id, [{ id: itemId, text: '子项', doneAt: 3000 }], { actor: 'agent', now: 2000 })
  model.setItems(d, task.id, [{ id: itemId, text: '子项', doneAt: null }], { actor: 'human', now: 2500 })
  const untick = d.tasks[0].activity.find((a) => a.summary === `item ${itemId} unticked`)
  assert.ok(untick, `取消勾选要有自己的 summary：${JSON.stringify(d.tasks[0].activity)}`)
  assert.equal(untick.kind, 'updated')
  // `unticked` 里含 `ticked` 子串：客户端必须按「结尾是哪个词」分流，不能 includes。
  assert.equal(untick.summary.includes('ticked'), true, '前置：unticked 含 ticked 子串')
  assert.equal(untick.summary.endsWith('unticked'), true, '取消要用 unticked 结尾，与 ticked 对称')
  assert.match(untick.summary, new RegExp(`^item ${itemId} unticked$`), '形状：item <id> unticked')
  // 语义不变：作者仍是操作者。
  assert.equal(untick.by, 'human')
})

// ---------------------------------------------------------------------------
// 导入旧数据：保留原始创建时间
//
// 迁移历史条目时，若按"现在"落库，周报会把这批条目全算成本周新建。所以
// `createTask` 接受一个显式的 `createdAt`，但有两条纪律：只在它是"有限的、
// 不晚于现在"的整数时采用，其余一律回落到 `now` 且**不抛错**（导入不该因为
// 一个时间戳炸掉整条）。activity 记的是"导入时刻"，与 createdAt 是两件事。
// ---------------------------------------------------------------------------

test('an imported task keeps its original createdAt', () => {
  const task = model.createTask(doc(), { title: 'x', createdAt: 1_700_000_000_000 },
    { actor: 'human', now: 1_790_000_000_000 })
  assert.equal(task.createdAt, 1_700_000_000_000)
  // 记录时间与创建时间是两件事：activity 记的是导入这一刻。
  assert.equal(task.activity[0].at, 1_790_000_000_000)
  assert.equal(task.activity[0].kind, 'created')
  // 其余时间戳仍按导入时刻。
  assert.equal(task.updatedAt, 1_790_000_000_000)
})

test('a bad or future createdAt falls back to now without throwing', () => {
  const now = 1_790_000_000_000
  const cases = [
    ['abc', 'string'],
    [Number.NaN, 'NaN'],
    [Number.POSITIVE_INFINITY, 'Infinity'],
    [now + 1, 'future'],
    ['1700000000000', 'numeric string'],
    [1_700_000_000_000.5, 'non-integer'],
    [null, 'null'],
    [undefined, 'undefined'],
  ]
  for (const [value, label] of cases) {
    // 每条都必须落库成功——导入时不该因为一个时间戳炸掉整条。
    const task = model.createTask(doc(), { title: 'x', createdAt: value }, { actor: 'human', now })
    assert.equal(task.createdAt, now, `${label} 应回落到 now`)
    assert.equal(task.activity[0].at, now)
  }
  // 边界：恰好等于 now 是允许的。
  const edge = model.createTask(doc(), { title: 'x', createdAt: now }, { actor: 'human', now })
  assert.equal(edge.createdAt, now)
})

// ------------------------------- v2 评审：已结案的工作项不能再被声明完成

test('a claim on an already-done item is refused, and no review is left behind', () => {
  // 人在面板里点完确认之后再来的声明，会写出一条**永远消不掉**的待确认：
  // `confirmComplete` 见 status === 'done' 直接 return，那个 review 再也没人清。
  for (const close of ['done', 'cancelled']) {
    const d = doc()
    const task = model.createTask(d, { title: 'a' }, H)
    model.setStatus(d, task.id, 'doing', { actor: 'human', now: 1100 })
    model.setStatus(d, task.id, close, { actor: 'human', now: 1200 })
    const before = JSON.stringify(task)
    assert.throws(
      () => model.claimComplete(d, task.id, { summary: '再做一遍' }, A),
      (e) => e.code === 'bad-request',
      `${close} 之后仍可以声明完成`,
    )
    assert.equal(JSON.stringify(task), before, '被拒的声明不能留下任何痕迹')
    assert.equal(task.review, null)
  }
})

test('a claim is still allowed while the item is open or doing', () => {
  const d = doc()
  const open = model.createTask(d, { title: 'a' }, H)
  assert.equal(model.claimComplete(d, open.id, { summary: 'x' }, A).review.pending, true)
  const doing = model.createTask(d, { title: 'b' }, H)
  model.setStatus(d, doing.id, 'doing', { actor: 'human', now: 1100 })
  assert.equal(model.claimComplete(d, doing.id, { summary: 'x' }, { actor: 'agent', now: 1300 }).review.pending, true)
})

// ------------------------------------------------------- v2: 取消挂载会话
//
// 挂上有了，取消也得有：这是"工作项能挂会话、挂上之后没法取消"的那个缺口。
// 四条纪律：只摘一条、幂等、startedAt 不动、**不**自动改状态。

test('unlinkSession removes exactly one session and records `unlinked`', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.linkSession(d, task.id, 's1', { actor: 'human', now: 2000 })
  model.linkSession(d, task.id, 's2', { actor: 'human', now: 2100 })
  const unlinked = model.unlinkSession(d, task.id, 's1', { actor: 'human', now: 3000 })
  assert.deepEqual(unlinked.sessions.map((s) => s.sessionId), ['s2'], '只摘被点名的那一条')
  assert.equal(unlinked.updatedAt, 3000)
  assert.equal(unlinked.updatedBy, 'human')
  const last = unlinked.activity.at(-1)
  assert.equal(last.kind, 'unlinked')
  assert.equal(last.summary, 's1', 'summary 是 sessionId，与 linkSession 对称')
  assert.equal(last.by, 'human')
  assert.equal(last.at, 3000)
})

test('unlinking the same session twice is idempotent: no throw, no second activity, updatedAt frozen', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.linkSession(d, task.id, 's1', { actor: 'human', now: 2000 })
  model.unlinkSession(d, task.id, 's1', { actor: 'human', now: 3000 })
  const snapshot = JSON.stringify(task)
  // 第二次（双击、重试、两个页面各点一次）必须答得一样安静。
  const again = model.unlinkSession(d, task.id, 's1', { actor: 'human', now: 9000 })
  assert.equal(JSON.stringify(again), snapshot, '重复取消不能多写一条 activity、也不能动 updatedAt')
  assert.equal(again.activity.filter((a) => a.kind === 'unlinked').length, 1)
  assert.equal(again.updatedAt, 3000, 'updatedAt 保持第一次取消的时间')
})

test('unlinking a session the task never had is idempotent', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.linkSession(d, task.id, 's1', { actor: 'human', now: 2000 })
  const snapshot = JSON.stringify(task)
  const result = model.unlinkSession(d, task.id, 's_never', { actor: 'human', now: 3000 })
  assert.equal(JSON.stringify(result), snapshot, '取消一个不存在的会话什么也不改')
  assert.equal(result.sessions.length, 1)
})

test('unlinking never clears startedAt, and never changes the status', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a', workspaceId: 'w1' }, H)
  // 开工：状态 doing、记首次开工时间、附上会话。
  model.startTask(d, task.id, { sessionId: 's1' }, { actor: 'human', now: 2000 })
  assert.equal(task.startedAt, 2000)
  const unlinked = model.unlinkSession(d, task.id, 's1', { actor: 'human', now: 3000 })
  assert.equal(unlinked.startedAt, 2000, '开工时间是一次历史事件，取消挂载不抹掉它')
  assert.equal(unlinked.sessions.length, 0)
  // 一个 doing 且没有会话的工作项仍是 doing：状态只能人显式改。
  assert.equal(unlinked.status, 'doing', '取消挂载不自动改状态')
})

test('unlink removes only the named session when several are attached', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a', workspaceId: 'w1' }, H)
  model.startTask(d, task.id, { sessionId: 'launch-1' }, { actor: 'human', now: 2000 })
  model.linkSession(d, task.id, 'link-1', { actor: 'agent', now: 2100 })
  model.linkSession(d, task.id, 'link-2', { actor: 'human', now: 2200 })
  const unlinked = model.unlinkSession(d, task.id, 'link-1', { actor: 'agent', now: 3000 })
  assert.deepEqual(unlinked.sessions.map((s) => s.sessionId), ['launch-1', 'link-2'], '其余会话原样保留、顺序不变')
  assert.equal(unlinked.updatedBy, 'agent')
  // 幂等性按"这个 sessionId 还在不在"算：另一条同名（不同 id）不受影响。
  assert.equal(unlinked.activity.filter((a) => a.kind === 'unlinked').length, 1)
})

test('unlinkSession rejects an empty id and a missing task, and an agent may do it', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.linkSession(d, task.id, 's1', { actor: 'human', now: 2000 })
  for (const bad of ['', '   ', null, undefined, 42]) {
    assert.throws(
      () => model.unlinkSession(d, task.id, bad, { actor: 'human', now: 3000 }),
      (e) => e.code === 'bad-request',
      `sessionId=${String(bad)} 必须被拒`,
    )
  }
  assert.equal(task.sessions.length, 1, '被拒的调用不留痕')
  assert.throws(
    () => model.unlinkSession(d, 't_deadbeef', 's1', { actor: 'human', now: 3000 }),
    (e) => e.code === 'not-found',
  )
  // 与 `linkSession` 对称：两者皆可，`updatedBy` 记下是谁摘的。
  const byAgent = model.unlinkSession(d, task.id, 's1', { actor: 'agent', now: 4000 })
  assert.equal(byAgent.updatedBy, 'agent')
  assert.equal(byAgent.sessions.length, 0)
})

test('a session can be linked again after it was unlinked', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'a' }, H)
  model.linkSession(d, task.id, 's1', { actor: 'human', now: 2000 })
  model.unlinkSession(d, task.id, 's1', { actor: 'human', now: 3000 })
  const relinked = model.linkSession(d, task.id, 's1', { actor: 'human', now: 4000 })
  assert.deepEqual(relinked.sessions.map((s) => s.sessionId), ['s1'], '取消之后还能再挂')
  assert.deepEqual(
    relinked.activity.filter((a) => a.kind === 'linked' || a.kind === 'unlinked').map((a) => a.kind),
    ['linked', 'unlinked', 'linked'],
    '时间线上三次动作都留着',
  )
})

// ------------------------------------------------ 多工作区：一条工作项涉及多个项目

test('a task can involve several workspaces, and the first one is the primary', () => {
  const d = doc()
  const task = model.createTask(d, {
    title: '跨项目上线',
    workspaces: [
      { id: 'w_1', path: '/repo/a' },
      { id: 'w_2', path: '/repo/b' },
    ],
  }, H)
  assert.deepEqual(task.workspaces, [{ id: 'w_1', path: '/repo/a' }, { id: 'w_2', path: '/repo/b' }])
  // 单字段是"主工作区"的镜像：开工/工具/报表都还在读它。
  assert.equal(task.workspaceId, 'w_1')
  assert.equal(task.workspacePath, '/repo/a')
})

test('duplicate and empty workspaces collapse to one ordered list', () => {
  const d = doc()
  const task = model.createTask(d, {
    title: 'x',
    workspaces: [{ id: 'w_2', path: '/b' }, { id: 'w_1', path: '/a' }, { id: 'w_2', path: '/b' }, { id: '', path: '/z' }, 'w_3'],
  }, H)
  assert.deepEqual(task.workspaces.map((w) => w.id), ['w_2', 'w_1', 'w_3'])
  assert.equal(task.workspaceId, 'w_2', '第一个就是主工作区，顺序不许被重排')
})

test('an old record without workspaces still answers its single binding', () => {
  const legacy = { id: 't_00000001', title: 'x', workspaceId: 'w_9', workspacePath: '/old' }
  assert.deepEqual(model.workspacesOf(legacy), [{ id: 'w_9', path: '/old' }])
  assert.deepEqual(model.workspacesOf({ id: 't_2', title: 'y' }), [])
})

test('applyPatch replaces the whole list, and the single-field entrance keeps its old meaning', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'x', workspaces: [{ id: 'w_1' }, { id: 'w_2' }] }, H)
  const patched = model.applyPatch(d, task.id, { workspaces: [{ id: 'w_3', path: '/c' }] }, H)
  assert.deepEqual(patched.workspaces.map((w) => w.id), ['w_3'])
  assert.equal(patched.workspaceId, 'w_3')

  // 老入口 `workspaceId` 的语义是"绑到这一个"，所以它替换整张表。
  const single = model.applyPatch(d, task.id, { workspaceId: 'w_7', workspacePath: '/g' }, H)
  assert.deepEqual(single.workspaces.map((w) => w.id), ['w_7'])

  // 清空：`workspaces: []` 或 `workspaceId: null` 都回到未安排。
  const cleared = model.applyPatch(d, task.id, { workspaces: [] }, H)
  assert.deepEqual(cleared.workspaces, [])
  assert.equal(cleared.workspaceId, null)
  assert.equal(cleared.workspacePath, '')
})

test('linking a session merges that session workspace without stealing the primary', () => {
  const d = doc()
  const task = model.createTask(d, { title: 'x', workspaces: [{ id: 'w_1', path: '/a' }] }, H)
  const linked = model.linkSession(d, task.id, 's1', {
    actor: 'human', now: 2000, workspace: { id: 'w_2', path: '/b' },
  })
  assert.deepEqual(linked.workspaces.map((w) => w.id), ['w_1', 'w_2'], '主工作区不动，新的追加在后面')
  assert.equal(linked.workspaceId, 'w_1')

  // 已有就不重复加。
  const again = model.linkSession(d, task.id, 's2', { actor: 'human', now: 3000, workspace: { id: 'w_2', path: '/b' } })
  assert.deepEqual(again.workspaces.map((w) => w.id), ['w_1', 'w_2'])
})
