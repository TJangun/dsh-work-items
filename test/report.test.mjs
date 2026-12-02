import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createService } from '../lib/service.js'
import { buildReport } from '../lib/report.js'

/**
 * 所有时间都是写死的 UTC 毫秒，绝不用 `Date.now()`：报告按 UTC 日切，
 * 测试机在哪个时区都必须出同一组数字。
 */
const at = (iso) => Date.parse(iso)

const RANGE = { from: '2026-11-16', to: '2026-11-22' }

/** 一条工作项的最小形状；`buildReport` 只读它自己用到的字段。 */
const task = (over) => ({
  id: 't_x',
  title: 'x',
  description: '',
  workspaceId: null,
  workspacePath: '',
  status: 'open',
  createdAt: at('2026-11-16T00:00:00.000Z'),
  startedAt: null,
  doneAt: null,
  updatedAt: at('2026-11-16T00:00:00.000Z'),
  dueAt: null,
  tags: [],
  sessions: [],
  items: [],
  completion: null,
  review: null,
  activity: [],
  ...over,
})

/**
 * 4 条 fixture（区间 = 2026-11-16 .. 2026-11-22 UTC）：
 *
 *  A t_open   区间内创建、从未开工                → created 1
 *  B t_done   区间内创建、区间内开工并完成        → created 1 / started 1 / done 1
 *  C t_carried 区间外创建、区间内完成（跨周结转）  → done 1（created 不计）
 *  D t_cancel 区间内创建、同一区间内被取消        → created 1 / cancelled 1（**不计** done）
 *
 * 期望：created 3 / started 1 / done 2 / cancelled 1；
 *       open 是当前存量（A、C 之后又被改回 open 的 0 条……见下）见各断言。
 */
const FIXTURE = [
  task({
    id: 't_open',
    title: '区间内创建，未完成',
    workspaceId: 'w1',
    workspacePath: '/w/one',
    createdAt: at('2026-11-17T08:00:00.000Z'),
    updatedAt: at('2026-11-17T08:00:00.000Z'),
    status: 'open',
  }),
  task({
    id: 't_done',
    title: '区间内创建并完成',
    workspaceId: 'w1',
    workspacePath: '/w/one',
    status: 'done',
    createdAt: at('2026-11-18T02:00:00.000Z'),
    startedAt: at('2026-11-18T03:00:00.000Z'),
    doneAt: at('2026-11-19T04:00:00.000Z'),
    updatedAt: at('2026-11-19T04:00:00.000Z'),
    sessions: [
      { sessionId: 's_launch', at: at('2026-11-18T03:00:00.000Z'), kind: 'launch' },
      { sessionId: 's_link', at: at('2026-11-19T03:30:00.000Z'), kind: 'link' },
    ],
    completion: {
      summary: '接好了登录态',
      artifacts: ['lib/auth.js'],
      sessionId: 's_launch',
      at: at('2026-11-19T04:00:00.000Z'),
    },
    activity: [{ at: at('2026-11-19T04:00:00.000Z'), by: 'human', kind: 'done' }],
  }),
  task({
    id: 't_carried',
    title: '区间外创建，区间内完成',
    workspaceId: 'w2',
    workspacePath: '/w/two',
    status: 'done',
    createdAt: at('2026-11-02T09:00:00.000Z'),
    startedAt: at('2026-11-05T09:00:00.000Z'),
    doneAt: at('2026-11-20T10:00:00.000Z'),
    updatedAt: at('2026-11-20T10:00:00.000Z'),
    completion: { summary: '', artifacts: [], sessionId: '', at: at('2026-11-20T10:00:00.000Z') },
  }),
  task({
    id: 't_cancel',
    title: '区间内创建后被取消',
    workspaceId: 'w2',
    workspacePath: '/w/two',
    status: 'cancelled',
    createdAt: at('2026-11-21T05:00:00.000Z'),
    startedAt: at('2026-11-21T05:30:00.000Z'),
    doneAt: null,
    updatedAt: at('2026-11-21T06:00:00.000Z'),
  }),
]

const NOW = at('2026-11-22T23:30:00.000Z')

const report = (tasks, range = RANGE, now = NOW) => buildReport(tasks, { ...range, now })

