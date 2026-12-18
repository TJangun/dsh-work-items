import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createStore } from '../lib/store.js'
import { createService } from '../lib/service.js'
import { createRoutes, ROUTE_PATH } from '../lib/routes.js'

/**
 * Hand every request straight to the handler, with no prefix gate of our own:
 * the handler is the thing under test, so a gate here would re-implement its
 * matching and hide the very bug the mounting cases look for.
 */
async function withServer(run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-http-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {}, logger: { warn() {}, info() {} } })
  const route = createRoutes({ service, logger: { warn() {} } })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  try {
    await run(`${origin}${route.path}`, origin)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('the route is one prefix registration at /api/dsh-tasks', async () => {
  assert.equal(ROUTE_PATH, '/api/dsh-tasks')
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-http-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  const route = createRoutes({ service })
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, ROUTE_PATH)
  assert.equal(typeof route.handler, 'function')
})

test('the route table covers the service one-to-one', async () => {
  const { ROUTE_TABLE } = await import('../lib/routes.js')
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-http-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  const methods = Object.keys(service).sort()

  // 18 service methods: 15 rows + propose/claimComplete/note, which stay Agent-only.
  assert.deepEqual(methods, [
    'acceptProposal', 'claimComplete', 'confirmComplete', 'create', 'dismissProposal',
    'get', 'linkSession', 'unlinkSession', 'list', 'listProposals', 'note', 'patch', 'propose',
    'rejectClaim', 'remove', 'report', 'setItems', 'setStatus', 'start',
  ].sort())
  // 16 service methods + two rows with no service method of their own behind them:
  // `GET /workspaces` proxies a Host service, `GET /due` runs `lib/due.js` over
  // `list()`. Neither is a write path, so neither belongs on the service.
  assert.equal(ROUTE_TABLE.length, 18)
  assert.equal(new Set(ROUTE_TABLE).size, 18, 'no duplicate row')

  // `note` is a service method with no route: it is an Agent tool too. Every
  // other service method must be reachable from exactly one row. `report` used
  // to be one of the unrouted ones (the `task_report` tool read it); v3 gives
  // the panel's 「本周」 view its own read-only row.
  const unrouted = new Set(['propose', 'claimComplete', 'note'])
  const endpointOf = {
    'GET /list': 'list', 'GET /get': 'get', 'POST /create': 'create',
    'PATCH /update': 'patch', 'POST /status': 'setStatus', 'POST /started': 'start',
    'POST /confirm': 'confirmComplete',
    'POST /reject-claim': 'rejectClaim', 'POST /items': 'setItems',
    'POST /link-session': 'linkSession', 'DELETE /unlink-session': 'unlinkSession',
    'DELETE /remove': 'remove',
    'GET /proposals': 'listProposals', 'POST /proposal/accept': 'acceptProposal',
    'POST /proposal/dismiss': 'dismissProposal',
    'GET /report': 'report',
  }
  // The two rows computed from other things: the workspace registry, and the
  // due-date judgement (which reads through `list`, not a method of its own).
  const unroutedRows = new Set(['GET /workspaces', 'GET /due'])
  assert.deepEqual(
    [...ROUTE_TABLE].filter((row) => !unroutedRows.has(row)).sort(),
    Object.keys(endpointOf).sort(),
  )
  assert.equal(ROUTE_TABLE.length, Object.keys(endpointOf).length + unroutedRows.size)
  const covered = new Set(Object.values(endpointOf))
  assert.equal(covered.size, 16)
  for (const name of methods) {
    if (unrouted.has(name)) assert.ok(!covered.has(name), `${name} must not be routed`)
    else assert.ok(covered.has(name), `${name} has no endpoint`)
  }
})

test('POST /create then GET /list', async () => {
  await withServer(async (base) => {
    const created = await fetch(`${base}/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '写周报' }),
    })
    assert.equal(created.status, 200)
    const body = await created.json()
    assert.equal(body.ok, true)
    assert.equal(body.data.title, '写周报')
    const listed = await (await fetch(`${base}/list`)).json()
    assert.equal(listed.data.length, 1)
  })
})

test('an unknown id answers 404 with a code', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/get?id=t_deadbeef`)
    assert.equal(response.status, 404)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'not-found')
  })
})

test('a bad body answers 400', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '   ' }),
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'bad-request')
  })
})

test('an oversized body answers 413', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'x', description: 'y'.repeat(1_100_000) }),
    })
    assert.equal(response.status, 413)
  })
})

test('the HTTP surface never exposes propose or claimComplete', async () => {
  await withServer(async (base) => {
    for (const routePath of ['/propose', '/claim']) {
      const response = await fetch(`${base}${routePath}`, { method: 'POST', body: '{}' })
      assert.equal(response.status, 404)
    }
  })
})

test('the human gate holds over HTTP: confirm closes an open item', async () => {
  await withServer(async (base) => {
    const created = await (await fetch(`${base}/create`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '一件事' }),
    })).json()
    const id = created.data.id
    const listed = await (await fetch(`${base}/list?status=open`)).json()
    assert.equal(listed.data.length, 1)
    const confirmed = await (await fetch(`${base}/confirm?id=${id}`, { method: 'POST', body: '{}' })).json()
    assert.equal(confirmed.data.status, 'done')
    assert.equal(confirmed.data.confirmedBy, 'human')
  })
})

