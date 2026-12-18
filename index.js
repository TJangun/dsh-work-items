/**
 * dsh-tasks — Host half.
 *
 * 解析 config、建 store 与 service（唯一写入路径）、把版本号与 id 固定下来，
 * 并在 webServer 存在时挂上面板用的 HTTP 面。
 *
 * v2 加了三块可选面：Agent 工具（`ctx.inject(['tools'])`）、prompt 指南
 * （`ctx.inject(['systemPrompt'])`）与 HTTP 面。三者都靠 `toolGroups` / `guidance`
 * 开关，且彼此独立——宿主缺哪个服务，就少哪一块，其余照常。
 *
 * @module dsh-tasks
 */

import { createRoutes } from './lib/routes.js'
import { createStore } from './lib/store.js'
import { createService, resolveStoreFile } from './lib/service.js'
import { createTools, selectTools } from './lib/tools.js'

/** Must equal package.json's version (kept in sync by a manifest test). */
export const VERSION = '0.3.6'

/** Plugin id; also the Loader row id in cordis.patch.yml. */
export const name = 'dsh-tasks'

/** Applied when the profile's patch row gives no config. */
export const DEFAULTS = Object.freeze({
  storePath: '',
  guidance: true,
  toolGroups: 'all',
  activityLimit: 50,
  // v3: 桌面系统通知，缺省关。开着也只是把这项能力交出去——真正的权限请求
  // 只在页面里点「开启通知」时发生，见 client.js。
  notify: false,
})

const TOOL_GROUPS = new Set(['all', 'core', 'none'])

/** Where the guidance sits in the assembled prompt. */
const GUIDANCE_ORDER = 9000

/**
 * The one text in this plugin that asks the model to act on its own initiative.
 *
 * It states both sides on purpose: what deserves a proposal and what does not.
 * A prompt that only says "record things" produces proposals for every question
 * the user asks, and a full 「待创建」 queue is worse than an empty one — the
 * user stops reading it, and then the one proposal that mattered is lost too.
 *
 * Kept short: it is injected on every turn, so its length is the steady-state
 * token cost. Every tool it names must be in `lib/tools.js` *and* in the `core`
 * group (the smallest registered set), or `toolGroups: 'core'` would teach the
 * model to call something that is not there.
 *
 * @type {string}
 */
export const GUIDANCE = [
  '【dsh-tasks 工作项】用户有一份跨会话的工作项盘（面板「工作项」）。你只有两个入口，且都只是提交、当场不生效：',
  '- `task_propose`：叫「新建」时先看本会话挂了谁——**挂了工作项就默认加成那条的子项**'
  + '（回复「已加到某某的子项里」）；会话没挂载、或这件事跟手上那条无关时，用 `kind:"task"`'
  + '提一条**独立**的新工作项，进「待创建」等用户点头。',
  '- `task_complete`：提交**完成声明** → 进「待确认」，状态不变，用户点头才算做完。别写成「已完成」。',
  '**值得提案**：要来回几轮才交付、要产出交付物、或要跨会话跟进的事。`reason` 用一句话说清为什么值得记。该提就提——人点头只是一道闸，不是不提的理由。',
  '**别提案**：一次能答完的、闲聊、纯查询（查清单用 `task_list`）；「要不要做 X」「选 A 还是 B」是问题，直接在对话里问。进展写 `task_note`，别改写 `description`（那是用户自己的字）。',
  '**并行**：一条工作项若有多个会话参与，只报你这一段的进展与完成，别替别的会话断言整体完成。',
].join('\n')

/**
 * Normalize the row's config. An unusable value warns and falls back to the
 * default — a typo must never silently change behaviour.
 */
export function resolveConfig(raw = {}, logger = console) {
  const warn = (msg) => {
    try { logger?.warn?.(`dsh-tasks: ${msg}`) } catch { /* logging must not throw */ }
  }
  const out = { ...DEFAULTS }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    warn('config 不是对象，全部使用默认值')
    return out
  }
  if (typeof raw.storePath === 'string') out.storePath = raw.storePath
  // 只有明确的 `true` 才算开：一个拼错的值（`"yes"`、`1`）不该悄悄打开通知。
  if (raw.notify !== undefined) out.notify = raw.notify === true
  // 没有 `launchMode`：v1 不实现发送模式（`ctx.remote.session.prompt` 不在本期
  // Consumes 里）。一个"配了也无效、只会告警"的键比没有更危险——安装的人会以为
  // 它有效——所以连默认值和告警都一起删掉，老 profile 里留着它也只是被忽略。
  if (raw.guidance !== undefined) out.guidance = raw.guidance !== false
  if (raw.toolGroups !== undefined) {
    if (TOOL_GROUPS.has(raw.toolGroups)) out.toolGroups = raw.toolGroups
    else {
      warn(`未知 toolGroups=${String(raw.toolGroups)}，按 ${DEFAULTS.toolGroups} 处理`)
      out.toolGroups = DEFAULTS.toolGroups
    }
  }
  if (Number.isInteger(raw.activityLimit) && raw.activityLimit > 0 && raw.activityLimit <= 500) {
    out.activityLimit = raw.activityLimit
  } else if (raw.activityLimit !== undefined && raw.activityLimit !== DEFAULTS.activityLimit) {
    warn(`activityLimit=${String(raw.activityLimit)} 不可用，按 ${DEFAULTS.activityLimit} 处理`)
  }
  return out
}

