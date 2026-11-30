import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DUE_STATES, dueState, dueReminders, isDoneOrCancelled } from '../lib/due.js'

/**
 * 所有时间都是写死的 UTC 毫秒，绝不用 `Date.now()`：`now` 只从参数进来，
 * 同一个文档在哪台机器、哪个时刻跑都必须出同一组答案。
 */
const at = (iso) => Date.parse(iso)

const NOW = at('2026-11-26T12:00:00.000Z')
const HOUR = 3_600_000
const DAY = 24 * HOUR
const SOON = 24 * HOUR

/** 一条工作项的最小形状；`lib/due.js` 只读 `id` / `title` / `status` / `dueAt`。 */
const task = (over) => ({
  id: 't_x',
  title: 'x',
  status: 'open',
  dueAt: null,
  ...over,
})

// ------------------------------------------------------------ 导出面

test('DUE_STATES 恰好四档，顺序被钉住', () => {
  assert.deepEqual(DUE_STATES, ['none', 'upcoming', 'today', 'overdue'])
})

// ------------------------------------------------------------ 五档状态

test('dueAt 为 null → none', () => {
  assert.equal(dueState(task({ dueAt: null }), { now: NOW }), 'none')
})

test('dueAt 为 undefined（老文档没有这个字段）→ none', () => {
  assert.equal(dueState(task({ dueAt: undefined }), { now: NOW }), 'none')
})

test('dueAt 为空串 → none', () => {
  assert.equal(dueState(task({ dueAt: '' }), { now: NOW }), 'none')
})

test('dueAt 为纯空白 → none', () => {
  assert.equal(dueState(task({ dueAt: '   ' }), { now: NOW }), 'none')
})

test('dueAt 不可解析（not-a-date）→ none，不抛', () => {
  assert.equal(dueState(task({ dueAt: 'not-a-date' }), { now: NOW }), 'none')
})

test('dueAt 是数字（手改过的文档）→ none，不抛', () => {
  assert.equal(dueState(task({ dueAt: NOW }), { now: NOW }), 'none')
  assert.equal(dueState(task({ dueAt: 0 }), { now: NOW }), 'none')
})

test('dueAt 是对象 → none，不抛', () => {
  assert.equal(dueState(task({ dueAt: { iso: '2026-11-26' } }), { now: NOW }), 'none')
})

test('dueAt 早于 now → overdue', () => {
  assert.equal(dueState(task({ dueAt: '2026-11-25T12:00:00.000Z' }), { now: NOW }), 'overdue')
})

test('dueAt 早于 now 一分钟 → overdue', () => {
  const dueAt = new Date(NOW - 60_000).toISOString()
  assert.equal(dueState(task({ dueAt }), { now: NOW }), 'overdue')
})

test('now <= dueAt <= now + soonMs → today', () => {
  // 窗口内：开头（=== now）、中间、末尾（=== now + soonMs）
  assert.equal(dueState(task({ dueAt: new Date(NOW).toISOString() }), { now: NOW }), 'today')
  assert.equal(dueState(task({ dueAt: new Date(NOW + 6 * HOUR).toISOString() }), { now: NOW }), 'today')
  assert.equal(dueState(task({ dueAt: new Date(NOW + SOON).toISOString() }), { now: NOW }), 'today')
})

test('dueAt 晚于 now + soonMs → upcoming', () => {
  assert.equal(dueState(task({ dueAt: new Date(NOW + SOON + 1).toISOString() }), { now: NOW }), 'upcoming')
  assert.equal(dueState(task({ dueAt: '2026-12-01T00:00:00.000Z' }), { now: NOW }), 'upcoming')
})

test('soonMs 可调：28 小时后的截止在默认窗口下 upcoming，在 48 小时窗口下 today', () => {
  const dueAt = new Date(NOW + 28 * HOUR).toISOString()
  assert.equal(dueState(task({ dueAt }), { now: NOW }), 'upcoming')
  assert.equal(dueState(task({ dueAt }), { now: NOW, soonMs: 48 * HOUR }), 'today')
})

// ------------------------------------------------------------ 边界

test('边界：dueAt === now → today（不是 overdue）', () => {
  const dueAt = new Date(NOW).toISOString()
  assert.equal(dueState(task({ dueAt }), { now: NOW }), 'today')
})

