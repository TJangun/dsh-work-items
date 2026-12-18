import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url)) + '/..'
const read = (p) => readFile(path.join(root, p), 'utf8')

test('package.json declares a bundle patch and a client half', async () => {
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(pkg.name, 'dsh-tasks')
  assert.equal(pkg.type, 'module')
  assert.deepEqual(pkg.dependencies ?? {}, {})
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.ok(pkg.exports['./locale/*.json'])
  assert.ok(pkg.files.includes('client.js'))
  const mod = await import(path.join(root, 'index.js'))
  assert.equal(mod.VERSION, pkg.version)
})

test('the patch inserts exactly one row named dsh-tasks', async () => {
  const yml = await read('cordis.patch.yml')
  assert.match(yml, /id:\s*dsh-tasks/)
  assert.match(yml, /name:\s*['"]?dsh-tasks['"]?/)
  // patch 里的 config 与 DEFAULTS 是同一份东西：多写一个 v1 不实现的键，
  // 安装的人就会以为它有效。
  assert.doesNotMatch(yml, /launchMode/, 'bundle patch 不该再写 launchMode')
})

test('display metadata exists in both locales', async () => {
  for (const lang of ['zh', 'en']) {
    const dict = JSON.parse(await read(`locale/${lang}.json`))
    assert.ok(dict.meta.title.length > 0, `${lang} meta.title`)
    assert.ok(dict.meta.description.length > 20, `${lang} meta.description`)
  }
  assert.ok(existsSync(path.join(root, 'icon.svg')))
})

test('index.js exports the entry contract', async () => {
  const mod = await import(path.join(root, 'index.js'))
  assert.equal(mod.name, 'dsh-tasks')
  assert.equal(typeof mod.apply, 'function')
  assert.equal(typeof mod.resolveConfig, 'function')
  const config = mod.resolveConfig({}, { warn: () => {} })
  assert.deepEqual(config, {
    storePath: '', guidance: true, toolGroups: 'all', activityLimit: 50, notify: false,
  })
  // v3 的系统通知默认关：打开它只是把这项能力交出去，权限请求仍在页面里由人点。
  assert.equal(config.notify, false)
  assert.equal(mod.resolveConfig({ notify: true }, { warn: () => {} }).notify, true)
  for (const raw of ['yes', 1, null]) {
    assert.equal(mod.resolveConfig({ notify: raw }, { warn: () => {} }).notify, false, `notify=${JSON.stringify(raw)}`)
  }
  // 作用域两档已经删掉（主面板是独立页面，不归属任何工作区），配置里也没有它了。
  assert.equal('defaultScope' in config, false)
  // `launchMode` 同样删掉了：v1 没有发送模式（`ctx.remote.session.prompt` 属 v2）。
  // 留一个"配了也无效、只会告警"的键比没有更危险，所以它连默认值都不该有。
  assert.equal('launchMode' in config, false)
})

test('a launchMode key in the profile is ignored without pretending to work', async () => {
  const mod = await import(path.join(root, 'index.js'))
  // 老 profile 里可能还留着这个键（那里 config 是整体替换，不是深合并）。v1 既
  // 不实现发送模式，也不该继续假装"接受了这个值、只是降级"：键不存在，值不出现，
  // 也不再为它发一条谁都看不懂的告警。
  for (const raw of [{ launchMode: 'send' }, { launchMode: 'draft' }, { launchMode: 'teleport' }]) {
    const warnings = []
    const config = mod.resolveConfig(raw, { warn: (m) => warnings.push(m) })
    assert.equal('launchMode' in config, false, `${JSON.stringify(raw)} 仍然产出了 launchMode`)
    assert.deepEqual(warnings, [], `launchMode 不该再有任何告警：${JSON.stringify(warnings)}`)
    assert.deepEqual(config, mod.resolveConfig({}, { warn: () => {} }), '其余配置不受影响')
  }
})

test('unknown config values warn instead of throwing', async () => {
  const warnings = []
  const mod = await import(path.join(root, 'index.js'))
  const config = mod.resolveConfig({ toolGroups: 'teleport' }, {
    warn: (msg) => warnings.push(msg),
  })
  assert.equal(config.toolGroups, 'all')
  assert.equal(warnings.length, 1)
})

// ------------------------------------- v1: 缺 workspaceRegistry 要留下痕迹

test('a webServer without a workspaceRegistry warns once instead of failing silently', async () => {
  // 这个组合里 `/workspaces` 会永久 503、面板的下拉永远是空的。功能降级是设计
  // 的一部分，但"什么都没发生"不是：日志里要有一句，才知道该去补注册表。
  const mod = await import(path.join(root, 'index.js'))
  const run = (services) => {
    const warnings = []
    const registered = []
    const effects = []
    const logger = { info() {}, warn: (m) => warnings.push(String(m)) }
    const webServer = { register: (route) => { registered.push(route); return () => {} } }
    const webCtx = {
      logger,
      webServer,
      get: (name) => services[name],
      // 宿主做法：跑一次回调拿到 disposer，并把它交还出去；这里把两者都记下来，
    // 测试要验证的是"effect 的返回值确实能撤掉注册"。
    effect: (fn) => {
      const dispose = fn()
      effects.push(typeof dispose === 'function' ? dispose : () => {})
      return dispose ?? (() => {})
    },
    }
    const ctx = {
      logger,
      effect: (fn) => { fn(); return () => {} },
      // 只有 webServer 存在；`inject(['tools'])` 在这里不会被回调（宿主没有 tools）。
      inject: (names, fn) => { if (names.includes('webServer')) fn(webCtx) },
    }
    mod.apply(ctx, { storePath: path.join(root, 'test', 'tmp-manifest-store.json') })
    return { warnings, registered }
  }

  const missing = run({})
  assert.equal(missing.registered.length, 1, 'HTTP 面仍然要注册')
  assert.equal(missing.warnings.length, 1, `只该有一条告警：${JSON.stringify(missing.warnings)}`)
  assert.match(missing.warnings[0], /workspaceRegistry/)
  assert.match(missing.warnings[0], /工作区/)

  // 有注册表时不许出现这条告警（否则每次启动都在喊一个不存在的问题）。
  const present = run({ workspaceRegistry: { list: () => [] } })
  assert.equal(present.registered.length, 1)
  assert.deepEqual(present.warnings, [])
})

test('the HTTP surface picks up a workspaceRegistry that activates after the route is registered', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const warnings = []
  const registered = []
  let active
  const pending = { list: () => { throw new Error('not active yet') } }
  const logger = { info() {}, warn: (m) => warnings.push(String(m)) }
  const webCtx = {
    logger,
    webServer: { register: (route) => { registered.push(route); return () => {} } },
    get: (name, strict = true) => {
      if (name !== 'workspaceRegistry') return undefined
      if (strict) return active
      return active ?? pending
    },
    effect: (fn) => fn(),
  }
  const ctx = {
    logger,
    effect: (fn) => { fn(); return () => {} },
    inject: (names, fn) => { if (names.includes('webServer')) fn(webCtx) },
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-manifest-late-'))
  mod.apply(ctx, { storePath: path.join(dir, 'tasks.json') })
  assert.equal(registered.length, 1)
  // 服务已登记但仍在异步初始化：这一帧不该被当成“宿主没有注册表”写进告警。
  assert.deepEqual(warnings, [])
  const route = registered[0]
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${route.path}`
  try {
    const early = await fetch(`${base}/workspaces`)
    assert.equal(early.status, 503, '还没激活时如实回答不可用，而不是拿 pending 对象去调用')
    active = { list: () => [{ id: 'w_late', title: '后激活的项目', path: '/work/late' }] }
    const response = await fetch(`${base}/workspaces`)
    assert.equal(response.status, 200)
    assert.deepEqual((await response.json()).data, [
      { workspaceId: 'w_late', title: '后激活的项目', path: '/work/late' },
    ])
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

// ------------------------------------- v2: Agent 工具按 toolGroups 注册

/**
 * Apply the plugin against a fake Context and record what each service got.
 *
 * `sections` collects the prompt sections actually registered; `effects` keeps
 * every effect disposer so a test can unload the plugin and check what went
 * away. `sectionThrows` simulates a systemPrompt service whose `section()`
 * rejects the registration (a host version that changed its shape).
 */
function applyWith({
  services = {},
  registered = [],
  sections = [],
  warnings = [],
  sectionThrows = false,
} = {}) {
  const disposed = []
  const effects = []
  const logger = { info() {}, warn: (m) => warnings.push(String(m)) }
  const systemPrompt = {
    section(section) {
      if (sectionThrows) throw new TypeError('section is not a function')
      sections.push(section)
      return () => {
        const at = sections.indexOf(section)
        if (at >= 0) sections.splice(at, 1)
      }
    },
  }
  const scope = {
    logger,
    systemPrompt,
    get: (name) => services[name],
    tools: {
      register(definition) {
        registered.push(definition)
        const dispose = () => disposed.push(definition.name)
        return dispose
      },
    },
    // 宿主做法：跑一次回调拿到 disposer，并把它交还出去；这里把两者都记下来，
    // 测试要验证的是"effect 的返回值确实能撤掉注册"。
    effect: (fn) => {
      const dispose = fn()
      effects.push(typeof dispose === 'function' ? dispose : () => {})
      return dispose ?? (() => {})
    },
  }
  const ctx = {
    logger,
    effect: (fn) => { fn(); return () => {} },
    inject: (names, fn) => { if (names.includes('tools') || names.includes('systemPrompt')) fn(scope) },
  }
  return { ctx, registered, disposed, effects, sections, warnings }
}

test('apply registers the Agent tools through effect and hands back a disposer', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const { ctx, registered, disposed, effects } = applyWith({ services: {} })
  mod.apply(ctx, { storePath: path.join(root, 'test', 'tmp-manifest-tools.json') })
  assert.equal(registered.length, 8)
  assert.deepEqual(registered.map((d) => d.name), [
    'task_propose', 'task_list', 'task_get', 'task_update',
    'task_note', 'task_complete', 'task_link_session', 'task_report',
  ])
  // 真正能被宿主 register 的形状：缺 render 会抛 TypeError。
  for (const definition of registered) {
    assert.equal(definition.parameters.type, 'object', definition.name)
    assert.equal(typeof definition.output.render, 'function', definition.name)
  }
  assert.deepEqual(disposed, [], '注册完不该顺手注销')

  // 卸载时每个工具都要还回去。effect 的回调就地跑过一次（假宿主，见 applyWith），
  // 返回的就是那个 disposer；不重跑 effect 本身，否则会再注册一遍。
  for (const deliver of effects) deliver()
  // 一个 effect 里注册的全部工具由一个 disposer 收口：调一次，八个都还回去。
  assert.deepEqual(disposed.sort(), registered.map((d) => d.name).sort())
})

test('toolGroups: core registers six, none registers nothing, unknown falls back to all', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const storePath = path.join(root, 'test', 'tmp-manifest-tools.json')

  const core = applyWith()
  mod.apply(core.ctx, { storePath, toolGroups: 'core' })
  assert.deepEqual(core.registered.map((d) => d.name), [
    'task_propose', 'task_list', 'task_get', 'task_update', 'task_note', 'task_complete',
  ])

  const none = applyWith()
  mod.apply(none.ctx, { storePath, toolGroups: 'none' })
  assert.deepEqual(none.registered, [])

  const unknown = applyWith()
  mod.apply(unknown.ctx, { storePath, toolGroups: 'teleport' })
  assert.equal(unknown.registered.length, 8)
})

test('a missing tools service leaves the plugin working instead of throwing', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const storePath = path.join(root, 'test', 'tmp-manifest-tools.json')
  // 这个组合里 `inject(['tools'])` 不会被回调（宿主缺服务），apply 必须照常返回。
  const ctx = { logger: { info() {}, warn() {} }, inject: () => {}, effect: (fn) => { fn(); return () => {} } }
  assert.doesNotThrow(() => mod.apply(ctx, { storePath }))
})

// ------------------------------------- v2: toolGroups 的三档与 prompt 指南

test('toolGroups accepts its three values and rejects anything else with a warning', async () => {
  const mod = await import(path.join(root, 'index.js'))
  for (const mode of ['all', 'core', 'none']) {
    const warnings = []
    const config = mod.resolveConfig({ toolGroups: mode }, { warn: (m) => warnings.push(m) })
    assert.equal(config.toolGroups, mode, `${mode} 应被接受`)
    assert.deepEqual(warnings, [], `${mode} 是合法值，不该告警`)
  }
  // `none` 尤其不能因为"最稳妥"就被当成非法值悄悄改回 all：关掉工具是用户明说的意图。
  for (const bad of ['teleport', '', 'ALL', 'Core', null, 0]) {
    const warnings = []
    const config = mod.resolveConfig({ toolGroups: bad }, { warn: (m) => warnings.push(m) })
    assert.equal(config.toolGroups, 'all', `${JSON.stringify(bad)} 应回落 all`)
    assert.equal(warnings.length, 1, `${JSON.stringify(bad)} 必须留下一条告警`)
    assert.match(warnings[0], /toolGroups/)
  }
})

test('the guidance names only tools that are actually registered', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const { TOOL_NAMES } = await import(path.join(root, 'lib/tools.js'))
  assert.ok(mod.GUIDANCE.length > 0)
  const named = [...new Set(mod.GUIDANCE.match(/task_[a-z_]+/g) ?? [])]
  assert.ok(named.length >= 3, `指南至少要点名几个工具，实际：${JSON.stringify(named)}`)
  for (const tool of named) {
    assert.ok(TOOL_NAMES.includes(tool), `指南提到了不存在的工具 ${tool}`)
    assert.ok(mod.GUIDANCE.includes('`' + tool + '`'), `${tool} 应以 \`${tool}\` 的形式出现`)
  }
  // core 档会关掉 task_link_session / task_report：指南不能依赖它们。
  assert.ok(!named.includes('task_link_session'))
  assert.ok(!named.includes('task_report'))
  // 每个工具名只该出现一次：每轮都占 token，复读没有意义。
  for (const tool of named) {
    assert.equal((mod.GUIDANCE.match(new RegExp('`' + tool + '`', 'g')) ?? []).length, 1, `${tool} 重复出现`)
  }
})

