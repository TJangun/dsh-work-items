import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createStore } from '../lib/store.js'
import { createService } from '../lib/service.js'
import { createTools, originOf, selectTools, TOOL_NAMES, TOOL_GROUPS, resolveWorkspace } from '../lib/tools.js'

const root = path.dirname(fileURLToPath(import.meta.url)) + '/..'

// ---------------------------------------------------------------- fixtures

const makeService = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-tools-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  return createService({ store, config: {} })
}

/** A calling agent exactly as the Host hands it to `execute(args, exec)`. */
const execAt = (cwd, id = 's1') => ({ agent: { id, session: { header: { cwd } } } })
const EXEC = execAt('/work/a')

/** The definition by name; a missing one is a test bug, not a condition. */
const tool = (defs, name) => {
  const found = defs.find((d) => d.name === name)
  assert.ok(found !== undefined, `没有工具 ${name}`)
  return found
}
const call = (defs, name, args, exec = EXEC) => tool(defs, name).execute(args, exec)

/** Every call of `method` on the service, so "no other write" can be asserted. */
function spyService(service) {
  const calls = new Map()
  const wrapped = {}
  for (const [key, value] of Object.entries(service)) {
    if (typeof value !== 'function') continue
    wrapped[key] = (...args) => {
      calls.set(key, (calls.get(key) ?? 0) + 1)
      return value(...args)
    }
  }
  return { service: wrapped, calls, count: (name) => calls.get(name) ?? 0 }
}

// ---------------------------------------------------------------- originOf

test('originOf reads the calling agent cwd and session id', () => {
  assert.deepEqual(originOf(EXEC), { cwd: '/work/a', sessionId: 's1' })
})

test('originOf survives a missing or malformed exec instead of throwing', () => {
  // The Host may call a tool with no agent at all (a scripted run, a test):
  // "unknown origin" is a valid answer, an exception is not.
  for (const bad of [undefined, null, {}, { agent: {} }, { agent: null }, { agent: { session: null } }, 'nope', 42]) {
    assert.deepEqual(originOf(bad), { cwd: '', sessionId: '' }, JSON.stringify(bad))
  }
  // A getter that throws is still not our exception to raise.
  const hostile = {
    get agent() { throw new Error('boom') },
  }
  assert.deepEqual(originOf(hostile), { cwd: '', sessionId: '' })
})

// ---------------------------------------------------------------- shape

test('every definition is register-shaped: object parameters and a render function', () => {
  const defs = createTools({ list: async () => [] })
  assert.equal(defs.length, TOOL_NAMES.length)
  assert.deepEqual(defs.map((d) => d.name), [...TOOL_NAMES], 'order is the registration order')
  for (const definition of defs) {
    assert.equal(typeof definition.name, 'string')
    assert.ok(definition.description.length > 20, `${definition.name} 的描述太短`)
    assert.equal(definition.parameters.type, 'object', definition.name)
    assert.equal(definition.parameters.additionalProperties, false, definition.name)
    assert.ok(Array.isArray(definition.parameters.required), definition.name)
    assert.equal(typeof definition.execute, 'function', definition.name)
    assert.ok(Number.isFinite(definition.timeoutMs) && definition.timeoutMs > 0, definition.name)
    assert.equal(typeof definition.isConcurrencySafe, 'function', definition.name)
    assert.equal(typeof definition.output?.schema?.type, 'string', definition.name)
    assert.equal(typeof definition.output.render, 'function', definition.name)
    // Only the supported subset, so the Host's validator accepts it verbatim.
    const keywords = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default', 'examples'])
    const walk = (node) => {
      if (node === null || typeof node !== 'object') return
      for (const key of Object.keys(node)) {
        assert.ok(keywords.has(key), `${definition.name}: 不支持的关键字 ${key}`)
      }
      for (const child of Object.values(node.properties ?? {})) walk(child)
      if (node.items !== undefined) walk(node.items)
      for (const child of node.oneOf ?? []) walk(child)
    }
    walk(definition.parameters)
    walk(definition.output.schema)
  }
})

test('every render answers non-empty text blocks and survives a failed result', () => {
  const defs = createTools({})
  for (const definition of defs) {
    const failure = { ok: false, code: 'bad-request', message: '试一下' }
    const blocks = definition.output.render({}, failure)
    assert.ok(Array.isArray(blocks) && blocks.length > 0, definition.name)
    for (const block of blocks) {
      assert.equal(block.type, 'text', definition.name)
      assert.equal(typeof block.text, 'string', definition.name)
    }
    assert.match(blocks.map((b) => b.text).join('\n'), /试一下/, `${definition.name} 的失败文案丢了原因`)
  }
})

test('no tool can name a human-only operation, and every name carries the task_ prefix', () => {
  const defs = createTools({})
  assert.deepEqual(defs.map((d) => d.name), [
    'task_propose', 'task_list', 'task_get', 'task_update',
    'task_note', 'task_complete', 'task_link_session', 'task_report',
  ])
  // The model reads descriptions, so the one constraint that matters must be in them.
  const propose = tool(defs, 'task_propose').description
  assert.match(propose, /不能创建|不创建|不会创建/)
})

// ---------------------------------------------------------------- propose