test('totals: created/started/done count events inside the range, cancelled is separate', () => {
  const { totals } = report(FIXTURE)
  assert.deepEqual(totals, {
    created: 3, // A + B + D（C 在 11-02 创建）
    started: 2, // B (11-18) + D (11-21)；C 的 11-05 在区间外
    done: 2, // B + C；D 已取消，不算完成
    cancelled: 1, // D
    open: 1, // 当前存量：A
    doing: 0,
    alive: 1, // v4：到 11-22 末尾仍未结束且当时已存在的只有 A
  })
})

test('range echoes back as given', () => {
  assert.deepEqual(report(FIXTURE).range, { from: '2026-11-16', to: '2026-11-22' })
})

test('byDay lists only days with events, ascending, with exact counts', () => {
  assert.deepEqual(report(FIXTURE).byDay, [
    // `alive` 是**那天收盘时的存量**（不是当天事件数）：
    // 11-17 A 建 → A；11-18 B 建 → A+B；11-19 B 完成（当天收盘前仍在）→ A+B+C；
    // 11-20 C 完成 → A+C；11-21 D 建好就取消（取消算结束，一天都不算）→ A+C。
    { date: '2026-11-17', created: 1, started: 0, done: 0, alive: 2 },
    { date: '2026-11-18', created: 1, started: 1, done: 0, alive: 3 },
    { date: '2026-11-19', created: 0, started: 0, done: 1, alive: 3 },
    { date: '2026-11-20', created: 0, started: 0, done: 1, alive: 2 },
    { date: '2026-11-21', created: 1, started: 1, done: 0, alive: 1 },
  ])
})

test('byWorkspace groups created/done per workspace with concrete numbers', () => {
  assert.deepEqual(report(FIXTURE).byWorkspace, [
    { workspaceId: 'w1', workspacePath: '/w/one', created: 2, done: 1 },
    { workspaceId: 'w2', workspacePath: '/w/two', created: 1, done: 1 },
  ])
})

test('byWorkspace skips tasks with neither created nor done in range', () => {
  const outsideCreate = task({
    id: 't_old',
    workspaceId: 'w3',
    workspacePath: '/w/three',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    updatedAt: at('2026-10-01T00:00:00.000Z'),
  })
  assert.deepEqual(report([outsideCreate]).byWorkspace, [])
})

test('tasks: one row per task with events in range, newest first, activity trimmed', () => {
  const { tasks } = report(FIXTURE)
  // D(11-21) > C(11-20) > B(11-19) > A(11-17)
  assert.deepEqual(tasks.map((t) => t.id), ['t_cancel', 't_carried', 't_done', 't_open'])
  const done = tasks.find((t) => t.id === 't_done')
  assert.deepEqual(done, {
    id: 't_done',
    title: '区间内创建并完成',
    status: 'done',
    createdAt: at('2026-11-18T02:00:00.000Z'),
    startedAt: at('2026-11-18T03:00:00.000Z'),
    doneAt: at('2026-11-19T04:00:00.000Z'),
    workspacePath: '/w/one',
    sessions: [
      { sessionId: 's_launch', at: at('2026-11-18T03:00:00.000Z'), kind: 'launch' },
      { sessionId: 's_link', at: at('2026-11-19T03:30:00.000Z'), kind: 'link' },
    ],
    // 只带 summary / artifacts：`at` / `sessionId` / activity 不进报告
    completion: { summary: '接好了登录态', artifacts: ['lib/auth.js'] },
    // v4 按项标记：11-19 就完了，到区间末尾不再存活
    aliveAtEnd: false,
    noEvents: false,
  })
  // 无 completion 的条目是 null，不是空对象
  assert.equal(tasks.find((t) => t.id === 't_open').completion, null)
})

test('open/doing are current stock, unaffected by the range', () => {
  const doing = task({ id: 't_doing', status: 'doing', createdAt: at('2026-10-01T00:00:00.000Z'), startedAt: at('2026-10-02T00:00:00.000Z'), updatedAt: at('2026-10-02T00:00:00.000Z') })
  const empty = report([doing, ...FIXTURE], { from: '2025-01-01', to: '2025-01-02' })
  assert.equal(empty.totals.created, 0)
  assert.equal(empty.totals.done, 0)
  assert.equal(empty.totals.open, 1)
  assert.equal(empty.totals.doing, 1)
  assert.deepEqual(empty.byDay, [])
  assert.deepEqual(empty.byWorkspace, [])
  // v4：区间末尾是 2025-01-02，那时这些项都还不存在，所以存活数是 0、也没有行。
  // 这一列一并钉住，免得"什么都不存在"和"全是老账"混成一团。
  assert.equal(empty.totals.alive, 0)
  assert.deepEqual(empty.tasks, [])
})