test('the guidance is short, static, and says all four things', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const text = mod.GUIDANCE
  // 每轮都注入，长度就是每轮的 token 成本。
  assert.ok(text.length <= 1200, `指南 ${text.length} 字符，超过 1200`)
  assert.ok(text.length >= 200, `指南只有 ${text.length} 字符，四件事讲不完`)
  // 宿主对段落的 `{{…}}` 做变量插值，未注册的变量会让整次 prompt 组装抛错。
  assert.ok(!text.includes('{{'), '指南里不能出现 {{')
  // 1. 只有两个入口，且都只是提交。
  assert.match(text, /task_propose/)
  assert.match(text, /task_complete/)
  assert.match(text, /只是提交/)
  // 2. 什么时候值得提案 + reason 一句话。
  assert.match(text, /值得提案/)
  assert.match(text, /reason/)
  // 3. 什么时候别提案 + 「要不要做 X」在对话里问。
  assert.match(text, /别提案/)
  assert.match(text, /对话里问/)
  // 4. 并行场景只报自己那段。
  assert.match(text, /只报你/)
  assert.match(text, /别替别的会话/)
})

test('apply registers the guidance section at order 9000 through effect', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const { TOOL_NAMES } = await import(path.join(root, 'lib/tools.js'))
  const harness = applyWith({})
  mod.apply(harness.ctx, { storePath: path.join(root, 'test', 'tmp-manifest-guidance.json') })
  assert.equal(harness.sections.length, 1)
  const [section] = harness.sections
  assert.equal(section.name, 'dsh-tasks')
  assert.equal(section.order, 9000)
  assert.equal(section.text, mod.GUIDANCE)
  // 宿主默认对段落做 `{{变量}}` 插值，未注册的变量会让整次 prompt 组装抛错。
  // 指南是给人读的中文散文，关掉插值才是它真实的样子。
  assert.equal(section.interpolate, false, '指南必须关掉变量插值')
  // 点名的工具必须真的注册了：拼错一个名字，模型就会去调一个不存在的工具。
  const names = harness.registered.map((d) => d.name)
  assert.deepEqual(names, [...TOOL_NAMES], '默认档应注册全部工具')
  for (const tool of new Set(mod.GUIDANCE.match(/task_[a-z_]+/g) ?? [])) {
    assert.ok(names.includes(tool), `指南提到了没注册的 ${tool}`)
  }
  assert.deepEqual(harness.disposed, [], '注册完不该顺手注销')
})