test('task_propose only proposes: the service never sees a create', async () => {
  const base = await makeService()
  const { service, count } = spyService(base)
  const defs = createTools(service)
  const value = await call(defs, 'task_propose', { title: '整理周报模板', reason: '要跨三次会话' })
  assert.equal(value.ok, true)
  assert.match(value.proposalId, /^p_/)
  assert.match(value.message, /等待用户/)
  assert.equal(count('propose'), 1)
  assert.equal(count('create'), 0, 'Agent 提案绝不能创建工作项')
  assert.equal(count('acceptProposal'), 0)
  assert.equal(count('setStatus'), 0)

  const proposals = await base.listProposals({ state: 'pending' })
  assert.equal(proposals.length, 1)
  assert.equal(proposals[0].title, '整理周报模板')
  assert.equal(proposals[0].reason, '要跨三次会话')
  assert.equal((await base.list({})).length, 0, '提案不是工作项')
})

test('task_propose records where it came from', async () => {
  const service = await makeService()
  const defs = createTools(service)
  await call(defs, 'task_propose', { title: 'A', reason: 'r' }, execAt('/work/a', 's9'))
  const [proposal] = await service.listProposals({ state: 'pending' })
  assert.equal(proposal.sessionId, 's9')
  assert.equal(proposal.cwd, '/work/a')
})

test('task_propose binds the workspace from the caller cwd, exact match first', async () => {
  const service = await makeService()
  const registry = {
    list: () => [
      { id: 'w1', path: '/work/a', title: 'A' },
      { id: 'w2', path: '/work', title: 'Root' },
    ],
  }
  const defs = createTools(service, { workspaceRegistry: registry })
  const value = await call(defs, 'task_propose', { title: 'B', reason: 'r' }, execAt('/work/a'))
  assert.equal(value.ok, true)
  const [proposal] = await service.listProposals({ state: 'pending' })
  assert.equal(proposal.workspaceId, 'w1')
  assert.equal(proposal.workspacePath, '/work/a')
})

test('task_propose falls back to the longest prefix, then to no binding', async () => {
  const service = await makeService()
  const registry = {
    list: () => [
      { id: 'w1', path: '/work' },
      { id: 'w2', path: '/work/project' },
    ],
  }
  const defs = createTools(service, { workspaceRegistry: registry })
  await call(defs, 'task_propose', { title: 'deep', reason: 'r' }, execAt('/work/project/src/lib'))
  await call(defs, 'task_propose', { title: 'outside', reason: 'r' }, execAt('/elsewhere'))
  await call(defs, 'task_propose', { title: 'nested-name', reason: 'r' }, execAt('/work/projectile'))
  const proposals = await service.listProposals({ state: 'pending' })
  const byTitle = (title) => proposals.find((p) => p.title === title)
  assert.equal(byTitle('deep').workspaceId, 'w2', '最长前缀')
  assert.equal(byTitle('deep').workspacePath, '/work/project')
  assert.equal(byTitle('outside').workspaceId, null, '匹配不到就不绑')
  // `/work/projectile` 不是 `/work/project` 下面的路径：前缀必须落在分隔符上。
  assert.equal(byTitle('nested-name').workspaceId, 'w1')
})

test('task_propose without a workspaceRegistry binds nothing and does not throw', async () => {
  const service = await makeService()
  const defs = createTools(service)
  const value = await call(defs, 'task_propose', { title: 'C', reason: 'r' })
  assert.equal(value.ok, true)
  const [proposal] = await service.listProposals({ state: 'pending' })
  assert.equal(proposal.workspaceId, null)
  // A registry that is there but broken must behave the same way.
  const broken = createTools(service, { workspaceRegistry: { list: () => { throw new Error('down') } } })
  const second = await call(broken, 'task_propose', { title: 'D', reason: 'r' })
  assert.equal(second.ok, true)
})

test('tools see a workspaceRegistry that activates after the tool set was created', async () => {
  const service = await makeService()
  // DSH 0.3 里 workspaceRegistry 的初始化排在工具注册之后才完成。注册那一刻
  // 查不到，不代表这次会话永远认不出工作区：每次调用都要重新读当前的服务。
  let current
  const defs = createTools(service, { workspaceRegistry: () => current })

  const before = await call(defs, 'task_propose', { title: 'early', reason: 'r' }, execAt('/work/a'))
  assert.equal(before.ok, true)
  let proposals = await service.listProposals({ state: 'pending' })
  assert.equal(proposals.find((p) => p.title === 'early').workspaceId, null)

  current = { list: () => [{ id: 'w1', path: '/work/a', title: 'A' }] }
  const after = await call(defs, 'task_propose', { title: 'late', reason: 'r' }, execAt('/work/a'))
  assert.equal(after.ok, true)
  proposals = await service.listProposals({ state: 'pending' })
  assert.equal(proposals.find((p) => p.title === 'late').workspaceId, 'w1')
  assert.equal(proposals.find((p) => p.title === 'late').workspacePath, '/work/a')
})

test('task_propose takes an explicit workspaceId over the cwd lookup', async () => {
  const service = await makeService()
  const registry = { list: () => [{ id: 'w1', path: '/work/a' }, { id: 'w9', path: '/work/other' }] }
  const defs = createTools(service, { workspaceRegistry: registry })
  await call(defs, 'task_propose', { title: 'E', reason: 'r', workspaceId: 'w9' }, execAt('/work/a'))
  const [proposal] = await service.listProposals({ state: 'pending' })
  assert.equal(proposal.workspaceId, 'w9')
  assert.equal(proposal.workspacePath, '/work/other')
})

test('resolveWorkspace never throws on a missing or malformed registry', () => {
  for (const registry of [undefined, null, { list: () => null }, { list: () => 'nope' }, {}, { list: () => { throw new Error('x') } }]) {
    assert.deepEqual(resolveWorkspace(registry, '/work/a'), { workspaceId: null, workspacePath: '' }, JSON.stringify(registry))
  }
  assert.deepEqual(resolveWorkspace({ list: () => [{ path: '/work/a' }] }, ''), { workspaceId: null, workspacePath: '' })
})