test('a cancelled task whose updatedAt is outside the range is not counted', () => {
  const stale = task({
    id: 't_stale_cancel',
    status: 'cancelled',
    createdAt: at('2026-11-17T00:00:00.000Z'),
    updatedAt: at('2026-12-01T00:00:00.000Z'),
  })
  const { totals } = report([stale])
  assert.equal(totals.cancelled, 0)
  assert.equal(totals.created, 1)
})

test('a task cancelled earlier in the week but finished later still counts as done', () => {
  // doneAt 落区间且 status 已是 done：不算 cancelled（updatedAt 也落区间，但状态不是 cancelled）
  const revived = task({
    id: 't_revived',
    status: 'done',
    createdAt: at('2026-11-10T00:00:00.000Z'),
    doneAt: at('2026-11-17T00:00:00.000Z'),
    updatedAt: at('2026-11-17T00:00:00.000Z'),
  })
  const { totals } = report([revived])
  assert.equal(totals.done, 1)
  assert.equal(totals.cancelled, 0)
})

// ------------------------------------------ v2 评审必修 1：取消时间可回溯
//
// `updatedAt` 是**最后修改**时间，不是取消时间：三周前取消的项，本周只要被写
// 一条 note（Agent 也能写），就会漂进本周的 `cancelled` 计数。所以模型落一个
// `cancelledAt`，报告读它；v2 之前落盘的老数据没有这个字段，退回读 `updatedAt`。

test('a task cancelled three weeks ago and only noted this week is NOT counted as cancelled', () => {
  // 取消发生在 11-01（区间外）；本周（11-18）只被 Agent 写了一条 note。
  const earlier = task({
    id: 't_old_cancel',
    status: 'cancelled',
    createdAt: at('2026-10-20T00:00:00.000Z'),
    updatedAt: at('2026-11-01T00:00:00.000Z'),
    cancelledAt: at('2026-11-01T00:00:00.000Z'),
    activity: [
      { at: at('2026-11-01T00:00:00.000Z'), by: 'human', kind: 'status', summary: 'cancelled' },
      { at: at('2026-11-18T09:00:00.000Z'), by: 'agent', kind: 'noted', summary: '顺手记一笔' },
    ],
  })
  // 漂移的成因就是这个：updatedAt 落在区间内。
  earlier.updatedAt = at('2026-11-18T09:00:00.000Z')
  const { totals, tasks } = report([earlier])
  assert.equal(totals.cancelled, 0, 'note 不能把三周前取消的项漂进本周的 cancelled')
  // v4 仍不该有报告行：区间内没有事件（规则 1 不满足），而它早在 11-01 就取消了，
  // 到区间末尾也**不是**"仍未结束"（规则 2 不满足）。两条腿都不进来。
  assert.deepEqual(tasks, [], '本周对它没有事件，且它已结束，也就不该有报告行')
  assert.equal(totals.alive, 0, '取消过的项不进 alive')
})

test('a task cancelled this week counts as cancelled', () => {
  const fresh = task({
    id: 't_new_cancel',
    status: 'cancelled',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    updatedAt: at('2026-11-20T08:00:00.000Z'),
    cancelledAt: at('2026-11-20T08:00:00.000Z'),
  })
  const { totals, tasks } = report([fresh])
  assert.equal(totals.cancelled, 1)
  assert.deepEqual(tasks.map((t) => t.id), ['t_new_cancel'])
})

test('a record with no cancelledAt (written before v2) still falls back to updatedAt', () => {
  // 老数据：没有 cancelledAt 这个键，只有 updatedAt。
  const legacy = task({
    id: 't_legacy',
    status: 'cancelled',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    updatedAt: at('2026-11-19T00:00:00.000Z'),
  })
  assert.equal('cancelledAt' in legacy, false, '这条 fixture 必须真的没有这个字段')
  const { totals } = report([legacy])
  assert.equal(totals.cancelled, 1, '老数据按 updatedAt 计入')
  // 老数据落区间外时同样不计。
  const stale = task({
    id: 't_legacy_stale',
    status: 'cancelled',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    updatedAt: at('2026-12-01T00:00:00.000Z'),
  })
  assert.equal(report([stale]).totals.cancelled, 0)
})