test('toolGroups none registers neither tools nor guidance', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const sections = []
  const registered = []
  const { ctx } = applyWith({ sections, registered })
  mod.apply(ctx, { storePath: path.join(root, 'test', 'tmp-manifest-guidance.json'), toolGroups: 'none' })
  // 两个都要：工具关了却还在教模型去用它们，比什么都不说更糟。
  assert.deepEqual(registered, [], 'none 不该注册工具')
  assert.deepEqual(sections, [], 'none 不该注入指南')
})

test('core registers the guidance too, and guidance:false turns only the guidance off', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const core = applyWith()
  mod.apply(core.ctx, { storePath: path.join(root, 'test', 'tmp-manifest-guidance.json'), toolGroups: 'core' })
  assert.equal(core.registered.length, 6)
  assert.equal(core.sections.length, 1, 'core 档仍要有指南')

  const off = applyWith()
  mod.apply(off.ctx, { storePath: path.join(root, 'test', 'tmp-manifest-guidance.json'), guidance: false })
  assert.equal(off.registered.length, 8, '关指南不影响工具')
  assert.deepEqual(off.sections, [], 'guidance:false 时不该注入')
})

test('a systemPrompt without section() warns instead of taking the tools down with it', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const warnings = []
  const registered = []
  const { ctx } = applyWith({ registered, warnings, sectionThrows: true })
  assert.doesNotThrow(() => mod.apply(ctx, { storePath: path.join(root, 'test', 'tmp-manifest-guidance.json') }))
  assert.equal(registered.length, 8, '指南注册失败不该影响工具')
  assert.equal(warnings.length, 1, `只该有一条告警：${JSON.stringify(warnings)}`)
  assert.match(warnings[0], /指南/)
})