// ---------------------------------------------------------------- added

const json = (method, body) => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const createOne = async (base, title = '一件事') =>
  (await (await fetch(`${base}/create`, json('POST', { title }))).json()).data

test('POST accepts an empty body as {} instead of failing to parse it', async () => {
  await withServer(async (base) => {
    const created = await (await fetch(`${base}/create`, json('POST', { title: '空 body' }))).json()
    const response = await fetch(`${base}/confirm?id=${created.data.id}`, { method: 'POST' })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.status, 'done')
  })
})

test('a body that is not JSON answers 400, not 500', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{ nope',
    })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'bad-request')

    // Valid JSON, wrong shape: still the caller's fault, still a 400.
    for (const body of ['[]', 'null', '"text"', '42']) {
      const shaped = await fetch(`${base}/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      assert.equal(shaped.status, 400, body)
      assert.equal((await shaped.json()).error.code, 'bad-request', body)
    }
  })
})

test('an encoded path segment and an off-surface path both answer cleanly', async () => {
  await withServer(async (base) => {
    const created = await (await fetch(`${base}/create`, json('POST', { title: '编码' }))).json()
    // Query strings carry the ids the client sends; an encoded slash in the path
    // must not be able to reach a sub-resource.
    const encoded = await fetch(`${base}/proposal%2Faccept`, json('POST', { id: created.data.id }))
    assert.equal(encoded.status, 404)
  })

  // A request whose target does not contain the prefix at all (a mis-routed
  // call) answers 404 from this handler rather than matching the whole pathname.
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-http-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  const route = createRoutes({ service })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const origin = `http://127.0.0.1:${server.address().port}`
    const response = await fetch(`${origin}/elsewhere/list`)
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, 'not-found')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('an unknown endpoint answers 404 and an unowned method answers 404', async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/no-such-thing`)).status, 404)
    // /create is POST only; GET on it is not an endpoint of this surface.
    assert.equal((await fetch(`${base}/create`)).status, 404)
  })
})

test('the prefix handler still resolves its sub-path when mounted under a base path', async () => {
  // No server gate: `withServer` hands the raw target to the handler, so this
  // case really exercises the handler's own prefix stripping.
  await withServer(async (base, origin) => {
    const created = await fetch(`${origin}/some/gui/base${ROUTE_PATH}/create`, json('POST', { title: '挂载' }))
    assert.equal(created.status, 200)
    const listed = await (await fetch(`${origin}/some/gui/base${ROUTE_PATH}/list`)).json()
    assert.equal(listed.data.length, 1)
    // The un-mounted target keeps working too.
    const plain = await (await fetch(`${base}/list`)).json()
    assert.equal(plain.data.length, 1)
  })
})

test('a hostile extra prefix is only stripped once', async () => {
  // The handler strips the prefix from its first occurrence, so the resolved
  // sub-path starts right after the *first* `/api/dsh-tasks`. That is the whole
  // point of scanning for the prefix instead of splitting the tail off it: a
  // page mounted under `…/api/dsh-tasks/` must not be able to address a
  // different sub-path than the one it visibly called.
  await withServer(async (base, origin) => {
    const body = await (await fetch(`${origin}${ROUTE_PATH}${ROUTE_PATH}/list`)).json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'not-found')
    // Stripped once: the sub-path still begins with the prefix it was given.
    assert.match(body.error.message, /\/api\/dsh-tasks\/list$/)
    // The plain target is unaffected.
    assert.equal((await fetch(`${base}/list`)).status, 200)
  })
})

test('/list accepts scope=workspace when a workspaceId comes with it, and refuses it otherwise', async () => {
  await withServer(async (base) => {
    await fetch(`${base}/create`, json('POST', { title: '别的工作区', workspaceId: 'w_other' }))
    await fetch(`${base}/create`, json('POST', { title: '本工作区', workspaceId: 'w_here' }))

    // ① absent scope and ② scope=all: the whole cross-workspace view.
    for (const query of ['', '?scope=all']) {
      const response = await fetch(`${base}/list${query}`)
      assert.equal(response.status, 200, query)
      assert.equal((await response.json()).data.length, 2, query)
    }

    // ③ scope=workspace + workspaceId: accepted, and it really is that filter.
    const scoped = await fetch(`${base}/list?scope=workspace&workspaceId=w_here`)
    assert.equal(scoped.status, 200)
    const scopedBody = await scoped.json()
    assert.equal(scopedBody.data.length, 1)
    assert.equal(scopedBody.data[0].workspaceId, 'w_here')

    // ④ scope=workspace without a workspaceId: refuse, never widen to "all".
    for (const query of ['?scope=workspace', '?scope=workspace&workspaceId=']) {
      const response = await fetch(`${base}/list${query}`)
      assert.equal(response.status, 400, query)
      const body = await response.json()
      assert.equal(body.ok, false, query)
      assert.equal(body.error.code, 'bad-request', query)
      assert.match(body.error.message, /workspaceId/, query)
      assert.match(body.error.message, /v1/, query)
      assert.equal(body.data, undefined, 'the refusal carries no items')
    }

    // ⑤ any other scope stays a refusal.
    const unknown = await fetch(`${base}/list?scope=everything&workspaceId=w_here`)
    assert.equal(unknown.status, 400)
    assert.equal((await unknown.json()).error.code, 'bad-request')
  })
})

test('/list honours limit', async () => {
  await withServer(async (base) => {
    for (const title of ['一', '二', '三']) await createOne(base, title)
    const full = await (await fetch(`${base}/list`)).json()
    assert.equal(full.data.length, 3)
    const limited = await fetch(`${base}/list?limit=2`)
    assert.equal(limited.status, 200)
    const body = await limited.json()
    assert.equal(body.data.length, 2, 'limit 必须真的截断')
  })
})

test('every human write endpoint reaches the service', async () => {
  await withServer(async (base) => {
    const task = await createOne(base)

    const patched = await (await fetch(`${base}/update?id=${task.id}`, json('PATCH', { title: '改名', tags: ['x'] }))).json()
    assert.equal(patched.data.title, '改名')
    assert.equal(patched.data.updatedBy, 'human')
    assert.deepEqual(patched.data.tags, ['x'])

    const doing = await (await fetch(`${base}/status?id=${task.id}`, json('POST', { status: 'doing' }))).json()
    assert.equal(doing.data.status, 'doing')

    const items = await (await fetch(`${base}/items?id=${task.id}`, json('POST', {
      items: [{ text: '第一步' }, { text: '第二步' }],
    }))).json()
    assert.equal(items.data.items.length, 2)

    const linked = await (await fetch(`${base}/link-session?id=${task.id}`, json('POST', { sessionId: 's_1' }))).json()
    assert.equal(linked.data.sessions.at(-1).sessionId, 's_1')
    assert.equal(linked.data.updatedBy, 'human')

    const rejected = await (await fetch(`${base}/reject-claim?id=${task.id}`, json('POST', {}))).json()
    assert.equal(rejected.data.review, null)

    const fetched = await (await fetch(`${base}/get?id=${task.id}`)).json()
    assert.equal(fetched.data.id, task.id)

    const removed = await (await fetch(`${base}/remove?id=${task.id}`, { method: 'DELETE' })).json()
    assert.equal(removed.data.id, task.id)
    assert.equal((await (await fetch(`${base}/list`)).json()).data.length, 0)
  })
})

test('linking a session through HTTP also merges the workspace the conversation runs in', async () => {
  await withServer(async (base) => {
    // 主工作区先绑好：挂会话只该往后**追加**，不能把主工作区换掉。
    const task = (await (await fetch(`${base}/create`, json('POST', {
      title: '跨项目的事', workspaceId: 'w_1', workspacePath: '/repo/a',
    }))).json()).data

    const linked = (await (await fetch(`${base}/link-session?id=${task.id}`, json('POST', {
      sessionId: 's_2', workspaceId: 'w_2', workspacePath: '/repo/b',
    }))).json()).data
    assert.deepEqual(linked.workspaces, [
      { id: 'w_1', path: '/repo/a' },
      { id: 'w_2', path: '/repo/b' },
    ], '挂会话时把该对话所属的工作区并进来')
    assert.equal(linked.workspaceId, 'w_1', '主工作区不动')
    assert.equal(linked.sessions.at(-1).sessionId, 's_2')

    // 同一工作区再挂一个会话：列表不重复，但会话照样记上。
    const again = (await (await fetch(`${base}/link-session?id=${task.id}`, json('POST', {
      sessionId: 's_3', workspaceId: 'w_2', workspacePath: '/repo/b',
    }))).json()).data
    assert.deepEqual(again.workspaces.map((item) => item.id), ['w_1', 'w_2'])
    assert.deepEqual(again.sessions.map((item) => item.sessionId), ['s_2', 's_3'])

    // 不带工作区的老请求（算不出、或旧客户端）照旧只挂会话。
    const bare = (await (await fetch(`${base}/link-session?id=${task.id}`, json('POST', {
      sessionId: 's_4',
    }))).json()).data
    assert.deepEqual(bare.workspaces.map((item) => item.id), ['w_1', 'w_2'])
    assert.equal(bare.sessions.at(-1).sessionId, 's_4')
  })
})

test('with an empty proposal queue the list is empty and a missing id is a 404', async () => {
  await withServer(async (base) => {
    const proposals = await (await fetch(`${base}/proposals`)).json()
    assert.deepEqual(proposals.data, [])
    // No pending proposal: 404 with a code, not a crash.
    const missing = await fetch(`${base}/proposal/accept`, json('POST', { id: 'p_deadbeef' }))
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error.code, 'not-found')
  })
})

test('proposal routes work against a seeded pending proposal', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-http-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  const pending = await service.propose({ title: '代理提的' })
  const other = await service.propose({ title: '要驳回的' })
  const route = createRoutes({ service })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    const listed = await (await fetch(`${base}/proposals?state=pending`)).json()
    assert.equal(listed.data.length, 2)

    const accepted = await (await fetch(`${base}/proposal/accept`, json('POST', { id: pending.id }))).json()
    assert.equal(accepted.data.title, '代理提的')
    assert.equal(accepted.data.createdBy, 'human')

    const dismissed = await (await fetch(`${base}/proposal/dismiss`, json('POST', { id: other.id }))).json()
    assert.equal(dismissed.data.state, 'dismissed')
    assert.equal((await (await fetch(`${base}/proposals`)).json()).data.length, 0)
    assert.equal((await (await fetch(`${base}/list`)).json()).data.length, 1)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a store fault answers 503 / 500 with its code, an unknown failure 500 internal', async () => {
  const { StoreError } = await import('../lib/store.js')
  // Real classes, so `instanceof` is exercised rather than just the code string.
  const store = {
    read: async () => { throw new StoreError('store-locked', '', { reason: 'held' }) },
    mutate: async () => { throw new Error('boom') },
  }
  const warnings = []
  const service = createService({ store, config: {} })
  const route = createRoutes({ service, logger: { warn: (msg) => warnings.push(msg) } })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    const locked = await fetch(`${base}/list`)
    assert.equal(locked.status, 503)
    assert.equal((await locked.json()).error.code, 'store-locked')

    const broken = await fetch(`${base}/create`, json('POST', { title: 'x' }))
    assert.equal(broken.status, 500)
    const body = await broken.json()
    assert.equal(body.error.code, 'internal')
    assert.ok(warnings.some((msg) => msg.includes('boom')), 'the unexpected failure is logged')
    assert.ok(warnings.some((msg) => msg.includes('store-locked')), 'a 5xx code is logged')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('a corrupt store answers 500 with its code', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-http-'))
  const { writeFile } = await import('node:fs/promises')
  const file = path.join(dir, 'tasks.json')
  await writeFile(file, 'not json at all', 'utf8')
  const store = createStore({ file, logger: { warn() {} } })
  const service = createService({ store, config: {} })
  const route = createRoutes({ service, logger: { warn() {} } })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    const response = await fetch(`${base}/list`)
    assert.equal(response.status, 500)
    assert.equal((await response.json()).error.code, 'store-corrupt')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('every row of the route table reaches the service, and only those rows exist', async () => {
  await withServer(async (base) => {
    const task = await createOne(base)

    // GET /get and GET /list / GET /proposals are covered above; the remaining
    // nine rows are each exercised once here.
    const calls = [
      ['PATCH /update', `${base}/update?id=${task.id}`, 'PATCH', { title: '改名' }, (d) => assert.equal(d.title, '改名')],
      ['POST /create', `${base}/create`, 'POST', { title: '第二件' }, (d) => assert.equal(d.title, '第二件')],
      ['POST /status', `${base}/status?id=${task.id}`, 'POST', { status: 'doing' }, (d) => assert.equal(d.status, 'doing')],
      ['POST /items', `${base}/items?id=${task.id}`, 'POST', { items: [{ text: '第一步' }] }, (d) => assert.equal(d.items.length, 1)],
      ['POST /link-session', `${base}/link-session?id=${task.id}`, 'POST', { sessionId: 's_1' }, (d) => assert.equal(d.sessions.at(-1).sessionId, 's_1')],
      ['POST /reject-claim', `${base}/reject-claim?id=${task.id}`, 'POST', {}, (d) => assert.equal(d.review, null)],
      ['POST /confirm', `${base}/confirm?id=${task.id}`, 'POST', {}, (d) => assert.equal(d.status, 'done')],
      ['POST /proposal/accept', `${base}/proposal/accept`, 'POST', { id: 'p_none' }, null],
      ['POST /proposal/dismiss', `${base}/proposal/dismiss`, 'POST', { id: 'p_none' }, null],
      ['DELETE /remove', `${base}/remove?id=${task.id}`, 'DELETE', undefined, (d) => assert.equal(d.id, task.id)],
    ]
    for (const [label, url, method, body, check] of calls) {
      const response = await fetch(url, body === undefined ? { method } : json(method, body))
      if (check === null) {
        // No such proposal: the row is routed, the id is just wrong.
        assert.equal(response.status, 404, label)
        assert.equal((await response.json()).error.code, 'not-found', label)
        continue
      }
      assert.equal(response.status, 200, label)
      check((await response.json()).data)
    }
  })
})

test('a bad status value is a 400, and the agent-only surfaces stay shut', async () => {
  await withServer(async (base) => {
    const task = await createOne(base)
    const badStatus = await fetch(`${base}/status?id=${task.id}`, json('POST', { status: 'doing-again' }))
    assert.equal(badStatus.status, 400)
    assert.equal((await badStatus.json()).error.code, 'bad-request')

    // The human-only guard cannot be reached over HTTP (each route fixes its
    // actor), so nothing here ever answers 403; the agent entry points simply
    // have no route at all.
    for (const p of ['/propose', '/claim', '/claim-complete', '/note', '/proposals/pending']) {
      assert.equal((await fetch(`${base}${p}`, json('POST', { id: task.id }))).status, 404, p)
    }
  })
})

// ------------------------------------------------ v1: workspace registry proxy

test('GET /workspaces proxies the workspace registry', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-ws-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  const registry = {
    list: () => [
      { id: 'w_1', title: '项目甲', path: '/work/a' },
      { id: 'w_2', title: '项目乙', path: '/work/b' },
    ],
  }
  const route = createRoutes({ service, workspaceRegistry: registry })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    const body = await (await fetch(`${base}/workspaces`)).json()
    assert.equal(body.ok, true)
    assert.deepEqual(body.data, [
      { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
      { workspaceId: 'w_2', title: '项目乙', path: '/work/b' },
    ])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('GET /workspaces answers 503 when the host has no workspace registry', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-ws2-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  const route = createRoutes({ service })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    const response = await fetch(`${base}/workspaces`)
    assert.equal(response.status, 503)
    assert.equal((await response.json()).error.code, 'workspace-unavailable')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('GET /workspaces looks up a lazily activated registry on every request', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-ws-late-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  // DSH 0.3 的 workspaceRegistry 异步初始化：webServer 就绪、插件挂路由时它还没
  // 激活，get() 返回 undefined。不能把这一次的结果永久记成“宿主没有注册表”。
  let current
  const route = createRoutes({ service, workspaceRegistry: () => current })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    const early = await fetch(`${base}/workspaces`)
    assert.equal(early.status, 503)
    assert.equal((await early.json()).error.code, 'workspace-unavailable')

    current = {
      list: () => [{ id: 'w_1', title: '项目甲', path: '/work/a' }],
    }
    const response = await fetch(`${base}/workspaces`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.deepEqual(body.data, [{ workspaceId: 'w_1', title: '项目甲', path: '/work/a' }])

    // 之后重新激活的注册表（例如 HMR 重载）也要被看到，而不是留住旧对象。
    current = {
      list: () => [{ id: 'w_2', title: '项目乙', path: '/work/b' }],
    }
    const replaced = await (await fetch(`${base}/workspaces`)).json()
    assert.deepEqual(replaced.data, [{ workspaceId: 'w_2', title: '项目乙', path: '/work/b' }])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

// ------------------------------------------------------------ v1: 开工记账

test('POST /started records the session the client already created', async () => {
  await withServer(async (base) => {
    const task = await createOne(base)
    const response = await fetch(`${base}/started?id=${task.id}`, json('POST', { sessionId: 's_launch' }))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.data.status, 'doing')
    assert.ok(body.data.startedAt, 'startedAt 非空')
    assert.equal(body.data.sessions[0].kind, 'launch')
    assert.equal(body.data.sessions[0].sessionId, 's_launch')

    // 再开一次：另加一条会话，第一次的 startedAt 不变。
    const again = await (await fetch(`${base}/started?id=${task.id}`, json('POST', { sessionId: 's_second' }))).json()
    assert.equal(again.data.startedAt, body.data.startedAt)
    assert.deepEqual(again.data.sessions.map((s) => s.sessionId), ['s_launch', 's_second'])
  })
})

test('POST /started refuses a missing session id and an unknown task without touching the store', async () => {
  await withServer(async (base) => {
    const task = await createOne(base)
    const missing = await fetch(`${base}/started?id=${task.id}`, json('POST', {}))
    assert.equal(missing.status, 400)
    assert.equal((await missing.json()).error.code, 'bad-request')

    const unknown = await fetch(`${base}/started?id=t_deadbeef`, json('POST', { sessionId: 's1' }))
    assert.equal(unknown.status, 404)
    assert.equal((await unknown.json()).error.code, 'not-found')

    // 建会话失败时客户端根本走不到这一步；万一走到了，状态也不能变。
    const fetched = await (await fetch(`${base}/get?id=${task.id}`)).json()
    assert.equal(fetched.data.status, 'open')
    assert.equal(fetched.data.sessions.length, 0)
  })
})

// ------------------------------------------------------- v2: 取消挂载会话

test('DELETE /unlink-session takes the session back off the item', async () => {
  await withServer(async (base) => {
    const task = await createOne(base, '挂上再取消')
    const linked = await (await fetch(`${base}/link-session?id=${task.id}`, json('POST', { sessionId: 's_1' }))).json()
    assert.deepEqual(linked.data.sessions.map((s) => s.sessionId), ['s_1'])

    const response = await fetch(`${base}/unlink-session?id=${task.id}`, json('DELETE', { sessionId: 's_1' }))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.deepEqual(body.data.sessions, [], 'data.sessions 里不能再有这个会话')
    assert.equal(body.data.updatedBy, 'human', '路由把 actor 钉成 human')

    // 真的落盘了：重新 GET 一次也看不到它。
    const fetched = await (await fetch(`${base}/get?id=${task.id}`)).json()
    assert.deepEqual(fetched.data.sessions, [])

    // 再取消一次仍然是 200（幂等），不是错误。
    const again = await fetch(`${base}/unlink-session?id=${task.id}`, json('DELETE', { sessionId: 's_1' }))
    assert.equal(again.status, 200)
    assert.equal((await again.json()).ok, true)
  })
})

test('DELETE /unlink-session on an unknown work item is a 404 with a code', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/unlink-session?id=t_deadbeef`, json('DELETE', { sessionId: 's_1' }))
    assert.equal(response.status, 404)
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'not-found')
  })
})

