/**
 * The browser panel's HTTP surface.
 *
 * Registered as one `prefix` route on `ctx.webServer`; the client calls it with
 * a document-relative path (`api/dsh-tasks/list`) because the GUI serves the
 * app under `<base href="./">`. The handler therefore resolves the sub-path
 * from the *first* occurrence of the route prefix, so a page mounted under
 * `/some/gui/base/` still reaches the same endpoints.
 *
 * Only the human side is reachable here: `propose` and `claimComplete` are Agent
 * tools and deliberately have no route, so a page cannot write either queue.
 * Neither can it write `note` — that is an Agent tool too (spec §6.4).
 *
 * @module dsh-tasks/routes
 */

import { DEFAULT_SOON_MS, dueReminders } from './due.js'
import { TaskError } from './model.js'
import { StoreError } from './store.js'

/** Absolute pathname of the surface; the client links to it without the slash. */
export const ROUTE_PATH = '/api/dsh-tasks'

/** Request bodies above this are refused with 413 rather than buffered. */
const MAX_BODY_BYTES = 1_048_576

const STATUS_OF = {
  'bad-request': 400,
  'not-found': 404,
  // Kept because the code→status table asks for it. It is unreachable on this
  // surface: every route pins its own actor to `human`, so no request can reach
  // the "people only" gate. Do not try to write a 403 test here.
  'needs-human': 403,
  'store-corrupt': 500,
  'store-unreadable': 500,
  'store-locked': 503,
  // The Host has no `workspaceRegistry` service (a slim profile, a headless
  // install): the panel keeps working, it just cannot name workspaces.
  'workspace-unavailable': 503,
}

/**
 * `GET /list` scope.
 *
 *  - absent or `all`: every workspace (v0's default);
 *  - `workspace` plus a non-empty `workspaceId`: that workspace, i.e. exactly the
 *    filter `workspaceId` already applies, so it is accepted as the same thing;
 *  - `workspace` without one: refused. Resolving "the current workspace" needs a
 *    session→workspace lookup that v1 adds with `/session-workspace`; guessing
 *    here would silently answer with another workspace's items;
 *  - anything else: refused.
 */
function assertScope(raw, workspaceId) {
  if (raw === null || raw === 'all') return
  if (raw === 'workspace' && typeof workspaceId === 'string' && workspaceId !== '') return
  if (raw === 'workspace') {
    throw failure('bad-request', 'scope=workspace 需要一并给出 workspaceId：解析当前工作区（/session-workspace）v1 提供')
  }
  throw failure('bad-request', `scope=${raw} 不支持：只接受 scope=all 或 scope=workspace&workspaceId=…`)
}

function send(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * How far ahead the reminder list reaches by default: one day.
 *
 * The panel always passes its own value; this default exists for a caller that
 * reads the route by hand (`curl …/due`). It is **not** `dueReminders`' own
 * default: that one is 0, which hides everything due *today* — the very case a
 * reminder is for.
 */
export const DEFAULT_LEAD_MS = 24 * 3_600_000

const ok = (res, data) => send(res, 200, { ok: true, data })
const fail = (res, status, code, message) => send(res, status, { ok: false, error: { code, message } })

const failure = (code, message) => Object.assign(new Error(message), { code })

/**
 * Buffer a JSON body. An empty body is `{}`, not a parse error: the client sends
 * `POST /confirm?id=…` with nothing to say and that must not be a 400.
 */
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    const settle = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > max) {
        settle(reject, failure('too-large', 'body too large'))
        // Drain instead of destroying: destroying the socket makes the client see
        // ECONNRESET instead of the 413 this handler is about to write.
        req.resume()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') return settle(resolve, {})
      try { settle(resolve, JSON.parse(text)) } catch (error) {
        settle(reject, failure('bad-request', `invalid JSON: ${String(error?.message ?? error)}`))
      }
    })
    req.on('error', (error) => settle(reject, error))
  })
}

/** `undefined` for absent or blank; otherwise the coerced number. */
function numberParam(raw) {
  if (raw === null || raw.trim() === '') return undefined
  const value = Number(raw)
  return Number.isFinite(value) ? value : undefined
}

/**
 * `now` — the client's own clock, in epoch ms.
 *
 * A page that asks 「现在到期了吗」 already knows what time it is to the user, and
 * the Host may be in another zone; so the caller supplies it. Anything that is
 * not a finite number is refused rather than quietly replaced by the Host's
 * clock: the answer would then be about a different moment than the one asked
 * about, and the panel would show deadlines that are not due for that person.
 */
function nowParam(raw, fallback) {
  if (raw === null || raw.trim() === '') return fallback()
  const value = Number(raw)
  if (!Number.isFinite(value)) throw failure('bad-request', `now=${raw} 不是合法的毫秒时间戳`)
  return value
}

/**
 * A duration parameter: a non-negative finite number, or the default.
 *
 * Negative or unparseable values fall back instead of being refused — unlike
 * `now`, a wrong `leadMs` cannot answer about the wrong moment, it only widens
 * or narrows the window. Clamping keeps the list honest (`leadMs: -1` would
 * otherwise drop overdue items, since `dueMs - (-1) > now`).
 */
