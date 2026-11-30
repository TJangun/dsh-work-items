/**
 * dsh-tasks storage.
 *
 * One JSON document, written atomically, mutated through one promise chain and
 * one lock file. The rules that matter:
 *
 *  - a crash leaves either the old file or the new file, never half of either;
 *  - two writers (tool call, panel save, second Host process) cannot interleave;
 *  - an unreadable document refuses writes rather than silently starting over.
 *
 * @module dsh-tasks/store
 */

import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import path from 'node:path'

export const STORE_VERSION = 1

/** Seconds after which a lock left by a dead process may be reclaimed. */
const LOCK_STALE_MS = 10_000

/** Failure with a machine-readable code. */
export class StoreError extends Error {
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'StoreError'
    this.code = code
    Object.assign(this, extra)
  }
}

export function emptyDoc() {
  return { version: STORE_VERSION, tasks: [], proposals: [], archived: [] }
}

const STATUSES = new Set(['open', 'doing', 'done', 'cancelled'])

/** Keep what is usable, drop what is not; never throw for a single bad record. */
function normalizeTask(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id : ''
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (id === '' || title === '') return null
  return {
    ...raw,
    id,
    title,
    description: typeof raw.description === 'string' ? raw.description : '',
    status: STATUSES.has(raw.status) ? raw.status : 'open',
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t) => typeof t === 'string') : [],
    sessions: Array.isArray(raw.sessions) ? raw.sessions.filter((s) => s && typeof s.sessionId === 'string') : [],
    items: Array.isArray(raw.items) ? raw.items.filter((i) => i && typeof i.id === 'string') : [],
    activity: Array.isArray(raw.activity) ? raw.activity : [],
  }
}

function normalizeProposal(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id : ''
  const title = typeof raw.title === 'string' ? raw.title.trim() : ''
  if (id === '' || title === '') return null
  return {
    ...raw,
    id,
    title,
    description: typeof raw.description === 'string' ? raw.description : '',
    state: ['pending', 'accepted', 'dismissed'].includes(raw.state) ? raw.state : 'pending',
  }
}

/** @returns {{ version: number, tasks: object[], proposals: object[], archived: object[] }} */
export function normalizeDoc(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new StoreError('store-corrupt', '', { reason: 'document is not an object' })
  }
  if (raw.version !== undefined && Number.isInteger(raw.version) && raw.version > STORE_VERSION) {
    throw new StoreError('store-corrupt', '', {
      reason: `document version ${raw.version} is newer than this plugin understands (${STORE_VERSION})`,
    })
  }
  return {
    version: STORE_VERSION,
    tasks: Array.isArray(raw.tasks) ? raw.tasks.map(normalizeTask).filter(Boolean) : [],
    proposals: Array.isArray(raw.proposals) ? raw.proposals.map(normalizeProposal).filter(Boolean) : [],
    archived: Array.isArray(raw.archived) ? raw.archived.filter((a) => a && typeof a.id === 'string') : [],
  }
}

export async function readDoc(file) {
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyDoc()
    throw new StoreError('store-unreadable', '', { reason: String(error?.message ?? error) })
  }
  if (text.trim() === '') return emptyDoc()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new StoreError('store-corrupt', '', { reason: `invalid JSON: ${String(error?.message ?? error)}` })
  }
  return normalizeDoc(parsed)
}

/** Write through a temp file + fsync + rename, so a crash never splits the document. */
export async function writeDoc(file, doc) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const text = JSON.stringify({ ...doc, version: STORE_VERSION }, null, 2)
  const handle = await open(tmp, 'w')
  try {
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
  } catch (error) {
    // A failed write (ENOSPC, permission change) must not leave a tmp file that
    // nothing will ever collect.
    try { await handle.close() } catch { /* already closed */ }
    try { await unlink(tmp) } catch { /* never created, or already gone */ }
    throw error
  }
  await rename(tmp, file)
}

/** Warn through the logger when it can warn; logging must never break the lock. */
function warn(logger, message) {
  try { logger?.warn?.(message) } catch { /* a broken logger is not an error */ }
}

/**
 * Read a lock's owner and age. The timestamp its owner wrote wins; mtime is the
 * fallback when the content is unreadable, unparsable or its `at` is not a
 * number (`Number(null)` is 0, which would read as "born in 1970" and make any
 * foreign lock instantly reclaimable).
 */
async function lockInfo(lock, now) {
  const info = await stat(lock)
  let body = null
  try {
    body = JSON.parse(await readFile(lock, 'utf8'))
  } catch { /* empty, half-written or not JSON: fall back to mtime */ }
  const born = typeof body?.at === 'number' && Number.isFinite(body.at) ? body.at : info.mtimeMs
  return { pid: body?.pid ?? null, ageMs: now() - born }
}

async function acquireLock(file, { waitMs = 4000, now, logger } = {}) {
  const lock = `${file}.lock`
  const deadline = Date.now() + waitMs
  for (;;) {
    // One deadline for every branch below, including `continue`.
    if (Date.now() > deadline) {
      throw new StoreError('store-locked', '', { reason: `lock ${lock} is held` })
    }
    try {
      const handle = await open(lock, 'wx')
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: now() }), 'utf8')
      await handle.close()
      return async () => { try { await unlink(lock) } catch { /* already gone */ } }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      // Reclaim a lock whose owner died. The owner's timestamp is the best
      // signal; mtime is the fallback when the content is unreadable.
      let stale = false
      let info = null
      // Narrow try: only the lock probe belongs here, so a logger that throws
      // cannot be mistaken for "the lock vanished".
      try {
        info = await lockInfo(lock, now)
      } catch { /* the lock vanished between open and stat: retry from the top */ }
      if (info && info.ageMs > LOCK_STALE_MS) {
        stale = true
        warn(logger, `dsh-tasks: 回收陈旧锁 ${lock}（pid ${info.pid ?? 'unknown'}，已过期 ${Math.round(info.ageMs)}ms）`)
      }
      if (stale) { try { await unlink(lock) } catch { /* someone else reclaimed it */ } }
      else await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
}

/**
 * One store per plugin instance. `mutate` serializes every write inside this
 * process and guards it with a lock file against other processes.
 *
 * `read` deliberately does not join that chain: a write stuck waiting on another
 * process's lock (up to `waitMs`) would otherwise make every `list` / `get` /
 * `proposals` wait for it too. Reading without the lock is safe because
 * `writeDoc` publishes the document with an atomic rename — a reader sees the
 * old file or the new one, never half of either.
 */
export function createStore({ file, logger, now = () => Date.now() }) {
  let chain = Promise.resolve()
  const enqueue = (task) => {
    const next = chain.then(task, task)
    // Keep the chain alive after a failure; the caller still sees the rejection.
    chain = next.then(() => undefined, () => undefined)
    return next
  }
  return {
    read: () => readDoc(file),
    mutate: (fn) => enqueue(async () => {
      // The lock lives in the same directory as the document, so the directory
      // has to exist before we try to take it. On a first run nothing has
      // created it yet, and `open(lock, 'wx')` would fail with a bare ENOENT.
      await mkdir(path.dirname(file), { recursive: true })
      const release = await acquireLock(file, { now, logger })
      try {
        const doc = await readDoc(file)
        const value = fn(doc)
        // Always write: every service mutation returns its result object, so a
        // `value === undefined` heuristic would silently skip the save.
        await writeDoc(file, doc)
        return value
      } finally {
        await release()
      }
    }),
  }
}
