import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createService, resolveStoreFile } from '../lib/service.js'

const makeService = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-svc-'))
  const file = path.join(dir, 'tasks.json')
  const store = createStore({ file })
  const service = createService({ store, config: {} })
  return { service, file }
}

test('store path defaults under DSH_HOME', () => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/dsh-home-test'
  try {
    assert.equal(resolveStoreFile({ storePath: '' }), '/tmp/dsh-home-test/dsh-tasks/tasks.json')
    assert.equal(resolveStoreFile({ storePath: '/abs/path.json' }), '/abs/path.json')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('create then list round-trips through the store', async () => {
  const { service, file } = await makeService()
  const created = await service.create({ title: '写周报' })
  assert.equal(created.status, 'open')
  const listed = await service.list({})
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, created.id)
  const raw = JSON.parse(await (await import('node:fs/promises')).readFile(file, 'utf8'))
  assert.equal(raw.tasks.length, 1)
})

test('list filters by status, workspace and text', async () => {
  const { service } = await makeService()
  await service.create({ title: '登录态过期', workspaceId: 'w1' })
  const done = await service.create({ title: '已完成的事', workspaceId: 'w2' })
  await service.setStatus(done.id, 'done')
  assert.equal((await service.list({ status: 'open' })).length, 1)
  assert.equal((await service.list({ workspaceId: 'w2' })).length, 1)
  assert.equal((await service.list({ q: '登录' })).length, 1)
  assert.equal((await service.list({ status: 'done' })).length, 1)
})

test('a proposal is the agent door: it never becomes a task by itself', async () => {
  const { service } = await makeService()
  const proposal = await service.propose({ title: 'x', sessionId: 's1', cwd: '/w' })
  assert.equal(proposal.state, 'pending')
  assert.equal((await service.list({})).length, 0, '提案不能直接变成工作项')
  const task = await service.acceptProposal(proposal.id)
  assert.equal(task.createdBy, 'human')
  assert.equal((await service.list({})).length, 1)
  assert.equal((await service.listProposals({ state: 'pending' })).length, 0)
})

test('a full claim → confirm cycle keeps the gate', async () => {
  const { service } = await makeService()
  const task = await service.create({ title: '做一件事' })
  const claimed = await service.claimComplete(task.id, { summary: '做完了', sessionId: 's1' })
  assert.equal(claimed.status, 'open')
  assert.equal((await service.list({ status: 'done' })).length, 0)
  const confirmed = await service.confirmComplete(task.id)
  assert.equal(confirmed.status, 'done')
  assert.equal(confirmed.completion.summary, '做完了')
})

test('unknown ids fail with not-found instead of throwing raw', async () => {
  const { service } = await makeService()
  await assert.rejects(service.get('t_deadbeef'), (e) => e.code === 'not-found')
})

test('config.activityLimit reaches the model through every service method', async () => {
  // 服务层只要停止转发 activityLimit，进 activity 的条数就会回落到默认的 50 而无人
  // 发现：这里从 createService 的配置一路验到落盘的那条记录。
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-svc-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: { activityLimit: 5 } })
  const task = await service.create({ title: '限量' })
  for (let i = 1; i <= 8; i += 1) await service.note(task.id, `n${i}`)
  const stored = await service.get(task.id)
  assert.equal(stored.activity.length, 5)
  assert.equal(stored.activity.at(-1).summary, 'n8', '保留的是最新的几条')
  assert.equal(stored.activity[0].summary, 'n4')
})

test('a read does not queue behind a write that is waiting for the lock', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-svc-'))
  const file = path.join(dir, 'tasks.json')
  const store = createStore({ file })
  const service = createService({ store, config: {} })
  await service.create({ title: '已存在的一条' })
  // 另一个进程正持着锁：写要等满 waitMs（4s）才会以 store-locked 放弃。
  await (await import('node:fs/promises')).writeFile(`${file}.lock`, JSON.stringify({ pid: 1, at: Date.now() }))

  // 结局不重要（拿不到锁就拒绝，拿到了就成功），只有 list 不能被它拖住。
  const write = service.create({ title: '排队中的写入' }).catch((error) => error)
  const started = Date.now()
  const listed = await service.list({})
  const elapsed = Date.now() - started
  assert.equal(listed.length, 1, '读到的仍是文档里已经写好的内容')
  assert.ok(elapsed < 500, `list 被写链拖住了 ${elapsed}ms`)
  await write
})

