/**
 * The single write path.
 *
 * Routes and (later) Agent tools both call these methods; neither owns rules of
 * its own. The actor is fixed per method, not passed as an argument the caller
 * could lie about:
 *
 *  - create / setStatus / start / confirmComplete / rejectClaim / remove: human only
 *  - propose / claimComplete: agent only
 *  - patch / setItems / linkSession / unlinkSession / note: either, recorded
 *
 * @module dsh-tasks/service
 */

import os from 'node:os'
import path from 'node:path'

import * as model from './model.js'
import { buildReport } from './report.js'

/** Where the document lives; `config.storePath` wins when set. */
export function resolveStoreFile(config = {}) {
  if (typeof config.storePath === 'string' && config.storePath.trim() !== '') {
    return path.resolve(config.storePath)
  }
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  return path.join(home, 'dsh-tasks', 'tasks.json')
}

/**
 * @param {{ store: { read: Function, mutate: Function }, config?: object, now?: Function }} deps
 */
export function createService({ store, config = {}, now = () => Date.now() }) {
  const activityLimit = Number.isInteger(config.activityLimit) ? config.activityLimit : 50
  const stamp = () => now()
  const write = (fn) => store.mutate((doc) => fn(doc))

  /**
   * The one check the service owns itself: 「两者皆可」的方法由调用方声明 actor，
   * 拼错的 actor 是调用方的 bug（bad-request），不是权限问题（needs-human）。
   * 目的是保证 13 个方法的失败通道一致 —— 全部是 rejection。
   */
  function requireActor(actor) {
    if (actor !== 'human' && actor !== 'agent') {
      throw new model.TaskError('bad-request', `未知 actor ${String(actor)}`)
    }
  }

  const byUpdated = (a, b) => b.updatedAt - a.updatedAt

  return {
    // ---------------------------------------------------------------- reads
    async list({ status, workspaceId, q, limit } = {}) {
      const doc = await store.read()
      let tasks = doc.tasks
      if (status !== undefined && status !== '') tasks = tasks.filter((t) => t.status === status)
      if (workspaceId !== undefined && workspaceId !== '') {
        tasks = tasks.filter((t) => t.workspaceId === workspaceId)
      }
      if (q !== undefined && q !== '') {
        const needle = q.toLowerCase()
        tasks = tasks.filter((t) => t.title.toLowerCase().includes(needle)
          || t.description.toLowerCase().includes(needle)
          || t.tags.some((tag) => tag.toLowerCase().includes(needle)))
      }
      const sorted = [...tasks].sort(byUpdated)
      return Number.isInteger(limit) && limit > 0 ? sorted.slice(0, limit) : sorted
    },

    async get(id) {
      const doc = await store.read()
      const task = doc.tasks.find((t) => t.id === id)
      if (task === undefined) throw new model.TaskError('not-found', `工作项 ${id} 不存在`)
      return task
    },

    async listProposals({ state = 'pending' } = {}) {
      const doc = await store.read()
      const proposals = state === 'all' ? doc.proposals : doc.proposals.filter((p) => p.state === state)
      return [...proposals].sort((a, b) => b.createdAt - a.createdAt)
    },

    /**
     * 周报。只读，但要先读完整个 doc 再聚合：口径全在纯函数 `buildReport` 里，
     * 这里只负责把 range 交给它、把 `now` 注入进去（缺省区间是「最近 7 天」，
     * 以注入的时钟为准，不是真实时钟）。日期非法 / 区间反了都是 `bad-request`。
     */
    async report({ from, to } = {}) {
      const doc = await store.read()
      return buildReport(doc.tasks, { from, to, now: stamp() })
    },

    // -------------------------------------------------------------- writes
    create(input) {
      return write((doc) => model.createTask(doc, input, { actor: 'human', now: stamp(), activityLimit }))
    },

    propose(input) {
      return write((doc) => model.propose(doc, input, { actor: 'agent', now: stamp() }))
    },

    acceptProposal(id, overrides = {}) {
      return write((doc) => model.acceptProposal(doc, id, overrides, { actor: 'human', now: stamp(), activityLimit }))
    },

    dismissProposal(id) {
      return write((doc) => model.dismissProposal(doc, id, { actor: 'human', now: stamp() }))
    },

    setStatus(id, next) {
      return write((doc) => model.setStatus(doc, id, next, { actor: 'human', now: stamp(), activityLimit }))
    },

    // 开工的会话是客户端先建好的，这里只收 id：脚本没法借这条路改状态
    // （没有 actor 参数可传），human 是写死的。
    start(id, sessionId) {
      return write((doc) => model.startTask(doc, id, { sessionId }, { actor: 'human', now: stamp(), activityLimit }))
    },

    confirmComplete(id) {
      return write((doc) => model.confirmComplete(doc, id, { actor: 'human', now: stamp(), activityLimit }))
    },

    rejectClaim(id) {
      return write((doc) => model.rejectClaim(doc, id, { actor: 'human', now: stamp(), activityLimit }))
    },

    claimComplete(id, claim) {
      return write((doc) => model.claimComplete(doc, id, claim, { actor: 'agent', now: stamp(), activityLimit }))
    },

    // `write` 的每一步（含这里的 actor 守卫）都在 mutate 的异步链条里，失败一律是
    // rejection：路由写 `try { await … } catch` 不会漏接成未捕获异常。
    patch(id, fields, actor = 'human') {
      return write((doc) => {
        requireActor(actor)
        return model.applyPatch(doc, id, fields, { actor, now: stamp(), activityLimit })
      })
    },

    setItems(id, items, actor = 'human') {
      return write((doc) => {
        requireActor(actor)
        return model.setItems(doc, id, items, { actor, now: stamp(), activityLimit })
      })
    },

    linkSession(id, sessionId, actor = 'human', workspace = null) {
      return write((doc) => {
        requireActor(actor)
        return model.linkSession(doc, id, sessionId, {
          actor, now: stamp(), activityLimit, workspace,
        })
      })
    },

    // 与 `linkSession` 同形：actor 只能由调用方声明（路由钉死 human），传一个
    // 拼错的 actor 是 bad-request 的 rejection，不是同步抛。
    unlinkSession(id, sessionId, actor = 'human') {
      return write((doc) => {
        requireActor(actor)
        return model.unlinkSession(doc, id, sessionId, { actor, now: stamp(), activityLimit })
      })
    },

    note(id, text, actor = 'human') {
      return write((doc) => {
        requireActor(actor)
        return model.noteTask(doc, id, text, { actor, now: stamp(), activityLimit })
      })
    },

    remove(id) {
      return write((doc) => model.removeTask(doc, id, { actor: 'human', now: stamp(), activityLimit }))
    },
  }
}
