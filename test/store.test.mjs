import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore, emptyDoc, readDoc, writeDoc, StoreError } from '../lib/store.js'

const tempFile = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-'))
  return path.join(dir, 'tasks.json')
}

test('a missing file reads as an empty document', async () => {
  const file = await tempFile()
  assert.deepEqual(await readDoc(file), emptyDoc())
})

test('writeDoc writes atomically and leaves no temp file behind', async () => {
  const file = await tempFile()
  const doc = emptyDoc()
  doc.tasks.push({ id: 't_00000001', title: 'x' })
  await writeDoc(file, doc)
  const raw = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(raw.tasks.length, 1)
  const leftovers = (await readdir(path.dirname(file))).filter((n) => n.includes('.tmp'))
  assert.deepEqual(leftovers, [])
})

test('corrupt JSON refuses to load instead of starting over', async () => {
  const file = await tempFile()
  await writeFile(file, '{ not json')
  await assert.rejects(readDoc(file), (error) => error instanceof StoreError && error.code === 'store-corrupt')
})

test('a newer document version refuses to load', async () => {
  const file = await tempFile()
  await writeFile(file, JSON.stringify({ version: 99, tasks: [] }))
  await assert.rejects(readDoc(file), (error) => error.code === 'store-corrupt')
})

test('normalize drops records without an id or title but keeps the rest', async () => {
  const file = await tempFile()
  await writeFile(file, JSON.stringify({
    version: 1,
    tasks: [
      { id: 't_00000001', title: 'keep', status: 'nonsense' },
      { id: '', title: 'no id' },
      { id: 't_00000002', title: '' },
      { id: 't_00000003', title: 'also keep' },
    ],
  }))
  const doc = await readDoc(file)
  assert.deepEqual(doc.tasks.map((t) => t.id), ['t_00000001', 't_00000003'])
  assert.equal(doc.tasks[0].status, 'open')
  assert.deepEqual(doc.proposals, [])
  assert.deepEqual(doc.archived, [])
})

test('mutate applies every queued change instead of clobbering', async () => {
  const file = await tempFile()
  const store = createStore({ file })
  await Promise.all([
    store.mutate((doc) => { doc.tasks.push({ id: 't_00000001', title: 'a' }) }),
    store.mutate((doc) => { doc.tasks.push({ id: 't_00000002', title: 'b' }) }),
  ])
  const doc = await readDoc(file)
  assert.equal(doc.tasks.length, 2)
})

test('mutate releases the lock even when the callback throws', async () => {
  const file = await tempFile()
  const store = createStore({ file })
  await assert.rejects(store.mutate(() => { throw new Error('boom') }))
  await store.mutate((doc) => { doc.tasks.push({ id: 't_00000001', title: 'after' }) })
  assert.equal((await readDoc(file)).tasks.length, 1)
})

test('a lock held by another process fails as store-locked within the wait budget', async () => {
  const file = await tempFile()
  // A live lock nobody releases: the writer must give up, not hang.
  await writeFile(`${file}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }))
  const started = Date.now()
  await assert.rejects(
    createStore({ file }).mutate((doc) => { doc.tasks.push({ id: 't_00000001', title: 'x' }) }),
    (error) => error instanceof StoreError && error.code === 'store-locked',
  )
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 3_000 && elapsed < 10_000, `gave up after ${elapsed}ms`)
  assert.deepEqual(await readDoc(file), emptyDoc(), 'a refused write must not touch the document')
})

test('a stale lock is reclaimed and reported through the logger', async () => {
  const file = await tempFile()
  const warnings = []
  // Fresh mtime but the owner's own timestamp is ancient: content wins.
  await writeFile(`${file}.lock`, JSON.stringify({ pid: 999_999, at: Date.now() - 60_000 }))
  const store = createStore({ file, logger: { warn: (message) => warnings.push(message) } })
  await store.mutate((doc) => { doc.tasks.push({ id: 't_00000001', title: 'reclaimed' }) })
  assert.equal((await readDoc(file)).tasks.length, 1)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /回收陈旧锁/)
  assert.match(warnings[0], /pid 999999/)
})

test('a broken logger cannot break the lock, and a stale lock without readable content still reclaims', async () => {
  const file = await tempFile()
  // No usable `at`: falls back to mtime, which is old, so the lock is stale.
  await writeFile(`${file}.lock`, 'half-writ')
  const old = new Date(Date.now() - 60_000)
  await (await import('node:fs/promises')).utimes(`${file}.lock`, old, old)
  const logger = { warn: () => { throw new Error('logger exploded') } }
  await createStore({ file, logger }).mutate((doc) => { doc.tasks.push({ id: 't_00000001', title: 'ok' }) })
  assert.equal((await readDoc(file)).tasks.length, 1)
})

test('a lock whose content says `at: null` is not read as instantaneously stale', async () => {
  // `Number(null) === 0`：把内容里的 at 直接 Number() 一遍，会把任何外来锁当成
  // 1970 年出生、立刻回收。at 不是数字时必须回退到 mtime。
  const file = await tempFile()
  await writeFile(`${file}.lock`, JSON.stringify({ pid: 1, at: null }))
  const started = Date.now()
  await assert.rejects(
    createStore({ file }).mutate((doc) => { doc.tasks.push({ id: 't_00000001', title: 'x' }) }),
    (error) => error instanceof StoreError && error.code === 'store-locked',
    '新 mtime 的 {"at":null} 锁是活锁，不能被回收',
  )
  assert.ok(Date.now() - started >= 3_000, '等到 waitMs 才放弃，说明没有回收')
  assert.deepEqual(await readDoc(file), emptyDoc())
})

test('a store with no logger at all still reclaims a stale lock', async () => {
  const file = await tempFile()
  await writeFile(`${file}.lock`, JSON.stringify({ pid: 999_999, at: Date.now() - 60_000 }))
  await createStore({ file }).mutate((doc) => { doc.tasks.push({ id: 't_00000001', title: 'no logger' }) })
  assert.equal((await readDoc(file)).tasks.length, 1)
})

test('mutate creates the parent directory on the first write', async () => {
  // A root that exists, and a sub-path that does not: the shape of a real first
  // run, where nothing has created ~/.dsh/dsh-tasks/ yet.
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-'))
  const dir = path.join(root, 'fresh', 'nested')
  const file = path.join(dir, 'tasks.json')
  const store = createStore({ file })
  await store.mutate((doc) => { doc.tasks.push({ id: 't_00000001', title: 'first write' }) })
  const doc = await readDoc(file)
  assert.deepEqual(doc.tasks.map((t) => t.id), ['t_00000001'])
  const leftovers = (await readdir(dir)).filter((n) => n.includes('.lock') || n.includes('.tmp'))
  assert.deepEqual(leftovers, [])
})