// --------------------------------------------------- v3: 到期提醒（GET /due）

/** A server whose service clock is pinned, so `now` defaults are deterministic. */
async function withClockedServer(nowMs, { notify = false } = {}, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-due-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: { notify }, now: () => nowMs, logger: { warn() {}, info() {} } })
  // The same clock on both sides: `/due` with no `now` must answer with the
  // Host's clock, and that is the clock the service stamps with too.
  const route = createRoutes({ service, notify, logger: { warn() {} }, now: () => nowMs })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    await run(base, service, store)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

/** Items at fixed offsets (in days, fractions allowed) from `NOW`. */
async function seedDue(service, NOW) {
  const days = (n) => new Date(NOW + n * 86_400_000).toISOString()
  // `done` is seeded overdue on purpose: closing it is the human path the
  // reminder list must ignore, so `close()` really ends an *overdue* item.
  const done = await service.create({ title: '已完成但逾期', dueAt: days(-5) })
  return {
    late: await service.create({ title: '逾期三天', dueAt: days(-3) }),
    today: await service.create({ title: '今天到期', dueAt: days(0.5) }),
    far: await service.create({ title: '下周', dueAt: days(7) }),
    done,
    none: await service.create({ title: '没定日期' }),
    /** `setStatus` is the human close path: the finished item must leave the list. */
    close: () => service.setStatus(done.id, 'done'),
  }
}