test('boundaries: from-day 00:00:00.000 and to-day 23:59:59.999 both count', () => {
  const first = task({ id: 't_first', createdAt: at('2026-11-16T00:00:00.000Z'), updatedAt: at('2026-11-16T00:00:00.000Z') })
  const last = task({ id: 't_last', createdAt: at('2026-11-22T23:59:59.999Z'), updatedAt: at('2026-11-22T23:59:59.999Z') })
  const { totals, byDay, tasks } = report([first, last])
  assert.equal(totals.created, 2)
  assert.deepEqual(byDay, [
    { date: '2026-11-16', created: 1, started: 0, done: 0, alive: 1 },
    { date: '2026-11-22', created: 1, started: 0, done: 0, alive: 2 },
  ])
  assert.deepEqual(tasks.map((t) => t.id).sort(), ['t_first', 't_last'])
})

test('boundaries: one millisecond outside each end is excluded', () => {
  const before = task({ id: 't_before', createdAt: at('2026-11-15T23:59:59.999Z'), updatedAt: at('2026-11-15T23:59:59.999Z') })
  const after = task({ id: 't_after', createdAt: at('2026-11-23T00:00:00.000Z'), updatedAt: at('2026-11-23T00:00:00.000Z') })
  const { totals } = report([before, after])
  assert.equal(totals.created, 0)
})

test('done and started boundaries are counted on the to-day', () => {
  const t = task({
    id: 't_edge',
    status: 'done',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    startedAt: at('2026-11-16T00:00:00.000Z'),
    doneAt: at('2026-11-22T23:59:59.999Z'),
    updatedAt: at('2026-11-22T23:59:59.999Z'),
  })
  const { totals, byDay } = report([t])
  assert.equal(totals.started, 1)
  assert.equal(totals.done, 1)
  assert.deepEqual(byDay, [
    // alive 在「完成那天」也算：doneAt 落在当天闭区间内（23:59:59.999）。
    { date: '2026-11-16', created: 0, started: 1, done: 0, alive: 1 },
    { date: '2026-11-22', created: 0, started: 0, done: 1, alive: 1 },
  ])
})

test('buildReport is pure: it does not mutate its input', () => {
  const input = JSON.parse(JSON.stringify(FIXTURE))
  const snapshot = JSON.stringify(input)
  buildReport(input, { ...RANGE, now: NOW })
  assert.equal(JSON.stringify(input), snapshot)
})

test('unknown workspaceId falls back to a null-keyed bucket', () => {
  const loose = task({ id: 't_loose', workspaceId: null, createdAt: at('2026-11-17T00:00:00.000Z'), updatedAt: at('2026-11-17T00:00:00.000Z') })
  assert.deepEqual(report([loose]).byWorkspace, [
    { workspaceId: null, workspacePath: '', created: 1, done: 0 },
  ])
})

// ------------------------------------------------------- v4：存活口径（老账）
//
// 口径从"区间内发生了什么"扩成"这段时间我在扛哪些事"：除了区间内有事件的项，
// **到区间末尾仍未结束、且当时已存在的**也进报告。7 条边界各一个用例，
// 全部断言具体布尔值与计数，不用"大于 0"。

/** v4 的区间：2026-11-01 .. 2026-11-07（UTC，闭区间）。 */
const ALIVE_RANGE = { from: '2026-11-01', to: '2026-11-07' }
const ALIVE_NOW = at('2026-11-30T00:00:00.000Z')

/** `ALIVE_RANGE` 下的报告；`from`/`to` 的默认值由各用例自己给。 */
const aliveReport = (tasks, range = ALIVE_RANGE) => buildReport(tasks, { ...range, now: ALIVE_NOW })

const rowOf = (report, id) => report.tasks.find((t) => t.id === id)

test('v4 / 1: created in October, never touched, still open → in, aliveAtEnd, noEvents', () => {
  const old = task({
    id: 't_oct_open',
    status: 'open',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    updatedAt: at('2026-10-01T00:00:00.000Z'),
  })
  const result = aliveReport([old])
  const row = rowOf(result, 't_oct_open')
  assert.ok(row, '老账必须进报告')
  assert.equal(row.aliveAtEnd, true, '到 11-07 末尾仍未结束')
  assert.equal(row.noEvents, true, '区间内没有任何事件')
  assert.equal(result.totals.alive, 1)
  // 区间内没有事件 → 事件口径的计数一律为 0，byDay 为空。
  assert.equal(result.totals.created, 0)
  assert.equal(result.totals.started, 0)
  assert.equal(result.totals.done, 0)
  assert.equal(result.totals.cancelled, 0)
  assert.deepEqual(result.byDay, [])
  assert.deepEqual(result.byWorkspace, [])
})