test('边界：dueAt === now - 1ms → overdue', () => {
  assert.equal(dueState(task({ dueAt: new Date(NOW - 1).toISOString() }), { now: NOW }), 'overdue')
})

test('边界：dueAt === now + soonMs → today；再晚 1ms 才 upcoming', () => {
  assert.equal(dueState(task({ dueAt: new Date(NOW + SOON).toISOString() }), { now: NOW }), 'today')
  assert.equal(dueState(task({ dueAt: new Date(NOW + SOON + 1).toISOString() }), { now: NOW }), 'upcoming')
})

test('边界：done / cancelled 一律 none —— 即使早已逾期', () => {
  const overdue = '2026-11-17T00:00:00.000Z'
  assert.equal(dueState(task({ status: 'done', dueAt: overdue }), { now: NOW }), 'none')
  assert.equal(dueState(task({ status: 'cancelled', dueAt: overdue }), { now: NOW }), 'none')
  // 也不谎报 today / upcoming
  assert.equal(dueState(task({ status: 'done', dueAt: new Date(NOW).toISOString() }), { now: NOW }), 'none')
})

test('open / doing 未被压制：同样的逾期时间照报 overdue', () => {
  const overdue = '2026-11-17T00:00:00.000Z'
  assert.equal(dueState(task({ status: 'open', dueAt: overdue }), { now: NOW }), 'overdue')
  assert.equal(dueState(task({ status: 'doing', dueAt: overdue }), { now: NOW }), 'overdue')
})

// ------------------------------------------------------------ overdueMs

test('overdueMs = now - dueAt（逾期多少毫秒）', () => {
  const dueAt = new Date(NOW - 3 * DAY).toISOString()
  const [item] = dueReminders([task({ id: 't_late', dueAt })], { now: NOW })
  assert.equal(item.state, 'overdue')
  assert.equal(item.overdueMs, 3 * DAY)
})

test('overdueMs：未逾期为 0，从不给负数', () => {
  // 未到期的项要 leadMs 才进列表；overdueMs 的形状与是否提前无关。
  const [item] = dueReminders([
    task({ id: 't_soon', dueAt: new Date(NOW + 2 * HOUR).toISOString() }),
  ], { now: NOW, leadMs: DAY })
  assert.equal(item.state, 'today')
  assert.equal(item.overdueMs, 0)
})

test('overdueMs：逾期 1ms → 1，不是 0', () => {
  const [item] = dueReminders([
    task({ id: 't_1ms', dueAt: new Date(NOW - 1).toISOString() }),
  ], { now: NOW })
  assert.equal(item.overdueMs, 1)
})

// ------------------------------------------------------------ isDoneOrCancelled

test('isDoneOrCancelled：done / cancelled 为真，open / doing 为假', () => {
  assert.equal(isDoneOrCancelled({ status: 'done' }), true)
  assert.equal(isDoneOrCancelled({ status: 'cancelled' }), true)
  assert.equal(isDoneOrCancelled({ status: 'open' }), false)
  assert.equal(isDoneOrCancelled({ status: 'doing' }), false)
})

test('isDoneOrCancelled：不抛（null / 缺 status）', () => {
  assert.equal(isDoneOrCancelled(null), false)
  assert.equal(isDoneOrCancelled({}), false)
  assert.equal(isDoneOrCancelled('done'), false)
})

// ------------------------------------------------------------ dueReminders：成员

test('dueReminders 只含 open / doing', () => {
  const tasks = [
    task({ id: 't_open', status: 'open', dueAt: '2026-11-20T00:00:00.000Z' }),
    task({ id: 't_doing', status: 'doing', dueAt: '2026-11-21T00:00:00.000Z' }),
    task({ id: 't_done', status: 'done', dueAt: '2026-11-20T00:00:00.000Z' }),
    task({ id: 't_cancel', status: 'cancelled', dueAt: '2026-11-20T00:00:00.000Z' }),
  ]
  const ids = dueReminders(tasks, { now: NOW }).map((i) => i.id)
  assert.deepEqual(ids, ['t_open', 't_doing'])
})