test('unloading the plugin removes the guidance section', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const { ctx, sections, effects } = applyWith({})
  mod.apply(ctx, { storePath: path.join(root, 'test', 'tmp-manifest-guidance.json') })
  assert.equal(sections.length, 1)
  // 每个 effect 的回调就地跑过一次，返回的就是那个 disposer。
  for (const deliver of effects) deliver()
  assert.deepEqual(sections, [], '卸载后段落要还回去')
})

// ------------------------------------- v3: 随包发布的简介不许停在旧版本

/**
 * `docs/DETAIL.md` 在 `package.json` 的 `files` 里，是面板上显示的那段简介。
 * 它曾写着「现在能做什么（v2）」，而 v3 已经把到点提醒、本周视图、`global_todo`
 * 的移除都做完了——对外撒谎比没写更糟。
 *
 * 锚点取 README：那里的小节是本项目对「已交付到 v 几」的正式说法，`VERSION`
 * 只是 semver（现在还是 0.1.0），两者对不上号。所以钉两件事：
 *  1. DETAIL 与 README 的「现在能做什么（vX）」里 X 相同（两份对外文案不打架）；
 *  2. 那个 X 不低于 `VERSION` 的 minor（版本号往前走时，简介不能赖在旧 v 不动）。
 *
 * README 现在分「中文 / English」两段，那一节落在中文段的 `###` 层级里；
 * DETAIL 仍是顶层 `##`。所以锚点接受二级或三级标题。
 * 不逐行比内容：那样每改一句文案都要动测试，最后只会被人顺手改弱。
 */