test('v4 / 2: created in October, finished inside the range → in, not alive, has events', () => {
  const old = task({
    id: 't_oct_done',
    status: 'done',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    startedAt: at('2026-10-02T00:00:00.000Z'),
    doneAt: at('2026-11-03T05:00:00.000Z'),
    updatedAt: at('2026-11-03T05:00:00.000Z'),
  })
  const result = aliveReport([old])
  const row = rowOf(result, 't_oct_done')
  assert.ok(row)
  assert.equal(row.aliveAtEnd, false, '区间内已做完')
  assert.equal(row.noEvents, false, '区间内有 done 事件')
  assert.equal(result.totals.alive, 0)
  assert.equal(result.totals.done, 1)
  assert.equal(result.totals.created, 0, '十月创建，不算区间内新建')
})

test('v4 / 3: created on 11-10, range ends 11-07 → out (did not exist yet)', () => {
  const future = task({
    id: 't_after',
    status: 'open',
    createdAt: at('2026-11-10T00:00:00.000Z'),
    updatedAt: at('2026-11-10T00:00:00.000Z'),
  })
  const result = aliveReport([future])
  assert.deepEqual(result.tasks, [], '当时还不存在，不进报告')
  assert.equal(result.totals.alive, 0)
})

test('v4 / 4: created 11-01, done 11-05, range 11-01..11-07 → in, not alive', () => {
  const inside = task({
    id: 't_inside',
    status: 'done',
    createdAt: at('2026-11-01T00:00:00.000Z'),
    startedAt: at('2026-11-02T00:00:00.000Z'),
    doneAt: at('2026-11-05T12:00:00.000Z'),
    updatedAt: at('2026-11-05T12:00:00.000Z'),
  })
  const result = aliveReport([inside])
  const row = rowOf(result, 't_inside')
  assert.ok(row)
  assert.equal(row.aliveAtEnd, false)
  assert.equal(row.noEvents, false)
  assert.equal(result.totals.alive, 0)
  assert.equal(result.totals.created, 1)
  assert.equal(result.totals.done, 1)
})

test('v4 / 5: created 11-01, done 11-10, range 11-01..11-07 → in, still alive at the end', () => {
  const later = task({
    id: 't_later',
    status: 'done',
    createdAt: at('2026-11-01T00:00:00.000Z'),
    startedAt: at('2026-11-02T00:00:00.000Z'),
    doneAt: at('2026-11-10T00:00:00.000Z'),
    updatedAt: at('2026-11-10T00:00:00.000Z'),
  })
  const result = aliveReport([later])
  const row = rowOf(result, 't_later')
  assert.ok(row)
  assert.equal(row.aliveAtEnd, true, '11-07 末尾时确实还没完')
  assert.equal(row.noEvents, false, '11-01 的新建 / 11-02 的开工在区间内')
  assert.equal(result.totals.alive, 1)
  assert.equal(result.totals.done, 0, '完成发生在区间外')
  assert.equal(result.totals.created, 1)
})

test('v4 / 6a: createdAt === range end still counts as existing', () => {
  const edge = task({
    id: 't_created_at_end',
    status: 'open',
    createdAt: at('2026-11-07T23:59:59.999Z'),
    updatedAt: at('2026-11-07T23:59:59.999Z'),
  })
  const result = aliveReport([edge])
  const row = rowOf(result, 't_created_at_end')
  assert.ok(row)
  assert.equal(row.aliveAtEnd, true)
  assert.equal(row.noEvents, false, '区间内新建就是事件')
  assert.equal(result.totals.alive, 1)
  // 一毫秒之差就该被排除（闭区间，不是"差不多就行"）。
  const justAfter = task({
    id: 't_created_just_after',
    status: 'open',
    createdAt: at('2026-11-08T00:00:00.000Z'),
    updatedAt: at('2026-11-08T00:00:00.000Z'),
  })
  const after = aliveReport([justAfter])
  assert.deepEqual(after.tasks, [])
  assert.equal(after.totals.alive, 0)
})