test('GET /due answers the reminder list, newest deadline last', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withClockedServer(NOW, {}, async (base, service) => {
    const seeded = await seedDue(service, NOW)
    // One overdue item is closed before the read: a finished thing is not late.
    await seeded.close()

    // No `now`: the Host's own clock (the service's clock) answers.
    const response = await fetch(`${base}/due`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.deepEqual(body.data.items.map((item) => item.id), [seeded.late.id, seeded.today.id])
    assert.equal(body.data.items[0].state, 'overdue')
    assert.equal(body.data.items[1].state, 'today')
    assert.equal(body.data.items[0].title, '逾期三天')
    assert.equal(body.data.items[0].dueAt, seeded.late.dueAt)
    assert.equal(body.data.items[0].overdueMs, 3 * 86_400_000)
    // Optional desktop notifications are off unless the Host config says otherwise.
    assert.equal(body.data.notify, false, 'config.notify 缺省必须是 false')
  })
})

test('GET /due honours an explicit now, including when nothing is due', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withClockedServer(NOW, {}, async (base, service) => {
    const seeded = await seedDue(service, NOW)
    await seeded.close()
    // Two weeks *earlier*: nothing is late yet and nothing is inside the 1-day
    // lead, so the answer is an empty list — the caller's `now` won, not the
    // Host's clock (which would have answered with the overdue items).
    const earlier = await (await fetch(`${base}/due?now=${NOW - 14 * 86_400_000}`)).json()
    assert.deepEqual(earlier.data.items, [])
    // `far` is exactly 7 days out: an 8-day lead has to bring it in, and the
    // finished item still does not come back with it.
    const wide = await (await fetch(`${base}/due?now=${NOW}&leadMs=${8 * 86_400_000}`)).json()
    assert.deepEqual(wide.data.items.map((i) => i.id).sort(),
      [seeded.late.id, seeded.today.id, seeded.far.id].sort())
    assert.equal(wide.data.items.some((i) => i.id === seeded.done.id), false, '已完成的不回来')
    const farItem = wide.data.items.find((i) => i.id === seeded.far.id)
    assert.equal(farItem.state, 'upcoming', 'leadMs 只决定何时提醒，不改变判定')
  })
})