test('dueReminders 排除没有 dueAt / dueAt 非法的项', () => {
  const tasks = [
    task({ id: 't_none', status: 'open', dueAt: null }),
    task({ id: 't_empty', status: 'open', dueAt: '' }),
    task({ id: 't_bad', status: 'open', dueAt: 'not-a-date' }),
    task({ id: 't_num', status: 'open', dueAt: 12345 }),
    task({ id: 't_ok', status: 'open', dueAt: '2026-11-26T00:00:00.000Z' }),
  ]
  assert.deepEqual(dueReminders(tasks, { now: NOW }).map((i) => i.id), ['t_ok'])
})

test('dueReminders：空列表 / 非数组 → []', () => {
  assert.deepEqual(dueReminders([], { now: NOW }), [])
  assert.deepEqual(dueReminders(null, { now: NOW }), [])
  assert.deepEqual(dueReminders(undefined, { now: NOW }), [])
})

// ------------------------------------------------------------ dueReminders：leadMs

test('leadMs 缺省 0：只在到期后提醒，窗口内的 today 项不进列表', () => {
  const tasks = [
    task({ id: 't_late', dueAt: '2026-11-25T00:00:00.000Z' }), // 已逾期
    task({ id: 't_soon', dueAt: new Date(NOW + 2 * HOUR).toISOString() }), // today
    task({ id: 't_far', dueAt: '2026-12-10T00:00:00.000Z' }), // upcoming
  ]
  assert.deepEqual(dueReminders(tasks, { now: NOW }).map((i) => i.id), ['t_late'])
  assert.deepEqual(dueReminders(tasks, { now: NOW, leadMs: 0 }).map((i) => i.id), ['t_late'])
})

test('leadMs = 3h：2 小时后的项进列表，但 state 仍是 today（不谎报 overdue）', () => {
  const dueAt = new Date(NOW + 2 * HOUR).toISOString()
  const [item] = dueReminders([task({ id: 't_soon', dueAt })], { now: NOW, leadMs: 3 * HOUR })
  assert.equal(item.id, 't_soon')
  assert.equal(item.state, 'today')
  assert.equal(item.overdueMs, 0)
})

test('leadMs = 3h：4 小时后的项仍未到提醒窗口 → 不提醒', () => {
  const dueAt = new Date(NOW + 4 * HOUR).toISOString()
  assert.deepEqual(dueReminders([task({ id: 't_soon', dueAt })], { now: NOW, leadMs: 3 * HOUR }), [])
})

test('leadMs 只提前「何时进列表」，不改状态：upcoming 的项凭 leadMs 进列表仍是 upcoming', () => {
  // 30 小时后到期：真实状态 upcoming，但 leadMs = 48h 时已进入提醒窗口
  const dueAt = new Date(NOW + 30 * HOUR).toISOString()
  const [item] = dueReminders([task({ id: 't_far', dueAt })], { now: NOW, leadMs: 48 * HOUR })
  assert.equal(item.state, 'upcoming')
  assert.equal(item.overdueMs, 0)
})

test('leadMs 边界：dueAt - leadMs === now → 进列表', () => {
  const dueAt = new Date(NOW + 3 * HOUR).toISOString()
  const ids = dueReminders([task({ id: 't_edge', dueAt })], { now: NOW, leadMs: 3 * HOUR }).map((i) => i.id)
  assert.deepEqual(ids, ['t_edge'])
})

test('leadMs 仍不放过 done / cancelled', () => {
  const dueAt = '2026-11-20T00:00:00.000Z'
  const tasks = [
    task({ id: 't_done', status: 'done', dueAt }),
    task({ id: 't_cancel', status: 'cancelled', dueAt }),
  ]
  assert.deepEqual(dueReminders(tasks, { now: NOW, leadMs: 7 * DAY }), [])
})

// ------------------------------------------------------------ dueReminders：排序与形状

test('dueReminders 按 dueAt 升序：最紧急的在最前（先逾期，再快到期的）', () => {
  const tasks = [
    task({ id: 't_far', dueAt: '2026-11-26T00:00:00.000Z' }),
    task({ id: 't_oldest', dueAt: '2026-11-17T00:00:00.000Z' }),
    task({ id: 't_mid', dueAt: '2026-11-22T00:00:00.000Z' }),
  ]
  assert.deepEqual(dueReminders(tasks, { now: NOW }).map((i) => i.id), ['t_oldest', 't_mid', 't_far'])
})