test('docs/DETAIL.md 的「现在能做什么（vX）」与 README 一致，且不落后于 VERSION', async () => {
  const mod = await import(path.join(root, 'index.js'))
  const pkg = JSON.parse(await read('package.json'))
  assert.equal(String(mod.VERSION), String(pkg.version), 'VERSION 与 package.json 先得一致')
  const minor = Number(String(mod.VERSION).split('.')[1])
  assert.ok(Number.isFinite(minor), `VERSION 解析异常：${mod.VERSION}`)

  const featureLine = (text, file) => {
    const headings = [...text.matchAll(/^#{2,3}\s*现在能做什么（v(\d+)）/gm)]
    assert.equal(headings.length, 1, `${file} 里应恰好有一个「现在能做什么（vX）」小节，实际 ${headings.length} 个`)
    return Number(headings[0][1])
  }
  const detail = await read('docs/DETAIL.md')
  const detailVersion = featureLine(detail, 'DETAIL.md')
  const readmeVersion = featureLine(await read('README.md'), 'README.md')
  assert.equal(detailVersion, readmeVersion,
    `DETAIL.md 写着 v${detailVersion}，README.md 写着 v${readmeVersion}`)
  assert.ok(detailVersion >= minor,
    `DETAIL.md 还停在 v${detailVersion}，而 VERSION 是 ${mod.VERSION}`)

  // 已经做完的事不许再躺在「还没做」里。
  const notDone = /##\s*还没做\n([\s\S]*?)(?=\n##\s|$)/.exec(detail)?.[1] ?? ''
  assert.ok(notDone.length > 0, 'DETAIL.md 应保留「还没做」小节')
  for (const shipped of ['到点提醒', '本周视图', 'global_todo']) {
    assert.equal(notDone.includes(shipped), false, `「还没做」里还写着已完成的「${shipped}」`)
  }
})

test('cordis.patch.yml 的配置样例写全了每个生效的键，包括 notify', async () => {
  // README 反复强调那一行的 config 是**整体替换**：样例里少写一个键，照着改的
  // 人就会把它丢掉。`notify` 掉线时 `resolveConfig` 把「非 true」一律当 false，
  // 通知**静默失效**——用户以为自己开了，其实永远收不到。
  const mod = await import(path.join(root, 'index.js'))
  const yml = await read('cordis.patch.yml')
  const sample = /config:\n((?:\s+\S[^\n]*\n?)+)/.exec(yml)?.[1] ?? ''
  assert.ok(sample.length > 0, 'cordis.patch.yml 的样例里应有一段 config')
  const keys = [...sample.matchAll(/^\s{4,}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1])
  const defaults = Object.keys(mod.resolveConfig({}, { warn: () => {} }))
  assert.deepEqual(keys.sort(), [...defaults].sort(), `样例的键与 DEFAULTS 不一致：${JSON.stringify(keys)}`)
  assert.ok(keys.includes('notify'), '样例里必须有 notify')
  assert.match(sample, /notify:\s*false/, 'notify 的样例值应是 false（默认关）')
})