test('v4 / 6b: doneAt === range end counts as finished (not alive), matching the inclusive range', () => {
  const edge = task({
    id: 't_done_at_end',
    status: 'done',
    createdAt: at('2026-10-20T00:00:00.000Z'),
    doneAt: at('2026-11-07T23:59:59.999Z'),
    updatedAt: at('2026-11-07T23:59:59.999Z'),
  })
  const result = aliveReport([edge])
  const row = rowOf(result, 't_done_at_end')
  assert.ok(row)
  assert.equal(row.aliveAtEnd, false)
  assert.equal(result.totals.alive, 0)
  assert.equal(result.totals.done, 1)
})

test('v4 / 7: a cancelled task never counts as alive, but a cancellation inside the range still counts', () => {
  // 取消发生在区间内 → 进 tasks[] 与 totals.cancelled，但不算 alive。
  const cancelledInside = task({
    id: 't_cancel_inside',
    status: 'cancelled',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    updatedAt: at('2026-11-04T00:00:00.000Z'),
    cancelledAt: at('2026-11-04T00:00:00.000Z'),
  })
  const result = aliveReport([cancelledInside])
  const row = rowOf(result, 't_cancel_inside')
  assert.ok(row, '区间内取消 → 有事件，进报告')
  assert.equal(row.aliveAtEnd, false, '已取消的算结束了，不是 alive')
  assert.equal(row.noEvents, false)
  assert.equal(result.totals.cancelled, 1)
  assert.equal(result.totals.alive, 0)

  // 取消发生在区间之前、区间内也没动 → 两条腿都不满足，彻底不进报告。
  const cancelledBefore = task({
    id: 't_cancel_before',
    status: 'cancelled',
    createdAt: at('2026-10-01T00:00:00.000Z'),
    updatedAt: at('2026-10-20T00:00:00.000Z'),
    cancelledAt: at('2026-10-20T00:00:00.000Z'),
  })
  const before = aliveReport([cancelledBefore])
  assert.deepEqual(before.tasks, [])
  assert.equal(before.totals.cancelled, 0)
  assert.equal(before.totals.alive, 0)
})

test('v4: open/doing stay current stock while alive is range-scoped', () => {
  // 十月的项 + 十一月的项混在一起：`alive` 只数到区间末尾仍活着的，open/doing 仍是当前存量。
  const oldOne = task({ id: 't_a', status: 'open', createdAt: at('2026-10-01T00:00:00.000Z'), updatedAt: at('2026-10-01T00:00:00.000Z') })
  const oldTwo = task({ id: 't_b', status: 'doing', startedAt: at('2026-10-02T00:00:00.000Z'), createdAt: at('2026-10-01T00:00:00.000Z'), updatedAt: at('2026-10-02T00:00:00.000Z') })
  const finished = task({ id: 't_c', status: 'done', createdAt: at('2026-10-01T00:00:00.000Z'), doneAt: at('2026-11-02T00:00:00.000Z'), updatedAt: at('2026-11-02T00:00:00.000Z') })
  const result = aliveReport([oldOne, oldTwo, finished])
  assert.equal(result.totals.alive, 2)
  assert.equal(result.totals.open, 1)
  assert.equal(result.totals.doing, 1)
  assert.equal(result.totals.done, 1)
  assert.deepEqual(result.tasks.map((t) => t.id).sort(), ['t_a', 't_b', 't_c'])
  // 排序里存活项落在最后（它们的 _latest 是历史时间），但仍在报告里。
  assert.equal(rowOf(result, 't_c').noEvents, false)
  assert.equal(rowOf(result, 't_a').noEvents, true)
})

test('v4: alive rows keep their newest-first order behind rows with events', () => {
  const late = task({ id: 't_evt', status: 'open', createdAt: at('2026-11-06T00:00:00.000Z'), updatedAt: at('2026-11-06T00:00:00.000Z') })
  const older = task({ id: 't_old_a', status: 'open', createdAt: at('2026-10-30T00:00:00.000Z'), updatedAt: at('2026-10-31T00:00:00.000Z') })
  const oldest = task({ id: 't_old_b', status: 'open', createdAt: at('2026-10-01T00:00:00.000Z'), updatedAt: at('2026-10-01T00:00:00.000Z') })
  const result = aliveReport([oldest, late, older])
  assert.deepEqual(result.tasks.map((t) => t.id), ['t_evt', 't_old_a', 't_old_b'])
})

