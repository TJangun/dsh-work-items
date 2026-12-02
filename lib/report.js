/**
 * Weekly report: one aggregate over the task list.
 *
 * Pure. No filesystem, no clock — `now` and the range come from the caller, so
 * the same document always produces the same numbers.
 *
 * Counting rules (spec §8.6):
 *
 *  - `created` / `started` / `done` are **events inside the range**: a task made
 *    last month but finished this week counts as `done` this week, and not as
 *    `created` again. They are not read off the current status.
 *  - A cancelled task never counts as `done`. Cancellation is its own number, read
 *    off `cancelledAt` — the moment the status turned `cancelled`, which the model
 *    stamps once and never moves. It counts as cancelled only when
 *    `status === 'cancelled'` **and** `cancelledAt` is inside the range. A task
 *    cancelled last week and reopened stays out of both.
 *
 *    **Fallback:** documents written before v2 have no `cancelledAt`. For those we
 *    read `updatedAt` instead, which is the best the old record has and is what
 *    this report used to do for every task. It is only ever **wrong** in one
 *    direction — an unrelated edit (a `note`, even from an agent) after the
 *    cancellation drags an old cancellation into the current week — but that is
 *    the price of not silently dropping every cancellation on disk. Records that
 *    were written after v2 always carry the field (`setStatus` writes it as
 *    `null` when the task has never been cancelled), so the fallback never fires
 *    for them.
 *  - `open` / `doing` are **current stock**, independent of the range: they answer
 *    「这周还剩多少」, not 「这周开了多少」.
 *  - `alive` is the **range-scoped** answer to 「这段时间我在扛哪些事」: items that already
 *    existed when the range ended (`createdAt <= to`) and were not finished by
 *    then. Cancelled counts as finished. See `isAliveAtEnd`.
 *
 * Which tasks get a row (`tasks[]`) takes **either** half:
 *
 *  1. **an event inside the range** — created / started / done / cancelled;
 *  2. **alive at the end of the range** — the 「老账」 nobody touched this period.
 *
 * A row tells which half it came from: `aliveAtEnd` (rule 2) and `noEvents`
 * (no rule-1 event — such a row is here only because of rule 2, so
 * `noEvents` implies `aliveAtEnd`). `byWorkspace` stays event-based; the two
 * survivor numbers are `totals.alive` (the snapshot at the end of the range) and
 * `byDay[].alive` (the stock at the end of each **eventful** day — a day with no
 * event on it still gets a row only if something happened, but a day that has a
 * row always carries its own closing stock, so「那天还剩几条」never reads as 0 just
 * because nobody touched anything).
 *
 * Timezone: days are cut on **UTC** boundaries (`YYYY-MM-DD` from the ISO
 * string). That is deliberate — the range is a pair of calendar dates, and
 * cutting them on the machine's local zone would make the same document report
 * different numbers on a laptop in +08 and a CI box in UTC. Host and client
 * already store epoch milliseconds, so the only place a day boundary appears is
 * here, and it appears in exactly one spelling.
 *
 * @module dsh-tasks/report
 */

import { TaskError, normalizeWorkspaces } from './model.js'

const DAY_MS = 86_400_000
const DEFAULT_DAYS = 7

/** `YYYY-MM-DD` of an epoch-ms instant, in UTC. */
const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10)

const bad = (message) => { throw new TaskError('bad-request', message) }

/**
 * Normalize a `from` / `to` value to `{ date: 'YYYY-MM-DD', start, end }`.
 *
 * Accepts a date (`2026-11-16`) or a full ISO timestamp, and always answers with
 * the whole UTC day that value falls in: a range is inclusive of both days, so
 * `to = 2026-11-22` must include `2026-11-22T23:59:59.999Z`.
 */
export function resolveDay(value, field) {
  if (typeof value !== 'string' || value.trim() === '') bad(`${field} 必须是 ISO 日期字符串`)
  const ms = Date.parse(value.trim())
  if (!Number.isFinite(ms)) bad(`${field} 不是可解析的日期：${value}`)
  const date = utcDay(ms)
  const start = Date.parse(`${date}T00:00:00.000Z`)
  return { date, start, end: start + DAY_MS - 1 }
}

/**
 * Resolve the range from caller input. Both fields default to a rolling 7-day
 * window ending **today** (UTC) — 今天算一天，所以是从 6 天前那天起。
 */