// ---------------------------------------------------------------- list

test('task_list returns compact rows without the activity trail', async () => {
  const service = await makeService()
  const task = await service.create({ title: '写周报', workspacePath: '/work/a' })
  await service.patch(task.id, { description: '描述' }, 'human')
  await service.setItems(task.id, [{ text: '收数据', doneAt: Date.now(), doneBy: 'agent' }, { text: '写正文' }], 'agent')
  const defs = createTools(service)
  const value = await call(defs, 'task_list', {})
  assert.equal(value.count, 1)
  const [row] = value.tasks
  assert.deepEqual(Object.keys(row).sort(), [
    'createdAt', 'doneAt', 'id', 'itemProgress', 'reviewPending', 'startedAt', 'status', 'title', 'workspacePath', 'workspaces',
  ])
  // 多工作区字段跟着行一起出去：模型要能看见"这条横跨哪几个项目"。
  assert.deepEqual(row.workspaces, [])
  assert.equal(row.id, task.id)
  assert.equal(row.title, '写周报')
  assert.equal(row.workspacePath, '/work/a')
  assert.deepEqual(row.itemProgress, { done: 1, total: 2 })
  assert.equal(row.reviewPending, false)
})

test('task_list defaults to the active set, accepts status/workspace/q and a capped limit', async () => {
  const service = await makeService()
  const open = await service.create({ title: 'alpha 待办' })
  const doing = await service.create({ title: 'beta 进行中' })
  await service.setStatus(doing.id, 'doing')
  const done = await service.create({ title: 'gamma 已完成' })
  await service.setStatus(done.id, 'done')
  const elsewhere = await service.create({ title: 'delta', workspaceId: 'w9' })
  const defs = createTools(service)

  const active = await call(defs, 'task_list', {})
  assert.deepEqual(active.tasks.map((t) => t.id).sort(), [open.id, doing.id, elsewhere.id].sort())

  assert.deepEqual((await call(defs, 'task_list', { status: 'done' })).tasks.map((t) => t.id), [done.id])
  assert.deepEqual((await call(defs, 'task_list', { status: 'all' })).count, 4)
  assert.deepEqual((await call(defs, 'task_list', { workspaceId: 'w9' })).tasks.map((t) => t.id), [elsewhere.id])
  assert.deepEqual((await call(defs, 'task_list', { q: 'beta' })).tasks.map((t) => t.id), [doing.id])

  const capped = await call(defs, 'task_list', { status: 'all', limit: 999 })
  assert.equal(capped.count, 4)
  assert.equal(capped.limit, 50, 'limit 上限 50')
  assert.equal((await call(defs, 'task_list', { status: 'all', limit: 2 })).count, 2)
  assert.equal((await call(defs, 'task_list', {})).limit, 20, '默认 20')
})

test('task_list marks a pending agent claim, so a claim never reads as settled', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'claimed' })
  await service.claimComplete(task.id, { summary: '写完了' })
  const defs = createTools(service)
  const [row] = (await call(defs, 'task_list', {})).tasks
  assert.equal(row.reviewPending, true)
  assert.equal(row.status, 'open')
  const rendered = tool(defs, 'task_list').output.render({}, await call(defs, 'task_list', {}))
  assert.match(rendered[0].text, /待确认/)
})

test('task_list render is readable: one dash line per item with its id', async () => {
  const service = await makeService()
  const task = await service.create({ title: '写周报' })
  const defs = createTools(service)
  const value = await call(defs, 'task_list', {})
  const text = tool(defs, 'task_list').output.render({}, value)[0].text
  assert.match(text, /^- /m)
  assert.ok(text.includes(task.id))
  assert.ok(text.includes('写周报'))
  const empty = tool(defs, 'task_list').output.render({}, { ok: true, count: 0, tasks: [], limit: 20 })
  assert.match(empty[0].text, /没有|空/)
})

// ---------------------------------------------------------------- get

test('task_get returns the whole record with a truncated activity', async () => {
  const service = await makeService()
  const task = await service.create({ title: '明细', items: [{ text: 'a' }] })
  for (let index = 0; index < 14; index += 1) await service.note(task.id, `进展 ${index}`, 'agent')
  const defs = createTools(service)
  const value = await call(defs, 'task_get', { id: task.id })
  assert.equal(value.ok, true)
  assert.equal(value.task.id, task.id)
  assert.equal(value.task.items.length, 1)
  assert.ok(Array.isArray(value.task.sessions))
  assert.equal(value.task.activity.length, 10, '最近 10 条')
  assert.equal(value.task.activity.at(-1).summary, '进展 13')
  const text = tool(defs, 'task_get').output.render({}, value)[0].text
  assert.ok(text.includes('明细'))
})

test('task_get answers a missing id with a result, not an exception', async () => {
  const service = await makeService()
  const defs = createTools(service)
  const value = await call(defs, 'task_get', { id: 't_nope' })
  assert.equal(value.ok, false)
  assert.equal(value.code, 'not-found')
  assert.match(value.message, /不存在/)
})

// ---------------------------------------------------------------- update

test('task_update refuses a status change instead of ignoring it', async () => {
  const base = await makeService()
  const task = await base.create({ title: 'x' })
  const { service, count } = spyService(base)
  const defs = createTools(service)
  const value = await call(defs, 'task_update', { id: task.id, status: 'done', description: '改了' })
  assert.equal(value.ok, false)
  assert.equal(value.code, 'needs-human')
  assert.match(value.message, /状态/)
  assert.equal(count('setStatus'), 0, '工具里不许有 setStatus')
  assert.equal(count('patch'), 0, '带 status 的调用整体拒绝，不做"部分成功"')
  assert.equal((await base.get(task.id)).status, 'open')
  assert.equal((await base.get(task.id)).description, '')
})