test('GET /due refuses a malformed now with 400 bad-request', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withClockedServer(NOW, {}, async (base, service) => {
    await seedDue(service, NOW)
    for (const raw of ['abc', 'NaN', 'Infinity', '12abc']) {
      const response = await fetch(`${base}/due?now=${encodeURIComponent(raw)}`)
      assert.equal(response.status, 400, `now=${raw}`)
      const body = await response.json()
      assert.equal(body.ok, false, `now=${raw}`)
      assert.equal(body.error.code, 'bad-request', `now=${raw}`)
    }
  })
})

test('GET /due: leadMs decides whether today\'s items show up, soonMs decides their colour', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withClockedServer(NOW, {}, async (base, service) => {
    const seeded = await seedDue(service, NOW)
    await seeded.close()
    // The client always passes a lead: at zero only the overdue item qualifies.
    const strict = await (await fetch(`${base}/due?now=${NOW}&leadMs=0`)).json()
    assert.deepEqual(strict.data.items.map((i) => i.id), [seeded.late.id])
    // One day of lead brings in the one due in 12 hours — the case the panel
    // actually needs, since a deadline *today* is exactly what must be reminded.
    const led = await (await fetch(`${base}/due?now=${NOW}&leadMs=${86_400_000}`)).json()
    assert.deepEqual(led.data.items.map((i) => i.id), [seeded.late.id, seeded.today.id])
    assert.equal(led.data.items[1].state, 'today')
    // A shorter "today" window than the lead: still reminded, but honestly upcoming.
    const narrow = await (await fetch(`${base}/due?now=${NOW}&leadMs=${86_400_000}&soonMs=3600000`)).json()
    assert.equal(narrow.data.items.find((i) => i.id === seeded.today.id).state, 'upcoming')
  })
})