test('dueReminders 同一 dueAt 按 id 稳定排序（输入顺序无关）', () => {
  const dueAt = '2026-11-20T00:00:00.000Z'
  const forward = [
    task({ id: 't_b', dueAt }),
    task({ id: 't_a', dueAt }),
    task({ id: 't_c', dueAt }),
  ]
  const backward = [...forward].reverse()
  assert.deepEqual(dueReminders(forward, { now: NOW }).map((i) => i.id), ['t_a', 't_b', 't_c'])
  assert.deepEqual(dueReminders(backward, { now: NOW }).map((i) => i.id), ['t_a', 't_b', 't_c'])
})

test('dueReminders 的每一项形如 { id, title, dueAt, state, overdueMs }', () => {
  const dueAt = '2026-11-20T00:00:00.000Z'
  const [item] = dueReminders([task({ id: 't_1', title: '补上 dueAt', dueAt })], { now: NOW })
  assert.deepEqual(item, {
    id: 't_1',
    title: '补上 dueAt',
    dueAt,
    state: 'overdue',
    overdueMs: NOW - at(dueAt),
  })
})

// ------------------------------------------------------------ 纯函数

test('不读时钟：同一个 now 调两次结果一致，且与真实当前时间无关', () => {
  const tasks = [
    task({ id: 't_old', dueAt: '2026-11-17T00:00:00.000Z' }),
    task({ id: 't_soon', dueAt: new Date(NOW + HOUR).toISOString() }),
  ]
  const a = dueReminders(tasks, { now: NOW, leadMs: DAY })
  const b = dueReminders(tasks, { now: NOW, leadMs: DAY })
  assert.deepEqual(a, b)
  // 真实时钟远在 2026-11 之外（或至少不受它影响）：换个 now 答案就跟着变。
  // 站在 11-10：11-17 那条变成 upcoming（leadMs 一天还够不着，所以不在列表里），
  // 11-26 那条更远——换个 now 连列表成员都变了，这才是 now 被真正读过的证据。
  const earlier = dueReminders(tasks, { now: at('2026-11-10T00:00:00.000Z'), leadMs: DAY })
  assert.deepEqual(earlier, [])
  // 站在 11-17 前一刻：t_old 还没逾期，仍不在提醒窗口；把它挪到窗口内就能看见。
  const before = dueReminders(tasks, { now: at('2026-11-16T12:00:00.000Z'), leadMs: DAY })
  assert.deepEqual(before.map((i) => [i.id, i.state]), [['t_old', 'today']])
})

test('纯函数：不改动入参', () => {
  const tasks = Object.freeze([
    Object.freeze(task({ id: 't_1', dueAt: '2026-11-20T00:00:00.000Z' })),
    Object.freeze(task({ id: 't_2', dueAt: '2026-11-19T00:00:00.000Z' })),
  ])
  const snapshot = JSON.parse(JSON.stringify(tasks))
  dueReminders(tasks, { now: NOW })
  assert.deepEqual(JSON.parse(JSON.stringify(tasks)), snapshot)
})