test('task_update patches the listed fields and records the agent', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x' })
  const defs = createTools(service)
  const value = await call(defs, 'task_update', {
    id: task.id,
    description: '新的描述',
    tags: ['周报', '模板'],
    dueAt: '2026-12-01',
  })
  assert.equal(value.ok, true)
  assert.deepEqual(value.changed.sort(), ['description', 'dueAt', 'tags'])
  const after = await service.get(task.id)
  assert.equal(after.description, '新的描述')
  assert.deepEqual(after.tags, ['周报', '模板'])
  assert.equal(after.dueAt, '2026-12-01')
  assert.equal(after.updatedBy, 'agent')
})

test('task_update merges new sub-items instead of replacing the existing ones', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x', items: [{ text: '一' }, { text: '二' }] })
  const before = await service.get(task.id)
  const defs = createTools(service)
  const value = await call(defs, 'task_update', { id: task.id, addItems: ['三', '四'] })
  assert.equal(value.ok, true)
  assert.equal(value.changed.includes('items'), true)
  const after = await service.get(task.id)
  assert.deepEqual(after.items.map((item) => item.text), ['一', '二', '三', '四'])
  assert.deepEqual(after.items.slice(0, 2).map((item) => item.id), before.items.map((item) => item.id), '旧子项 id 不变')
})

test('task_update ticks only the named sub-items and credits the agent', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x', items: [{ text: '一' }, { text: '二' }, { text: '三' }] })
  const before = await service.get(task.id)
  const defs = createTools(service)
  const ids = [before.items[1].id]
  const value = await call(defs, 'task_update', { id: task.id, upTickItemIds: ids })
  assert.equal(value.ok, true)
  assert.equal(value.error ?? '', '')
  const after = await service.get(task.id)
  assert.deepEqual(after.items.map((item) => item.doneAt !== null), [false, true, false])
  assert.equal(after.items[1].doneBy, 'agent')
  assert.deepEqual(after.items.map((item) => item.text), ['一', '二', '三'], '勾选不会丢掉其它子项')
})

test('task_update reports an unknown sub-item id rather than silently doing nothing', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x', items: [{ text: '一' }] })
  const defs = createTools(service)
  const value = await call(defs, 'task_update', { id: task.id, upTickItemIds: ['i_nope'] })
  assert.equal(value.ok, false)
  assert.equal(value.code, 'bad-request')
  assert.match(value.message, /i_nope/)
  assert.equal((await service.get(task.id)).items[0].doneAt, null)
})

test('task_update with addItems and upTickItemIds in one call does both', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x', items: [{ text: '一' }] })
  const defs = createTools(service)
  const id = (await service.get(task.id)).items[0].id
  const value = await call(defs, 'task_update', { id: task.id, addItems: ['二'], upTickItemIds: [id] })
  assert.equal(value.ok, true)
  const after = await service.get(task.id)
  assert.deepEqual(after.items.map((item) => item.text), ['一', '二'])
  assert.equal(after.items[0].doneAt !== null, true)
})

test('a bad sub-item id fails the whole update, leaving the fields untouched', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x', items: [{ text: '一' }] })
  const defs = createTools(service)
  // Field edits + a tick of something that does not exist: all or nothing, so a
  // caller retrying after the error cannot have half of it already applied.
  const value = await call(defs, 'task_update', { id: task.id, description: '改了', upTickItemIds: ['i_nope'] })
  assert.equal(value.ok, false)
  assert.equal((await service.get(task.id)).description, '')
})

test('task_update with nothing to change says so without a write', async () => {
  const base = await makeService()
  const task = await base.create({ title: 'x' })
  const { service, count } = spyService(base)
  const defs = createTools(service)
  const value = await call(defs, 'task_update', { id: task.id })
  assert.equal(value.ok, true)
  assert.deepEqual(value.changed, [])
  assert.equal(count('patch'), 0)
  assert.equal(count('setItems'), 0)
})

// ---------------------------------------------------------------- note

test('task_note appends a progress record as the agent', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x' })
  const defs = createTools(service)
  const value = await call(defs, 'task_note', { id: task.id, text: '卡在等接口' })
  assert.equal(value.ok, true)
  const after = await service.get(task.id)
  const entry = after.activity.at(-1)
  assert.equal(entry.kind, 'noted')
  assert.equal(entry.by, 'agent')
  assert.equal(entry.summary, '卡在等接口')
  assert.equal(after.description, '', '进展不改描述')
})

// ---------------------------------------------------------------- complete

test('task_complete claims completion and says it is not done yet', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x' })
  await service.setStatus(task.id, 'doing')
  const defs = createTools(service)
  const value = await call(defs, 'task_complete', {
    id: task.id,
    summary: '把模板写好了',
    artifacts: [{ kind: 'file', value: '/work/a/report.md', title: '报告' }],
  }, execAt('/work/a', 's7'))
  assert.equal(value.ok, true)
  assert.equal(value.reviewPending, true)
  assert.equal(value.status, 'doing')
  assert.notEqual(value.status, 'done')
  assert.match(value.message, /待用户确认/)
  assert.match(value.message, /尚未完成/)
  assert.equal(value.sessionId, 's7')

  const after = await service.get(task.id)
  assert.equal(after.status, 'doing', '声明不动状态')
  assert.equal(after.review.pending, true)
  assert.equal(after.review.sessionId, 's7')
  assert.equal(after.review.summary, '把模板写好了')

  const text = tool(defs, 'task_complete').output.render({}, value)[0].text
  assert.match(text, /待确认/)
  assert.match(text, /尚未完成/)
})