/**
 * Activate the Host half. The store and service are the one write path and live
 * in this closure — never on the cordis Context — so nothing else can reach
 * around the service to the file.
 *
 * The HTTP route and the Agent tools are the only resources that need
 * releasing, so they are the only things registered through an effect; the
 * startup log stays a plain call.
 */
export function apply(ctx, config = {}) {
  const resolved = resolveConfig(config, ctx?.logger)
  const file = resolveStoreFile(resolved)
  const store = createStore({ file, logger: ctx?.logger })
  const service = createService({ store, config: resolved })

  // 纯日志不需要 ctx.effect：没有可释放资源，用 effect 反而让无 ctx 的调用彻底静默。
  ctx?.logger?.info?.(`dsh-tasks: v${VERSION} 已加载（${file}）`)

  // No webServer (headless/TUI profile): the data plane still works, just unbound.
  ctx?.inject?.(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const logger = webCtx.logger ?? ctx?.logger
      // Optional Host service, looked up instead of injected: a profile without
      // it must still get this surface (the route then answers 503 and the
      // panel's workspace picker stays empty). That degradation is by design,
      // but it must not be *silent*: without this line `/workspaces` is a
      // permanent 503 with nothing anywhere saying why.
      // DSH 0.3 的 workspaceRegistry 要等存储与会话索引异步初始化完才激活；
      // webServer 注入回调跑得更早，此刻 get() 还拿不到。必须每次请求现查，
      // 不能把这一次的 undefined 永久当成“宿主没有注册表”。
      const getWorkspaceRegistry = () => webCtx.get?.('workspaceRegistry')
      const pendingRegistry = webCtx.get?.('workspaceRegistry', false)
      if ((pendingRegistry === undefined || pendingRegistry === null)
        && (getWorkspaceRegistry() === undefined || getWorkspaceRegistry() === null)) {
        try {
          logger?.warn?.('dsh-tasks: 宿主没有 workspaceRegistry，工作区选择将为空（/workspaces 会答 503）')
        } catch {
          /* logging must not throw */
        }
      }
      const route = createRoutes({
        service,
        workspaceRegistry: getWorkspaceRegistry,
        logger,
        notify: resolved.notify === true,
      })
      const dispose = webCtx.webServer.register(route)
      logger?.info?.(`dsh-tasks: HTTP 面已注册 ${route.path}`)
      return () => dispose?.()
    }, 'dsh-tasks: http routes')
  })

  // No tools service (a slim composition): the panel and the HTTP surface still
  // work, the Agent just cannot see the items. Nothing to say in the log — the
  // route above is the human-facing surface and this is an optional extra.
  ctx?.inject?.(['tools'], (toolCtx) => {
    toolCtx.effect(() => {
      const logger = toolCtx.logger ?? ctx?.logger
      // Optional Host service, looked up at registration and never injected:
      // `inject` would not call back at all without it, and then the tools —
      // which can still file an unbound proposal — would silently disappear.
      // 同 HTTP 面：注册工具时注册表可能还没激活，调用时再取当前服务。
      const getWorkspaceRegistry = () => toolCtx.get?.('workspaceRegistry')
      const definitions = selectTools(createTools(service, { workspaceRegistry: getWorkspaceRegistry }), resolved.toolGroups)
      const disposers = definitions.map((definition) => toolCtx.tools.register(definition))
      if (definitions.length > 0) {
        logger?.info?.(`dsh-tasks: 已注册 ${definitions.length} 个 Agent 工具（toolGroups=${resolved.toolGroups}）`)
      }
      // One disposer for the lot: a half-unregistered tool set would leave the
      // model with `task_propose` but no `task_list`.
      return () => {
        for (const dispose of disposers) {
          try {
            dispose?.()
          } catch {
            /* a tool already gone must not stop the rest from leaving */
          }
        }
      }
    }, 'dsh-tasks: tools')
  })

  // The guidance teaches the model to call the tools, so it follows them: with
  // `toolGroups: 'none'` (or `guidance: false`) nothing is registered. Telling
  // the model to use a tool that was switched off is worse than saying nothing
  // — it produces a call that cannot exist.
  if (resolved.guidance !== false && resolved.toolGroups !== 'none') {
    // No systemPrompt service (a slim composition): no guidance, and nothing to
    // say — the tools still work, and `inject` never calls back.
    ctx?.inject?.(['systemPrompt'], (promptCtx) => {
      return promptCtx.effect(() => {
        try {
          return promptCtx.systemPrompt.section({
            name: 'dsh-tasks',
            order: GUIDANCE_ORDER,
            text: GUIDANCE,
            // The host interpolates `{{var}}` by default and an unregistered name
            // fails the whole assembly. This is prose for a reader, not a template.
            interpolate: false,
          })
        } catch (error) {
          // A host whose `section()` changed shape must not take the tools down
          // with it: warn and carry on without the guidance.
          try {
            const logger = promptCtx.logger ?? ctx?.logger
            logger?.warn?.(`dsh-tasks: prompt 指南注册失败：${error?.message ?? error}`)
          } catch {
            /* logging must not throw */
          }
          return () => {}
        }
      }, 'dsh-tasks: guidance')
    })
  }
}