function spanParam(raw, fallback) {
  const value = numberParam(raw)
  return value === undefined || value < 0 ? fallback : value
}

/** Percent-decode a path segment; a malformed escape is the caller's mistake. */
function decode(segment) {
  try { return decodeURIComponent(segment) } catch { return segment }
}

/**
 * 15 of the service's 18 methods, one endpoint each; the other 3 are Agent tools.
 * The last row is not a service method at all: it proxies the Host's workspace
 * registry, which the HTTP side needs to name the workspaces tasks bind to.
 */
export const ROUTE_TABLE = Object.freeze([
  'GET /list',
  'GET /get',
  'POST /create',
  'PATCH /update',
  'POST /status',
  // 客户端建好会话之后回来记账（spec §8.3 的顺序：先建会话，再改状态）。
  'POST /started',
  'POST /confirm',
  'POST /reject-claim',
  'POST /items',
  'POST /link-session',
  // 挂错了要能摘：与 `/link-session` 对称，会话 id 同样走 body。
  'DELETE /unlink-session',
  'DELETE /remove',
  'GET /proposals',
  'POST /proposal/accept',
  'POST /proposal/dismiss',
  'GET /workspaces',
  // v3: the reminder list. Not a service method — it is `lib/due.js` over `list`.
  'GET /due',
  // v3: 周报。`service.report` 从 v2 起就有（`task_report` 工具在用），这里只是
  // 给面板「本周」视图补上人的入口。纯读，没有第二条写路径。
  'GET /report',
])

/**
 * @param {object} options
 * @param {object} options.service  the one write path (see ./service.js)
 * @param {object | (() => object | undefined)} [options.workspaceRegistry]  the
 *   Host service, when the profile has one, or a thunk resolving it at request
 *   time. The thunk matters on DSH 0.3+: workspaceRegistry activates after its
 *   async initialization, possibly later than this surface is registered.
 *   Optional on purpose: a slim composition may not have it, and putting it in
 *   `ctx.inject` would then stop the whole surface from being registered.
 * @param {object} [options.logger]
 * @param {number} [options.maxBodyBytes]
 * @param {() => number} [options.now]  the Host clock, for `/due` without `now`
 * @param {boolean} [options.notify]    `config.notify`, carried out by `/due`
 */