test('task_complete requires a summary', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x' })
  const defs = createTools(service)
  const value = await call(defs, 'task_complete', { id: task.id, summary: '  ' })
  assert.equal(value.ok, false)
  assert.equal(value.code, 'bad-request')
  assert.equal((await service.get(task.id)).review, null)
})

test('no tool ever confirms, rejects, removes or creates a task', async () => {
  const base = await makeService()
  const task = await base.create({ title: 'x', items: [{ text: '一' }] })
  const itemId = (await base.get(task.id)).items[0].id
  const { service, count } = spyService(base)
  const defs = createTools(service)
  const plan = [
    ['task_propose', { title: 'p', reason: 'r' }],
    ['task_list', {}],
    ['task_get', { id: task.id }],
    ['task_update', { id: task.id, description: 'd', addItems: ['二'], upTickItemIds: [itemId] }],
    ['task_note', { id: task.id, text: 'n' }],
    ['task_complete', { id: task.id, summary: 's' }],
    ['task_link_session', { id: task.id }],
    ['task_report', {}],
  ]
  for (const [name, args] of plan) await call(defs, name, args, execAt('/work/a', 's3'))
  for (const forbidden of ['create', 'setStatus', 'confirmComplete', 'rejectClaim', 'remove', 'acceptProposal', 'dismissProposal', 'start']) {
    assert.equal(count(forbidden), 0, `${forbidden} 不该被工具调用`)
  }
})

test('lib/tools.js never spells a human-only service call', async () => {
  const source = await readFile(path.join(root, 'lib', 'tools.js'), 'utf8')
  for (const forbidden of ['service.create', 'service.setStatus', 'service.confirmComplete', 'service.remove', 'service.acceptProposal', 'service.dismissProposal']) {
    assert.ok(!source.includes(forbidden), `lib/tools.js 里出现了 ${forbidden}`)
  }
  assert.ok(!/from ['"]@deepseek-ai\//.test(source), '零依赖：不 import 任何 @deepseek-ai 包')
})

// ---------------------------------------------------------------- link session

test('task_link_session links the calling session as the agent', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x' })
  const defs = createTools(service)
  const value = await call(defs, 'task_link_session', { id: task.id }, execAt('/work/a', 's5'))
  assert.equal(value.ok, true)
  const after = await service.get(task.id)
  assert.deepEqual(after.sessions.map((s) => [s.sessionId, s.kind]), [['s5', 'link']])
  assert.equal(after.activity.at(-1).by, 'agent')
})

test('task_link_session also merges the workspace the calling session runs in', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x', workspaceId: 'w_1', workspacePath: '/work/a' })
  const registry = {
    list: () => [
      { id: 'w_1', path: '/work/a', title: 'A' },
      { id: 'w_2', path: '/work/b', title: 'B' },
    ],
  }
  const defs = createTools(service, { workspaceRegistry: registry })
  const value = await call(defs, 'task_link_session', { id: task.id }, execAt('/work/b/src', 's6'))
  assert.equal(value.ok, true)
  const after = await service.get(task.id)
  assert.deepEqual(after.sessions.map((s) => s.sessionId), ['s6'])
  assert.deepEqual(after.workspaces.map((item) => item.id), ['w_1', 'w_2'], '挂会话时把对话所属的工作区并进来')
  assert.equal(after.workspaceId, 'w_1', '主工作区不动')
})

test('task_link_session with no session to link answers instead of writing a blank row', async () => {
  const base = await makeService()
  const task = await base.create({ title: 'x' })
  const spy = spyService(base)
  const defs = createTools(spy.service)
  // Straight to the definition: `call` defaults `exec`, and the point here is
  // the call the Host makes with no agent attached.
  const value = await tool(defs, 'task_link_session').execute({ id: task.id }, undefined)
  assert.equal(value.ok, false)
  assert.equal(value.code, 'bad-request')
  assert.equal(spy.count('linkSession'), 0)
  assert.equal((await base.get(task.id)).sessions.length, 0)
})

// ---------------------------------------------------------------- report

test('task_report returns the aggregation with each row\'s sessions and artifacts', async () => {
  const service = await makeService()
  const first = await service.create({ title: '甲', workspacePath: '/work/a' })
  const second = await service.create({ title: '乙', workspacePath: '/work/b' })
  await service.start(first.id, 's1')
  await service.claimComplete(first.id, {
    summary: '做完了',
    artifacts: [{ kind: 'file', value: '/work/a/out.md', title: '产出' }],
    sessionId: 's1',
  })
  await service.confirmComplete(first.id)
  const defs = createTools(service)
  const value = await call(defs, 'task_report', {})
  assert.equal(value.ok, true)
  assert.match(value.range.from, /^\d{4}-\d{2}-\d{2}$/)
  assert.match(value.range.to, /^\d{4}-\d{2}-\d{2}$/)
  assert.ok(value.totals.created >= 2)
  assert.equal(value.totals.done, 1)
  assert.ok(Array.isArray(value.byDay) && Array.isArray(value.byWorkspace))
  const row = value.tasks.find((t) => t.id === first.id)
  assert.ok(row !== undefined)
  assert.deepEqual(row.sessions.map((s) => s.sessionId), ['s1'])
  assert.equal(row.completion.artifacts[0].value, '/work/a/out.md')
  assert.ok(!('activity' in row), '周报行不带活动记录')
  assert.ok(value.tasks.some((t) => t.id === second.id))

  const text = tool(defs, 'task_report').output.render({}, value)[0].text
  assert.match(text, /甲/)
  assert.match(text, /完/)
})