test('GET /due carries config.notify out with the list', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withClockedServer(NOW, { notify: true }, async (base) => {
    const body = await (await fetch(`${base}/due`)).json()
    assert.equal(body.data.notify, true)
    assert.deepEqual(body.data.items, [])
  })
})

// ----------------------------------------------------- v3: 本周视图（GET /report）
//
// `service.report` 从 v2 起就在（`task_report` 工具在用它），但直到 v3 面板上
// 有了「本周」这一档，人才第一次能读到它。口径全在 `lib/report.js`，路由只做
// 一件事：把 `from` / `to` 原样交出去，让缺省区间也走同一个 `now`。

/** A server whose service clock is pinned, for the report's default range. */
async function withReportServer(nowMs, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-report-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {}, now: () => nowMs })
  const route = createRoutes({ service, logger: { warn() {} } })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    await run(base, service, store)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

/** Epoch ms at a fixed UTC day offset from `NOW`, at 12:00Z (mid-day, no edge). */
const atDay = (NOW, offset, hour = 12) => Date.parse(
  `${new Date(NOW + offset * 86_400_000).toISOString().slice(0, 10)}T${String(hour).padStart(2, '0')}:00:00.000Z`,
)

test('GET /report answers the week with real numbers in totals, byDay and byWorkspace', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withReportServer(NOW, async (base) => {
    // The service clock is pinned at NOW, so every write lands on the same day.
    // Build the week by hand afterwards: the numbers below are then the only
    // thing the route could have answered, and each is a separate rule.
    await fetch(`${base}/create`, json('POST', { title: '本周新建' }))
    const two = await (await fetch(`${base}/create`, json('POST', { title: '本周开工' }))).json()
    const three = await (await fetch(`${base}/create`, json('POST', { title: '本周完成' }))).json()
    const four = await (await fetch(`${base}/create`, json('POST', { title: '本周取消' }))).json()
    // Left open on purpose: `open` / `doing` are current stock, not activity.
    await fetch(`${base}/create`, json('POST', { title: '还没动' }))

    // `two`: started only. `three`: started then confirmed done. `four`: cancelled.
    await fetch(`${base}/started?id=${two.data.id}`, json('POST', { sessionId: 's_1' }))
    await fetch(`${base}/started?id=${three.data.id}`, json('POST', { sessionId: 's_2' }))
    await fetch(`${base}/confirm?id=${three.data.id}`, json('POST'))
    await fetch(`${base}/status?id=${four.data.id}`, json('POST', { status: 'cancelled' }))

    // Five items created today is the honest number; `one` exists only to make
    // sure a plain `open` item is counted as neither started nor done.
    // Stock (independent of the range): `本周新建` + `还没动` are still `open`, `two`
    // is `doing`, `three` is `done` and `four` is `cancelled` — the last two are
    // neither open nor doing, which is exactly why 存量 is 3 and not 5.
    const body = await (await fetch(`${base}/report`)).json()
    assert.equal(body.ok, true)
    // `alive` (v4, 到区间末尾仍未结束): 本周新建 + 还没动（仍 open）+ 本周开工（doing）
    // = 3；完成与取消都已结束，不算。
    assert.deepEqual(body.data.totals, { created: 5, started: 2, done: 1, cancelled: 1, open: 2, doing: 1, alive: 3 })
    // One bucket, today (UTC) — the range ends today and every event is today's.
    assert.equal(body.data.byDay.length, 1)
    assert.equal(body.data.byDay[0].date, '2026-11-26')
    assert.deepEqual(
      { created: body.data.byDay[0].created, started: body.data.byDay[0].started, done: body.data.byDay[0].done },
      { created: 5, started: 2, done: 1 },
    )
    // No workspace on any of them: one bucket with the empty id, never dropped.
    assert.equal(body.data.byWorkspace.length, 1)
    assert.deepEqual(body.data.byWorkspace[0], {
      workspaceId: null, workspacePath: '', created: 5, done: 1,
    })
    assert.equal(body.data.range.to, '2026-11-26')

    // …and an explicit window that ends before the work happened drops it all.
    const earlier = await (await fetch(`${base}/report?from=2026-11-01&to=2026-11-02`)).json()
    assert.equal(earlier.ok, true)
    // 区间外的活动不计，但存量照旧回答「今天还剩多少」。
    // v4：区间 11-01~11-02 里这 5 条都还不存在（都是 11-26 建的），所以 alive 是 0 ——
    // 既没有事件、也谈不上"到期末仍未结束"。
    assert.deepEqual(earlier.data.totals, { created: 0, started: 0, done: 0, cancelled: 0, open: 2, doing: 1, alive: 0 })
    assert.deepEqual(earlier.data.byDay, [])
    assert.deepEqual(earlier.data.byWorkspace, [])
    assert.deepEqual(earlier.data.tasks, [])
    assert.deepEqual(earlier.data.range, { from: '2026-11-01', to: '2026-11-02' })
  })
})