export function createRoutes({
  service,
  workspaceRegistry,
  logger,
  maxBodyBytes = MAX_BODY_BYTES,
  now = () => Date.now(),
  notify = false,
}) {
  const currentWorkspaceRegistry = () => (typeof workspaceRegistry === 'function'
    ? workspaceRegistry()
    : workspaceRegistry)
  const routes = {
    'GET /list': (ctx) => {
      const scope = ctx.query.get('scope')
      const workspaceId = ctx.query.get('workspaceId') ?? undefined
      assertScope(scope, workspaceId)
      return service.list({
        status: ctx.query.get('status') ?? undefined,
        workspaceId,
        q: ctx.query.get('q') ?? undefined,
        limit: numberParam(ctx.query.get('limit')),
      })
    },
    'GET /get': (ctx) => service.get(ctx.id()),
    'POST /create': (ctx) => service.create(ctx.body),
    'PATCH /update': (ctx) => service.patch(ctx.id(), ctx.body.fields ?? ctx.body, 'human'),
    'POST /status': (ctx) => service.setStatus(ctx.id(), ctx.body.status),
    // The session id travels in the body; the task id in the query (or body).
    'POST /started': (ctx) => service.start(ctx.id(), ctx.body.sessionId),
    'POST /confirm': (ctx) => service.confirmComplete(ctx.id()),
    'POST /reject-claim': (ctx) => service.rejectClaim(ctx.id()),
    'POST /items': (ctx) => service.setItems(ctx.id(), ctx.body.items, 'human'),
    // 会话 id 在 body，工作项 id 在查询串。会话从哪个工作区开的，就是它所属的
    // 项目：客户端把算出来的 `workspaceId` / `workspacePath` 一起递过来，这里
    // 翻成模型认的 `{ id, path }` 并进列表（已存在不重复，主工作区不动）。
    // 算不出工作区时两个字段都不带，路由照旧只挂会话。
    'POST /link-session': (ctx) => service.linkSession(
      ctx.id(),
      ctx.body.sessionId,
      'human',
      typeof ctx.body.workspaceId === 'string' && ctx.body.workspaceId !== ''
        ? {
          id: ctx.body.workspaceId,
          path: typeof ctx.body.workspacePath === 'string' ? ctx.body.workspacePath : '',
        }
        : null,
    ),
    'DELETE /unlink-session': (ctx) => service.unlinkSession(ctx.id(), ctx.body.sessionId, 'human'),
    'DELETE /remove': (ctx) => service.remove(ctx.id()),
    'GET /proposals': (ctx) => service.listProposals({ state: ctx.query.get('state') ?? 'pending' }),
    'POST /proposal/accept': (ctx) => service.acceptProposal(ctx.body.id, ctx.body.overrides ?? {}),
    'POST /proposal/dismiss': (ctx) => service.dismissProposal(ctx.body.id),
    // The Host spells a workspace `{ id, title, path }`; the client-side model
    // spells the binding `workspaceId`. Translate once, here, and never let a
    // half-built record through: every field is a string.
    'GET /workspaces': () => {
      const registry = currentWorkspaceRegistry()
      if (registry === undefined || registry === null
        || typeof registry.list !== 'function') {
        throw new TaskError('workspace-unavailable', '宿主没有 workspaceRegistry 服务，无法列出工作区')
      }
      const items = registry.list()
      const list = Array.isArray(items) ? items : []
      return list.map((item) => ({
        workspaceId: String(item?.id ?? ''),
        title: String(item?.title ?? ''),
        path: String(item?.path ?? ''),
      }))
    },
    /**
     * The reminder list, and the one place this 口径 is decided (`lib/due.js`).
     *
     * The client bundle cannot import `lib/`, so computing this in the browser
     * would mean a second copy of the rules that could drift from the tools.
     * Instead the page sends `now` (its own clock) and the Host answers with
     * the same judgement the Agent tools would use.
     *
     * `notify` travels with every answer: whether desktop notifications are on
     * is Host config, and the page has no other way to learn it.
     */
    'GET /due': async (ctx) => {
      const at = nowParam(ctx.query.get('now'), now)
      const items = dueReminders(await service.list({}), {
        now: at,
        leadMs: spanParam(ctx.query.get('leadMs'), DEFAULT_LEAD_MS),
        soonMs: spanParam(ctx.query.get('soonMs'), DEFAULT_SOON_MS),
      })
      return { items, notify: notify === true }
    },
    /**
     * The weekly report (spec §8.6 的显示那一半).
     *
     * The counting rules — what a day boundary is, what counts as `done`, the
     * seven-day default — live in `lib/report.js` and are reached through
     * `service.report`. This row must not re-derive any of them: a second copy
     * in the browser or here would drift from the `task_report` tool, and the
     * panel would then quietly disagree with the Agent about the same week.
     *
     * `from` / `to` absent → the service's own default (rolling seven days
     * ending today). Only a **malformed** date is refused, and it is refused by
     * `resolveRange` itself: `TaskError('bad-request')` carries out the 400.
     */
    'GET /report': (ctx) => service.report({
      from: ctx.query.get('from') ?? undefined,
      to: ctx.query.get('to') ?? undefined,
    }),
  }
  // `propose`, `claimComplete` and `note` have no row: they are Agent tools, and
  // a page that could call them would own the two queues a person must own.
  for (const row of ROUTE_TABLE) {
    if (routes[row] === undefined) throw new Error(`dsh-tasks: 路由表缺少 ${row}`)
  }

  async function dispatch(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    // Prefix matching is on the first occurrence, not a bare `startsWith` strip:
    // under `<base href="./">` the pathname carries the page's own base in front.
    const at = url.pathname.indexOf(ROUTE_PATH)
    const onSurface = at !== -1
    const pathname = onSurface
      ? (url.pathname.slice(at + ROUTE_PATH.length) || '/')
      : url.pathname
    const query = url.searchParams
    const method = (req.method ?? 'GET').toUpperCase()

    const route = onSurface ? routes[`${method} ${decode(pathname)}`] : undefined
    if (route === undefined) {
      // Do not leave an unread body on the socket; the answer is about the path.
      req.resume()
      fail(res, 404, 'not-found', `没有这个接口：${method} ${pathname}`)
      return
    }

    const body = method === 'GET' ? {} : await readBody(req, maxBodyBytes)
    // A malformed body is a malformed request, not a server fault.
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw failure('bad-request', '请求体必须是 JSON 对象')
    }
    const id = () => {
      const value = query.get('id') ?? body.id ?? ''
      return typeof value === 'string' ? value : ''
    }
    ok(res, await route({ body, query, id }))
  }

  return {
    kind: 'prefix',
    path: ROUTE_PATH,
    handler(req, res) {
      return dispatch(req, res).catch((error) => {
        if (error?.code === 'too-large') { fail(res, 413, 'bad-request', '请求体过大'); return }
        if (error instanceof TaskError || error instanceof StoreError) {
          const status = STATUS_OF[error.code] ?? 400
          if (status >= 500) logger?.warn?.(`dsh-tasks: ${error.code}: ${error.message || error.reason || ''}`)
          fail(res, status, error.code, error.message || error.reason || error.code)
          return
        }
        // Local guards (bad JSON, non-object body) carry the same `bad-request`
        // code as the model; they are caller faults, so they answer 400.
        if (error?.code === 'bad-request') { fail(res, 400, 'bad-request', error.message); return }
        logger?.warn?.(`dsh-tasks: 未预期的错误 ${String(error?.stack ?? error)}`)
        fail(res, 500, 'internal', '服务器内部错误')
      })
    },
  }
}