test('task_report passes the range through and answers a bad one instead of throwing', async () => {
  const service = await makeService()
  const defs = createTools(service)
  const ok = await call(defs, 'task_report', { from: '2026-01-01', to: '2026-01-31' })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.range, { from: '2026-01-01', to: '2026-01-31' })
  const bad = await call(defs, 'task_report', { from: '2026-02-01', to: '2026-01-01' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'bad-request')
})

// ---------------------------------------------------------------- groups

test('selectTools: all hands everything over, core the six, none nothing', () => {
  const defs = createTools({})
  assert.equal(selectTools(defs, 'all').length, 8)
  assert.deepEqual(selectTools(defs, 'core').map((d) => d.name), [...TOOL_GROUPS.core])
  assert.equal(selectTools(defs, 'core').length, 6)
  assert.deepEqual(selectTools(defs, 'none'), [])
  // 未知档位按 all 处理，与 resolveConfig 的回落一致。
  assert.equal(selectTools(defs, 'teleport').length, 8)
  assert.equal(selectTools(defs, undefined).length, 8)
  assert.deepEqual(selectTools(undefined, 'all'), [])
})

test('the core set is exactly list/get/update/note/propose/complete', () => {
  assert.deepEqual([...TOOL_GROUPS.core].sort(), [
    'task_complete', 'task_get', 'task_list', 'task_note', 'task_propose', 'task_update',
  ])
  assert.ok(TOOL_NAMES.includes('task_link_session'))
  assert.ok(TOOL_NAMES.includes('task_report'))
})

// ---------------------------------------- v2 评审：完成声明、提案自查、容错

test('task_complete on an already-confirmed item fails and writes no review', async () => {
  // 评审实测：已确认完成的项再声明一次，会返回 status:'done' 并在面板的
  // 「待确认」里种一条永远消不掉的记录（confirmComplete 对 done 直接 return）。
  const service = await makeService()
  const task = await service.create({ title: 'x' })
  await service.setStatus(task.id, 'doing')
  await service.claimComplete(task.id, { summary: '第一遍' })
  await service.confirmComplete(task.id)
  assert.equal((await service.get(task.id)).status, 'done')
  const defs = createTools(service)
  const value = await call(defs, 'task_complete', { id: task.id, summary: '再来一遍' })
  assert.equal(value.ok, false)
  assert.equal(value.code, 'bad-request')
  assert.match(value.message, /已完成/)
  const after = await service.get(task.id)
  assert.equal(after.review, null, '不能留下待确认')
  assert.equal(after.status, 'done')
  // 渲染也必须说清楚"没提交成功"，不能说成待确认。
  const text = tool(defs, 'task_complete').output.render({}, value)[0].text
  assert.match(text, /没有提交成功/)
})

test('task_complete never answers status "done"', async () => {
  // 契约自证：返回值里凡是 ok:true 的，status 一定不是 done。
  const service = await makeService()
  const task = await service.create({ title: 'x' })
  const defs = createTools(service)
  for (const status of ['open', 'doing']) {
    if (status === 'doing') await service.setStatus(task.id, 'doing')
    const value = await call(defs, 'task_complete', { id: task.id, summary: `在 ${status} 时声明` })
    assert.equal(value.ok, true)
    assert.equal(value.reviewPending, true)
    assert.notEqual(value.status, 'done')
  }
  // 连 cancelled 也进不去这条分支。
  const closed = await service.create({ title: 'y' })
  await service.setStatus(closed.id, 'cancelled')
  const refused = await call(defs, 'task_complete', { id: closed.id, summary: 's' })
  assert.equal(refused.ok, false)
  assert.equal(refused.status, undefined)
})

// ------------------------------------------- withProposals：提案要能自查

test('task_list withProposals shows this session\'s pending proposals', async () => {
  const service = await makeService()
  const defs = createTools(service)
  const exec = execAt('/work/a', 's1')
  const mine = await call(defs, 'task_propose', { title: '我的提案', reason: 'r' }, exec)
  const other = await call(defs, 'task_propose', { title: '别人的提案', reason: 'r' }, execAt('/work/b', 's2'))

  const value = await call(defs, 'task_list', { withProposals: true }, exec)
  assert.equal(value.ok, true)
  assert.ok(Array.isArray(value.proposals), '要带 proposals')
  assert.deepEqual(value.proposals.map((p) => p.title), ['我的提案'], '只含本会话的')
  const [proposal] = value.proposals
  assert.deepEqual(Object.keys(proposal).sort(), ['createdAt', 'id', 'state', 'taskId', 'title'])
  assert.equal(proposal.id, mine.proposalId)
  assert.equal(proposal.state, 'pending')
  assert.equal(proposal.taskId, null)
  assert.ok(!value.proposals.some((p) => p.title === '别人的提案'))

  // 驳回 / 接受之后仍是这个会话的提案，状态要能看见——这就是自查的意义。
  await service.dismissProposal(mine.proposalId)
  await service.acceptProposal(other.proposalId)
  const after = await call(defs, 'task_list', { withProposals: true }, exec)
  assert.equal(after.proposals[0].state, 'dismissed')
  const asOther = await call(defs, 'task_list', { withProposals: true }, execAt('/work/b', 's2'))
  assert.deepEqual(asOther.proposals.map((p) => p.state), ['accepted'])
  assert.match(asOther.proposals[0].taskId, /^t_/)

  // 被接受的提案已经变成工作项，列表里也看得到。
  assert.ok((await call(defs, 'task_list', {}, exec)).tasks.some((t) => t.id === asOther.proposals[0].taskId))
})