test('v4: byDay and byWorkspace still count events only — a pure survivor adds no bucket', () => {
  const survivor = task({ id: 't_survivor', status: 'open', workspaceId: 'w9', workspacePath: '/w/nine', createdAt: at('2026-10-01T00:00:00.000Z'), updatedAt: at('2026-10-01T00:00:00.000Z') })
  const result = aliveReport([survivor])
  assert.equal(result.totals.alive, 1)
  assert.deepEqual(result.byDay, [], '没事件就没有天')
  assert.deepEqual(result.byWorkspace, [], '没事件就没有工作区')
})

test('v4: byDay carries an `alive` column — items still open at the end of that day', () => {
  // 区间 11-01 .. 11-07。三条都是为了把「当天结束时仍未结束」与「当天有活动」分开：
  //
  //  t_a 10-20 建、一直没动        → 每天结束时都还活着 → 7 天各算 1
  //  t_b 11-03 建                 → 11-03 00:00 起算活着 → 11-03 .. 11-07 共 5 天
  //  t_c 11-05 建、11-05 当天完成  → 11-05 当天结束时已结束 → 一天都不算
  //
  // 这是**按天的存量**，不是当天的事件：`created` 只在 11-03 / 11-05 各 1。
  // 表里只有有事件的那两天（见 `aliveByDay` 的注释），但两天各有一个按天算的数。
  const a = task({ id: 't_a', status: 'open', createdAt: at('2026-10-20T00:00:00.000Z'), updatedAt: at('2026-10-20T00:00:00.000Z') })
  const b = task({ id: 't_b', status: 'doing', startedAt: at('2026-11-03T01:00:00.000Z'), createdAt: at('2026-11-03T00:00:00.000Z'), updatedAt: at('2026-11-03T01:00:00.000Z') })
  const c = task({ id: 't_c', status: 'done', createdAt: at('2026-11-05T00:00:00.000Z'), doneAt: at('2026-11-05T23:59:59.999Z'), updatedAt: at('2026-11-05T23:59:59.999Z') })
  const result = aliveReport([a, b, c])
  // 11-03：t_a + t_b；11-05：t_a + t_b + t_c（完成在同一天 23:59:59.999，按闭区间
  // 算「当天结束时还在」，与 `isAliveAtEnd` 同一条边界）。
  assert.deepEqual(result.byDay, [
    { date: '2026-11-03', created: 1, started: 1, done: 0, alive: 2 },
    { date: '2026-11-05', created: 1, started: 0, done: 1, alive: 3 },
  ])
  // 全区间 `totals.alive` 仍是 2 —— 与按天那一列不矛盾：一个是期末快照，一个是每天收盘。
  assert.equal(result.totals.alive, 2)
})

test('v4: byDay.alive is 0 on a day whose events all ended that day', () => {
  const made = task({ id: 't_made', status: 'open', createdAt: at('2026-11-02T00:00:00.000Z'), updatedAt: at('2026-11-02T00:00:00.000Z') })
  const done = task({ id: 't_done_same_day', status: 'done', createdAt: at('2026-11-02T00:00:00.000Z'), doneAt: at('2026-11-02T09:00:00.000Z'), updatedAt: at('2026-11-02T09:00:00.000Z') })
  // 同一天建、同一天完成：完成的那一刻它还在（闭区间），所以那天收盘算 2；
  // 第二天（区间外，无事件）不再有它的行。`totals.alive` 是期末快照 = 1。
  const result = aliveReport([made, done])
  assert.deepEqual(result.byDay, [{ date: '2026-11-02', created: 2, started: 0, done: 1, alive: 2 }])
  assert.equal(result.totals.alive, 1)
})

test('buildReport is pure: the second rule reads no clock', () => {
  // 同一个输入换 `now` 不改任何数字：区间由 from/to 定死，`now` 只影响默认值。
  const input = [task({ id: 't_p', status: 'open', createdAt: at('2026-10-01T00:00:00.000Z'), updatedAt: at('2026-10-01T00:00:00.000Z') })]
  const a = buildReport(input, { ...ALIVE_RANGE, now: at('2026-11-30T00:00:00.000Z') })
  const b = buildReport(input, { ...ALIVE_RANGE, now: at('2027-06-01T00:00:00.000Z') })
  assert.deepEqual(a, b)
})

// ------------------------------------------------------------------ service