export function resolveRange({ from, to } = {}, now) {
  if (!Number.isFinite(now)) bad('缺少 now')
  const today = utcDay(now)
  const toDay = to === undefined || to === null ? resolveDay(today, 'to') : resolveDay(to, 'to')
  const fromDay = from === undefined || from === null
    ? resolveDay(utcDay(toDay.start - (DEFAULT_DAYS - 1) * DAY_MS), 'from')
    : resolveDay(from, 'from')
  if (fromDay.start > toDay.end) {
    bad(`区间反了：from ${fromDay.date} 晚于 to ${toDay.date}`)
  }
  return { from: fromDay.date, to: toDay.date, start: fromDay.start, end: toDay.end }
}

const inRange = (ms, range) => Number.isFinite(ms) && ms >= range.start && ms <= range.end

/**
 * When a task was cancelled.
 *
 * `cancelledAt` is the answer whenever the record has it. Records written before
 * v2 do not have the field at all (`undefined`), and for those we fall back to
 * `updatedAt`: the old document's only trace of the cancellation. A record that
 * was cancelled and later reopened has no `cancelledAt` either — but its status is
 * no longer `cancelled`, so the caller never asks. See the module comment.
 */
const cancelledAtOf = (task) => (typeof task.cancelledAt === 'number' ? task.cancelledAt : task.updatedAt)

/**
 * Was this task **still unfinished when the range ended**?
 *
 * The report's other question is 「这段时间发生了什么」; this one is 「这段时间我在扛哪些事」,
 * and it is what makes an untouched item from last month show up this week.
 *
 * Inclusive on both ends, same as `inRange`: created *on* the last day counts as
 * having existed; finished *on* the last day counts as finished, so the item is
 * not carried into the next period.
 *
 * Cancelled is *ended*, not alive: it is not work still owed, whatever `doneAt`
 * says. No `cancelledAt` means it went out before v2 wrote that field, so
 * `updatedAt` decides when it ended — the same fallback `cancelledAtOf` uses for
 * the cancellation count, so the two numbers cannot disagree about one record.
 *
 * A missing `createdAt` never existed, so it never counts.
 */
function isAliveAtEnd(task, range) {
  if (!Number.isFinite(task.createdAt) || task.createdAt > range.end) return false
  if (task.status === 'cancelled') return false
  if (typeof task.doneAt === 'number' && task.doneAt <= range.end) return false
  return true
}

/** `completion` shrinks to what a report reader needs; activity stays out. */
function completionOf(task) {
  if (task.completion === null || typeof task.completion !== 'object') return null
  return {
    summary: typeof task.completion.summary === 'string' ? task.completion.summary : '',
    artifacts: Array.isArray(task.completion.artifacts) ? [...task.completion.artifacts] : [],
  }
}

/**
 * @param {object[]} tasks entries of `doc.tasks`
 * @param {{ from?: string, to?: string, now: number }} options
 */