test('GET /report with no range defaults to the last seven calendar days, today included', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withReportServer(NOW, async (base) => {
    const body = await (await fetch(`${base}/report`)).json()
    assert.equal(body.ok, true)
    // 26 − 6 = 20: today counts as one of the seven (`resolveRange` 的口径，
    // 路由不自己算一套).
    assert.deepEqual(body.data.range, { from: '2026-11-20', to: '2026-11-26' })
    // One end supplied: the other still defaults, and neither is invented here.
    const onlyTo = await (await fetch(`${base}/report?to=2026-11-25`)).json()
    assert.deepEqual(onlyTo.data.range, { from: '2026-11-19', to: '2026-11-25' })
    const onlyFrom = await (await fetch(`${base}/report?from=2026-11-24`)).json()
    assert.deepEqual(onlyFrom.data.range, { from: '2026-11-24', to: '2026-11-26' })
  })
})

test('v4: GET /report?from=&to= is a closed interval — both ends are whole UTC days', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withReportServer(NOW, async (base, _service, store) => {
    // The window is 11-01 .. 11-07; every item is stamped at a boundary of it.
    // Written straight through the service so the store's clock is not involved
    // (the server clock is pinned at NOW, which is nowhere near the window).
    const mk = (title, createdAt) => ({
      title, id: `t_${title}`, description: '', workspaceId: null, workspacePath: '',
      status: 'open', createdAt, startedAt: null, doneAt: null, cancelledAt: null,
      updatedAt: createdAt, dueAt: null, tags: [], sessions: [], items: [],
      completion: null, review: null, activity: [],
    })
    // `store.mutate` writes the document it was handed, so the callback edits it
    // in place (returning a new object would be written and then forgotten).
    await store.mutate((doc) => {
      doc.tasks = [
        // Inside both ends of the closed interval.
        mk('first', Date.parse('2026-11-01T00:00:00.000Z')),
        mk('last', Date.parse('2026-11-07T23:59:59.999Z')),
        // One millisecond outside each end.
        mk('before', Date.parse('2026-10-31T23:59:59.999Z')),
        mk('after', Date.parse('2026-11-08T00:00:00.000Z')),
      ]
    })

    const body = await (await fetch(`${base}/report?from=2026-11-01&to=2026-11-07`)).json()
    assert.equal(body.ok, true)
    // Pure dates in, the whole UTC days out: 首尾都算.
    assert.deepEqual(body.data.range, { from: '2026-11-01', to: '2026-11-07' })
    // Only the two boundary items are「进了区间」— and 11-07 23:59:59.999 is still 11-07.
    assert.equal(body.data.totals.created, 2, '闭区间：首日 00:00:00.000 与末日 23:59:59.999 都要算')
    assert.deepEqual(body.data.byDay.map((row) => row.date), ['2026-11-01', '2026-11-07'])
    // (`t_before` is in there too, by the other half of the rule: it existed on
    // 10-31 and nobody finished it, so it is still owed during this window.)
    assert.deepEqual(body.data.tasks.map((row) => row.id).sort(), ['t_before', 't_first', 't_last'])
    assert.equal(body.data.totals.alive, 3)
    // A full timestamp is accepted too, and is cut to the day it falls in.
    const stamped = await (await fetch(`${base}/report?from=2026-11-01T13:00:00.000Z&to=2026-11-07T13:00:00.000Z`)).json()
    assert.deepEqual(stamped.data.range, { from: '2026-11-01', to: '2026-11-07' })
  })
})

test('GET /report refuses a malformed date or a reversed range with 400 bad-request', async () => {
  const NOW = Date.parse('2026-11-26T12:00:00.000Z')
  await withReportServer(NOW, async (base) => {
    const cases = [
      'from=abc',
      'to=not-a-date',
      'from=2026-13-45',
      'from=2026-11-26&to=2026-11-01',
    ]
    for (const query of cases) {
      const response = await fetch(`${base}/report?${query}`)
      assert.equal(response.status, 400, query)
      const body = await response.json()
      assert.equal(body.ok, false, query)
      assert.equal(body.error.code, 'bad-request', query)
      assert.equal(typeof body.error.message, 'string', query)
    }
    // A blank value is "not supplied", not a parse error: the panel sends
    // `from=` (empty) while the view is settling.
    const blank = await fetch(`${base}/report?from=&to=`)
    assert.equal(blank.status, 400, '空字符串也是一个非法的 from：不静默当成缺省')
  })
})
