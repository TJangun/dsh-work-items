/**
 * Due dates: one answer to 「这条到期了吗」, and the list of items worth
 * reminding someone about.
 *
 * Pure. No filesystem, no clock — `now` comes from the caller, so the same
 * document always answers the same way. The panel asks through
 * `GET /due?now=<ms>` (v3 Task 2) rather than keeping a second copy of these
 * rules in the client bundle, so the 口径 has exactly one home.
 *
 * 口径 (v3 plan, Task 1):
 *
 *  - No usable `dueAt` (`null`, `''`, unparseable, a number, an object) →
 *    `'none'`. These records are hand-editable; a bad date is a *missing* date,
 *    never an exception.
 *  - `done` / `cancelled` → `'none'`, always. A finished thing is not late.
 *  - `dueAt <  now`            → `'overdue'`   (`overdueMs = now - dueAt`)
 *  - `now <= dueAt <= now + soonMs` → `'today'`  — **`dueAt === now` is today,
 *    not overdue**: the due moment is the deadline, not one millisecond past it.
 *  - `dueAt >  now + soonMs`   → `'upcoming'`
 *
 * A deadline is a *date* — people fill in 「哪天到期」 — so a bare ISO date
 * (`2026-11-26`, no time part) means that day ends at `2026-11-26 23:59:59.999`
 * **in the local time zone**, the zone the person typed the date in. It stays
 * `'today'` for the whole day and only turns `'overdue'` after local midnight.
 * Comparing it as UTC midnight instead would have made it late from 08:00 in
 * UTC+8, which is a whole day of lies. Anything with a time part
 * (`2026-11-26T02:00:00Z`) keeps the plain instant semantics below.
 *
 * The local-time construction reads no clock — it only turns a written date
 * into a number — so `dueState` stays a pure function of its arguments.
 *
 * `leadMs` only decides **when an item starts being reminded about**, never what
 * state it is in: with `leadMs = 48h`, an item due tomorrow enters the list while
 * its state honestly says `'upcoming'`. Reporting it as overdue would be a lie,
 * and the panel's own wording would then be wrong.
 *
 * @module dsh-tasks/due
 */

const HOUR_MS = 3_600_000

/** How far ahead 今天 reaches by default. */
export const DEFAULT_SOON_MS = 24 * HOUR_MS

/** Every answer `dueState` can give, most-alarming-last. */
export const DUE_STATES = Object.freeze(['none', 'upcoming', 'today', 'overdue'])

const DONE_OR_CANCELLED = new Set(['done', 'cancelled'])

/**
 * A finished item: `done` or `cancelled`. Tolerates anything (a `null` task, a
 * missing status) because it is called on records read back from disk.
 */
export function isDoneOrCancelled(task) {
  return task !== null && typeof task === 'object' && DONE_OR_CANCELLED.has(task.status)
}

/**
 * `YYYY-MM-DD` and nothing else: a date the person picked, not a moment.
 *
 * Deliberately strict — `2026-11` or `2026-11-26 00:00` are not "the day", and
 * guessing what they meant would make the rule harder to explain than letting
 * `Date.parse` answer alone.
 */
const PLAIN_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * The last millisecond of a plain date, in the local time zone.
 *
 * Local — not UTC — because the date was written by someone looking at their
 * own calendar. Reads no clock: `new Date(y, m, d)` is arithmetic on the
 * arguments, which is why this stays pure.
 */
function endOfLocalDay(date) {
  const match = PLAIN_DATE.exec(date)
  if (match === null) return null
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const last = new Date(year, month - 1, day, 23, 59, 59, 999)
  // 2026-02-30 rolls over to March in JS. A date that does not exist is not a
  // deadline for "some other day": treat it as unusable, never as a guess.
  if (last.getFullYear() !== year || last.getMonth() !== month - 1 || last.getDate() !== day) return null
  return last.getTime()
}

/**
 * Epoch ms of a `dueAt` value, or `null` when there is no usable one.
 *
 * Only strings count — the model writes `null` or a string, so a number or an
 * object in the field means the document was edited by hand, and treating it as
 * an absence is both safer and easier to explain than guessing.
 *
 * A plain `YYYY-MM-DD` answers the end of that local day (see the module
 * comment); anything else answers its own instant via `Date.parse`.
 */
export function dueMsOf(task) {
  const raw = task !== null && typeof task === 'object' ? task.dueAt : undefined
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (PLAIN_DATE.test(trimmed)) return endOfLocalDay(trimmed)
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : null
}

const finiteOr = (value, fallback) => (Number.isFinite(value) ? value : fallback)

/**
 * Which of the four states a task is in right now.
 *
 * @param {object} task a `doc.tasks` entry
 * @param {{ now: number, soonMs?: number }} options
 * @returns {'none' | 'upcoming' | 'today' | 'overdue'}
 */
export function dueState(task, { now, soonMs = DEFAULT_SOON_MS } = {}) {
  if (isDoneOrCancelled(task)) return 'none'
  const dueMs = dueMsOf(task)
  if (dueMs === null) return 'none'
  // A missing `now` cannot be read from the clock, so nothing is due yet —
  // refusing to guess beats an arbitrary answer.
  if (!Number.isFinite(now)) return 'none'
  if (dueMs < now) return 'overdue'
  if (dueMs <= now + finiteOr(soonMs, DEFAULT_SOON_MS)) return 'today'
  return 'upcoming'
}

/** Milliseconds late; `0` for anything not yet past its deadline. */
const overdueMsOf = (task, now) => {
  const dueMs = dueMsOf(task)
  return dueMs !== null && Number.isFinite(now) && dueMs < now ? now - dueMs : 0
}

/**
 * The items a person should be reminded about, most urgent first.
 *
 * Only live items (`open` / `doing`) with a usable `dueAt` qualify. An item
 * enters when it is overdue or due within `leadMs` (`0` by default: only after
 * it is late). `state` is always the honest `dueState`, whatever `leadMs` is.
 *
 * Ordering is by `dueAt` ascending, then by `id`, so the list is stable across
 * calls and independent of the input order.
 *
 * @param {object[]} tasks
 * @param {{ now: number, leadMs?: number, soonMs?: number }} options
 * @returns {{ id: string, title: string, dueAt: string, state: string, overdueMs: number }[]}
 */
export function dueReminders(tasks, { now, leadMs = 0, soonMs = DEFAULT_SOON_MS } = {}) {
  if (!Array.isArray(tasks)) return []
  const lead = Math.max(0, finiteOr(leadMs, 0))
  const items = []

  for (const task of tasks) {
    // The status gate is re-checked here rather than trusting `dueState` alone:
    // `dueReminders` is the reminder list, and it must not depend on the other
    // function's internal rules to stay free of finished items.
    if (task === null || typeof task !== 'object') continue
    if (task.status !== 'open' && task.status !== 'doing') continue
    const dueMs = dueMsOf(task)
    if (dueMs === null) continue
    if (!Number.isFinite(now)) continue
    if (dueMs - lead > now) continue

    items.push({
      id: task.id,
      title: task.title ?? '',
      dueAt: task.dueAt,
      state: dueState(task, { now, soonMs }),
      overdueMs: overdueMsOf(task, now),
      // Sorting only; stripped below so callers never see it.
      _dueMs: dueMs,
    })
  }

  items.sort((a, b) => (a._dueMs - b._dueMs) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const item of items) delete item._dueMs
  return items
}