test('task_list leaves proposals out unless asked, and still answers with no session', async () => {
  const service = await makeService()
  const defs = createTools(service)
  await call(defs, 'task_propose', { title: 'p', reason: 'r' }, execAt('/work/a', 's1'))
  const plain = await call(defs, 'task_list', {}, execAt('/work/a', 's1'))
  assert.equal('proposals' in plain, false, '不带 withProposals 就不带这条')
  // 没有会话来源时不能把别人的提案当"我的"报出来，也不能抛。
  const anonymous = await tool(defs, 'task_list').execute({ withProposals: true }, undefined)
  assert.equal(anonymous.ok, true)
  assert.deepEqual(anonymous.proposals, [])
  // 渲染里要能读到提案状态，否则模型看不到自查结果。`render` 的 args 就是
  // 这次调用传的东西——只有要了提案才渲染提案。
  const rendered = tool(defs, 'task_list').output.render(
    { withProposals: true },
    await call(defs, 'task_list', { withProposals: true }, execAt('/work/a', 's1')),
  )
  assert.match(rendered[0].text, /提案/)
  assert.match(rendered[0].text, /待确认/)
})

// --------------------------------- withProposals 在无会话时不能撒谎
//
// 没有 sessionId 时 `proposals` 只能是空数组——那是对的（不能把别人的提案当
// 本会话的报出来）。但**渲染**不能说「本会话还没有提过提案」：那是把"不知道"
// 说成"没有"，模型会据此重复提同一个提案。要如实说"无法确定当前会话"。

test('withProposals without a session says it cannot tell, instead of claiming an empty history', async () => {
  const service = await makeService()
  const defs = createTools(service)
  await call(defs, 'task_propose', { title: 'p', reason: 'r' }, execAt('/work/a', 's1'))
  const value = await tool(defs, 'task_list').execute({ withProposals: true }, undefined)
  assert.equal(value.ok, true)
  assert.deepEqual(value.proposals, [], '数据侧仍然只给空数组：没有会话就没有"我的"')
  const rendered = tool(defs, 'task_list').output.render({ withProposals: true }, value).map((part) => part.text).join('\n')
  assert.match(rendered, /无法确定当前会话/, `没有会话时要说清是不知道：${rendered}`)
  assert.doesNotMatch(rendered, /本会话还没有提过/, `不能把"不知道"说成"没有"：${rendered}`)
  // 有会话、但确实一条也没提过时，那句"还没有"才是真话，保留。
  const empty = await call(defs, 'task_list', { withProposals: true }, execAt('/work/a', 's_never'))
  const emptyRendered = tool(defs, 'task_list').output.render({ withProposals: true }, empty).map((part) => part.text).join('\n')
  assert.match(emptyRendered, /本会话还没有提过/, `确实没提过时要照实说：${emptyRendered}`)
})

// -------------------------------- originOf：cordis 抛错代理 / throwing getter

/** cordis 真实行为：未声明的服务被 `get` 到会直接抛，不是返回 undefined。 */
const throwingProxy = (message = 'service not declared') => new Proxy({}, {
  get() { throw new Error(message) },
  has() { throw new Error(message) },
})

test('originOf survives a throwing proxy and a throwing nested getter', () => {
  // 这一条是给人看的：纯 `?.` 写法在这里会抛，try/catch 才兜得住。
  const cases = [
    ['cordis 抛错代理', throwingProxy()],
    ['getter 抛错的 agent', { get agent() { throw new Error('boom') } }],
    ['session 抛错', { agent: { get session() { throw new Error('boom') } } }],
    ['header 抛错', { agent: { id: 's1', session: { get header() { throw new Error('boom') } } } }],
    ['cwd 抛错', { agent: { id: 's1', session: { header: { get cwd() { throw new Error('boom') } } } } }],
    ['id 抛错', { agent: { get id() { throw new Error('boom') }, session: { header: { cwd: '/work/a' } } } }],
  ]
  for (const [label, exec] of cases) {
    assert.doesNotThrow(() => originOf(exec), `${label} 抛了`)
    assert.deepEqual(originOf(exec), { cwd: '', sessionId: '' }, label)
  }
})

// ------------------------------------ task_update：工作区改绑与注入的时钟

test('task_update rebinding to an unknown workspace clears the stale path', async () => {
  const service = await makeService()
  const registry = { list: () => [{ id: 'w1', path: '/work/a' }, { id: 'w2', path: '/work/b' }] }
  const defs = createTools(service, { workspaceRegistry: registry })
  const task = await service.create({ title: 'x', workspaceId: 'w1', workspacePath: '/work/a' })
  // 同一个注册表里换一个：id 和 path 要一起换，不能 id 没变、path 还指着旧目录。
  await call(defs, 'task_update', { id: task.id, workspaceId: 'w2' })
  assert.equal((await service.get(task.id)).workspacePath, '/work/b')
  // 换到一个注册表里没有的 id：path 必须清掉，否则记录自相矛盾。
  await call(defs, 'task_update', { id: task.id, workspaceId: 'w_gone' })
  const after = await service.get(task.id)
  assert.equal(after.workspaceId, 'w_gone')
  assert.equal(after.workspacePath, '', '未知工作区不能留着旧路径')
})