export function buildReport(tasks, { from, to, now } = {}) {
  const range = resolveRange({ from, to }, now)
  const list = Array.isArray(tasks) ? tasks : []

  const totals = { created: 0, started: 0, done: 0, cancelled: 0, open: 0, doing: 0, alive: 0 }
  const days = new Map()
  /**
   * v4: per-day **stock**, kept apart from `days` (per-day **events**).
   *
   * 「那天收盘时还剩几条」 is a different question from 「那天发生了什么」, so it gets
   * its own map and is only merged onto the days the event table already has.
   * The table's rows stay「有活动的天」 — a survivor whose quiet day listed itself
   * would turn one row per day into one row per day of the whole range, and those
   * extra rows are all zeros in the three event columns.
   */
  const aliveByDay = new Map()
  /** Stock on the day `ms` falls in — no event on that day is required. */
  const aliveDayOf = (ms) => {
    const date = utcDay(ms)
    const count = aliveByDay.get(date) ?? 0
    aliveByDay.set(date, count + 1)
  }
  const workspaces = new Map()
  const rows = []

  const dayOf = (ms) => {
    const date = utcDay(ms)
    let bucket = days.get(date)
    if (bucket === undefined) {
      bucket = { date, created: 0, started: 0, done: 0 }
      days.set(date, bucket)
    }
    return bucket
  }

  /**
   * 一条工作项涉及几个工作区，就在每个工作区各记一次。
   *
   * `totals` 仍按**任务**计一次（否则跨项目的事会把总数算成两件）；这里重复的是
   * 分组表——它回答"每个项目这段时间担了多少事"，同一条事横跨两个项目，两边都该
   * 看见它。
   */
  const workspaceRefs = (task) => {
    const list = normalizeWorkspaces(task?.workspaces, task ?? {})
    return list.length > 0 ? list : [{ id: null, path: '' }]
  }
  const workspaceOf = (task, ref) => {
    const key = ref.id ?? null
    let bucket = workspaces.get(key)
    if (bucket === undefined) {
      bucket = { workspaceId: key, workspacePath: ref.path ?? '', created: 0, done: 0 }
      workspaces.set(key, bucket)
    }
    return bucket
  }

  for (const task of list) {
    // Current stock: today's leftover, not this week's activity.
    if (task.status === 'open') totals.open += 1
    if (task.status === 'doing') totals.doing += 1

    const created = inRange(task.createdAt, range)
    const started = inRange(task.startedAt, range)
    // `doneAt` only exists while (or after) the item was confirmed; a cancelled
    // task has it cleared. Check the status anyway so a hand-edited document
    // cannot smuggle a cancelled item into the week's finished count.
    const done = task.status !== 'cancelled' && inRange(task.doneAt, range)
    const cancelled = task.status === 'cancelled' && inRange(cancelledAtOf(task), range)

    if (created) {
      totals.created += 1
      dayOf(task.createdAt).created += 1
      for (const ref of workspaceRefs(task)) workspaceOf(task, ref).created += 1
    }
    if (started) {
      totals.started += 1
      dayOf(task.startedAt).started += 1
    }
    if (done) {
      totals.done += 1
      dayOf(task.doneAt).done += 1
      for (const ref of workspaceRefs(task)) workspaceOf(task, ref).done += 1
    }
    if (cancelled) totals.cancelled += 1

    const hasEvents = created || started || done || cancelled
    const aliveAtEnd = isAliveAtEnd(task, range)
    if (aliveAtEnd) totals.alive += 1

    // v4: the per-day half of the same question. An item counts on every day
    // whose end it survived — from the day it appeared, up to the day it was
    // finished — clipped to the range. Cancelled ended, so it never counts.
    if (Number.isFinite(task.createdAt) && task.createdAt <= range.end && task.status !== 'cancelled') {
      const from = Math.max(task.createdAt, range.start)
      const until = typeof task.doneAt === 'number' ? Math.min(task.doneAt, range.end) : range.end
      for (let ms = from; ms <= until; ms += DAY_MS) aliveDayOf(ms)
    }

    // v4: a row is one this period is *about* — something happened to it, or it
    // was still on the plate when the period ended. The second half is the 「老账」:
    // work nobody touched this week but that is still owed.
    if (!hasEvents && !aliveAtEnd) continue
    rows.push({
      id: task.id,
      title: task.title,
      status: task.status,
      createdAt: task.createdAt,
      startedAt: task.startedAt ?? null,
      doneAt: task.doneAt ?? null,
      workspacePath: task.workspacePath ?? '',
      sessions: Array.isArray(task.sessions) ? task.sessions.map((s) => ({ sessionId: s.sessionId, at: s.at, kind: s.kind })) : [],
      completion: completionOf(task),
      // v4: still unfinished at the end of the range (the row exists because of
      // it when `noEvents` is true).
      aliveAtEnd,
      // v4: the row is here only because of `aliveAtEnd` — nothing happened to
      // it inside the range. These carry no event counts anywhere else either.
      noEvents: !hasEvents,
      // Grouping only; stripped below before the row is handed out.
      _latest: Math.max(task.createdAt ?? 0, task.startedAt ?? 0, task.doneAt ?? 0, cancelled ? cancelledAtOf(task) : 0),
    })
  }

  // Newest activity first; the id breaks ties so the order is stable.
  rows.sort((a, b) => (b._latest - a._latest) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const row of rows) delete row._latest

  return {
    range: { from: range.from, to: range.to },
    totals,
    // `alive` is filled in here so the per-day stock and the per-day events are
    // joined in one place; days are still only the eventful ones.
    byDay: [...days.values()]
      .map((bucket) => ({ ...bucket, alive: aliveByDay.get(bucket.date) ?? 0 }))
      .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    byWorkspace: [...workspaces.values()].sort((a, b) => {
      const left = a.workspaceId ?? ''
      const right = b.workspaceId ?? ''
      return left < right ? -1 : left > right ? 1 : 0
    }),
    tasks: rows,
  }
}