test('a bad actor is a rejection, not a synchronous throw', async () => {
  const { service } = await makeService()
  const task = await service.create({ title: '检查 actor 通道' })
  // 路由会写 `try { await service.x(...) } catch`：同步抛会漏接成未捕获异常。
  await assert.rejects(service.patch(task.id, {}, 'robot'), (e) => e.code === 'bad-request')
  await assert.rejects(service.setItems(task.id, [], 'robot'), (e) => e.code === 'bad-request')
  await assert.rejects(service.linkSession(task.id, 's1', 'robot'), (e) => e.code === 'bad-request')
  await assert.rejects(service.note(task.id, '进展', 'robot'), (e) => e.code === 'bad-request')
  // 拒绝的调用不能留下写入痕迹。
  const stored = await service.get(task.id)
  assert.equal(stored.activity.length, 1)
  assert.equal(stored.sessions.length, 0)
})

// ------------------------------------------------------------ v1: 开工记账

test('start records the launch the client already made', async () => {
  const { service } = await makeService()
  const task = await service.create({ title: '开工的事', workspaceId: 'w_1' })
  assert.equal(task.status, 'open')
  // 会话由客户端建好后把 id 交进来；Host 这边只负责记账。
  const started = await service.start(task.id, 's9')
  assert.equal(started.status, 'doing')
  assert.ok(Number.isFinite(started.startedAt), 'startedAt 必须是时间戳')
  assert.deepEqual(started.sessions.map((s) => [s.sessionId, s.kind]), [['s9', 'launch']])
  assert.equal(started.updatedBy, 'human')
  assert.equal(started.activity.at(-1).kind, 'started')

  // 落盘了：重新读一次还是 doing。
  const stored = await service.get(task.id)
  assert.equal(stored.status, 'doing')
  assert.equal(stored.sessions[0].sessionId, 's9')
})

test('start is human-only by construction, and a bad id writes nothing', async () => {
  const { service } = await makeService()
  const task = await service.create({ title: '开工的事' })
  // 这条路没有 actor 参数可传：脚本上传进来的东西改不了状态。
  assert.equal(service.start.length, 2, 'service.start(id, sessionId) 只收两个参数')
  await assert.rejects(service.start('t_deadbeef', 's1'), (e) => e.code === 'not-found')
  await assert.rejects(service.start(task.id, ''), (e) => e.code === 'bad-request')
  const stored = await service.get(task.id)
  assert.equal(stored.status, 'open', '失败的开工不能留下 doing')
  assert.equal(stored.sessions.length, 0)
  assert.equal(stored.activity.length, 1)
})

test('report defaults to the last 7 days, measured from the injected clock', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-svc-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  // 固定时钟：缺省区间必须由注入的 now 算出来，读真实时钟会让这条测试随时钟漂。
  const fixed = Date.parse('2026-11-22T12:00:00.000Z')
  const service = createService({ store, config: {}, now: () => fixed })
  const report = await service.report()
  // 7 个 UTC 日，含今天（按 UTC 日切，与测试机时区无关）。
  assert.deepEqual(report.range, { from: '2026-11-16', to: '2026-11-22' })
})

// ------------------------------------------------------- v2: 取消挂载会话

test('unlinkSession has the same shape as linkSession: (id, sessionId), no actor entry', async () => {
  const { service } = await makeService()
  // 与 `service.start` 同一条纪律：这条写只能由人点出来的按钮发起，脚本没有
  // actor 参数可传。
  assert.equal(typeof service.linkSession, 'function')
  assert.equal(service.unlinkSession.length, 2, 'service.unlinkSession(id, sessionId) 只收两个参数')
  const task = await service.create({ title: '挂过会话的' })
  const linked = await service.linkSession(task.id, 's1')
  assert.deepEqual(linked.sessions.map((s) => s.sessionId), ['s1'])
  const unlinked = await service.unlinkSession(task.id, 's1')
  assert.deepEqual(unlinked.sessions, [])
  assert.equal(unlinked.updatedBy, 'human')
  assert.equal(unlinked.activity.at(-1).kind, 'unlinked')
  // 落盘了：重新读一次还是没有这个会话。
  const stored = await service.get(task.id)
  assert.deepEqual(stored.sessions, [])
})

test('unlinkSession is idempotent over the service and a missing task rejects 404', async () => {
  const { service } = await makeService()
  const task = await service.create({ title: 'a' })
  await service.linkSession(task.id, 's1')
  const once = await service.unlinkSession(task.id, 's1')
  const twice = await service.unlinkSession(task.id, 's1')
  assert.equal(twice.updatedAt, once.updatedAt, '重复取消不改 updatedAt')
  assert.equal(twice.activity.filter((a) => a.kind === 'unlinked').length, 1)
  await assert.rejects(service.unlinkSession('t_deadbeef', 's1'), (e) => e.code === 'not-found')
})