test('task_update ticks with the injected clock, not the wall clock', async () => {
  const service = await makeService()
  const task = await service.create({ title: 'x', items: [{ text: '一' }] })
  const id = (await service.get(task.id)).items[0].id
  const defs = createTools(service, { now: () => 1_700_000_000_000 })
  await call(defs, 'task_update', { id: task.id, upTickItemIds: [id] })
  assert.equal((await service.get(task.id)).items[0].doneAt, 1_700_000_000_000)
})

test('task_complete refuses even if the service lets a claim through on a done item', async () => {
  // model 的守卫是真正的闸门，但工具的契约要自证：service 若放宽了，
  // 工具也不能把 { ok:true, reviewPending:true, status:'done' } 交给模型——
  // 那是评审实际看到的自相矛盾答案。
  const defs = createTools({ claimComplete: async () => ({ id: 't_1', status: 'done' }) })
  const value = await call(defs, 'task_complete', { id: 't_1', summary: 's' })
  assert.equal(value.ok, false)
  assert.equal(value.code, 'bad-request')
  assert.equal(value.status, undefined, '失败体不能带 status')
  assert.notEqual(
    tool(defs, 'task_complete').output.render({}, value)[0].text.includes('待用户确认，尚未完成'),
    true,
    '失败不能渲染成成功',
  )
})

// ------------------------------- 「新建」先看本会话挂了谁：默认加到那条的子项里

/** Create a task and link `sessionId` to it, so the session has a mounted item. */
async function withLinkedTask(service, sessionId, title = '已挂的那件事') {
  const task = await service.create({ title })
  await service.linkSession(task.id, sessionId, 'human')
  return task
}

test('proposing in a session with one linked task becomes a sub-item, not a proposal', async () => {
  const service = await makeService()
  const task = await withLinkedTask(service, 'sess-1')
  const defs = createTools(service)
  const value = await call(defs, 'task_propose', { title: '顺手记下的那一步', reason: '属于这件事' }, execAt('/work/a', 'sess-1'))
  assert.equal(value.ok, true)
  assert.equal(value.kind, 'item', '默认应当加成子项')
  assert.equal(value.taskId, task.id)
  assert.ok(value.itemId)
  // 子项真的在那儿，而且**没有**产生提案。
  const after = await service.get(task.id)
  assert.deepEqual(after.items.map((item) => item.text), ['顺手记下的那一步'])
  assert.deepEqual(after.items[0].doneBy, null)
  assert.deepEqual(await service.listProposals({ state: 'all' }), [])
})

test('kind=task still proposes a separate item even when the session is linked', async () => {
  const service = await makeService()
  await withLinkedTask(service, 'sess-1')
  const defs = createTools(service)
  const value = await call(defs, 'task_propose', {
    title: '另一件独立的事', reason: '和手上这件没关系', kind: 'task',
  }, execAt('/work/a', 'sess-1'))
  assert.equal(value.ok, true)
  assert.equal(value.kind, 'task')
  assert.ok(value.proposalId)
  const pending = await service.listProposals({ state: 'pending' })
  assert.equal(pending.length, 1, '独立的事仍然进「待创建」等人点头')
})

test('with no linked task a proposal is still the default', async () => {
  const service = await makeService()
  const defs = createTools(service)
  const value = await call(defs, 'task_propose', { title: '新的事', reason: '值得记' }, execAt('/work/a', 'sess-none'))
  assert.equal(value.kind, 'task')
  assert.ok(value.proposalId)
})

test('kind=item without a linked task is refused with the way out', async () => {
  const service = await makeService()
  const defs = createTools(service)
  const value = await call(defs, 'task_propose', { title: 'x', reason: 'y', kind: 'item' }, execAt('/work/a', 'sess-none'))
  assert.equal(value.ok, false)
  assert.equal(value.code, 'bad-request')
  assert.match(value.message, /task_propose\(\{kind:"task"\}\)/)
})

test('two linked tasks are ambiguous until the caller names one', async () => {
  const service = await makeService()
  const first = await withLinkedTask(service, 'sess-2', '第一条')
  const second = await withLinkedTask(service, 'sess-2', '第二条')
  const defs = createTools(service)
  const vague = await call(defs, 'task_propose', { title: 'x', reason: 'y' }, execAt('/work/a', 'sess-2'))
  assert.equal(vague.ok, false, '挂了两条就不许猜')
  assert.match(vague.message, /taskId/)
  assert.ok(vague.message.includes(first.id) && vague.message.includes(second.id), '要把候选报出来')

  // 点名就照办。
  const named = await call(defs, 'task_propose', { title: '点名加的子项', reason: 'z', taskId: second.id }, execAt('/work/a', 'sess-2'))
  assert.equal(named.ok, true)
  assert.equal(named.taskId, second.id)
  assert.equal((await service.get(first.id)).items.length, 0)
  assert.deepEqual((await service.get(second.id)).items.map((item) => item.text), ['点名加的子项'])
})

test('a description that does not fit on one sub-item line lands in the notes', async () => {
  const service = await makeService()
  const task = await withLinkedTask(service, 'sess-3')
  const defs = createTools(service)
  const value = await call(defs, 'task_propose', {
    title: '一步', reason: 'r', description: '验收标准：跑通端到端',
  }, execAt('/work/a', 'sess-3'))
  assert.equal(value.ok, true)
  const after = await service.get(task.id)
  assert.deepEqual(after.items.map((item) => item.text), ['一步'])
  assert.ok(after.activity.some((entry) => String(entry.summary).includes('验收标准：跑通端到端')), '说明要留在进展里')
})