const makeService = async (now) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-report-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {}, now: () => now })
  return service
}

const FIXED_NOW = at('2026-11-22T12:00:00.000Z')

test('service.report defaults to the last 7 days, read from the injected now', async () => {
  const service = await makeService(FIXED_NOW)
  const { range } = await service.report()
  assert.deepEqual(range, { from: '2026-11-16', to: '2026-11-22' })
})

test('service.report honours explicit from/to', async () => {
  const service = await makeService(FIXED_NOW)
  const report = await service.report({ from: '2026-11-01', to: '2026-11-02' })
  assert.deepEqual(report.range, { from: '2026-11-01', to: '2026-11-02' })
})

test('service.report accepts full ISO timestamps and normalizes to the UTC day', async () => {
  const service = await makeService(FIXED_NOW)
  const report = await service.report({ from: '2026-11-01T13:00:00Z', to: '2026-11-02' })
  assert.deepEqual(report.range, { from: '2026-11-01', to: '2026-11-02' })
})

test('service.report rejects unparsable dates as bad-request (never a bare Error)', async () => {
  const service = await makeService(FIXED_NOW)
  for (const bad of [{ from: 'not-a-date' }, { from: '2026-13-45' }, { to: 'x' }, { from: 20261101 }]) {
    await assert.rejects(service.report(bad), (e) => {
      assert.equal(e.name, 'TaskError', `${JSON.stringify(bad)} 应是 TaskError`)
      assert.equal(e.code, 'bad-request')
      return true
    })
  }
})

test('service.report rejects a reversed range as bad-request', async () => {
  const service = await makeService(FIXED_NOW)
  await assert.rejects(
    service.report({ from: '2026-11-22', to: '2026-11-16' }),
    (e) => e.name === 'TaskError' && e.code === 'bad-request',
  )
})

test('service.report aggregates tasks written through the real service', async () => {
  const service = await makeService(FIXED_NOW)
  const a = await service.create({ title: 'A', workspaceId: 'w1' })
  const b = await service.create({ title: 'B', workspaceId: 'w1' })
  await service.setStatus(b.id, 'done')
  const c = await service.create({ title: 'C', workspaceId: 'w2' })
  await service.setStatus(c.id, 'cancelled')
  const report = await service.report()
  assert.deepEqual(report.totals, { created: 3, started: 0, done: 1, cancelled: 1, open: 1, doing: 0, alive: 1 })
  assert.deepEqual(report.byDay, [
    { date: '2026-11-22', created: 3, started: 0, done: 1, alive: 2 },
  ])
  assert.deepEqual(report.tasks.map((t) => t.id).length, 3)
  assert.equal(report.tasks.find((t) => t.id === a.id).aliveAtEnd, true)
  assert.equal(report.tasks.find((t) => t.id === a.id).noEvents, false)
  assert.equal(report.tasks.find((t) => t.id === b.id).aliveAtEnd, false)
  assert.equal(report.tasks.find((t) => t.id === c.id).aliveAtEnd, false, '已取消的不算存活')
  assert.equal(report.tasks.find((t) => t.id === b.id).completion.summary, '')
  assert.deepEqual(report.tasks.find((t) => t.id === b.id).completion.artifacts, [])
  assert.ok(!('description' in report.tasks[0]), '报告不带完整 activity / description')
  assert.ok(!('activity' in report.tasks[0]))
  void a
})

test('a task spanning two workspaces shows up in both groups but counts once in totals', () => {
  const at = Date.parse('2026-11-25T10:00:00.000Z')
  const report = buildReport([{
    id: 't_multi', title: '跨项目上线', status: 'done',
    createdAt: at, startedAt: at, doneAt: at, updatedAt: at,
    workspaceId: 'w_1', workspacePath: '/a',
    workspaces: [{ id: 'w_1', path: '/a' }, { id: 'w_2', path: '/b' }],
    sessions: [], items: [], activity: [],
  }], { from: '2026-11-24', to: '2026-11-30', now: at })
  // 分组表：两个项目各担一次。
  assert.deepEqual(
    report.byWorkspace.map((row) => [row.workspaceId, row.created, row.done]),
    [['w_1', 1, 1], ['w_2', 1, 1]],
  )
  // 总数：仍是"一件事"，不许被算成两件。
  assert.equal(report.totals.created, 1)
  assert.equal(report.totals.done, 1)
})