test('源码不碰 Date.now / new Date() 无参形态（now 只从参数来）', async () => {
  const { readFile } = await import('node:fs/promises')
  const source = await readFile(new URL('../lib/due.js', import.meta.url), 'utf8')
  assert.equal(/Date\.now\s*\(/.test(source), false, 'lib/due.js 不得调用 Date.now()')
  assert.equal(/new\s+Date\s*\(\s*\)/.test(source), false, 'lib/due.js 不得调用 new Date()')
})

// ------------------------------------- 纯日期 dueAt 按「哪一天」算，不按时刻算

/**
 * 用户填 `dueAt` 时说的是「哪天到期」（`task_update` 的描述就是"截止时间（ISO
 * 日期）"）。纯日期 `2026-11-26` 如果按 ISO 的 UTC 零点当时刻比，在 UTC+8 就是
 * 26 号早上 08:00 起一整天都算逾期——注释承诺的日粒度没了。所以：纯日期视为
 * **本地时区当天的 23:59:59.999** 到期；带 `T` 的 ISO 仍是时刻语义。
 *
 * 这几条换到任何时区都必须成立：用例只用「本地几点」来构造 now，不看机器 TZ。
 */
/** 用例前的 TZ，结束时原样还回去（改了进程 TZ 却留着，后面的用例口径就漂了）。 */
const TZ = process.env.TZ
const localAt = (y, m, d, hh = 0, mm = 0, ss = 0, ms = 0) => new Date(y, m - 1, d, hh, mm, ss, ms).getTime()

test('纯日期 dueAt：当天整天都是 today，过了本地零点才 overdue', () => {
  // 换成「本地几点」而不是写死 UTC 时刻：写死 12:00Z 在 UTC+14 已经是次日凌晨，
  // 那本来就该 overdue。口径是日粒度，所以用例也必须按本地日来表达。
  const due = '2026-11-26'
  assert.equal(dueState(task({ dueAt: due }), { now: localAt(2026, 11, 26, 20, 0) }), 'today')
  assert.equal(dueState(task({ dueAt: due }), { now: localAt(2026, 11, 27, 13, 0) }), 'overdue')
})

test('纯日期 dueAt（UTC+8）：26 号本地 20:00 是 today，27 号本地 13:00 才 overdue', () => {
  // v3 review 里报的那一对时刻，固定按 UTC+8（用户所在时区）复现：
  // 26 号早上 08:00 起本该整天 overdue 的旧行为，在这里必须是 today。
  const now = at('2026-11-26T12:00:00.000Z')
  const before = TZ
  process.env.TZ = 'Asia/Shanghai'
  try {
    assert.equal(dueState(task({ dueAt: '2026-11-26' }), { now }), 'today', '本地 26 号 20:00')
    assert.equal(dueState(task({ dueAt: '2026-11-26' }), { now: at('2026-11-26T00:00:00.000Z') }), 'today', '本地 26 号 08:00')
    assert.equal(dueState(task({ dueAt: '2026-11-26' }), { now: at('2026-11-27T05:00:00.000Z') }), 'overdue', '本地 27 号 13:00')
  } finally {
    if (before === undefined) delete process.env.TZ
    else process.env.TZ = before
  }
})

test('纯日期 dueAt：当天最后一刻仍算今天，过了零点才逾期', () => {
  const due = '2026-11-26'
  assert.equal(dueState(task({ dueAt: due }), { now: localAt(2026, 11, 26, 0, 0, 0, 0) }), 'today')
  assert.equal(dueState(task({ dueAt: due }), { now: localAt(2026, 11, 26, 23, 59, 59, 999) }), 'today')
  assert.equal(dueState(task({ dueAt: due }), { now: localAt(2026, 11, 27, 0, 0, 0, 0) }), 'overdue')
  // 前一天当然是 upcoming（默认当前 —— 23:59 还有 24 小时）。
  assert.equal(dueState(task({ dueAt: due }), { now: localAt(2026, 11, 25, 0, 0, 0, 0) }), 'upcoming')
})

test('纯日期 dueAt 的 overdueMs 也按本地当天结束算', () => {
  const now = localAt(2026, 11, 27, 13, 0)
  const [item] = dueReminders([task({ id: 't_date', dueAt: '2026-11-26' })], { now })
  assert.equal(item.state, 'overdue')
  // 从 26 号 23:59:59.999 到 27 号 13:00 正好 13 小时零 1 毫秒。
  assert.equal(item.overdueMs, 13 * HOUR + 1)
})

test('带时间的 dueAt 保持时刻语义：2026-11-26T02:00Z 在 now=12:00Z 已逾期', () => {
  const now = at('2026-11-26T12:00:00.000Z')
  assert.equal(dueState(task({ dueAt: '2026-11-26T02:00:00Z' }), { now }), 'overdue')
  assert.equal(dueState(task({ dueAt: '2026-11-26T02:00:00.000Z' }), { now }), 'overdue')
})

test('纯日期只认 YYYY-MM-DD；两端空格可以，其他写法走 Date.parse', () => {
  const now = at('2026-11-26T12:00:00.000Z')
  // 同样是本地日表达：写死 12:00Z 在 UTC+14 已是次日凌晨。
  assert.equal(dueState(task({ dueAt: '  2026-11-26  ' }), { now: localAt(2026, 11, 26, 12) }), 'today')
  // 带月份的写法不是「纯日期」，仍按 ISO 时刻（UTC 零点）——这是文档里的口径。
  assert.equal(dueState(task({ dueAt: '2026-11' }), { now }), 'overdue')
})
