import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url)) + '/..'

/**
 * Capture the bundle spec without a browser.
 *
 * `client.js` is a plain script (`window.__ModuleLoader__.load({...})`), not a
 * module with exports, so importing it is how a page executes it. The import is
 * cached after the first call — a re-import would not run the body again and the
 * captured spec would stay `undefined` — so the spec is memoised here and the
 * global is restored on every call for the tests that only need a fresh object.
 */
let specPromise
async function loadBundle() {
  specPromise ??= (async () => {
    let spec
    globalThis.window = { __ModuleLoader__: { load: (value) => { spec = value } } }
    await import('../client.js')
    return spec
  })()
  return specPromise
}

/** Minimal React stand-in: the bundle only needs createElement + hooks identities. */
function makeReact() {
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn, deps) => {
      const key = `${hooks.scope}#cb${hooks.callbackSeq++}`
      const prev = hooks.callbacks.get(key)
      // deps 省略时 React 每次返回新函数（和真实行为一致）。
      if (prev !== undefined && deps !== undefined && sameDeps(prev.deps, deps)) return prev.fn
      hooks.callbacks.set(key, { deps, fn })
      return fn
    },
    useRef: (value) => ({ current: value }),
    Component: class Component {
      constructor(props) { this.props = props; this.state = {} }
    },
  }
  return React
}

function makeCtx() {
  const registrations = []
  const effects = []
  const ctx = {
    registrations,
    locale: {
      register: () => {},
      // Only what `client.js` actually calls: `register` (dictionary publish),
      // `getLocale` (resolveLang) and `subscribe` (re-render on a switch).
      getLocale: () => ({ active: 'zh' }),
      subscribe: () => () => {},
    },
    layout: { selectPanel: () => {} },
    effect: (fn) => { effects.push(fn); const dispose = fn(); return dispose ?? (() => {}) },
    slots: {
      inject: (_name, fn) => { fn() },
      register: (spec, component) => { registrations.push({ spec, component }); return () => {} },
    },
    logger: { info: () => {}, warn: () => {} },
  }
  // `ctx.get(name)` is the safe way to reach a service (cordis answers
  // `undefined` for one this composition does not have). The double must answer
  // like the real thing: whatever a case put on the ctx, under its own name.
  ctx.get = (name) => ctx[name]
  return ctx
}

/** Build the plugin object; the fake require records every name it was asked for. */
function makePlugin(spec) {
  const seen = []
  const plugin = spec.factory((name) => {
    seen.push(name)
    if (name === 'react') return makeReact()
    throw new Error(`unexpected require: ${name}`)
  })
  return { plugin, seen }
}

test('the bundle registers itself under the package id', async () => {
  const spec = await loadBundle()
  assert.equal(spec.id, 'dsh-tasks')
  assert.equal(typeof spec.factory, 'function')
})

test('apply registers a sidebar entry and a main panel with the same id', async () => {
  const spec = await loadBundle()
  const ctx = makeCtx()
  const { plugin } = makePlugin(spec)
  plugin.apply(ctx)
  const sidebar = ctx.registrations.find((r) => r.spec.name === 'sidebar.panellist')
  const main = ctx.registrations.find((r) => r.spec.name === 'main')
  assert.ok(sidebar, 'sidebar.panellist 未注册')
  assert.ok(main, 'main 未注册')
  assert.equal(sidebar.spec.id, main.spec.key)
  assert.equal(typeof sidebar.component, 'function')
  assert.equal(typeof main.component, 'function')
})

test('the bundle requires nothing but react', async () => {
  const spec = await loadBundle()
  const { seen } = makePlugin(spec)
  assert.deepEqual([...new Set(seen)], ['react'])
})

test('the sidebar label and the panel title follow the injected locale', async () => {
  const spec = await loadBundle()
  const ctx = makeCtx()
  ctx.locale.getLocale = () => ({ active: 'en' })
  const { plugin } = makePlugin(spec)
  plugin.apply(ctx)

  // Both slot occupants read the same dictionaries; the panel is rendered below,
  // but the label is the cheap half and it is checked with an exact value.
  const sidebar = ctx.registrations.find((r) => r.spec.name === 'sidebar.panellist')
  const label = sidebar.spec.label
  assert.equal(typeof label, 'function', 'label 必须是函数，语言切换才能生效')
  const english = label()
  assert.equal(english, 'Work items', `英文环境下 label 的精确文案不对：${english}`)

  // Switching the active language must change the label without re-registering.
  ctx.locale.getLocale = () => ({ active: 'zh' })
  const chinese = label()
  assert.equal(chinese, '工作项', `中文环境下 label 的精确文案不对：${chinese}`)
  assert.notEqual(chinese, english)
})

test('the panel title is the English string under an en locale', async () => {
  const panel = await mountPanel({ locale: 'en' })
  const headings = panel.draw().hosts
    .filter((node) => node.type === 'h2')
    .flatMap((node) => node.children)
    .filter((child) => typeof child === 'string')
  assert.deepEqual(headings, ['Work items'])
})

test('the label still resolves when ctx.locale is unavailable', async () => {
  const spec = await loadBundle()
  const ctx = makeCtx()
  delete ctx.locale
  const { plugin } = makePlugin(spec)
  plugin.apply(ctx)
  const sidebar = ctx.registrations.find((r) => r.spec.name === 'sidebar.panellist')
  assert.equal(typeof sidebar.spec.label(), 'string')
  assert.notEqual(sidebar.spec.label(), '')
})

test('apply registers through ctx.slots.inject and every effect hands back a disposer', async () => {
  const spec = await loadBundle()
  const ctx = makeCtx()
  const injected = []
  const registrations = []
  const registeredDicts = []
  ctx.registrations = registrations
  ctx.locale = {
    register: (ns, dicts) => { registeredDicts.push({ ns, dicts }); return () => {} },
    subscribe: () => () => {},
    getLocale: () => ({ active: 'zh' }),
  }
  ctx.slots = {
    inject: (name, fn) => { injected.push(name); fn() },
    register: (slotSpec, component) => { registrations.push({ spec: slotSpec, component }); return () => {} },
  }
  const disposers = []
  ctx.effect = (fn) => {
    const dispose = fn()
    assert.equal(typeof dispose, 'function', '每个 effect 都必须返回 disposer')
    disposers.push(dispose)
    return dispose
  }
  const { plugin } = makePlugin(spec)
  plugin.apply(ctx)

  assert.deepEqual(injected, ['sidebar.panellist', 'main', 'conversation.session.header.actions'])
  assert.equal(registrations.length, 3)
  // The dictionary registration is effect-owned too, so it is releasable.
  assert.equal(registeredDicts.length, 1)
  assert.equal(disposers.length >= 1, true)
  assert.deepEqual(plugin.inject, ['slots', 'locale', 'layout'])
})

test('the client talks to the document-relative api path', async () => {
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  // A root-absolute fetch would escape the GUI's <base href="./"> in a sub-path deployment.
  assert.doesNotMatch(source, /['"`]\/api\//, '客户端 fetch 路径不能以 / 开头')
  assert.match(source, /api\/dsh-tasks/)
})

test('every colour is a theme token, and only alias tokens are used', async () => {
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  const code = stripComments(source)
  assert.doesNotMatch(code, /#[0-9a-fA-F]{3,8}\b/, '不要写字面色值')
  assert.doesNotMatch(code, /\brgba?\(/, '不要写字面色值')
  const tokens = [...new Set([...code.matchAll(/var\((--[a-z0-9-]+)/g)].map((m) => m[1]))]
  assert.ok(tokens.length > 0)
  for (const token of tokens) {
    assert.match(token, /^--dsw-alias-/, `${token} 不是 --dsw-alias-* token`)
  }
  // Tokens this client relies on, kept explicit so a rename in the theme shows up
  // here rather than as an invisible fallback at runtime.
  const known = new Set([
    '--dsw-alias-bg-base', '--dsw-alias-bg-layer-1', '--dsw-alias-bg-layer-2', '--dsw-alias-border-l1',
    '--dsw-alias-border-l2', '--dsw-alias-brand-primary', '--dsw-alias-label-on-color',
    '--dsw-alias-label-primary', '--dsw-alias-label-tertiary',
    '--dsw-alias-state-error-primary', '--dsw-alias-state-warn-primary',
    '--dsw-alias-state-success-primary',
  ])
  for (const token of tokens) {
    assert.ok(known.has(token), `${token} 不在本项目验证过的 token 清单里`)
  }
})

/**
 * Render the panel body with a React stand-in that keeps hook state, so a
 * sequence of renders can be inspected. The bundle returns
 * `<PanelBoundary component={PanelBody}/>`, so the inner component is reachable
 * through that element's props.
 */
async function mountPanel({ locale = 'zh', services = undefined, throwOn = [] } = {}) {
  const spec = await loadBundle()
  // `effect` keeps the FIRST effect (mount read); `rest` keeps the others so a
  // mount can run every effect the panel declares, as React would.
  // `slots` is swapped to a component's own table while that instance renders
  // (see `flatten`); `panelSlots` is the table it is swapped back to.
  const panelSlots = []
  /** Shallow deps comparison, as React does for useCallback/useMemo. */
  const sameDeps = (left, right) => (
    left === right
    || (Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((value, index) => Object.is(value, right[index])))
  )

  const hooks = {
    slots: [], cursor: 0, effect: null, rest: [], ownRest: [], scope: '',
    // `hooks.render` is what a `setState` calls; `rendering`/`pending` model
    // React's "queue it, commit after this pass".
    render: () => {}, rendering: false, pending: false,
    // 每次组件树被重新渲染就 +1。用来钉住"受控输入必须触发重渲染"这条契约：
    // React 在一个 input 事件处理完之后会把 DOM 值恢复成当前 props 的值，
    // 所以只改一个普通对象（不 setState）的话，敲进去的字会被立刻还原——输入法
    // 连候选都组不出来。
    renders: 0,
    // `useCallback(fn, deps)` 在真实 React 里**只按 deps 记忆**：deps 不变时返回
    // 上一次那个函数对象。替身以前直接把 fn 返回，等于每次渲染都新建一个闭包，
    // 于是"闭包捕获了第一帧的对象"这类 bug（例如 useRef 缺失、写成 `{current}`）
    // 在测试里永远复现不出来——生产上却每次都炸。
    //
    // 键是 `${组件路径}#cb${该组件本次渲染里的第几个 useCallback}`，值记 deps 与
    // 函数。组件路径稳定，序号也稳定，所以同一个调用点每次都能对上。
    callbacks: new Map(),
    callbackSeq: 0,
  }

  /** Walk position: which slot table is being filled, and where. */
  const frame = () => ({ slots: hooks.slots, cursor: hooks.cursor })

  const React = {
    // `key` is a separate argument, as it is in React — and, as in React, it
    // never reaches props.
    createElement: (type, props, ...children) => {
      const { key = undefined, ...rest } = props ?? {}
      return { type, key, props: rest, children }
    },
    Fragment: Symbol('Fragment'),
    useState: (initial) => {
      const at = hooks.cursor++

      if (!(at in hooks.slots)) hooks.slots[at] = typeof initial === 'function' ? initial() : initial
      // The setter closes over **its own** table. A setState called from an
      // effect runs after the walk restored `hooks.slots` to someone else's, so
      // writing through `hooks.slots` there would land in the wrong component.
      const table = hooks.slots
      return [hooks.slots[at], (next) => {
        const before = table[at]
        table[at] = typeof next === 'function' ? next(before) : next
        // A controlled field that keeps its own state only re-renders because
        // React re-renders it; this stand-in has to be told. Only a real change
        // counts — a no-op update must not re-run the whole panel around the
        // render that is currently in progress.
        //
        // Handlers here are invoked *during* a render, so their updates are
        // queued: React also applies them after the current pass commits. The
        // next `draw()` / `refresh()` applies them.
        if (table[at] !== before) {
          if (hooks.rendering) hooks.pending = true
          else hooks.render()
        }
      }]
    },
    useEffect: (fn) => {
      if (hooks.effect === null) hooks.effect = fn
      else { hooks.rest.push(fn) }
      // Everything declared while the panel's tree renders is collected; the
      // fixture runs them once after the mount draw (see `start`).
      panelSlot.pass.push(fn)
      if (hooks.scope === '' && hooks.effect !== null) hooks.ownRest.push(fn)
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    // A ref keeps its identity across renders, as in React: creating a fresh box
    // each pass would silently drop whatever a component wrote into it (the
    // reminder bar's acknowledgement and timer state live there).
    useRef: (value) => {
      // A ref keeps its identity across renders, as in React — a fresh box each
      // pass would drop whatever a component wrote into it (the reminder bar's
      // acknowledgement lives there). It is kept beside the hook table rather
      // than inside it, so entering and leaving a ref does not shift the state
      // slots that follow. The counter still advances, because a ref occupies a
      // hook position like any other.
      const at = hooks.cursor++
      const slot = `${hooks.scope}#${at}`
      if (!panelSlot.refs.has(slot)) panelSlot.refs.set(slot, { current: value })
      return panelSlot.refs.get(slot)
    },
    Component: class {
      constructor(props) { this.props = props; this.state = {} }
      setState(next) { this.state = { ...this.state, ...next } }
    },
  }
  const plugin = spec.factory(() => React)
  const registrations = []
  const ctx = makeCtx()
  ctx.locale.getLocale = () => ({ active: locale })
  const host = {
    ...ctx,
    // `services` lets a case supply fake browser services (`sessions` /
    // `uiWorkspace` / `conversation`): they reach the panel only through ctx,
    // which `apply` keeps a reference to.
    ...(services ?? {}),
    slots: { inject: (_n, fn) => fn(), register: (s, c) => { registrations.push({ s, c }); return () => {} } },
  }
  // `throwOn` models the cordis context proxy: reading a service that was not
  // injected **throws** instead of answering `undefined`, so `?.` cannot save a
  // caller that reads the property directly.
  //
  // The service itself *is* available through `ctx.get` — that is precisely the
  // dangerous shape: the only thing wrong is how it is reached. (A `get` that
  // also answered `undefined` would let the panel degrade by accident and hide
  // the bug; see the session-click case.)
  const applied = {
    ...host,
    get: (name) => (name in (services ?? {}) ? services[name] : host[name]),
  }
  for (const name of throwOn) {
    Object.defineProperty(applied, name, {
      configurable: true,
      get() { throw new Error(`cannot get property "${name}" without inject`) },
    })
  }
  plugin.apply(applied)
  const main = registrations.find((r) => r.s.name === 'main')
  const PanelBody = main.c({}).props.component

  // `flatten` identifies the panel by its component identity, and always starts
  // from the one element the shell would mount.
  const PANEL = PanelBody
  const PANEL_ELEMENT = [{ type: PANEL, props: {}, key: 'panel' }]

  // Instance identity is the component's *path* through the tree, derived from
  // the same rules every pass, so a re-entrant pass can never hand one
  // component another's hook table.
  /** The table the panel body filled on its last render (see `panelState`). */
  const panelTableRef = { current: null }
  /**
   * The reminder bar is a child component, but its cleanups (the 60-second
   * timer) are exactly what a mount/unmount of the panel starts and stops, so
   * they are collected here: every effect declared on the panel's first pass is
   * remembered, the panel body's own and its children's alike, in the order
   * React would commit them. Only the first pass counts — later passes are
   * re-renders, which do not re-run effects.
   */
  const panelSlot = { pass: [], refs: new Map(), cleanups: [] }
  const tables = new Map()
  const tableFor = (path) => {
    let table = tables.get(path)
    if (table === undefined) { table = []; tables.set(path, table) }
    return table
  }
  /** Render one component with its own slot table; restore the frame after. */
  const withTable = (path, fn) => {
    const outer = frame()
    const outerScope = hooks.scope
    const outerSeq = hooks.callbackSeq
    hooks.slots = tableFor(path)
    hooks.cursor = 0
    hooks.scope = path
    hooks.callbackSeq = 0
    try {
      return fn()
    } finally {
      hooks.slots = outer.slots
      hooks.cursor = outer.cursor
      hooks.scope = outerScope
      hooks.callbackSeq = outerSeq
    }
  }

  /**
   * Walk an element tree.
   *
   * `nodes` is the current sibling list and `nth` the cursor into it; a
   * component's identity is `parentPath/name#position`, which is exactly what a
   * real reconciler keys on (position in the parent's children). `out.hosts`
   * is the flat list of host nodes a case inspects; `out.rows` records each
   * host node's own position so a walker can descend from one.
   */
  const flatten = (nodes, parentPath, out) => {
    const list = Array.isArray(nodes) ? nodes : [nodes]
    for (let nth = 0; nth < list.length; nth += 1) {
      const node = list[nth]
      if (node === null || node === undefined || node === false) continue
      if (typeof node === 'string' || typeof node === 'number') { out.text.push(String(node)); continue }
      // Nested arrays are `h(…, [children])`: JSX and `h()` both pass them
      // through, so they must be walked, not treated as one odd child.
      if (Array.isArray(node)) { flatten(node, parentPath, out); continue }
      // `h(functionEl, { title: h(hostEl, …) })` hands a *bare element* through
      // as a prop. Any such nested element is rendered by React like any other
      // child, so walk it as a sibling here instead of leaving it buried in the
      // parent's props (which is how a row's own `onKeyDown`/`ref` went missing).
      // `typeof node.type === 'undefined'` is the tell: an element the walk has
      // not reached yet always carries a tag string or a component function.
      if (node.type === undefined && node.props !== undefined && node.props !== null) {
        node.position = out.hosts.length
        out.hosts.push(node)
        flatten(node.children, parentPath, out)
        continue
      }
      if (typeof node.type === 'function') {
        const base = node.type.name || 'anonymous'
        if (node.type === PANEL) {
          // The panel body is always *entered*, never rendered as a child: a
          // walk over a panel element starts from a fresh frame so the table it
          // fills is the one a case reads (`hooks.slots` / `hooks.cursor` keep
          // the state React would hold), while the surrounding walk still has
          // its own to come back to.
          const outer = frame()
          const outerScope = hooks.scope
          // The panel's own table: the one `render()` installed, or — called
          // straight from a case, as `rowByTitle` does — whatever `hooks.slots`
          // is at that moment. It is remembered so a case can read the panel's
          // state outside a render (`panelState()`).
          const panelTable = hooks.slots
          panelTableRef.current = panelTable
          // The first effect declared while the panel renders is its mount effect.
          // Going *into* the panel: the next pass's effects are not committed
          // yet, so only the pass that starts here may add to the mount list.

          hooks.cursor = 0
          hooks.scope = ''
          try {
            const panelOut = node.type(node.props)
            flatten(panelOut, '', out)
          } finally {
            hooks.slots = outer.slots
            hooks.cursor = outer.cursor
            hooks.scope = outerScope
          }
          continue
        }
        const path = parentPath === '' ? `${base}#${nth}` : `${parentPath}/${base}#${nth}`
        withTable(path, () => flatten(node.type(node.props), path, out))
        continue
      }
      node.position = out.hosts.length
      out.hosts.push(node)
      flatten(node.children, parentPath, out)
    }
    return out
  }
  /** Render once, saving and restoring the walk frame around it. */
  function render() {
    hooks.renders += 1
    // A new pass: collect the effects it declares. A later pass re-renders a
    // committed tree, so its list is not the mount's — `start()` keeps the
    // first one (see `hooks.effects.mount`).
    panelSlot.pass = []
    const outer = frame()
    const outerScope = hooks.scope
    // `hooks.render` is what a `setState` calls: React re-renders on its own,
    // this stand-in has to be told.
    hooks.render = () => { render() }
    hooks.rendering = true
    try {
      let out = flatten(PANEL_ELEMENT, '', { text: [], hosts: [] })
      // A change queued during the pass is applied by a follow-up render, as
      // React would do before handing the frame to the browser. (`pending` is
      // a flag, not a counter: a burst of updates is one commit.)
      while (hooks.pending) {
        hooks.pending = false
        out = flatten(PANEL_ELEMENT, '', { text: [], hosts: [] })
      }
      return out
    } finally {
      hooks.rendering = false
      hooks.slots = outer.slots
      hooks.cursor = outer.cursor
      hooks.scope = outerScope
    }
  }
  const draw = (mount = false) => {
    const view = render()
    // After a mount every effect runs once, as React would; a re-render does not
    // re-run them (the stand-in has no dependency comparison, and none of the
    // panel's effects depend on state). `hooks.rest` collects the panel's own
    // later effects *and* every child's, so running it here would run a child's
    // mount effect twice — `start()` runs them all, once, via `effects.mount()`.
    // `hooks.rest` holds both the panel's own later effects and every child's;
    // only its own have not run yet (`start()` runs the whole set once), and
    // that is exactly the first entries: a child's effect lands after them.
    if (mount) {
      for (const effect of hooks.ownRest) effect()
    }
    return view
  }
  /**
   * The tree after an event handler ran — one render, because this stand-in
   * calls handlers while it is rendering, so a state change is only observable
   * on the *next* pass (React also queues it past the current commit).
   */
  const refresh = () => render()
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20))
  // `tasks` is the panel body's first hook slot. The walk swaps `hooks.slots`
  // per component, so the table the panel actually filled is remembered here —
  // that is the only stable way to read its state after an event (e.g. after a
  // row's picker re-rendered itself).
  const panelState = () => (panelTableRef.current ?? []).slice()
  // The table the panel body filled **most recently**. `panelTableRef` is only
  // updated when a walk enters the panel element, and the few tests that render
  // one child by itself (`rowByTitle` style) leave it pointing at an older pass.
  // This one is refreshed by every `render()`, so it is what the panel is on now.
  const currentPanelState = () => (hooks.slots ?? []).slice()
  /**
   * Render one **other** slot occupant (a session-header button, a sidebar tab
   * body) through the same hook stand-in and walker.
   *
   * It is not the panel: it has no `PANEL` identity, so it gets a table of its
   * own (`#standalone`) instead of the panel's state — exactly as React would
   * give two components two hook tables. Effects run on the first call and are
   * remembered, so a second render after a click does not re-run the mount read.
   */
  const STANDALONE = '#standalone'
  let standaloneEffectsRun = false
  /**
   * Effects a standalone occupant declared on its **first** render. React runs
   * an effect once per mount; this stand-in has to be told, so they are kept
   * here (not in `hooks.rest`, which belongs to the panel).
   */
  let standaloneMounted = false
  let standaloneEffects = []
  const renderElement = (element) => {
    const outer = frame()
    const outerScope = hooks.scope
    // `hooks.rest[0]` has to stay the *panel's* own mount read: some cases re-run
    // it directly, and `mountElement` renders this occupant through the same
    // table. So the effect bookkeeping is saved, swapped for a fresh one, and
    // put back untouched — the occupant's effects never mix in.
    const outerEffects = { effect: hooks.effect, rest: hooks.rest }
    const outerRender = hooks.render
    // Start the walk at the occupant's own root, but let `flatten` give its
    // *children* the per-path tables they would get in a real tree — pinning
    // one table here would make every render start from a fresh `useState`.
    hooks.slots = tableFor(STANDALONE)
    hooks.cursor = 0
    hooks.scope = STANDALONE
    hooks.effect = null
    hooks.rest = []
    // A `setState` inside the occupant re-renders *it*, not the panel: like
    // `render()` does for the panel, point the stand-in's "commit" at it.
    hooks.render = () => { renderElement(element) }
    try {
      const out = flatten([element], '', { text: [], hosts: [] })
      if (!standaloneMounted) {
        standaloneMounted = true
        standaloneEffects = [hooks.effect, ...hooks.rest].filter((fn) => typeof fn === 'function')
      }
      return out
    } finally {
      hooks.slots = outer.slots
      hooks.cursor = outer.cursor
      hooks.scope = outerScope
      hooks.effect = outerEffects.effect
      hooks.rest = outerEffects.rest
      hooks.render = outerRender
    }
  }
  /** Run the standalone occupant's mount effects (once, as React would). */
  const mountEffects = () => {
    const pending = standaloneMounted ? standaloneEffects : []
    standaloneEffects = []
    for (const effect of pending) effect()
  }
  /**
   * The effects the panel body declared on its last render, and their cleanups.
   *
   * Every effect that first layout declared, the panel body's and those of its
   * children (the reminder bar's timer is one of them) in commit order. React
   * runs all of them on mount and all of their cleanups on unmount;
   * `runCleanups()` does exactly that.
   */
  hooks.effects = {
    /** The effects the panel's last render pass declared, in commit order. */
    getAll: () => panelSlot.pass.filter((fn) => typeof fn === 'function'),
    /**
     * Run every effect the last pass declared, once — a mount, not a re-render.
     * The cleanups they hand back are what an unmount calls.
     */
    run: () => hooks.effects.getAll().map((fn) => fn()),
    /** Unmount: call the cleanups the last mount returned. */
    runCleanups: () => panelSlot.cleanups.filter((fn) => typeof fn === 'function').map((fn) => { fn(); return fn }),
    /** What the last mount returned, remembered for `runCleanups`. */
    mount: () => {
      panelSlot.cleanups = hooks.effects.run()
      return panelSlot.cleanups
    },
  }
  return { hooks, draw, refresh, tick, panelState, currentPanelState, renderElement, mountEffects, React, registrations }
}

test('a rejected action stays visible after the follow-up reload', async () => {
  const panel = await mountPanel()
  const calls = []
  const realFetch = globalThis.fetch
  let failWrite = false
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url}`)
    if (failWrite && method !== 'GET') {
      return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'not-found', message: 'gone' } }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    let view = panel.draw()
    // Sanity: the empty state is reachable and the mount really fetched.
    assert.ok(view.text.join('|').length > 0)
    assert.deepEqual(calls.slice(0, 2).map((c) => c.split(' ')[0]), ['GET', 'GET'])

    failWrite = true
    // Create through the form: a blank title returns early, so type first and
    // re-render so the handler closes over the new value.
    panel.hooks.slots[2] = 'x'
    view = panel.draw()
    await view.hosts.find((n) => n.type === 'form').props.onSubmit({ preventDefault() {} })
    await panel.tick()
    await panel.tick()
    view = panel.draw()

    const textOf = (node) => {
      if (node === null || node === undefined || node === false) return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(textOf).join('')
      if (typeof node.type === 'function') return textOf(node.type(node.props))
      return textOf(node.children)
    }
    const alerts = view.hosts
      .filter((n) => n.props?.role === 'alert')
      .map((n) => textOf(n))
    assert.equal(alerts.length, 1, '失败动作必须显示给用户')
    assert.match(alerts[0], /gone/)
    // The failing write really was the POST, and the reload ran after it.
    assert.ok(calls.some((c) => c.startsWith('POST')))
  } finally {
    globalThis.fetch = realFetch
  }
})

/**
 * Pull the alert texts out of a rendered tree, resolving function components.
 * @returns {string[]}
 */
function alertTexts(view) {
  const textOf = (node) => {
    if (node === null || node === undefined || node === false) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (typeof node.type === 'function') return textOf(node.type(node.props))
    return textOf(node.children)
  }
  return view.hosts.filter((n) => n.props?.role === 'alert').map(textOf)
}

/**
 * Pull the success-notice text out of a rendered tree.
 *
 * 与 `alertTexts` 分开是有意的：成功提示不该被读成告警。这一对 helper 让
 * "成功走 notice、失败走 alert" 这条纪律可以被断言，而不是靠读代码。
 * @returns {string[]}
 */
function noticeTexts(view) {
  const textOf = (node) => {
    if (node === null || node === undefined || node === false) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (typeof node.type === 'function') return textOf(node.type(node.props))
    return textOf(node.children)
  }
  return view.hosts.filter((n) => n.props?.['data-week'] === 'written').map(textOf)
}

test('when the write AND the following read both fail, the banner names both', async () => {
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET') {
      return { ok: false, status: 503, json: async () => ({ ok: false, error: { code: 'store-locked', message: 'read-broken' } }) }
    }
    return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'not-found', message: 'write-broken' } }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    let view = panel.draw()
    // The mount read failed: the read message is shown on its own.
    assert.equal(alertTexts(view).length, 1)
    assert.match(alertTexts(view)[0], /read-broken/)

    panel.hooks.slots[2] = 'x'
    view = panel.draw()
    await view.hosts.find((n) => n.type === 'form').props.onSubmit({ preventDefault() {} })
    await panel.tick()
    await panel.tick()
    view = panel.draw()

    const alerts = alertTexts(view)
    assert.equal(alerts.length, 1, '两次失败应当合成一条消息')
    // The write failure is the one the user must not lose: without it the
    // banner would read as "the page could not load" and the click looks no-op.
    assert.match(alerts[0], /write-broken/, `写失败原因被吞掉了：${alerts[0]}`)
    assert.match(alerts[0], /read-broken/, `读失败原因也应当保留：${alerts[0]}`)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the sidebar entry orders after the plugins the shell already ships', async () => {
  const spec = await loadBundle()
  const ctx = makeCtx()
  const { plugin } = makePlugin(spec)
  plugin.apply(ctx)
  const sidebar = ctx.registrations.find((r) => r.spec.name === 'sidebar.panellist')
  // 86 is taken by the reference plugin; equal order leaves the relative
  // position to registration timing while both are installed.
  assert.equal(sidebar.spec.order, 90)
})

/** Strip comments so commented Chinese does not count as user-facing text. */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
}

test('every visible string comes from the inline dictionaries', async () => {
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  const code = stripComments(source)
  // The Chinese dictionary is the one place Chinese belongs. Cut it out (and the
  // English one, for symmetry) before looking for literals in the code itself.
  const withoutDicts = code
    .replace(/const zh = \{[\s\S]*?\n {4}\}/, ' ')
    .replace(/const en = \{[\s\S]*?\n {4}\}/, ' ')
  assert.notEqual(withoutDicts.length, code.length, '找不到内联字典，测试的切分方式已过期')
  const chinese = [...withoutDicts.matchAll(/[\u4e00-\u9fff]+/g)].map((m) => m[0])
  assert.deepEqual(chinese, [], `字典以外的代码里还有中文字面量：${chinese.slice(0, 5).join(' / ')}`)

  // And the dictionaries really are dictionaries: every value is a string.
  const spec = await loadBundle()
  const dicts = []
  const ctx = makeCtx()
  ctx.locale = { register: (_ns, value) => { dicts.push(value); return () => {} }, subscribe: () => () => {} }
  ctx.slots = { inject: (_name, fn) => fn(), register: () => () => {} }
  makePlugin(spec).plugin.apply(ctx)
  assert.equal(dicts.length, 1)
  for (const lang of ['zh', 'en']) {
    for (const [key, value] of Object.entries(dicts[0][lang])) {
      assert.equal(typeof value, 'string', `${lang}.${key} 必须是字符串`)
      assert.notEqual(value, '', `${lang}.${key} 不能是空串`)
    }
  }
})

test('both dictionaries carry the same keys', async () => {
  const spec = await loadBundle()
  const { plugin } = makePlugin(spec)
  const registered = []
  const ctx = makeCtx()
  ctx.locale = {
    register: (ns, dicts) => { registered.push({ ns, dicts }); return () => {} },
    subscribe: () => () => {},
    getLocale: () => ({ active: 'zh' }),
  }
  ctx.slots = {
    inject: (name, fn) => fn(),
    register: () => () => {},
  }
  plugin.apply(ctx)
  assert.equal(registered.length, 1, '字典应当注册一次')
  const { dicts } = registered[0]
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort())
  assert.ok(Object.keys(dicts.zh).length > 0)
})

// ---------------------------------------- v1: workspace label / truncation

/** The bundle's pure helpers, exposed through the `__test` hook. */
async function helpers() {
  const spec = await loadBundle()
  return makePlugin(spec).plugin.__test
}

const SAMPLE_WORKSPACES = [
  { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
  { workspaceId: 'w_2', title: '项目乙', path: '/work/b' },
]

test('workspaceLabel resolves an id to the registry title', async () => {
  const { workspaceLabel } = await helpers()
  assert.equal(typeof workspaceLabel, 'function', 'bundle 必须导出 workspaceLabel')
  assert.equal(workspaceLabel(SAMPLE_WORKSPACES, 'w_1'), '项目甲')
  assert.equal(workspaceLabel(SAMPLE_WORKSPACES, 'w_2'), '项目乙')
})

test('workspaceLabel answers empty for "no workspace" and a fallback for an unknown id', async () => {
  const { workspaceLabel } = await helpers()
  // '' is the unassigned state: the row renders its own "Unassigned" wording.
  assert.equal(workspaceLabel(SAMPLE_WORKSPACES, ''), '')
  assert.equal(workspaceLabel(SAMPLE_WORKSPACES, null), '')
  assert.equal(workspaceLabel(SAMPLE_WORKSPACES, undefined), '')
  // A stale id (the workspace is gone) must not render as a blank button, and it
  // must not be called「（未知工作区）」either: the id's first 8 characters are the
  // one thing still true, and the top bar's picker spells it the same way.
  const missing = workspaceLabel(SAMPLE_WORKSPACES, 'w_gone_but_long')
  assert.equal(missing, 'w_gone_b')
  assert.doesNotMatch(missing, /未知工作区/)
  // A registry that failed to load is still safe to ask.
  assert.equal(typeof workspaceLabel([], 'w_1'), 'string')
  assert.equal(typeof workspaceLabel(undefined, 'w_1'), 'string')
})

test('workspaceLabel falls back rather than showing a workspace with no title', async () => {
  const { workspaceLabel } = await helpers()
  const label = workspaceLabel([{ workspaceId: 'w_3', title: '', path: '/work/c' }], 'w_3')
  assert.equal(typeof label, 'string')
  assert.notEqual(label, '')
})

test('truncate keeps short text and cuts long text with a single ellipsis', async () => {
  const { truncate } = await helpers()
  assert.equal(typeof truncate, 'function', 'bundle 必须导出 truncate')
  assert.equal(truncate('项目甲', 12), '项目甲')
  // Exactly at the budget: nothing is lost, so nothing is added.
  assert.equal(truncate('123456789012', 12), '123456789012')
  assert.equal(truncate('1234567890123', 12), '123456789012…')
  assert.equal('123456789012…'.length, 13)
  // The cut counts characters, not bytes: a Chinese title of 20 chars is cut to 12.
  assert.equal(truncate('一二三四五六七八九十一二三四五六七八九十', 12), '一二三四五六七八九十一二…')
  assert.equal(truncate('', 12), '')
  assert.equal(truncate(undefined, 12), '')
})

test('the top bar workspace choice survives a reload through localStorage', async () => {
  const { readStoredWorkspace, writeStoredWorkspace } = await helpers()
  const realWindow = globalThis.window
  const store = new Map()
  globalThis.window = {
    ...realWindow,
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, value) },
    },
  }
  try {
    assert.equal(readStoredWorkspace(), '', 'nothing stored yet reads as unassigned')
    writeStoredWorkspace('w_2')
    assert.equal(store.get('dsh-tasks.workspace'), 'w_2', '键名必须是 dsh-tasks.workspace')
    assert.equal(readStoredWorkspace(), 'w_2')
    writeStoredWorkspace('')
    assert.equal(readStoredWorkspace(), '', '空串表示未选')
  } finally {
    globalThis.window = realWindow
  }
})

test('a localStorage that throws never breaks the panel', async () => {
  const { readStoredWorkspace, writeStoredWorkspace } = await helpers()
  const realWindow = globalThis.window
  const boom = () => { throw new Error('storage disabled') }
  globalThis.window = { ...realWindow, localStorage: { getItem: boom, setItem: boom } }
  try {
    assert.equal(readStoredWorkspace(), '')
    assert.doesNotThrow(() => writeStoredWorkspace('w_1'))
  } finally {
    globalThis.window = realWindow
  }

  const saved = globalThis.window
  try {
    // No window at all (a server-side render of the bundle).
    delete globalThis.window
    assert.equal(readStoredWorkspace(), '')
    assert.doesNotThrow(() => writeStoredWorkspace('w_1'))
  } finally {
    globalThis.window = saved
  }
})

test('binding a row to a workspace PATCHes the whole workspaces list with the registry path', async () => {
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const writes = []
  const registry = [
    { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
    { workspaceId: 'w_2', title: '一个非常非常非常长的工作区标题', path: '/work/b' },
  ]
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [{ id: 't_1', title: '一件事', status: 'open', workspaceId: null, workspacePath: '', review: null }],
        }),
      }
    }
    writes.push({ target, body: JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    // `Row` is a function component, so the tree is walked to its host nodes.
    const view = panel.draw()
    const bind = view.hosts.find((n) => n.type === 'button' && /待安排/.test(flattenText(n)))
    assert.ok(bind, '未绑定工作区的行应当显示「待安排」按钮')

    // v6：点开的是一个**我们自己画的浮层**（原生 `<select>` 选中即关闭，做不到多选）。
    const cell = workspacePickerElement(panel, '一件事')
    const closed = renderPicker(panel, '一件事', undefined, cell)
    assert.equal(checkboxes(closed.tree).length, 0, '收起态没有复选框')
    findFirst([closed.tree], (n) => n.type === 'button' && /待安排/.test(flattenText(n))).props.onClick()
    const opened = renderPicker(panel, '一件事', closed.table, cell)
    const boxes = checkboxes(opened.tree)
    assert.deepEqual(boxes.map((b) => b.props['data-workspace-option']), ['w_1', 'w_2', ''],
      '每个工作区一项，最后是「未安排」')
    // 长标题不截断：浮层最宽 280px 上限，超了用省略号（`text-overflow`），
    // 完整标题留在那一行的 `title` 上。
    const longRow = findFirst([opened.tree], (n) => n.type === 'label' && n.props?.['data-workspace-row'] === 'w_2')
    assert.equal(flattenText(longRow).startsWith('一个非常非常非常长的工作区标题'), true)

    let thrown = null
    try {
      await optionBox(opened.tree, 'w_1').props.onChange({ target: { checked: true } })
    } catch (reason) { thrown = reason }
    if (thrown) throw thrown
    await panel.tick()
    await panel.tick()
    await panel.tick()
    assert.equal(writes.length, 1, `应当只有一次写：${JSON.stringify(writes)}`)
    assert.match(writes[0].target, /\/update\?id=t_1$/)
    // v6：整表替换。`path` 仍取自注册表而不是拼出来的。
    assert.deepEqual(writes[0].body, { workspaces: [{ id: 'w_1', path: '/work/a' }] })
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the row label keeps up to 24 characters and shows the full title on hover', async () => {
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const longTitle = '一个非常非常非常长的工作区标题'
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: [{ workspaceId: 'w_2', title: longTitle, path: '/work/b' }] }),
      }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        data: method === 'GET'
          ? [{ id: 't_1', title: '一件事', status: 'open', workspaceId: 'w_2', workspacePath: '/work/b', review: null }]
          : [],
      }),
    }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    const button = panel.draw().hosts.find(
      (n) => n.type === 'button' && n.props?.['data-workspace'] === 'w_2',
    )
    assert.ok(button, '行内按钮必须存在')
    // 24 字以内原样显示；这条标题 15 字，完整出现。
    assert.equal(flattenText(button), longTitle, '24 字以内不该被截断')
    // 悬停给的是**完整标题**而不是 uuid：钮上再宽也可能不够放。
    assert.match(button.props.title, new RegExp(longTitle), `悬停要能看全标题：${button.props.title}`)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a 503 from /workspaces degrades to an empty picker instead of an error banner', async () => {
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    if (method === 'GET' && String(url).endsWith('/workspaces')) {
      return {
        ok: false,
        status: 503,
        json: async () => ({ ok: false, error: { code: 'workspace-unavailable', message: 'no registry' } }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    const view = panel.draw()
    assert.deepEqual(alertTexts(view), [], '缺注册表不是用户要处理的错误')
    const topBar = view.hosts.find((n) => n.type === 'select' && n.children.some?.(
      (c) => c?.type === 'option' && c.props?.value === '',
    ))
    assert.ok(topBar, '顶栏下拉仍然要渲染')
    // 没有注册表时下拉只剩两个固定档：全部 / 未安排。
    assert.deepEqual(topBar.children.flat().filter((c) => c?.type === 'option').map((o) => o.props.value), ['', '__none__'])
  } finally {
    globalThis.fetch = realFetch
  }
})

/**
 * Every text node under an element, joined.
 *
 * Host nodes only: this deliberately does NOT re-render function components.
 * The fake React keeps hook state per position and has no per-instance slots,
 * so calling `type(props)` here would run e.g. `RowWorkspace` a second time and
 * the two renders would share (and overwrite) one hook slot. Host nodes already
 * carry the text because the bundle renders its function components inline.
 */
function flattenText(node) {
  const walk = (value) => {
    if (value === null || value === undefined || value === false) return ''
    if (typeof value === 'string' || typeof value === 'number') return String(value)
    if (Array.isArray(value)) return value.map(walk).join('')
    if (typeof value.type !== 'string') return ''
    return walk(value.children)
  }
  return walk(node)
}

/**
 * First node matching `predicate`, walking children. Function-component
 * elements are not expanded unless `intoComponents` is set — expanding one is a
 * second render of that instance, which is right here (the row's picker state
 * lives in its own slot) but would double-render in `flattenText`.
 */
function findFirst(nodes, predicate, intoComponents = false) {
  for (const node of nodes) {
    if (node === null || node === undefined) continue
    if (predicate(node)) return node
    if (intoComponents && typeof node?.type === 'function') {
      // Rendering one component out of band must not leave its slot table
      // installed: a `setState` from the handler under test would then write
      // into *that* table and the panel would look empty. The component gets
      // the table its path maps to, and the caller's table is restored after.
      const hit = findFirst([node.type(node.props)], predicate, intoComponents)
      if (hit) return hit
    }
    if (node?.children) {
      const hit = findFirst(Array.isArray(node.children) ? node.children.flat() : [node.children], predicate, intoComponents)
      if (hit) return hit
    }
  }
  return undefined
}

// ------------------------------------------------ v1: 一键开工 launchTask

/**
 * The five-argument `launchTask` lives inside the bundle's factory, with
 * `sessions` / `uiWorkspace` / `conversation` passed in as fakes: they are
 * browser services, so the only place the order can be checked is a caller.
 */
async function launcher() {
  const { launchTask, draftFor } = await helpers()
  assert.equal(typeof launchTask, 'function', 'bundle 必须导出 launchTask')
  assert.equal(typeof draftFor, 'function', 'bundle 必须导出 draftFor')
  return { launchTask, draftFor }
}

/**
 * Fakes for the three browser services plus the Host call, recording the order
 * in which they were used. The order is the whole contract (spec §8.3): a
 * session must exist before the state can say "doing".
 */
function makeLaunchDeps(overrides = {}) {
  const trace = []
  const state = { sessionId: 's_1', released: [], draftCalls: [], startedCalls: [] }
  const deps = {
    sessions: {
      create: async (input) => {
        trace.push(['create', input])
        if (overrides.createThrows) throw new Error('create boom')
        return state.sessionId
      },
      retain: (id, options) => {
        trace.push(['retain', { id, options }])
        if (overrides.retainThrows) throw new Error('retain boom')
        return {
          binding: { sessionId: id, token: 'binding-1' },
          ready: overrides.readyThrows ? Promise.reject(new Error('ready boom')) : Promise.resolve(),
          release: () => {
            trace.push(['release'])
            state.released.push(id)
          },
        }
      },
    },
    uiWorkspace: {
      openSession: (id) => {
        trace.push(['openSession', id])
        if (overrides.openThrows) throw new Error('open boom')
      },
    },
    conversation: {
      input: {
        requestDraftInitialization: (binding, request) => {
          trace.push(['draft', { binding, request }])
          state.draftCalls.push({ binding, request })
          if (overrides.draftThrows) throw new Error('draft boom')
          return overrides.draftReturns ?? 'applied'
        },
      },
    },
  }
  const api = {
    started: async (id, sessionId) => {
      trace.push(['started', { id, sessionId }])
      state.startedCalls.push({ id, sessionId })
      if (overrides.startedThrows) throw new Error('started boom')
      return { id, status: 'doing' }
    },
  }
  return { deps, api, trace, state }
}

const LAUNCH_TASK = {
  id: 't_1',
  title: '修登录',
  description: '登录态过期',
  workspaceId: 'w_1',
  status: 'open',
  items: [
    { id: 'i_1', text: '复现', doneAt: null },
    { id: 'i_2', text: '已勾的', doneAt: 1700000000000 },
  ],
}

test('launchTask creates the session, records it, then opens it with the draft', async () => {
  const { launchTask } = await launcher()
  const { deps, api, trace, state } = makeLaunchDeps()
  const result = await launchTask(LAUNCH_TASK, deps, api)

  assert.deepEqual(result, { ok: true, sessionId: 's_1', mode: 'draft' })
  assert.equal(state.startedCalls.length, 1, 'create 必须只调用一次')
  assert.equal(trace.filter(([what]) => what === 'create').length, 1)
  // The same id the client created is the one the Host records.
  assert.deepEqual(state.startedCalls[0], { id: 't_1', sessionId: 's_1' })
  // Order: create → started → retain/ready → openSession → draft → release.
  assert.deepEqual(trace.map(([what]) => what), ['create', 'started', 'retain', 'openSession', 'draft', 'release'])
  assert.deepEqual(trace[0][1], { workspaceId: 'w_1' }, '建会话必须带上工作区')
  // The draft gets the title, and only the open sub-items.
  const prompt = state.draftCalls[0].request.prompt
  assert.match(prompt, /修登录/)
  assert.match(prompt, /登录态过期/)
  assert.match(prompt, /- 复现/)
  assert.doesNotMatch(prompt, /已勾的/, '已勾的子项不进草稿')
  assert.equal(state.draftCalls[0].request.whenDraftExists, 'keep')
  // 草稿必须交给 retain 出来的 binding，不能凭空造一个。
  assert.deepEqual(state.draftCalls[0].binding, { sessionId: 's_1', token: 'binding-1' })
  assert.deepEqual(trace.find(([what]) => what === 'retain')[1], {
    id: 's_1', options: { source: 'dshTasks' },
  })
  assert.deepEqual(state.released, ['s_1'], 'release 必须调用')
})

test('launchTask reports opened-without-draft when the draft is blocked, and still succeeds', async () => {
  const { launchTask } = await launcher()
  const { deps, api, trace, state } = makeLaunchDeps({ draftReturns: 'blocked' })
  const result = await launchTask(LAUNCH_TASK, deps, api)
  assert.equal(result.ok, true, '会话已经打开，只是没预填：这仍算成功')
  assert.equal(result.mode, 'opened-without-draft')
  assert.equal(result.sessionId, 's_1')
  assert.ok(trace.some(([what]) => what === 'openSession'), '会话仍然要打开')
  assert.deepEqual(state.released, ['s_1'], '成功路径也要 release')
})

test('launchTask stops at create failure without recording anything', async () => {
  const { launchTask } = await launcher()
  const { deps, api, trace } = makeLaunchDeps({ createThrows: true })
  const result = await launchTask(LAUNCH_TASK, deps, api)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'create-failed')
  assert.match(result.message, /create boom/)
  // 建会话就失败了：库里不能留下一条"假装进行中"的记录。
  assert.deepEqual(trace.map(([what]) => what), ['create'])
})

test('launchTask reports record-failed with the orphan session id when POST /started fails', async () => {
  const { launchTask } = await launcher()
  const { deps, api, trace } = makeLaunchDeps({ startedThrows: true })
  const result = await launchTask(LAUNCH_TASK, deps, api)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'record-failed')
  assert.match(result.message, /s_1/, '消息里要带上已建出来的 sessionId')
  assert.match(result.message, /started boom/)
  // 状态没动（不走草稿），但会话是真的建出来了：要把它打开，否则用户手里
  // 只有一个 id、没有任何入口，那一次建会话就白费了。
  assert.deepEqual(trace.map(([what]) => what), ['create', 'started', 'openSession'])
  assert.deepEqual(trace.find(([what]) => what === 'openSession')[1], 's_1')
})

test('launchTask falls back to text-only when record-failed and there is no uiWorkspace', async () => {
  const { launchTask } = await launcher()
  const { deps, api } = makeLaunchDeps({ startedThrows: true })
  // 精简组合：开不了会话也不许崩，失败消息照旧带着 id 回去。
  const result = await launchTask(LAUNCH_TASK, { ...deps, uiWorkspace: undefined }, api)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'record-failed')
  assert.match(result.message, /s_1/)
})

test('launchTask refuses a task with no workspace and never creates a session', async () => {
  const { launchTask } = await launcher()
  const { deps, api, trace } = makeLaunchDeps()
  const result = await launchTask({ ...LAUNCH_TASK, workspaceId: null }, deps, api)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'workspace-required')
  assert.equal(typeof result.message, 'string')
  assert.notEqual(result.message, '')
  assert.deepEqual(trace, [], '没有工作区就不该碰任何服务')
})

test('a failing openSession is open-failed and still releases the session reference', async () => {
  const { launchTask } = await launcher()
  const { deps, api, state } = makeLaunchDeps({ openThrows: true })
  const result = await launchTask(LAUNCH_TASK, deps, api)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'open-failed')
  assert.match(result.message, /open boom/)
  assert.deepEqual(state.released, ['s_1'], '失败路径也必须 release')
})

test('a throwing draft call is open-failed and also releases', async () => {
  const { launchTask } = await launcher()
  const { deps, api, state } = makeLaunchDeps({ draftThrows: true })
  const result = await launchTask(LAUNCH_TASK, deps, api)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'open-failed')
  assert.deepEqual(state.released, ['s_1'])
})

// --------------------------- v1: 收尾（teardown）绝不许改写开工的结果
//
// 真实宿主的 `SessionReference.release()` 会抛（或它内部的 `ready` reject）。它
// 跑在 `finally` 里，而 `finally` 抛出的异常会顶掉 `try` 里已经 `return` 的那
// 一个值——用户看到的就成了一句英文的 "… is not a function"，而不是我们写好的
// 中文结果。收尾只该吞掉自己的失败。

/**
 * `sessions` 替身：`release()` 与 `ready` 都按真实宿主的坏行为来。
 *
 * @param {{ releaseThrows?: boolean, readyRejects?: boolean }} how
 */
function makeHostileSessions(how) {
  const state = { released: 0 }
  return {
    state,
    sessions: {
      create: async () => 's_1',
      retain: () => {
        const reference = {
          binding: { sessionId: 's_1', token: 'binding-1' },
          ready: how.readyRejects
            ? Promise.reject(new Error('ready boom'))
            : Promise.resolve(),
          release() {
            state.released += 1
            if (how.releaseThrows) throw new Error('release is not a function')
          },
        }
        return reference
      },
    },
  }
}

test('a throwing release cannot replace a successful launch', async () => {
  const { launchTask } = await launcher()
  const { sessions, state } = makeHostileSessions({ releaseThrows: true })
  const api = { started: async () => ({}) }
  const result = await launchTask(LAUNCH_TASK, {
    sessions,
    uiWorkspace: { openSession: () => {} },
    conversation: { input: { requestDraftInitialization: () => 'applied' } },
  }, api)
  // 会话建出来了、账记上了、草稿也预填了：这就是一次成功的开工。
  assert.deepEqual(result, { ok: true, sessionId: 's_1', mode: 'draft' })
  assert.equal(state.released, 1, '收尾仍然要尝试放引用')
})

test('a throwing release cannot replace open-failed either', async () => {
  const { launchTask } = await launcher()
  const { sessions, state } = makeHostileSessions({ releaseThrows: true })
  const api = { started: async () => ({}) }
  const result = await launchTask(LAUNCH_TASK, {
    sessions,
    uiWorkspace: { openSession: () => { throw new Error('open boom') } },
  }, api)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'open-failed', `收尾抛错顶掉了失败码：${JSON.stringify(result)}`)
  assert.match(result.message, /open boom/, '原因仍然是打开会话那一步')
  assert.equal(state.released, 1)
})

test('a rejecting reference.ready is never an unhandled rejection', async () => {
  // 真实宿主的 `ready` 可能是 reject 的 promise。只要有一刻它没人接（这里模拟
  // "会话服务没有 `binding` 可用、于是不等它就往下走"的那条路），就会变成一条
  // 没人看得懂的错误日志；Node 下（`--unhandled-rejections=throw`）还会把进程带走。
  const seen = []
  const onUnhandled = (reason) => { seen.push(String(reason)) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const { launchTask, draftFor } = await launcher()
    const sessionId = 's_1'
    // 假宿主：`retain` 只是登记，不阻塞 —— 面板不会 await 它的 `ready`。
    let rejected = null
    const sessions = {
      create: async () => sessionId,
      retain: () => {
        rejected = Promise.reject(new Error('ready boom'))
        return { binding: undefined, ready: rejected }
      },
    }
    const result = await launchTask(LAUNCH_TASK, {
      sessions,
      uiWorkspace: { openSession: () => {} },
    }, { started: async () => ({}) })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'open-failed')
    await new Promise((resolve) => setTimeout(resolve, 30))
    // 一个 rejection 只能由调用方（`launchTask`）接住。
    assert.deepEqual(seen, [], `ready 的 rejection 没人接：${seen.join('|')}`)
    assert.ok(rejected, '测试没有真的造出 reject 的 ready')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('launchTask survives a profile with no conversation service', async () => {
  const { launchTask } = await launcher()
  const { deps, api, trace } = makeLaunchDeps()
  const result = await launchTask(LAUNCH_TASK, { ...deps, conversation: undefined }, api)
  assert.deepEqual(result, { ok: true, sessionId: 's_1', mode: 'draft' })
  assert.ok(trace.some(([what]) => what === 'openSession'))
})

test('launchTask returns structured failures and never sets the panel error itself', async () => {
  // 约束 4：launchTask 不 setError —— 它没有 state 可写，调用方负责显示 message。
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  const body = source.slice(
    source.indexOf('async function launchTask'),
    source.indexOf('/** 工作项 → 首条草稿文本'),
  )
  assert.ok(body.length > 0, '找不到 launchTask 的实现')
  assert.doesNotMatch(body, /setError/, 'launchTask 不许自己写错误条')
  // 各失败码的**行为**由上面那组用例覆盖（create/record/open/workspace-required
  // 各有自己的断言）；这里不再对源码 grep 失败码——那种断言改个变量名就绿了，
  // 也不证明任何一条分支真的会返回它。
})

// ------------------------------------------- v1: 已结束的行不能再点「开工」

/**
 * Render the panel over a fixed list and hand back the start button per task.
 * The start button is identified by its accessible name, so the check does not
 * depend on where in the row it happens to sit.
 *
 * `view` picks which view the panel opens on: since v2 an ended row lives in
 * 「已完成」, not 「进行中」, so a case that wants to look at one has to say so.
 */
async function startButtonsFor(tasks, { view = 'active' } = {}) {
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const writes = []
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: tasks }) }
    }
    writes.push({ method, target, body: init?.body })
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    // 视图先定好再看行：四档视图各只看自己那批行（见 v2 Task 3 的用例）。
    const tab = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-view'] === view)
    assert.ok(tab, `顶栏没有「${view}」视图`)
    tab.props.onClick()
    const tree = panel.refresh()
    const rows = tree.hosts.filter((n) => n.props?.role === 'listitem')
    const buttons = new Map()
    for (const row of rows) {
      const title = findFirst([row], (n) => n.type === 'span' && typeof n.children?.join === 'function'
        && /^(修登录|已完成的|取消掉的)$/.test(n.children.join('')))
      const button = findFirst([row], (n) => n.type === 'button' && n.props?.['aria-label'] === '开工')
      if (button) buttons.set(title?.children?.join('') ?? '?', button)
    }
    return { panel, buttons, writes }
  } finally {
    // The fetch stub stays installed for the assertion window; callers that need
    // to react must do so before this returns, so the real one is restored here
    // only after the tree was captured (no further requests are issued).
    globalThis.fetch = realFetch
  }
}

const rowFor = (id, status, workspaceId = null) => ({
  id, title: { t_open: '修登录', t_done: '已完成的', t_cancelled: '取消掉的' }[id],
  status, workspaceId, workspacePath: workspaceId ? '/work/a' : '', review: null, items: [],
})

test('the start button is off for done and cancelled rows, with a reason on hover', async () => {
  // 进行中：open 的行照常可以开工。
  const active = await startButtonsFor([rowFor('t_open', 'open', 'w_1')])
  assert.equal(active.buttons.size, 1)
  assert.equal(active.buttons.get('修登录').props.disabled, false, 'open 行可以开工')

  // 已完成：done 的行照样有开工按钮，但是灰的、hover 要说明为什么。
  // （换个视图去看，而不是换一种做法：按钮置灰而不是隐藏。）
  const done = await startButtonsFor([rowFor('t_done', 'done', 'w_1')], { view: 'done' })
  assert.equal(done.buttons.size, 1, '已完成的行应当有开工按钮（置灰而不是隐藏）')
  const button = done.buttons.get('已完成的')
  assert.equal(button.props.disabled, true, '已结束的行不能再开工')
  // 置灰必须说明为什么，否则用户只会觉得按钮坏了。
  assert.equal(typeof button.props.title, 'string')
  assert.notEqual(button.props.title, '', '置灰要有原因')
  assert.notEqual(button.props.title, '开工', 'hover 文案不能还是"开工"')
})

test('a cancelled row cannot be started, and it is in no view at all', async () => {
  // cancelled 不属于四档里任何一档：它既不进行中、也不等确认、更不算完成。
  const cancelled = await startButtonsFor([rowFor('t_cancelled', 'cancelled', 'w_1')], { view: 'done' })
  assert.equal(cancelled.buttons.size, 0, '取消掉的行不进「已完成」')
  for (const view of ['active', 'queue', 'review']) {
    const other = await startButtonsFor([rowFor('t_cancelled', 'cancelled', 'w_1')], { view })
    assert.equal(other.buttons.size, 0, `取消掉的行也不进「${view}」`)
  }
})

test('a done row cannot be started even if the button is clicked anyway', async () => {
  const { buttons, writes } = await startButtonsFor([rowFor('t_done', 'done', 'w_1')], { view: 'done' })
  // disabled 的按钮在浏览器里不会派发 click；这里直接调用处理器，确认它自己也不放行。
  if (typeof buttons.get('已完成的').props.onClick === 'function') {
    buttons.get('已完成的').props.onClick()
  }
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.deepEqual(writes, [], '已结束的行不该发出任何写请求')
})

// --------------------------------------- v1: 工作区筛选（全部 / 未安排 / 某一个）

/**
 * 顶栏只有一个筛选，三档语义：`''` 全部、`'__none__'` 未安排、其余是 workspaceId。
 * 它同时承担"新建时默认绑哪个"——所以它不能是 render 时才拼出来的临时值。
 */
test('filterByWorkspace keeps everything for the "all" filter', async () => {
  const { filterByWorkspace } = await helpers()
  assert.equal(typeof filterByWorkspace, 'function', 'bundle 必须导出 filterByWorkspace')
  const tasks = [
    { id: 'a', workspaceId: 'w1' },
    { id: 'b', workspaceId: 'w2' },
    { id: 'c', workspaceId: null },
  ]
  // 全部档不挑不拣，且顺序不变（列表顺序是 Host 给的）。
  assert.deepEqual(filterByWorkspace(tasks, '').map((t) => t.id), ['a', 'b', 'c'])
  // 坏输入不能抛：数据还没回来时面板就会渲染一次。
  assert.deepEqual(filterByWorkspace([], ''), [])
  assert.deepEqual(filterByWorkspace(undefined, ''), [])
})

test('filterByWorkspace keeps only unassigned items for the "__none__" filter', async () => {
  const { filterByWorkspace, UNASSIGNED } = await helpers()
  assert.equal(UNASSIGNED, '__none__', '未安排档的哨兵值不能被一个真实 workspaceId 撞上')
  const tasks = [
    { id: 'a', workspaceId: 'w1' },
    { id: 'b', workspaceId: null },
    { id: 'c', workspaceId: '' },
    { id: 'd' },
  ]
  // null / '' / 缺字段 都是"没安排"：三个人口写同一个意思。
  assert.deepEqual(filterByWorkspace(tasks, UNASSIGNED).map((t) => t.id), ['b', 'c', 'd'])
})

test('filterByWorkspace matches one workspace exactly for any other value', async () => {
  const { filterByWorkspace } = await helpers()
  const tasks = [
    { id: 'a', workspaceId: 'w1' },
    { id: 'b', workspaceId: 'w2' },
    { id: 'c', workspaceId: null },
  ]
  assert.deepEqual(filterByWorkspace(tasks, 'w1').map((t) => t.id), ['a'])
  assert.deepEqual(filterByWorkspace(tasks, 'w2').map((t) => t.id), ['b'])
  // 注册表里已经没有的 id：筛出空列表，而不是退化成"全部"。
  assert.deepEqual(filterByWorkspace(tasks, 'w_gone'), [])
})

// --------------------------------- v1: 筛选真的进了渲染
//
// 纯函数测试只证明 `filterByWorkspace` 挑得对；要证明"筛选真的被用上了"，必须
// 从渲染树里读**列表上到底有哪几行**。切换筛选不许发请求，所以这里只数
// `role="listitem"` 的标题。

test('switching the top-bar filter changes which rows the list renders', async () => {
  const registry = [
    { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
    { workspaceId: 'w_2', title: '项目乙', path: '/work/b' },
  ]
  const { panel, restore } = await mountBoard([
    { id: 't_a', title: '甲的工作', status: 'open', workspaceId: 'w_1', workspacePath: '/work/a', description: '', review: null, items: [] },
    { id: 't_b', title: '乙的工作', status: 'open', workspaceId: 'w_2', workspacePath: '/work/b', description: '', review: null, items: [] },
    { id: 't_c', title: '没安排的', status: 'open', workspaceId: null, workspacePath: '', description: '', review: null, items: [] },
  ], { registry })
  /** 列表里每一行的标题，按渲染顺序。 */
  const rowTitles = () => panel.draw().hosts
    .filter((n) => n.props?.role === 'listitem')
    .map((row) => (row.children ?? []).flat()
      .find((c) => c?.type === 'span' && typeof c.children?.[0] === 'string')?.children?.[0])
  const topBar = () => {
    const select = panel.draw().hosts.find((n) => n.type === 'select'
      && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === '__none__'))
    assert.ok(select, '顶栏筛选不见了')
    return select
  }
  try {
    assert.deepEqual(rowTitles(), ['甲的工作', '乙的工作', '没安排的'], '默认「全部」：三条都在')

    // 「全部」→ 项目甲。
    topBar().props.onChange({ target: { value: 'w_1' } })
    assert.equal(topBar().props.value, 'w_1')
    assert.deepEqual(rowTitles(), ['甲的工作'])

    // 切到「未安排」：`__none__` 这一档要真的筛出没绑工作区的那些。
    topBar().props.onChange({ target: { value: '__none__' } })
    assert.equal(topBar().props.value, '__none__')
    assert.deepEqual(rowTitles(), ['没安排的'])

    // 切回「全部」：整盘回来。
    topBar().props.onChange({ target: { value: '' } })
    assert.deepEqual(rowTitles(), ['甲的工作', '乙的工作', '没安排的'])
  } finally {
    restore()
  }
})

// --------------------------------- v1: 改完工作区，界面必须立刻变

/**
 * 一个"服务端如实返回新 task"的板子：写请求回 `200 + {ok:true, data:<更新后的
 * task>}`，读请求回**旧**列表。于是只要界面在 reload 之前就变了，变化只可能来自
 * PATCH 的返回值——这正是要锁的那条路。
 */
function serveStaleBoard(task, registry) {
  // "读一直停在旧版"是这个替身的设定（要证明的是 PATCH 的返回被立刻合并）。
  const state = { task: { ...task }, listCalls: 0, writes: [] }
  const stub = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') {
      if (target.endsWith('/list')) state.listCalls += 1
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, data: target.endsWith('/list') ? [{ ...state.task }] : [] }),
      }
    }
    const body = init?.body === undefined ? undefined : JSON.parse(init.body)
    state.writes.push({ method, target, body })

    state.task = { ...state.task, ...body }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: state.task }) }
  }
  return { stub, state }
}

/**
 * 多选面板的替身：**真 Host 的口径**——`PATCH /update` 的 body 落进"库"里，
 * 下一次 `GET /list` 读到的就是它（`workspaceId` / `workspacePath` 按第一个重算，
 * 与 Host 的镜像规则一致）。
 *
 * 不用 `serveStaleBoard`：那个替身的设定是"读一直停在旧版"，用来证明"PATCH 的
 * 返回被立刻合并"；多选面板连着点三次，要验的是每一步都落到正确的那一份列表，
 * 而真 Host 写到哪读到哪。
 */
function serveMultiBoard(task, registry = MULTI_REGISTRY) {
  const state = { task: { ...task }, calls: [], writes: [] }
  const stub = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    state.calls.push(target)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: target.endsWith('/list') ? [{ ...state.task }] : [] }) }
    }
    const body = init?.body === undefined ? undefined : JSON.parse(init.body)
    state.writes.push({ method, target, body })
    const listed = Array.isArray(body?.workspaces) ? body.workspaces : []
    state.task = {
      ...state.task,
      ...body,
      workspaces: listed,
      // 镜像：第一个是主工作区；清空时两个都回到"没有"。
      workspaceId: listed[0]?.id ?? null,
      workspacePath: listed[0]?.path ?? '',
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { ...state.task } }) }
  }
  return { stub, state }
}

/** 轮询等一个条件（真机上这些等待都由 React 调度，假 loader 里只能等）。 */
async function until(predicate, why, budget = 40) {
  for (let at = 0; at < budget; at += 1) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(why)
}

/**
 * 面板当前那一版的 `tasks`（`useState([])` 落在第一格），不重画整棵树。
 *
 * 读它而不是读渲染结果：`intoComponents` 那种"单独重渲染一行"会换掉面板自己的
 * hook 表（假 loader 的局限），渲染出来的列表就跟丢了。这里要证明的是**数据**
 * 在 reload 之前就换了，渲染只是它的结果。
 */
/** `PanelBody` 的 hook 表里第一格就是 `tasks`。 */
function panelTasks(panel) {
  const slot = panel.panelState()[0]
  return Array.isArray(slot) ? slot : []
}

/** 行上那个工作区按钮：按行标题定位行，再取该行内 title 以「工作区：」开头的按钮。 */
function workspaceButton(panel, title) {
  const hosts = panel.draw().hosts
  const at = hosts.findIndex((n) => n.props?.role === 'listitem'
    && findFirst([n], (c) => c.type === 'span' && c.children?.join?.('') === title) !== undefined)
  assert.ok(at >= 0, `找不到标题为「${title}」的行`)
  for (let index = at + 1; index < hosts.length; index += 1) {
    const node = hosts[index]
    if (node.props?.role === 'listitem') break
    if (node.type === 'button' && typeof node.props?.title === 'string'
      && /^工作区：/.test(node.props.title)) return node
  }
  return assert.fail(`「${title}」这一行上找不到工作区按钮`)
}

/**
 * 把某一行改绑到 `workspaceId`：走**行上传给 `RowWorkspace` 的那个回调**。
 *
 * 不点开浮层再勾：点开会单独重渲染这一行（假 loader 唯一能让"展开"状态出现的
 * 方式），而那次重渲染会把面板自己的 hook 表搅乱，之后的 `setTasks` 就落不进
 * `tasks` 里——那是脚手架的局限，不是产品行为。行上的格子长什么样由 v0 那条
 * 「binding a row …」与 v6 那几条多选用例把关，这里要验证的是**改完之后的数据**。
 *
 * v6 起回调收的是**整份列表**（`[{ id, path }]`），不再是一个 id。
 *
 * @returns {Promise<object>} 发出去的那一笔 PATCH
 */
async function rebindRow(panel, server, title, workspaceId) {
  const hosts = panel.draw().hosts
  const at = hosts.findIndex((n) => n.props?.role === 'listitem'
    && findFirst([n], (c) => c.type === 'span' && c.children?.join?.('') === title) !== undefined)
  assert.ok(at >= 0, `找不到标题为「${title}」的行`)
  // `Row` 把自己的 `onWorkspace` 传给了它渲染出的 `RowWorkspace` 元素。
  const element = (hosts[at].children ?? []).flat().find((c) => c?.type?.name === 'RowWorkspace')
  assert.ok(element, `「${title}」这一行里没有 RowWorkspace`)
  const before = server.writes.length
  element.props.onChange(element.props.task, workspaceId === '' ? [] : [{ id: workspaceId }])
  await until(() => server.writes.length > before, 'PATCH 没有发出去')
  return server.writes.at(-1)
}

test('a remembered filter pointing at a workspace that is gone falls back to "all"', async () => {
  const { resolveFilter, UNASSIGNED } = await helpers()
  const registry = [{ workspaceId: 'w_1', title: '项目甲', path: '/work/a' }]
  // 回落到"全部"而不是"未安排"：用户当初要的是一个具体工作区，它没了，
  // 该看到的是整盘，而不是一个他没选过的子集。
  assert.equal(resolveFilter('w_gone', registry), '')
  assert.equal(resolveFilter('w_1', registry), 'w_1')
  assert.equal(resolveFilter('', registry), '')
  assert.equal(resolveFilter(UNASSIGNED, registry), UNASSIGNED, '「未安排」永远有选项，不该被回落')
  // 注册表是空的（还没读回来 / 读取失败）：不动用户的记忆。
  assert.equal(resolveFilter('w_1', []), '')
})

test('a temporary empty registry does not erase the remembered filter', async () => {
  // 注册表可能只是**暂时**答不出（读失败、宿主重启中、工作区目录短暂不可见）。
  // 回落只该影响这一次渲染：如果把它写回 localStorage，用户的记忆就永久没了，
  // 之后刷新再也回不到那个筛选，而且没有任何提示。
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const realWindow = globalThis.window
  const store = new Map([['dsh-tasks.workspace', 'w_1']])
  const writes = []
  globalThis.window = {
    ...realWindow,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { writes.push([k, v]); store.set(k, v) },
    },
  }
  let registry = []
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    const method = init?.method ?? 'GET'
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [
            { id: 't_1', title: '甲', status: 'open', workspaceId: 'w_1', workspacePath: '/work/a', review: null, items: [] },
            { id: 't_2', title: '乙', status: 'open', workspaceId: null, workspacePath: '', review: null, items: [] },
          ],
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  // 面板自己那张"读注册表"的 effect：只是 `GET /workspaces` + setState，重跑无害。
  const loadWorkspaces = () => panel.hooks.rest[0]?.()
  /**
   * 顶栏控件**这一帧**显示的值：从渲染树读（不是读 state）。
   *
   * `filter` 只是"用户的选择"，真正显示的是 `effectiveFilter`（注册表答不出来
   * 时回落成「全部」）。要断言的是用户看到什么，所以读控件。
   */
  const shownFilter = () => panel.draw().hosts.find((n) => n.type === 'select'
    && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === '__none__'))?.props.value
  try {
    // 第一次：注册表答 []（还没读回来 / 读取失败）。控件只能显示「全部」。
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    assert.equal(shownFilter(), '', '注册表空着的时候控件只能显示「全部」')
    assert.equal(store.get('dsh-tasks.workspace'), 'w_1', '暂时答不出注册表不许抹掉用户的选择')

    // 第二次渲染：注册表回来了，记忆还在——筛选必须自己回来。
    registry = [{ workspaceId: 'w_1', title: '项目甲', path: '/work/a' }]
    await loadWorkspaces()
    await panel.tick()
    assert.equal(shownFilter(), 'w_1', '注册表回来之后，记得的筛选要回来')
    assert.equal(store.get('dsh-tasks.workspace'), 'w_1')
    assert.deepEqual(writes, [], '回落不是用户的选择，一次都不该写回 localStorage')
  } finally {
    globalThis.window = realWindow
    globalThis.fetch = realFetch
  }
})

test('choosing a filter is persisted, unlike a fallback', async () => {
  // 回落**不**写回（上面那条），但用户真的改筛选时必须写：否则下次打开就忘了。
  // 这两件事是一对，缺一半就等于要么抹掉记忆、要么永远不记。
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const realWindow = globalThis.window
  const store = new Map()
  const writes = []
  globalThis.window = {
    ...realWindow,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { writes.push([k, v]); store.set(k, v) },
    },
  }
  const registry = [
    { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
    { workspaceId: 'w_2', title: '项目乙', path: '/work/b' },
  ]
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    const method = init?.method ?? 'GET'
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  const topBar = () => panel.draw().hosts.find((n) => n.type === 'select'
    && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === '__none__'))
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    assert.deepEqual(writes, [], '挂载时不该写 localStorage')

    topBar().props.onChange({ target: { value: 'w_2' } })
    assert.deepEqual(writes, [['dsh-tasks.workspace', 'w_2']], '用户选的工作区必须落进 localStorage')
    assert.equal(store.get('dsh-tasks.workspace'), 'w_2')
    assert.equal(topBar().props.value, 'w_2', '控件跟着换过去')

    // 「未安排」同样是个选择，一样要记住。
    topBar().props.onChange({ target: { value: '__none__' } })
    assert.equal(store.get('dsh-tasks.workspace'), '__none__')

    // 回到「全部」也要写（清空记忆同样是用户的决定）。
    topBar().props.onChange({ target: { value: '' } })
    assert.equal(store.get('dsh-tasks.workspace'), '')
    assert.deepEqual(writes.map(([, v]) => v), ['w_2', '__none__', ''])
  } finally {
    globalThis.window = realWindow
    globalThis.fetch = realFetch
  }
})

test('the top bar select never shows a value that has no option behind it', async () => {
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const registry = [{ workspaceId: 'w_1', title: '项目甲', path: '/work/a' }]
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    const method = init?.method ?? 'GET'
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  // 上一次留下的是一个已经不存在的工作区。
  const realWindow = globalThis.window
  const store = new Map([['dsh-tasks.workspace', 'w_gone']])
  globalThis.window = {
    ...realWindow,
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v) },
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    const topBar = panel.draw().hosts.find((n) => n.type === 'select'
      && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === '__none__'))
    assert.ok(topBar, '顶栏下拉不见了')
    const values = (topBar.children ?? []).flat().filter((c) => c?.type === 'option').map((o) => o.props.value)
    assert.equal(topBar.props.value, '', '指着不存在的工作区时必须回落到「全部」')
    assert.ok(values.includes(topBar.props.value), '控件的值必须真的在选项里')
    // 回落只影响这一次渲染，**不写回**：注册表可能只是暂时答不出，写回去会
    // 永久抹掉用户的选择（见「a temporary empty registry …」）。
    assert.equal(store.get('dsh-tasks.workspace'), 'w_gone', '回落不是用户的选择，不许写回 localStorage')
  } finally {
    globalThis.window = realWindow
    globalThis.fetch = realFetch
  }
})

test('the filter also decides what a new work item is bound to', async () => {
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const created = []
  const registry = [{ workspaceId: 'w_1', title: '项目甲', path: '/work/a' }]
  globalThis.fetch = async (url, init) => {
    const target = String(url)
    const method = init?.method ?? 'GET'
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    created.push(JSON.parse(init.body))
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  const topBar = () => panel.draw().hosts.find((n) => n.type === 'select'
    && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === '__none__'))
  const addTitle = async (text) => {
    panel.hooks.slots[2] = text
    const form = panel.draw().hosts.find((n) => n.type === 'form')
    form.props.onSubmit({ preventDefault() {} })
    await panel.tick()
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()

    // 「全部」：没有可推断的工作区，就什么都不传（进「待安排」）。
    await addTitle('甲')
    assert.deepEqual(created.at(-1), { title: '甲' })

    // 选一个具体工作区：新建的默认就绑它，路径同样取自注册表。
    topBar().props.onChange({ target: { value: 'w_1' } })
    await addTitle('乙')
    assert.deepEqual(created.at(-1), { title: '乙', workspaceId: 'w_1', workspacePath: '/work/a' })

    // 「未安排」：明确表示不绑。
    topBar().props.onChange({ target: { value: '__none__' } })
    await addTitle('丙')
    assert.deepEqual(created.at(-1), { title: '丙' })
  } finally {
    globalThis.fetch = realFetch
  }
})

test('rebinding a row merges the PATCH answer in before the reload returns', async () => {
  const task = { id: 't_1', title: '修登录', status: 'open', workspaceId: null, workspacePath: '', review: null, items: [] }
  const registry = [
    { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
    { workspaceId: 'w_2', title: '项目乙', path: '/work/b' },
  ]
  const { stub, state } = serveStaleBoard(task, registry)
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = stub
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    assert.equal(flattenText(workspaceButton(panel, '修登录')), '待安排', '起点是未绑定')
    assert.equal(panelTasks(panel).at(0)?.workspaceId, null)

    const listCallsBefore = state.listCalls
    const write = await rebindRow(panel, state, '修登录', 'w_2')
    assert.equal(write.method, 'PATCH')
    // v6：整表替换（`workspaceId` / `workspacePath` 只剩老客户端的兼容写法）。
    assert.deepEqual(write.body, { workspaces: [{ id: 'w_2', path: '/work/b' }] })

    // ★ 核心断言：**在第二次读发生之前**，`tasks` 里已经是新工作区。
    // `until` 会等一个宏任务，那样 reload 早就跑了；这里只放行微任务，让 PATCH 的
    // then（合并）跑完，同时确认读还没发生。
    let mergedEarly = false
    for (let at = 0; at < 20 && !mergedEarly; at += 1) {
      await Promise.resolve()
      mergedEarly = panelTasks(panel)[0]?.workspaceId === 'w_2'
    }
    assert.equal(state.listCalls, listCallsBefore, '合并必须先于（或独立于）那次对账读')
    const merged = panelTasks(panel)[0]
    assert.equal(merged?.workspaceId, 'w_2', 'PATCH 成功后必须立刻用返回值合并，而不是等下一次 reload')
    assert.equal(merged?.workspacePath, '/work/b')

    // 后台对账照样发生。
    await panel.tick()
    assert.ok(state.listCalls > listCallsBefore, '写完之后仍要做一次后台对账')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a row moved out of the current filter says where it went instead of vanishing', async () => {
  const task = { id: 't_1', title: '修登录', status: 'open', workspaceId: 'w_1', workspacePath: '/work/a', review: null, items: [] }
  const registry = [
    { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
    { workspaceId: 'w_2', title: '项目乙', path: '/work/b' },
  ]
  const { stub, state } = serveStaleBoard(task, registry)
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = stub
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    // 先筛到「项目甲」，再把这唯一一条改到「项目乙」：它必须离开列表。
    const topBar = () => panel.draw().hosts.find((n) => n.type === 'select'
      && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === 'w_1'))
    topBar().props.onChange({ target: { value: 'w_1' } })
    assert.equal(flattenText(workspaceButton(panel, '修登录')), '项目甲')

    await rebindRow(panel, state, '修登录', 'w_2')
    await panel.tick()
    await panel.tick()

    // 行确实从筛选里走了（不然它就是"没动"），但要走得有交代。
    const notice = panel.draw().hosts.find((n) => n.props?.['data-block'] === 'workspace-moved')
    assert.ok(notice, '被移出当前筛选的行必须留下一条可读的提示，而不是凭空消失')
    const text = flattenText(notice)
    assert.match(text, /项目乙/, `提示里要说清去了哪：${text}`)
    assert.match(text, /项目甲/, `提示里要说清在哪个筛选下看不到它：${text}`)
    // 提示旁边的按钮把筛选切过去，让"我看不到它"有个出口。
    const jump = findFirst([notice], (n) => n.type === 'button')
    assert.ok(jump, '提示必须带一个能跳到新工作区的按钮')
    jump.props.onClick()
    const after = panel.refresh().hosts.find((n) => n.type === 'select'
      && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === 'w_1'))
    assert.equal(after.props.value, 'w_2', '跳过去之后筛选就落在新工作区上了')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a failed start names the start failure AND a subsequent read failure', async () => {
  // `run()` 早就有这条约定（error.writeThenRead）；开工走的是另一条路，必须对齐：
  // 只显示读失败，用户会以为点击没生效，而真正的原因是开工被拒。
  // 建会话这一步就失败，走不到 POST /started；剩下的分支同理（都是 `!outcome.ok`）。
  const panel = await mountPanel({ services: { sessions: { create: async () => { throw new Error('create-broken') } } } })
  const realFetch = globalThis.fetch
  let listCalls = 0
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      // Only `/list` decides whether the board rendered: `/proposals` is a
      // second GET at mount and must not be mistaken for the reload.
      const isList = target.endsWith('/list')
      if (isList) listCalls += 1
      if (isList && listCalls > 1) {
        return { ok: false, status: 503, json: async () => ({ ok: false, error: { code: 'store-locked', message: 'read-broken' } }) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [{ id: 't_1', title: '修登录', status: 'open', workspaceId: 'w_1', workspacePath: '/work/a', review: null, items: [] }],
        }),
      }
    }
    return { ok: false, status: 400, json: async () => ({ ok: false, error: { code: 'bad-request', message: 'record-broken' } }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    const button = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['aria-label'] === '开工')
    assert.ok(button, '开工按钮不见了')
    assert.equal(button.props.disabled, false)
    button.props.onClick()
    await panel.tick()
    await panel.tick()
    await panel.tick()
    const alerts = alertTexts(panel.draw())
    assert.equal(alerts.length, 1, `两次失败应当合成一条消息：${JSON.stringify(alerts)}`)
    assert.match(alerts[0], /create-broken/, `开工失败原因被吞掉了：${alerts[0]}`)
    assert.match(alerts[0], /read-broken/, `读失败原因也应当保留：${alerts[0]}`)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a mount whose first read fails still shows the banner and the retry button', async () => {
  // 首屏读失败那一次，`setTasks` 与 `setError` 是同一次挂载里先后落下的。如果
  // 错误横幅排在 loading 早退**之后**，用户看到的就是一个永远"正在读取…"的面板：
  // 没有原因，也没有重试按钮——唯一留下的是那条错误本身，却谁也看不见。
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: false,
    status: 503,
    json: async () => ({ ok: false, error: { code: 'store-locked', message: 'first-read-broken' } }),
  })
  try {
    panel.draw(true)
    // 等首屏那两趟读都落地（它们失败，落下来的是 error）。
    await panel.tick()
    await panel.tick()
    const view = panel.draw()
    const alerts = alertTexts(view)
    assert.equal(alerts.length, 1, `挂载读失败必须报出来：${JSON.stringify(alerts)}`)
    assert.match(alerts[0], /first-read-broken/, `错误的正文要是原因本身：${alerts[0]}`)
    // 横幅与重试按钮都必须真的渲染出来：横幅若排在 loading 早退之后，读还没
    // 落地的那几帧里用户就只看见"正在读取…"，没有原因也没有可点的东西。
    // 顺序也要钉住：横幅必须出现在"正在读取工作项…"那一行**前面**。
    const retry = view.hosts.find((n) => n.type === 'button' && n.children?.join?.('') === '重试')
    assert.ok(retry, '读失败时必须有重试按钮')
    assert.equal(typeof retry.props.onClick, 'function')
    const alert = view.hosts.find((n) => n.props?.role === 'alert')
    assert.ok(alert, '横幅必须真的渲染成一个元素')
    const loading = view.hosts.find((n) => n.type === 'p' && n.children?.join?.('') === '正在读取工作项…')
    if (loading !== undefined) {
      assert.ok(view.hosts.indexOf(alert) < view.hosts.indexOf(loading), '横幅要排在 loading 早退之前')
    }
  } finally {
    globalThis.fetch = realFetch
  }
})

test('with no workspaces the panel says where to add one, and a stale binding shows its id', async () => {
  // 宿主一个工作区都没有（没注册表，或全被删）时，顶栏只剩「全部工作区」，
  // 开工按钮灰着、原因只在 title 里——这是一条死路。新建表单下面要给一句
  // 解释；行上"绑过但注册表里找不到"的那一条要显示工作区 id 的前 8 位，
  // 与顶栏下拉的回退口径一致，而不是一句「（未知工作区）」。
  const task = {
    id: 't_1', title: '修登录', status: 'open', description: '',
    workspaceId: 'w_abcdef1234567890', workspacePath: '/gone', review: null, items: [], sessions: [], activity: [],
  }
  const { panel, restore } = await mountBoard([task], { registry: [] })
  try {
    // 一条新增的渲染用例：只读一次渲染出来的树。
    const view = panel.draw()
    const empty = view.hosts.find((n) => n.props?.['data-block'] === 'workspace-empty')
    assert.ok(empty, '没有工作区时要在新建表单下面给一句提示')
    assert.equal(flattenText(empty), '宿主还没有工作区，先在左侧添加一个项目目录')
    // 提示就在新建表单后面，不是躲在页面底部。
    const form = view.hosts.find((n) => n.type === 'form')
    assert.ok(form, '新建表单不见了')
    assert.ok(view.hosts.indexOf(empty) > view.hosts.indexOf(form), '提示要排在新建表单之后')

    // 前 8 位 = `w_abcdef`（没有省略号：它与顶栏下拉是同一个口径）。
    //
    // 行上的工作区按钮由 `RowWorkspace` 渲染，是个函数组件：行上留下的是它的
    // 元素而不是按钮。用宿主同样的 hook 上下文渲染一次它、读出按钮。
    const row = view.hosts.find((n) => n.props?.role === 'listitem')
    const picker = row.children.find((c) => typeof c?.type === 'function' && c.type.name === 'RowWorkspace')
    assert.ok(picker, '行上的工作区按钮不见了')
    // 它自己有一张 hook 表：借用面板那几张会让 `open` 读到别的槽位（行自己也用
    // useState），于是"未点开"的按钮变成下拉——那是脚手架串槽，不是被测行为。
    const outer = {
      slots: panel.hooks.slots, cursor: panel.hooks.cursor,
      scope: panel.hooks.scope, rendering: panel.hooks.rendering,
    }
    panel.hooks.slots = []
    panel.hooks.cursor = 0
    panel.hooks.rendering = true
    let button
    try {
      button = picker.type(picker.props)
    } finally {
      Object.assign(panel.hooks, outer)
    }
    assert.equal(button.type, 'button', '未点开时是按钮而不是下拉')
    assert.equal(flattenText(button), 'w_abcdef', '行上显示 workspaceId 前 8 位')
    // v6：钮上的悬停与顶栏下拉同一个口径（前 8 位）。查不到标题时，
    // 能拿去核对/搜的就是 id 的前 8 位——完整 uuid 对读的人没有用，
    // 而且钮上那一个字已经完全等于它，再写一遍只会更长。
    assert.equal(button.props.title, '工作区：w_abcdef', '悬停与钮上同一个回退写法')
    assert.doesNotMatch(view.text.join('|'), /未知工作区/, '不许再显示「（未知工作区）」')
  } finally {
    restore()
  }
})

test('the workspace-empty hint goes away once the host has a workspace', async () => {
  const { panel, restore } = await mountBoard([detailTask()], { registry: SAMPLE_WORKSPACES })
  try {
    const view = panel.draw()
    assert.equal(view.hosts.find((n) => n.props?.['data-block'] === 'workspace-empty'), undefined)
  } finally {
    restore()
  }
})

test('the timeline says whether a sub-item was ticked or unticked', async () => {
  // untick 记的 `by` 是操作者（不改语义），所以只读 summary 会看成"人勾的"。
  // 时间线把子项切换的那两条写成"勾选 / 取消"，不再吐裸的 `item i_x ticked`。
  const task = detailTask({
    activity: [
      { at: 1700000000000, by: 'human', kind: 'created' },
      { at: 1700000060000, by: 'human', kind: 'updated', summary: 'item i_1 ticked' },
      { at: 1700000120000, by: 'human', kind: 'updated', summary: 'item i_1 unticked' },
      { at: 1700000180000, by: 'agent', kind: 'updated', summary: 'items 0/2' },
    ],
  })
  const { panel, restore } = await mountBoard([task])
  try {
    expandRow(panel, 't_1')
    const block = findFirst(
      [{ type: 'div', props: {}, children: detailNodes(panel, 't_1') }],
      (n) => n.props?.['data-block'] === 'activity',
    )
    const lines = []
    ;(function walk(node) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (typeof node.props?.['data-kind'] === 'string') lines.push(flattenText(node))
      if (Array.isArray(node.children)) node.children.forEach(walk)
    })(block)
    // 倒序：最近的一条在最上面。
    assert.match(lines[1], /取消/, `取消勾选不能被写成"勾选"：${lines[1]}`)
    assert.match(lines[1], /i_1/, '子项 id 仍然看得见')
    assert.match(lines[2], /勾选/, `勾选要有自己的说法：${lines[2]}`)
    assert.doesNotMatch(lines[2], /取消/, `勾选不等于取消：${lines[2]}`)
    assert.match(lines[0], /0\/2/, '子项计数那条原样保留')
    assert.doesNotMatch(lines.join('|'), /unticked|ticked/, '不要裸的英文 summary')
  } finally {
    restore()
  }
})

// ------------------------- v1: 详情抽屉、子项键盘流、会话与时间线

/**
 * A fetch double that serves a fixed board. `writes` records every non-GET in
 * order, so a case can assert *how many* requests an interaction sent — which
 * is the whole point of "save on blur, not on every keystroke".
 */
function serveBoard(tasks, registry = []) {
  const writes = []
  let board = tasks
  const fetchStub = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: target.endsWith('/list') ? board : [] }) }
    }
    writes.push({ method, target, body: init?.body === undefined ? undefined : JSON.parse(init.body) })
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  return {
    fetchStub,
    writes,
    setBoard: (next) => { board = next },
    get nonGet() { return writes.length },
  }
}

/** Full task shape as `GET /list` returns it (documents, not summaries). */
const detailTask = (overrides = {}) => ({
  id: 't_1',
  title: '修登录',
  description: '登录态过期',
  status: 'doing',
  workspaceId: 'w_1',
  workspacePath: '/work/a',
  review: null,
  items: [
    { id: 'i_1', text: '复现', doneAt: null, doneBy: null, createdAt: 0, position: 0 },
    { id: 'i_2', text: '修好', doneAt: null, doneBy: null, createdAt: 0, position: 1 },
  ],
  sessions: [{ sessionId: 'sess-abcdef123456', at: 1700000000000, kind: 'launch' }],
  activity: [
    { at: 1700000000000, by: 'human', kind: 'created' },
    { at: 1700000060000, by: 'human', kind: 'started', summary: 'sess-abcdef123456' },
    { at: 1700000120000, by: 'agent', kind: 'claim-requested', summary: '我把登录修好了' },
  ],
  ...overrides,
})

/** Mount over one board and render it, so every case starts from a filled list. */
async function mountBoard(tasks, { registry = [], services = undefined } = {}) {
  const panel = await mountPanel({ services })
  const server = serveBoard(tasks, registry)
  const realFetch = globalThis.fetch
  globalThis.fetch = server.fetchStub
  panel.draw(true)
  await panel.tick()
  await panel.tick()
  return { panel, server, restore: () => { globalThis.fetch = realFetch } }
}

/**
 * The row whose title text is exactly `title`.
 *
 * The host node carrying `role="listitem"` / `onKeyDown` / `ref` is the wrapper
 * the panel renders around `Row`; `wrapper` keeps it reachable from the row
 * itself so a case can read the row's own props.
 */
function rowByTitle(panel, title) {
  const host = panel.draw().hosts.find((n) => n.props?.role === 'listitem'
    && findFirst([n], (c) => c.type === 'span' && c.children?.join?.('') === title) !== undefined)
  return host
}

/** A row as `{ host, title }`: `host` carries the row's own props (ref, onKeyDown). */
function rowHost(panel, title) {
  const host = rowByTitle(panel, title)
  assert.ok(host, `找不到标题为「${title}」的行`)
  return host
}

/**
 * Everything rendered for one task's detail block.
 *
 * The drawer is a sibling of the row (the row is one `listitem`), so the block
 * is found by its marker rather than by walking into the row.
 */
function detailNodes(panel, taskId) {
  return panel.draw().hosts.filter((n) => n.props?.['data-detail'] === taskId)
}

/** The drawer wrapped in a host node, so `findFirst` can walk into it. */
function detailBlock(panel, taskId) {
  return { type: 'div', props: {}, children: detailNodes(panel, taskId) }
}

/** Click the row's expand control, then re-render (the drawer is local state). */
function expandRow(panel, taskId) {
  const button = panel.draw().hosts.find((n) => n.type === 'button'
    && n.props?.['data-expand'] === taskId)
  assert.ok(button, `行 ${taskId} 上找不到展开按钮`)
  button.props.onClick()
  const detail = detailNodes(panel, taskId)
  assert.ok(detail.length > 0, '点开后必须渲染详情块')
  return detail
}

test('itemsPayload drops empty rows and renumbers positions', async () => {
  const { itemsPayload } = await helpers()
  assert.equal(typeof itemsPayload, 'function', 'bundle 必须导出 itemsPayload')
  const payload = itemsPayload([
    { id: 'i1', text: '第一件', doneAt: null },
    { id: 'i2', text: '   ', doneAt: null },
    { id: 'i3', text: '第二件', doneAt: 1700000000000, doneBy: 'agent' },
  ])
  assert.deepEqual(payload.map((i) => [i.text, i.position]), [['第一件', 0], ['第二件', 1]])
  assert.equal(payload[1].doneBy, 'agent')
})

test('itemsPayload keeps ids and tick state while trimming text', async () => {
  const { itemsPayload } = await helpers()
  const payload = itemsPayload([
    { id: 'i1', text: '  前后有空格  ', doneAt: null, createdAt: 7 },
    { id: 'i2', text: '\t\n', doneAt: 5 },
    { id: 'i3', text: 'x', doneAt: null, doneBy: 'agent' },
  ])
  assert.deepEqual(payload.map((i) => i.id), ['i1', 'i3'], '空行整行丢掉，id 一个都不能换')
  assert.deepEqual(payload.map((i) => i.position), [0, 1])
  assert.equal(payload[0].text, '前后有空格', '文本要裁掉首尾空白')
  assert.equal(payload[0].createdAt, 7, 'createdAt 要原样带上')
  assert.equal(payload[1].doneAt, null)
  // 没勾的子项不该被顺手记上一个 doneBy。
  assert.equal(payload[1].doneBy ?? null, null)
  // 坏输入不抛：面板在没有数据时也会渲染一次。
  assert.deepEqual(itemsPayload(undefined), [])
  assert.deepEqual(itemsPayload([null, 42, { text: '' }]), [])
})

test('nextItemsAfterEnter appends an empty row and says where the focus goes', async () => {
  const { nextItemsAfterEnter } = await helpers()
  assert.equal(typeof nextItemsAfterEnter, 'function', 'bundle 必须导出 nextItemsAfterEnter')
  const items = [
    { id: 'i_1', text: '复现', doneAt: null },
    { id: 'i_2', text: '   ', doneAt: null },
  ]
  const { items: next, focus } = nextItemsAfterEnter(items, 0)
  // 回车插在哪一行后面，新行就在哪儿：不是一律追加到末尾。
  assert.equal(next.length, 3)
  assert.equal(next[1].text, '')
  assert.equal(next[1].doneAt, null)
  assert.equal(typeof next[1].id, 'string')
  assert.notEqual(next[1].id, '', '新行必须有 id，不然受控 input 会串行')
  assert.deepEqual(new Set([next[0].id, next[2].id]), new Set(['i_1', 'i_2']), '既有行原样保留')
  assert.equal(focus, 1, '焦点要落在新行')
  // 行尾回车等价于追加。
  const appended = nextItemsAfterEnter(items.slice(0, 1), 5)
  assert.equal(appended.items.length, 2)
  assert.equal(appended.focus, 1)
  // 空清单里回车：建第一行。
  const first = nextItemsAfterEnter([], -1)
  assert.equal(first.items.length, 1)
  assert.equal(first.focus, 0)
  // 两次生成的两个新 id 不能相同。
  assert.notEqual(nextItemsAfterEnter([], 0).items[0].id, nextItemsAfterEnter([], 0).items[0].id)
})

test('nextItemsAfterBackspace removes an empty row and refuses a non-empty one', async () => {
  const { nextItemsAfterBackspace } = await helpers()
  assert.equal(typeof nextItemsAfterBackspace, 'function', 'bundle 必须导出 nextItemsAfterBackspace')
  // 只有空行能被删；有内容的行返回 null（调用方据此不拦默认行为）。
  assert.equal(nextItemsAfterBackspace([{ id: 'i1', text: '有字', doneAt: null }], 0), null)
  // 中间的空行（后面还有行）退格不删：抽走中间一行等于把后面的行搬上来，不像文本编辑。
  // （最后一行是空行的情形正是"回车新加的那一行"，见下一条断言。）
  assert.equal(nextItemsAfterBackspace([
    { id: 'i1', text: '  ', doneAt: null },
    { id: 'i2', text: '还有一行', doneAt: null },
  ], 0), null, '只有最后一行是空行时才能退格删')
  const items = [
    { id: 'i1', text: 'a', doneAt: null },
    { id: 'i2', text: '', doneAt: null },
  ]
  const result = nextItemsAfterBackspace(items, 1)
  assert.ok(result, '空行要能被退格删掉')
  assert.deepEqual(result.items.map((i) => i.id), ['i1'])
  assert.equal(result.focus, 0, '焦点回到上一行')
  // 第一行是空行：删掉后没有上一行可聚焦。
  const head = nextItemsAfterBackspace([{ id: 'i1', text: '  ', doneAt: null }], 0)
  assert.deepEqual(head.items, [])
  assert.equal(head.focus, -1)
})

test('itemsPayload keeps the main item open when every sub-item is ticked', async () => {
  const { itemsPayload } = await helpers()
  // v0 的规则：勾完子项不等于这件事做完。payload 里根本没有 status 字段。
  const payload = itemsPayload([{ id: 'i1', text: 'a', doneAt: 1 }])
  assert.equal(payload.length, 1)
  assert.equal('status' in payload[0], false, 'itemsPayload 不许带 status 回去')
  assert.equal(payload[0].doneAt, 1)

  const { panel, server, restore } = await mountBoard([detailTask()])
  try {
    // 子项只在详情里：先展开这一行。
    expandRow(panel, 't_1')
    const box = panel.draw().hosts.find(
      (n) => n.type === 'input' && n.props?.type === 'checkbox' && n.props['data-id'] === 'i_1',
    )
    assert.ok(box, '子项勾选框不见了')
    box.props.onChange()
    await panel.tick()
    await panel.tick()
    // 勾的是子项：只有 POST /items，没有 POST /status。
    assert.equal(server.writes.length, 1, `勾子项只该发一次 /items：${JSON.stringify(server.writes)}`)
    assert.match(server.writes[0].target, /\/items\?id=t_1$/)
    assert.equal(server.writes[0].body.items.filter((i) => i.doneAt !== null).length, 1)
    assert.equal(server.writes.some((w) => w.target.includes('/status')), false, '不许替人把主项置完成')
  } finally {
    restore()
  }
})

test('expanding a row renders the description, items, sessions and timeline', async () => {
  const { panel, restore } = await mountBoard([detailTask()])
  try {
    assert.deepEqual(detailNodes(panel, 't_1'), [], '默认不展开：列表先是一行')

    const row = rowHost(panel, '修登录')
    const toggle = findFirst([row], (n) => n.type === 'button' && n.props?.['aria-expanded'] === false)
    assert.ok(toggle, '行上必须有 aria-expanded=false 的展开按钮')
    // 行本体（不是里面的按钮）是可聚焦的容器：行内键盘流靠它接键。
    assert.equal(row.props.tabIndex, 0, '行必须能键盘聚焦（行内键盘流的前提）')
    assert.equal(typeof row.props.onKeyDown, 'function', '行上要挂键盘处理')
    toggle.props.onClick()
    const view = panel.draw()

    const detail = view.hosts.find((n) => n.props?.['data-detail'] === 't_1')
    assert.ok(detail, '展开后必须渲染 data-detail=t_1 的详情块')

    // 描述：受控 textarea，初值是任务描述。
    const textarea = findFirst([detailBlock(panel, 't_1')], (n) => n.type === 'textarea')
    assert.ok(textarea, '描述区必须是 textarea')
    assert.equal(textarea.props.value, '登录态过期')

    // 子项：每行一个勾选框 + 一个受控 input + 删除。
    const itemInputs = [];
    (function walk(node) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (node.type === 'input' && node.props?.type !== 'checkbox' && node.props?.['data-item'] !== undefined) itemInputs.push(node)
      if (Array.isArray(node.children)) node.children.forEach(walk)
    })(detail)
    assert.deepEqual(itemInputs.map((n) => n.props.value), ['复现', '修好'])
    assert.equal(itemInputs[0].props.contentEditable, undefined, '子项不许用 contentEditable')

    // 会话：sessionId 前 8 位。
    const sessions = findFirst([detailBlock(panel, 't_1')], (n) => n.props?.['data-block'] === 'sessions')
    assert.ok(sessions, '缺少会话区')
    assert.match(flattenText(sessions), /sess-abc/)

    // 时间线：activity 倒序，kind 走字典，未知 kind 原样显示。
    const timeline = findFirst([detailBlock(panel, 't_1')], (n) => n.props?.['data-block'] === 'activity')
    assert.ok(timeline, '缺少时间线')
    const rows = []
    ;(function walk(node) {
      if (!node || typeof node !== 'object') return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (typeof node.props?.['data-kind'] === 'string') rows.push(node.props['data-kind'])
      if (Array.isArray(node.children)) node.children.forEach(walk)
    })(timeline)
    assert.deepEqual(rows, ['claim-requested', 'started', 'created'], '时间线必须倒序')
  } finally {
    restore()
  }
})

test('the description is saved on blur and by ⌘/Ctrl+Enter, never on every keystroke', async () => {
  const { panel, server, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    // 事件处理器在这个渲染器里是被"渲染期间"调用的，所以状态更新落在下一次
    // 渲染上（React 也是队列到这次提交之后）。`refresh()` 就是那次渲染。
    const textarea = () => panel.refresh().hosts.find((n) => n.type === 'textarea')
    const field = textarea()
    assert.ok(field, '描述区不见了')

    // 逐字输入：只有状态变，一个请求都不发。
    field.props.onChange({ target: { value: '登录态过期（已复现）' } })
    field.props.onChange({ target: { value: '登录态过期（已复现，待修）' } })
    assert.equal(server.nonGet, 0, `输入过程中不该发请求：${JSON.stringify(server.writes)}`)

    // 失焦：一次 PATCH，带的就是 textarea 里现在的内容。
    const afterTyping = textarea()
    assert.equal(afterTyping.props.value, '登录态过期（已复现，待修）', 'textarea 必须是受控输入')
    await afterTyping.props.onBlur()
    await panel.tick()
    await panel.tick()
    assert.equal(server.nonGet, 1, `失焦保存一次：${JSON.stringify(server.writes)}`)
    assert.match(server.writes[0].target, /\/update\?id=t_1$/)
    assert.equal(server.writes[0].method, 'PATCH')
    assert.deepEqual(server.writes[0].body, { description: '登录态过期（已复现，待修）' })

    // 没改动就失焦：不发第二次。
    await textarea().props.onBlur()
    await panel.tick()
    assert.equal(server.nonGet, 1, '内容没变时失焦不该再写一次')

    // ⌘/Ctrl+Enter：立即保存。
    textarea().props.onChange({ target: { value: '再改一次' } })
    await textarea().props.onKeyDown({ key: 'Enter', metaKey: true, preventDefault() {} })
    await panel.tick()
    await panel.tick()
    assert.equal(server.nonGet, 2, `⌘Enter 保存一次：${JSON.stringify(server.writes)}`)
    assert.deepEqual(server.writes[1].body, { description: '再改一次' })

    // 光按 Enter（不带 ⌘）：描述是多行的，不保存也不阻断换行。
    let prevented = false
    textarea().props.onChange({ target: { value: '再改两次' } })
    await textarea().props.onKeyDown({ key: 'Enter', preventDefault() { prevented = true } })
    await panel.tick()
    assert.equal(server.nonGet, 2, '裸 Enter 不该保存描述')
    assert.equal(prevented, false, '裸 Enter 必须留给 textarea 换行')
  } finally {
    restore()
  }
})

test('ticking a sub-item POSTs /items at once, and the last tick does not close the task', async () => {
  const { panel, server, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    // 事件 → 状态 → 下一次渲染（见描述用例里的说明）。
    const boxes = () => panel.refresh().hosts.filter((n) => n.type === 'input' && n.props?.type === 'checkbox')
    assert.equal(boxes().length, 2, '两条子项两个勾选框')

    boxes()[0].props.onChange()
    await panel.tick()
    await panel.tick()
    assert.equal(server.nonGet, 1)
    assert.match(server.writes[0].target, /\/items\?id=t_1$/)
    const first = server.writes[0].body.items
    assert.equal(first.length, 2)
    assert.equal(typeof first[0].doneAt, 'number', '勾上的子项要带 doneAt')
    assert.equal(first[1].doneAt, null)
    assert.deepEqual(first.map((i) => i.position), [0, 1], 'position 由客户端重排')
    assert.equal(server.writes[0].body.status, undefined)

    // 再勾一条（同一份数据又回到了面板上）：主项仍然是 doing。
    boxes()[1].props.onChange()
    await panel.tick()
    await panel.tick()
    assert.equal(server.nonGet, 2)
    const all = server.writes[1].body.items
    assert.equal(all.length, 2)
    assert.equal(all.filter((i) => i.doneAt !== null).length, 2)
    assert.equal(server.writes.some((w) => w.target.includes('/status')), false, '勾完子项不等于做完这件事')
    const checkbox = findFirst([rowHost(panel, '修登录')], (n) => n.type === 'button' && typeof n.props?.['aria-pressed'] === 'boolean')
    assert.equal(checkbox.props['aria-pressed'], false, '主项不能被自动置为完成')
  } finally {
    restore()
  }
})

test('an unsaved description is saved before a sub-item is ticked, never dropped', async () => {
  // 勾选子项会立刻 POST /items → run() → reload()。如果这次 reload 之前没把
  // 描述写下去，用户刚敲的那一版就会被当"已保存"，静默退回服务端那一版。
  const seenWrites = []
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  // 一个记得自己内容的服务端：GET /list 回的就是最后一次写进去的东西。
  let board = [detailTask()]
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: target.endsWith('/list') ? board : [] }) }
    }
    const body = init?.body === undefined ? {} : JSON.parse(init.body)
    seenWrites.push({ method, target, body })
    if (target.includes('/update')) {
      board = board.map((task) => ({ ...task, ...body }))
    } else if (target.includes('/items')) {
      board = board.map((task) => ({ ...task, items: body.items }))
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    expandRow(panel, 't_1')
    // 改了描述，但**没有失焦**（焦点还在 textarea 里）就去点子项。
    panel.refresh().hosts.find((n) => n.type === 'textarea')
      .props.onChange({ target: { value: '登录态过期（复现步骤已补）' } })
    assert.equal(seenWrites.length, 0, '输入过程中不该发请求')

    const box = panel.refresh().hosts.filter((n) => n.type === 'input' && n.props?.type === 'checkbox')[0]
    box.props.onChange()
    await panel.tick()
    await panel.tick()
    await panel.tick()

    const paths = seenWrites.map((w) => w.target.replace(/^(.*\/)?api\/dsh-tasks\//, ''))
    assert.deepEqual(paths, ['update?id=t_1', 'items?id=t_1'],
      `描述必须先落库、再动子项：${JSON.stringify(paths)}`)
    assert.deepEqual(seenWrites[0].body, { description: '登录态过期（复现步骤已补）' })
    assert.equal(seenWrites[1].body.items[0].doneAt === null, false, '子项这一次也确实勾上了')
    // 最终磁盘上（服务端那一版）的描述就是用户敲的新值。
    const stored = board.find((task) => task.id === 't_1')
    assert.equal(stored.description, '登录态过期（复现步骤已补）', '未保存的描述被丢弃了')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('closing the drawer saves an unsaved description instead of dropping it', async () => {
  // 收起详情会清掉草稿。如果它不像 `pushItems` 那样先 flush 描述，用户在
  // textarea 里敲的那一版就只活在草稿里，收起之后再也回不来——而且没有提示。
  const seenWrites = []
  const { panel, restore } = await mountBoard([detailTask()])
  const realFetch = globalThis.fetch
  let board = [detailTask()]
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: target.endsWith('/list') ? board : [] }) }
    }
    const body = init?.body === undefined ? {} : JSON.parse(init.body)
    seenWrites.push({ method, target, body })
    if (target.includes('/update')) board = board.map((task) => ({ ...task, ...body }))
    return { ok: true, status: 200, json: async () => ({ ok: true, data: board.find((t) => t.id === 't_1') ?? {} }) }
  }
  try {
    expandRow(panel, 't_1')
    // 改了描述，**没有失焦**（焦点还在 textarea 里）。
    panel.refresh().hosts.find((n) => n.type === 'textarea')
      .props.onChange({ target: { value: '登录态过期（收起前改的）' } })
    assert.deepEqual(seenWrites, [], '输入过程中不该发请求')

    // 收起：点行上那个 aria-expanded=true 的展开按钮（要重新渲染过，才闭包到新值）。
    const toggle = panel.refresh().hosts.find((n) => n.type === 'button'
      && n.props?.['data-expand'] === 't_1')
    assert.equal(toggle.props['aria-expanded'], true)
    toggle.props.onClick()
    await panel.tick()
    await panel.tick()
    await panel.tick()

    assert.deepEqual(detailNodes(panel, 't_1'), [], '收起之后详情应当消失（没失败就不该赖着）')
    const paths = seenWrites.map((w) => w.target.replace(/^(.*\/)?api\/dsh-tasks\//, ''))
    assert.deepEqual(paths, ['update?id=t_1'], `收起详情必须先落库描述：${JSON.stringify(paths)}`)
    assert.deepEqual(seenWrites[0].body, { description: '登录态过期（收起前改的）' })
    assert.equal(board.find((task) => task.id === 't_1').description, '登录态过期（收起前改的）',
      '磁盘上（服务端那一版）必须已是新描述')

    // 重新展开：拿到的是服务端那一版，不是被丢掉的草稿。
    expandRow(panel, 't_1')
    assert.equal(panel.refresh().hosts.find((n) => n.type === 'textarea').props.value,
      '登录态过期（收起前改的）')
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})

// ------------------------------ v1: 写失败的守卫（flush 失败 → 别丢草稿）

/**
 * 一个"写会失败、读还正常"的板子：GET 照常回传当前 `board`，非 GET 一律 500。
 *
 * `server.board` 由 case 自己维护，所以"磁盘上到底有没有写进去"可以逐条断言。
 */
function serveReadOnlyBoards(tasks) {
  const state = { board: tasks, writes: [] }
  const stub = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: target.endsWith('/list') ? state.board : [] }) }
    }
    state.writes.push({ method, target, body: init?.body === undefined ? undefined : JSON.parse(init.body) })
    return { ok: false, status: 500, json: async () => ({ ok: false, error: { code: 'write-failed', message: 'patch-broken' } }) }
  }
  return { stub, state }
}

test('a failed PATCH keeps the drawer open and the draft intact', async () => {
  // `run()` 把写失败吞进错误条、**不 rethrow**，所以 `saveDescription` 只能靠别的
  // 东西知道"没写进去"。这条用例把那个出口钉住：PATCH 回 500 时，收起详情必须
  // **不收起**——否则用户看到"操作失败"，而刚敲的那一版已经被 `delete` 掉了，
  // 错误在暗示"可以重试"，草稿却没了。
  const { panel, restore } = await mountBoard([detailTask()])
  const realFetch = globalThis.fetch
  const server = serveReadOnlyBoards([detailTask()])
  globalThis.fetch = server.stub
  try {
    expandRow(panel, 't_1')
    // 改描述但不失焦，再渲染一次让"收起"走到带着新值的那一版。
    panel.refresh().hosts.find((n) => n.type === 'textarea')
      .props.onChange({ target: { value: '这一版写不进去' } })
    panel.refresh()

    const toggle = panel.draw().hosts.find((n) => n.type === 'button'
      && n.props?.['data-expand'] === 't_1')
    assert.equal(toggle.props['aria-expanded'], true, '起点是展开的')
    toggle.props.onClick()
    await panel.tick()
    await panel.tick()

    // ★ 守卫必须真的拦下这次收起。
    assert.notDeepEqual(detailNodes(panel, 't_1'), [], '写失败时抽屉不许收起')
    const stillOpen = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-expand'] === 't_1')
    assert.equal(stillOpen.props['aria-expanded'], true, '行上的展开按钮仍然说"展开着"')
    // 原因要留在错误条上。
    const alerts = alertTexts(panel.draw())
    assert.equal(alerts.length, 1, `写失败要有提示：${JSON.stringify(alerts)}`)
    assert.match(alerts[0], /patch-broken/)
    // 草稿没有被丢掉：编辑器里还是用户敲的那一版，磁盘上也还是旧的。
    assert.equal(panel.refresh().hosts.find((n) => n.type === 'textarea').props.value, '这一版写不进去',
      '写失败之后草稿必须还在')
    assert.equal(server.state.board.find((task) => task.id === 't_1').description, '登录态过期',
      '服务端那一版没变（PATCH 真的失败了）')
    assert.equal(server.state.writes.filter((w) => w.target.includes('/update')).length, 1, '只尝试写一次')
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})

test('switching rows with a failed save stays on the row that has the draft', async () => {
  // "换一条展开"也是收起：行 A 的描述写不进去时，不许切到行 B——切过去就等于把
  // A 的草稿丢掉，而且用户不会知道它还在不在。
  const first = detailTask({ id: 't_1', title: '甲的事' })
  const second = detailTask({ id: 't_2', title: '乙的事', workspaceId: 'w_2', workspacePath: '/work/b' })
  const { panel, restore } = await mountBoard([first, second])
  const realFetch = globalThis.fetch
  const server = serveReadOnlyBoards([first, second])
  globalThis.fetch = server.stub
  try {
    expandRow(panel, 't_1')
    panel.refresh().hosts.find((n) => n.type === 'textarea')
      .props.onChange({ target: { value: '甲这一版写不进去' } })
    panel.refresh()

    // 点开行 B（它现在是收起状态）。
    const toggleB = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-expand'] === 't_2')
    assert.ok(toggleB, '行 B 上找不到展开按钮')
    toggleB.props.onClick()
    await panel.tick()
    await panel.tick()

    // ★ 仍然停在行 A：B 没有展开，A 没有收起。
    assert.deepEqual(detailNodes(panel, 't_2'), [], '写失败时不许换到另一行')
    assert.notDeepEqual(detailNodes(panel, 't_1'), [], '行 A 的详情必须还开着（草稿还在里面）')
    const toggleA = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-expand'] === 't_1')
    assert.equal(toggleA.props['aria-expanded'], true)
    const toggleBAgain = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-expand'] === 't_2')
    assert.equal(toggleBAgain.props['aria-expanded'], false)
    assert.match(alertTexts(panel.draw())[0] ?? '', /patch-broken/)
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})

test('a failed description save is not retried on every render', async () => {
  // 守卫要能回头重试，但**不是**每次重渲染都发一次写：一次用户动作 = 一次写。
  const { panel, restore } = await mountBoard([detailTask()])
  const realFetch = globalThis.fetch
  const server = serveReadOnlyBoards([detailTask()])
  globalThis.fetch = server.stub
  try {
    expandRow(panel, 't_1')
    const textarea = () => panel.refresh().hosts.find((n) => n.type === 'textarea')
    textarea().props.onChange({ target: { value: '这一版写不进去' } })
    textarea().props.onBlur()
    await panel.tick()
    await panel.tick()

    const updates = () => server.state.writes.filter((w) => w.target.includes('/update')).length
    assert.equal(updates(), 1, '失焦写一次')
    const alerts = alertTexts(panel.draw())
    assert.equal(alerts.length, 1, `写失败要有提示：${JSON.stringify(alerts)}`)
    assert.match(alerts[0], /patch-broken/)
    // 失败之后不会自己再刷写。
    await panel.tick()
    await panel.tick()
    assert.equal(updates(), 1, '失败后不该被重渲染带着反复写')
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})

test('the sub-item input blur flushes the description too', async () => {
  // 同一份数据只有一条保存语义：失焦子项输入框之前，描述也要先落库——否则随后
  // 的 `POST /items` → reload 会把草稿里的那版冲掉（和勾选子项是同一条路）。
  const { panel, server, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    panel.refresh().hosts.find((n) => n.type === 'textarea')
      .props.onChange({ target: { value: '描述与子项一起改' } })
    // 展开之后必须先有**一次**渲染，详情才建好那份挂在任务上的草稿（`detailDrafts`）：
    // 下面的 `onBlur` 直接拿它判"有没有改过"。
    panel.refresh()

    const itemInput = () => panel.refresh().hosts
      .filter((n) => n.type === 'input' && n.props?.['data-item'] !== undefined)[1]
    // `onChange` 只改受控输入的值，处理器要**重新渲染之后**才闭包到新值。
    itemInput().props.onChange({ target: { value: '修好看一点' } })
    itemInput().props.onBlur()
    await panel.tick()
    await panel.tick()
    await panel.tick()

    const paths = server.writes.map((w) => w.target.replace(/^(.*\/)?api\/dsh-tasks\//, ''))
    assert.deepEqual(paths, ['update?id=t_1', 'items?id=t_1'],
      `子项失焦也要先落库描述：${JSON.stringify(paths)}`)
    assert.deepEqual(server.writes[0].body, { description: '描述与子项一起改' })
  } finally {
    restore()
  }
})

test('输入法确认候选词的回车不会新增子项', async () => {
  const { panel, server, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    const itemInputs = () => panel.refresh().hosts.filter((n) => n.type === 'input' && n.props?.['data-item'] !== undefined)
    assert.equal(itemInputs().length, 2)

    // 四种标记都代表"这次回车属于输入法"：Chrome/Safari 给 isComposing，
    // 有的阶段只给 229；React 合成事件通过 nativeEvent 暴露。
    const composing = [
      { isComposing: true },
      { nativeEvent: { isComposing: true } },
      { keyCode: 229 },
      { nativeEvent: { keyCode: 229 } },
    ]
    for (const extra of composing) {
      let prevented = false
      itemInputs()[0].props.onKeyDown({ key: 'Enter', preventDefault() { prevented = true }, ...extra })
      assert.equal(prevented, false, `合成期不该吃掉回车：${JSON.stringify(extra)}`)
      assert.equal(itemInputs().length, 2, `合成期不该新增子项：${JSON.stringify(extra)}`)
    }
    assert.equal(server.nonGet, 0, '合成期的回车不该发请求')

    // 合成结束后的普通回车照旧：仍然加一行。
    let prevented = false
    itemInputs()[0].props.onKeyDown({ key: 'Enter', isComposing: false, preventDefault() { prevented = true } })
    assert.equal(prevented, true)
    assert.equal(itemInputs().length, 3)
  } finally {
    restore()
  }
})

test('Enter adds a sub-item row, Backspace removes an empty one, and focus follows', async () => {
  const { panel, server, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    const itemInputs = () => panel.refresh().hosts.filter((n) => n.type === 'input' && n.props?.['data-item'] !== undefined)
    assert.equal(itemInputs().length, 2)

    let prevented = false
    itemInputs()[0].props.onKeyDown({ key: 'Enter', preventDefault() { prevented = true } })
    assert.equal(prevented, true, '子项里的 Enter 要自己处理（否则会被行内回车开工吃掉）')
    // 回车只是加一行，不发请求（空白行在提交时才被裁掉）。
    assert.equal(server.nonGet, 0, '加空行不该发请求')
    const afterEnter = itemInputs()
    assert.equal(afterEnter.length, 3, '回车新增一行子项')
    assert.equal(afterEnter[1].props.value, '')
    assert.notEqual(afterEnter[1].props['data-item'], afterEnter[0].props['data-item'], '新行要有新 id')
    assert.equal(afterEnter[1].props.autoFocus, true, '焦点落在新行')

    // 第一行有字：Backspace 不删，也不拦默认行为。
    let backspacePrevented = false
    itemInputs()[0].props.onKeyDown({ key: 'Backspace', preventDefault() { backspacePrevented = true } })
    assert.equal(backspacePrevented, false, '有内容的行不该被退格删掉')
    assert.equal(itemInputs().length, 3)

    // 空行按退格：**只有最后一行是空行时**才整行删（见 nextItemsAfterBackspace）。
    // 中间的空行不删——否则后面那一行会被搬到上面来，不像文本编辑——但焦点
    // 要挪到上一行末尾，不能什么都不发生。
    let middlePrevented = false
    itemInputs()[1].props.onKeyDown({ key: 'Backspace', preventDefault() { middlePrevented = true } })
    assert.equal(middlePrevented, true, '中间空行的退格要自己处理（焦点交上一行）')
    assert.equal(itemInputs().length, 3, '中间的空行不能被删掉')
    assert.equal(itemInputs()[0].props.autoFocus, true, '焦点要落到上一行')
    assert.equal(itemInputs()[1].props.autoFocus, false, '焦点不该留在空行上')

    // 再回车一次（在最后一行后面加空行），然后在那一行按退格：删掉，焦点回到上一行。
    itemInputs()[2].props.onKeyDown({ key: 'Enter', preventDefault() {} })
    const withTail = itemInputs()
    assert.equal(withTail.length, 4, '末尾再回车应当多一行')
    let emptyPrevented = false
    const tail = withTail[withTail.length - 1]
    tail.props.onKeyDown({ key: 'Backspace', preventDefault() { emptyPrevented = true } })
    assert.equal(emptyPrevented, true, '空行退格要拦住默认行为（否则退到别的元素上）')
    const afterBackspace = itemInputs()
    assert.equal(afterBackspace.length, 3, '最后一行空行被删掉')
    assert.equal(afterBackspace[afterBackspace.length - 1].props.autoFocus, true, '焦点回到上一行')

    // 方向键在子项间移动焦点，而不是被行内键盘流劫持。
    let downPrevented = false
    itemInputs()[0].props.onKeyDown({ key: 'ArrowDown', preventDefault() { downPrevented = true } })
    assert.equal(downPrevented, true, '子项内的 ↓ 要给下一行，不能上抛到行列表')
  } finally {
    restore()
  }
})

test('editing a sub-item text trims blanks out of the payload and saves once', async () => {
  const { panel, server, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    const itemInputs = () => panel.refresh().hosts.filter((n) => n.type === 'input' && n.props?.['data-item'] !== undefined)
    itemInputs()[1].props.onChange({ target: { value: '   ' } })
    assert.equal(server.nonGet, 0, '敲字时不发请求')
    await itemInputs()[1].props.onBlur()
    await panel.tick()
    await panel.tick()
    assert.equal(server.nonGet, 1)
    const items = server.writes[0].body.items
    assert.deepEqual(items.map((i) => [i.id, i.text, i.position]), [['i_1', '复现', 0]],
      '空行在提交前就被裁掉，并且重排 position')
  } finally {
    restore()
  }
})

test('a session row opens the session, and degrades to plain text without ctx.uiWorkspace', async () => {
  const opened = []
  const { panel, restore } = await mountBoard([detailTask()], {
    services: { uiWorkspace: { openSession: (id) => opened.push(id) } },
  })
  try {
    expandRow(panel, 't_1')
    const block = findFirst([{ type: 'div', props: {}, children: detailNodes(panel, 't_1') }], (n) => n.props?.['data-block'] === 'sessions')
    // 会话那一行现在有两个按钮：左边「点开会话」，右边「取消挂」。点开的是前者。
    const button = findFirst([block], (n) => n.type === 'button' && n.props?.['data-unlink'] === undefined)
    assert.ok(button, '会话要能点开')
    assert.equal(button.props.type, 'button')
    button.props.onClick()
    assert.deepEqual(opened, ['sess-abcdef123456'], '点击必须把完整 sessionId 交给 uiWorkspace')
  } finally {
    restore()
  }

  // 没有 uiWorkspace：同一条会话显示成文本，不抛。
  const second = await mountBoard([detailTask()])
  try {
    expandRow(second.panel, 't_1')
    const block = findFirst(
      [{ type: 'div', props: {}, children: detailNodes(second.panel, 't_1') }],
      (n) => n.props?.['data-block'] === 'sessions',
    )
    assert.ok(block, '没有 uiWorkspace 时会话区也要在')
    // 「点开」降级成纯文本；「取消挂」与它无关（它调的是我们自己的接口），所以
    // 这里只钉住前者。
    assert.equal(findFirst([block], (n) => n.type === 'button' && n.props?.['data-unlink'] === undefined), undefined,
      '拿不到服务就不要再给一个点了没反应的按钮')
    assert.match(flattenText(block), /sess-abc/)
  } finally {
    second.restore()
  }
})

test('the timeline is newest first and falls back to the raw kind for unknown ones', async () => {
  const task = detailTask({
    activity: [
      { at: 1700000000000, by: 'human', kind: 'created' },
      { at: 1700000100000, by: 'agent', kind: 'brand-new-kind' },
    ],
  })
  const { panel, restore } = await mountBoard([task])
  try {
    expandRow(panel, 't_1')
    const block = findFirst([{ type: 'div', props: {}, children: detailNodes(panel, 't_1') }], (n) => n.props?.['data-block'] === 'activity')
    const kinds = () => {
      const out = []
      ;(function walk(node) {
        if (!node || typeof node !== 'object') return
        if (Array.isArray(node)) { node.forEach(walk); return }
        if (typeof node.props?.['data-kind'] === 'string') out.push(node.props['data-kind'])
        if (Array.isArray(node.children)) node.children.forEach(walk)
      })(block)
      return out
    }
    assert.deepEqual(kinds(), ['brand-new-kind', 'created'])
    const text = flattenText(block)
    assert.match(text, /brand-new-kind/, '未知 kind 原样显示，不能变成空白')
    assert.match(text, /创建|created/, '已知 kind 走字典')
  } finally {
    restore()
  }
})

test('row keyboard: arrows move focus, Enter starts, ⌘⇧X toggles — and inputs keep their keys', async () => {
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const started = []
  const calls = []
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    calls.push(`${method} ${target}`)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [
            { id: 't_1', title: '甲', status: 'open', workspaceId: 'w_1', workspacePath: '/a', review: null, items: [] },
            { id: 't_2', title: '乙', status: 'open', workspaceId: null, workspacePath: '', review: null, items: [] },
          ],
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()

    const rows = () => panel.draw().hosts.filter((n) => n.props?.role === 'listitem')
    assert.equal(rows().length, 2)
    // 每一行都要能聚焦：tabIndex=0，键盘用户 Tab 得到它。
    for (const row of rows()) assert.equal(row.props.tabIndex, 0)

    // 这个假渲染器不建 DOM，行身上没有 ref；但面板确实给每行挂了 ref
    // （源码里的断言见下），`↑`/`↓` 靠它把焦点挪过去。这里直接调处理器，
    // 断言它认出了 ↑/↓（并把键吃掉），而不是把键漏给外面。
    const arrow = { key: 'ArrowDown', preventDefault() { arrow.prevented = true } }
    rows()[0].props.onKeyDown(arrow)
    assert.equal(arrow.prevented, true, '↓ 要被行自己处理掉（否则页面会滚动）')
    const upArrow = { key: 'ArrowUp', preventDefault() { arrow.up = true } }
    rows()[1].props.onKeyDown(upArrow)
    assert.equal(arrow.up, true, '↑ 同样由行处理')

    // 行间移动的实现必须真的关心"焦点落在下一个元素上"，而不是只改个下标：
    // 面板为每行挂了 ref，并把焦点搬到目标元素上。
    const source = readFileSync(path.join(root, 'client.js'), 'utf8')
    assert.match(source, /rowRefs\.set\(task\.id, element\)/, '每行都要把 DOM 交给 ref 表')
    assert.match(source, /element\.focus\(\)/, '移动焦点必须真的调用 focus()')

    // 输入框里按方向键 / 回车：不许被行列表劫持。事件从输入框冒泡到行上时，
    // 行必须认出来源是输入框、整段让出去。这里用真的 `<input>` 元素当 target。
    const field = { tagName: 'INPUT', isContentEditable: false }
    let prevented = false
    const bubbled = (key, extra = {}) => rows()[0].props.onKeyDown({
      key, target: field, preventDefault() { prevented = true }, ...extra,
    })
    bubbled('ArrowDown')
    assert.equal(prevented, false, '输入框里的 ↓ 要给输入框自己')
    bubbled('ArrowUp')
    assert.equal(prevented, false, '输入框里的 ↑ 同理')
    bubbled('Enter')
    assert.equal(prevented, false, '输入框里的 Enter 要留给表单提交')
    // 多行描述的 textarea、子项输入框也一样：textarea 里方向键是移动光标。
    rows()[0].props.onKeyDown({ key: 'ArrowDown', target: { tagName: 'TEXTAREA' }, preventDefault() { prevented = true } })
    assert.equal(prevented, false, 'textarea 里的 ↓ 不能跳走焦点')
    // 富文本（宿主自己的输入控件）同样让出去。
    rows()[0].props.onKeyDown({
      key: 'ArrowDown', target: { tagName: 'DIV', isContentEditable: true }, preventDefault() { prevented = true },
    })
    assert.equal(prevented, false, 'contentEditable 里的 ↓ 也不能被劫持')

    // 行上按 Enter：开工。没有工作区的行也不能被拒成哑巴——`launchTask` 会立刻
    // 给出「先给这条工作项选一个工作区」，错误条上要看得见。
    let enterPrevented = false
    await rows()[1].props.onKeyDown({ key: 'Enter', preventDefault() { enterPrevented = true } })
    await panel.tick()
    await panel.tick()
    assert.equal(enterPrevented, true, '行上 Enter 要自己处理（否则会触发别的默认行为）')
    const alerts = alertTexts(panel.draw())
    assert.equal(alerts.length, 1, `没有工作区时应当有提示：${JSON.stringify(alerts)}`)
    assert.match(alerts[0], /工作区/, '没有工作区时的原因要说出来')

    // ⌘⇧X：切换完成（POST /status）。
    await rows()[1].props.onKeyDown({ key: 'X', metaKey: true, shiftKey: true, preventDefault() {} })
    await panel.tick()
    await panel.tick()
    const status = calls.filter((c) => c.includes('/status'))
    assert.equal(status.length, 1, `⌘⇧X 应当发一次 /status：${JSON.stringify(calls)}`)
    assert.match(status[0], /id=t_2/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('Escape closes an expanded row', async () => {
  const { panel, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    assert.equal(detailNodes(panel, 't_1').length > 0, true)
    await rowHost(panel, '修登录').props.onKeyDown({ key: 'Escape', preventDefault() {} })
    // 收起前先把未保存的描述 flush 下去（见「closing the drawer saves …」），
    // 那道 await 让"收起"落在下一个微任务上，而不是同一个同步帧里。
    await panel.tick()
    assert.deepEqual(detailNodes(panel, 't_1'), [], 'Escape 要收起详情')
  } finally {
    restore()
  }
})

test('detail strings live in both dictionaries, including the activity kinds', async () => {
  const spec = await loadBundle()
  const registered = []
  const ctx = makeCtx()
  ctx.locale = {
    register: (_ns, dicts) => { registered.push(dicts); return () => {} },
    getLocale: () => ({ active: 'zh' }),
    subscribe: () => () => {},
  }
  makePlugin(spec).plugin.apply(ctx)
  const { zh, en } = registered[0]
  // brief 要求的九种 kind 都要有文案（claim* 是 model.js 真在用的两个）。
  for (const kind of ['created', 'updated', 'status', 'started', 'done', 'linked', 'unlinked', 'noted',
    'claimed', 'archived', 'claim-requested', 'claim-dismissed']) {
    assert.equal(typeof zh[`activity.${kind}`], 'string', `zh 缺少 activity.${kind}`)
    assert.equal(typeof en[`activity.${kind}`], 'string', `en 缺少 activity.${kind}`)
  }
  // 「取消挂」的文案也走字典：两种语言都要有，且两边键集一致（下面那条）。
  assert.equal(zh['link.unlink'], '取消挂')
  assert.equal(en['link.unlink'], 'Unlink')
  for (const key of ['detail.description', 'detail.items', 'detail.sessions',
    'detail.activityEmpty', 'detail.sessionsEmpty', 'detail.expand', 'detail.collapse',
    'detail.itemPlaceholder', 'detail.addItem', 'detail.removeItem', 'detail.noDescription',
    'link.unlink', 'link.unlinking', 'link.unlinkFailed', 'activity.unlinked']) {
    assert.equal(typeof zh[key], 'string', `zh 缺少 ${key}`)
    assert.equal(typeof en[key], 'string', `en 缺少 ${key}`)
  }
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
})

test('two rows keep their own hooks: only the expanded one says so', async () => {
  // 两个组件读同一张 hook 表时最先露出的症状：它们的 state 串在一起。这里用
  // 两行 + 只展开第二行 + 一次中途 refresh（渲染被重入）把这条钉住。
  const first = detailTask({ id: 't_1', title: '甲的事', items: [] })
  const second = detailTask({ id: 't_2', title: '乙的事' })
  const { panel, restore } = await mountBoard([first, second])
  try {
    const expandedFlags = () => panel.draw().hosts
      .filter((n) => n.props?.['data-expand'] !== undefined)
      .map((n) => [n.props['data-expand'], n.props['aria-expanded']])
    assert.deepEqual(expandedFlags(), [['t_1', false], ['t_2', false]], '一开始两条都是收起的')

    expandRow(panel, 't_2')
    assert.deepEqual(expandedFlags(), [['t_1', false], ['t_2', true]])
    assert.equal(detailNodes(panel, 't_1').length, 0, '第一条不许跟着展开')

    // 渲染中途 refresh：这才是把 hook 表读错的入口。
    const textarea = () => panel.refresh().hosts.find((n) => n.type === 'textarea')
    textarea().props.onChange({ target: { value: '改一下' } })
    assert.deepEqual(expandedFlags(), [['t_1', false], ['t_2', true]], 'refresh 之后仍然只有第二条展开')
    assert.equal(panel.draw().hosts.filter((n) => n.props?.role === 'listitem').length, 2)
    // 面板自己的几张表没被别的组件顶掉。
    assert.equal(panel.hooks.slots[0].length, 2, 'tasks 槽位还是那两条')
    assert.equal(panel.hooks.scope, '', '面板的 hook 上下文应当回到面板自己')
  } finally {
    restore()
  }
})

test('the "focus the new sub-item row" selector is the attribute the row actually renders', async () => {
  // 这条专门抓"渲染写 A、查询用 B"的错配：之前的用例只断言 autoFocus，所以
  // 查询用 `data-item`（里面是 id）去找 index 时永远查不到，测试却全绿。
  const { DETAIL_FOCUS_ATTR, detailItemFocusSelector } = await helpers()
  assert.equal(typeof DETAIL_FOCUS_ATTR, 'string')
  assert.notEqual(DETAIL_FOCUS_ATTR, '', '焦点属性名不能是空串')
  const selector = detailItemFocusSelector(2)
  assert.equal(selector, `[${DETAIL_FOCUS_ATTR}="2"]`)

  // 渲染出来的子项输入框必须真的带着这个属性，且值是它在清单里的下标——
  // 不能是 item.id（那样选择器永远落空）。
  const { panel, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    const inputs = panel.draw().hosts.filter((n) => n.type === 'input' && n.props?.['data-item'] !== undefined)
    assert.deepEqual(inputs.map((n) => n.props[DETAIL_FOCUS_ATTR]), [0, 1], '属性值必须是下标')
    // 属性名与 id 是两回事：拿 id 拼选择器一定匹配不到任何一行。
    for (const input of inputs) {
      assert.notEqual(input.props['data-item'], input.props[DETAIL_FOCUS_ATTR])
      assert.equal(`[${DETAIL_FOCUS_ATTR}="${input.props['data-item']}"]` === detailItemFocusSelector(input.props[DETAIL_FOCUS_ATTR]), false,
        '下标与 id 混用会被这条抓到')
    }
  } finally {
    restore()
  }

  // 三行时的下标是 0,1,2：用同一个选择器函数生成选择器，再拿它去匹配一个真实
  // 的 DOM（这里的最小替身），落到的就是那一行。这一步能红：属性写成 id、
  // 从 1 开始数、或者选择器函数多引一次引号，都会匹配不到。
  const third = detailTask({
    items: ['一', '二', '三'].map((text, position) => ({ id: `i_${position + 1}`, text, doneAt: null, doneBy: null, createdAt: 0, position })),
  })
  const rows = await mountBoard([third])
  try {
    expandRow(rows.panel, 't_1')
    const fields = rows.panel.draw().hosts.filter((n) => n.type === 'input' && n.props?.['data-item'] !== undefined)
    assert.deepEqual(fields.map((n) => n.props[DETAIL_FOCUS_ATTR]), [0, 1, 2], '三行的焦点值是 [0,1,2]')
    const found = fields.map((field) => {
      const selector = detailItemFocusSelector(field.props[DETAIL_FOCUS_ATTR])
      const match = /^\[([^\]=]+)="([^"]*)"\]$/.exec(selector)
      assert.ok(match, `选择器形状不对：${selector}`)
      return fields.find((candidate) => String(candidate.props[match[1]]) === match[2])
    })
    assert.deepEqual(found.map((n) => n.props['data-item']), ['i_1', 'i_2', 'i_3'], '选择器逐行落到那一行')
  } finally {
    rows.restore()
  }

  // 源码级：查询处不许再硬写属性名，只能是那个函数。
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  const queries = [...source.matchAll(/querySelector\?\.\(([^)]*)\)/g)].map((m) => m[1])
  assert.ok(queries.length > 0, '找不到 querySelector 调用')
  for (const argument of queries) {
    assert.match(argument, /detailItemFocusSelector\(/, `查询必须走同一个函数：${argument}`)
  }
  assert.doesNotMatch(source, /data-focus="|\[data-focus\]/, '旧的 data-focus 属性名不许再出现')
})

test('a description the Host normalised does not get written twice', async () => {
  // Host 会规整描述（首尾空白、长度上限）。水位线如果记的是用户敲的那串，
  // reload 回来后"服务端值 ≠ 用户原串"，下一次失焦就会把同一个改动再写一次。
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  const patched = []
  const normalize = (value) => value.trim()
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          data: [{ id: 't_1', title: '修登录', description: normalize(patched.at(-1) ?? ''), status: 'open', workspaceId: null, workspacePath: '', review: null, items: [] }],
        }),
      }
    }
    patched.push(JSON.parse(init.body).description)
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    expandRow(panel, 't_1')
    const textarea = () => panel.refresh().hosts.find((n) => n.type === 'textarea')
    // 前后带空白：服务端会裁掉，于是"服务端那一版"不等于"用户敲的那一版"。
    textarea().props.onChange({ target: { value: '  登录态过期  ' } })
    await textarea().props.onBlur()
    await panel.tick()
    await panel.tick()
    assert.equal(patched.length, 1, `第一次失焦写一次：${JSON.stringify(patched)}`)

    // 再失焦一次：内容没变，一次都不该多写。
    await textarea().props.onBlur()
    await panel.tick()
    assert.equal(patched.length, 1, `规整过的描述不该被重复写：${JSON.stringify(patched)}`)
    assert.deepEqual(patched, ['  登录态过期  '])
    // 编辑器里保留**用户自己敲的那一版**（含首尾空白）：保存的回声不再改写
    // 用户眼前的内容。改写过一次就是"失焦后内容变回去"那条反馈的来源。
    assert.equal(textarea().props.value, '  登录态过期  ', '保存不该改写编辑器里的内容')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('nextItemsAfterBackspace deletes the last empty row and just steps back from a middle one', async () => {
  const { nextItemsAfterBackspace } = await helpers()
  const items = [
    { id: 'i1', text: '第一件', doneAt: null },
    { id: 'i2', text: '   ', doneAt: null },
    { id: 'i3', text: '第三件', doneAt: null },
  ]
  // 中间的空行：不删，但焦点交给上一行。
  const middle = nextItemsAfterBackspace(items, 1)
  assert.equal(middle.remove, false)
  assert.deepEqual(middle.items.map((i) => i.id), ['i1', 'i2', 'i3'], '中间的空行要留着')
  assert.equal(middle.focus, 0, '焦点回上一行')
  // 最后一行是空行：删掉，焦点回上一行。
  const tail = nextItemsAfterBackspace([{ id: 'a', text: 'x', doneAt: null }, { id: 'b', text: '', doneAt: null }], 1)
  assert.equal(tail.remove, true)
  assert.deepEqual(tail.items.map((i) => i.id), ['a'])
  assert.equal(tail.focus, 0)
  // 有内容 / 第一行是空的且后面还有内容：都不拦，交给浏览器。
  assert.equal(nextItemsAfterBackspace(items, 0), null, '有内容的行不能删字')
  assert.equal(nextItemsAfterBackspace([{ id: 'a', text: '', doneAt: null }, { id: 'b', text: 'y', doneAt: null }], 0), null,
    '第一行的空行没有"上一行"可去')
  // 全部删空：没有可聚焦的行。
  const emptied = nextItemsAfterBackspace([{ id: 'a', text: ' ', doneAt: null }], 0)
  assert.deepEqual(emptied.items, [])
  assert.equal(emptied.focus, -1)
})

test('closing the drawer gives focus back to the row, not to the unmounted field', async () => {
  const { panel, restore } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    // 假渲染器不建 DOM，所以把"行的元素"喂给面板挂的 ref（浏览器里由 React 交过来）。
    const focused = []
    const rowElement = { focus() { focused.push('row') } }
    // 面板把 ref 挂在外层那个 `display:contents` 的容器上（行本体是 Row 渲染的）。
    const hostRow = panel.draw().hosts.find((n) => typeof n.props?.ref === 'function' && n.props?.style?.display === 'contents')
    assert.ok(hostRow, '找不到挂 ref 的行容器')
    hostRow.props.ref(rowElement)

    await rowHost(panel, '修登录').props.onKeyDown({ key: 'Escape', preventDefault() {} })
    // 收起前那次 flush 是 await 的（见「closing the drawer saves …」）。
    await panel.tick()
    assert.deepEqual(detailNodes(panel, 't_1'), [], 'Escape 要收起详情')
    assert.deepEqual(focused, ['row'], '焦点要回到行上，不能留在已卸载的输入框里')
  } finally {
    restore()
  }
})

// --------------------------------- v1: 宿主代理上的服务读取（未 inject 会抛）

/** The set of services the panel touches; a slim composition may have none. */
const BROWSER_SERVICES = ['uiWorkspace', 'sessions', 'conversation']

test('a host that throws on un-injected services does not take the panel down', async () => {
  // 线上冒烟就是这个失败：`ctx.uiWorkspace` 在没 inject 时 get 直接抛
  // `cannot get property "uiWorkspace" without inject`，`?.` 救不了，
  // 面板被错误边界接住后只剩一条"面板出错了"。
  const task = detailTask({ id: 't_1', title: '修登录', status: 'open', workspaceId: 'w_1' })
  const { panel, server, restore } = await mountBoard([task], { throwOn: BROWSER_SERVICES })
  try {
    // 1) 面板正常渲染：没有错误横幅，行和按钮都在。
    const view = panel.draw(true)
    assert.deepEqual(alertTexts(view), [], '不该出现"面板出错了"')
    assert.equal(view.hosts.filter((n) => n.props?.role === 'listitem').length, 1, '行要渲染出来')
    const startButton = view.hosts.find((n) => n.type === 'button' && n.props?.['aria-label'] === '开工')
    assert.ok(startButton, '开工按钮不见了')

    // 2) 点开工：结构化失败，不是异常。没有 conversations/sessions 服务时
    //    建会话那一步就失败，错误条上要有一句人话。
    await startButton.props.onClick()
    await panel.tick()
    await panel.tick()
    const alerts = alertTexts(panel.draw())
    assert.equal(alerts.length, 1, `开工失败要如实显示：${JSON.stringify(alerts)}`)
    // 失败原因必须是"没有会话服务"这件事本身（结构化失败码 create-failed
    // 走的那句文案），而不是 `undefined.create` 这种内部崩溃被错误条吞掉。
    assert.match(alerts[0], /无法建立会话|会话服务/, `开工失败要说人话：${alerts[0]}`)
    assert.doesNotMatch(alerts[0], /Cannot read propert|without inject/, `别把内部崩溃漏给用户：${alerts[0]}`)
    // 记账（POST /started）绝不能发生：连会话都没建出来。
    assert.equal(server.writes.some((w) => w.target.includes('/started')), false, '建会话失败就不许记账')

    // 3) 详情里的会话区降级成纯文本（不是点了没反应的按钮）。
    expandRow(panel, 't_1')
    const sessions = findFirst(
      [{ type: 'div', props: {}, children: detailNodes(panel, 't_1') }],
      (n) => n.props?.['data-block'] === 'sessions',
    )
    assert.ok(sessions, '会话区要渲染')
    // 「点开」降级成纯文本；「取消挂」走的是我们自己的接口，与 uiWorkspace 无关，
    // 不能被这条误伤。
    assert.equal(
      findFirst([sessions], (n) => n.type === 'button' && n.props?.['data-unlink'] === undefined),
      undefined,
      '拿不到 uiWorkspace 就不能给一个点了没反应的按钮',
    )
    assert.match(flattenText(sessions), /sess-abc/, '会话 id 仍然要看得见')
  } finally {
    restore()
  }
})

test('every service is read through ctx.get, never through a bare property', async () => {
  // 结构性守卫：`service(ctx, name)` 只走 `ctx.get`（cordis 的安全取值）。
  // 任何一处 `ctxRef.current?.<服务>` 或 `ctx.<服务>` 都会在精简组合里炸。
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  const code = stripComments(source)
  for (const name of BROWSER_SERVICES) {
    assert.doesNotMatch(code, new RegExp(`ctxRef\\.current\\?\\.${name}`), `不许直接读 ctxRef.current.${name}`)
    assert.doesNotMatch(code, new RegExp(`\\bctx\\??\\.${name}\\b`), `不许直接读 ctx.${name}`)
    assert.match(code, new RegExp(`service\\(ctx[\\w.]*, '${name}'\\)`), `${name} 必须走 service(ctx, name)`)
  }
  // `get` 之外的取值方式（属性直读）都不许出现在 service() 里。
  assert.match(code, /function service\(ctx, name\)/)
  assert.match(code, /typeof ctx\?\.get === 'function' \? ctx\.get\(name\) : undefined/)
})

test('a service reachable through ctx.get but not through the property is fine', async () => {
  // 最危险的一种组合：服务其实**在**，只是不能靠属性取（cordis 代理对未 inject
  // 的服务就是抛）。这时如果面板直接读属性，`?.` 会让它看起来"没有服务"，
  // 于是悄悄降级——会话点不开、开工报 undefined.create。正确行为是照常工作：
  // 读走 `ctx.get`，服务在就真的用上。
  const panel = await mountPanel({
    // 属性读会抛；`ctx.get('uiWorkspace')` 仍然答得出这个服务。
    throwOn: ['uiWorkspace'],
    services: { uiWorkspace: { openSession: () => {} } },
  })
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [detailTask()] }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    const view = panel.draw()
    assert.deepEqual(alertTexts(view), [], '读服务不该把面板打崩')

    expandRow(panel, 't_1')
    const sessions = findFirst(
      [{ type: 'div', props: {}, children: detailNodes(panel, 't_1') }],
      (n) => n.props?.['data-block'] === 'sessions',
    )
    const button = findFirst([sessions], (n) => n.type === 'button')
    assert.ok(button, '服务在的时候，会话要能点（不能因为读法不对就降级成文本）')
    // 点它：服务真的被调用，且不抛。
    let prevented = false
    assert.doesNotThrow(() => button.props.onClick({ preventDefault() { prevented = true } }))
    void prevented
  } finally {
    globalThis.fetch = realFetch
  }
})

// ----------------------------- v2 Task 3: 四个视图（进行中 / 待创建 / 待确认 / 已完成）
//
// 视图是**渲染级**的：断言只看 `panel.draw()` 这一棵树里到底有哪几行、哪些
// 按钮，而不是调纯函数。两个队列各自还有一条"文案纪律"的用例（spec §8.4）：
// `review.pending` 在任何视图里都不能是完成态。

const VIEW_TABS = [
  ['active', '进行中'],
  ['queue', '待创建'],
  ['review', '待确认'],
  ['done', '已完成'],
  // v4：第五档，纯文本总结（不是工作项列表的一档，见 `getQueueView` 的 `week`）。
  // key 仍叫 `week`（兼容已存的 localStorage），显示名才是「总结」。
  ['week', '总结'],
]

/** 视图页签的值：抽掉计数徽标，`待创建（2）` → `待创建`。 */
const tabText = (text) => String(text).replace(/[（(]\d+[)）]/g, '').replace(/[（(]\s+[)）]/g, '')

/**
 * 顶栏那组视图页签，按渲染顺序：`[{ key, text, active }]`。
 *
 * 只认带 `data-view` 的按钮：行上的勾选框、开工按钮也是 `<button>`。
 */
function viewTabs(panel) {
  return panel.draw().hosts
    .filter((n) => n.type === 'button' && typeof n.props?.['data-view'] === 'string')
    .map((n) => ({
      key: n.props['data-view'],
      text: n.children.flat().map((c) => (typeof c === 'string' ? c : textOfNode(c))).join(''),
      active: n.props['aria-pressed'] === true,
    }))
}

function textOfNode(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOfNode).join('')
  if (typeof node.type === 'function') return textOfNode(node.type(node.props))
  return textOfNode(node.children)
}

/** 点一个视图页签，返回点完之后的那一版渲染。 */
function clickView(panel, key) {
  const tab = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-view'] === key)
  assert.ok(tab, `顶栏没有「${key}」这个视图页签`)
  tab.props.onClick()
  return panel.refresh()
}

/** 当前渲染里列表上有哪几行（标题，按顺序）。提案卡片不算工作项行。 */
function renderedRowTitles(panel) {
  return panel.draw().hosts
    .filter((n) => n.props?.role === 'listitem' && n.props?.['data-proposal'] === undefined)
    .map((row) => (row.children ?? []).flat()
      .find((c) => c?.type === 'span' && typeof c.children?.[0] === 'string')?.children?.[0])
}

/** 「待创建」队列的一条一行：`data-proposal` 是提案 id。 */
function proposalRow(panel, id) {
  return panel.draw().hosts.find((n) => n.props?.['data-proposal'] === id)
}

/** 待创建 / 待确认 / 已完成 三个视图的空态。 */
function viewEmpty(panel, view) {
  return panel.draw().hosts.find((n) => n.props?.['data-empty'] === view)
}

/** 一行上的「待你确认」徽标（可点，点了跳到待确认视图）。 */
function reviewBadge(panel, taskId) {
  return panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-review-badge'] === taskId)
}

/**
 * 某一条工作项在待确认视图里的操作按钮（按文字找）。
 *
 * 「确认完成」/「退回」和那一行是**平级**的兄弟节点（一块说明 + 行 + 两个按钮，
 * 都是列表里的兄弟），不是同一条的子孙：所以按钮按 `data-confirm` /
 * `data-reject` 锚定到这条工作项的 id。
 */
function queueButton(panel, taskId, label) {
  const attr = label === '确认完成' ? 'data-confirm' : (label === '退回' ? 'data-reject' : '')
  assert.notEqual(attr, '', `不认识的按钮：${label}`)
  const button = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.[attr] === taskId)
  assert.ok(button, `待确认视图里 ${taskId} 没有「${label}」`)
  assert.equal(textOfNode(button).trim(), label)
  return button
}

/** 一条代理完成声明（`review.pending`，`status` 仍是 doing）。 */
const reviewTask = (overrides = {}) => detailTask({
  id: 't_review',
  title: '等确认的',
  status: 'doing',
  review: {
    pending: true,
    at: 1700000300000,
    by: 'agent',
    sessionId: 'sess-review-0000000000',
    summary: '会话里说已经修好了',
    artifacts: [],
  },
  ...overrides,
})

const doneTask = (overrides = {}) => detailTask({
  id: 't_done',
  title: '已经做完的',
  status: 'done',
  doneAt: 1700000400000,
  review: null,
  ...overrides,
})

/** 一条待创建提案（`GET /proposals` 的形状）。 */
const pendingProposal = (overrides = {}) => ({
  id: 'p_1',
  title: '加一列导出',
  description: '导出里加一列创建时间',
  workspaceId: 'w_1',
  workspacePath: '/work/a',
  reason: '要来回几轮才谈得清',
  sessionId: 'sess-prop-abcdef12',
  cwd: '/work/a',
  createdAt: 1700000500000,
  by: 'agent',
  state: 'pending',
  resolvedAt: null,
  taskId: null,
  ...overrides,
})

/**
 * 一个会记账的假后端：`/list` 与 `/proposals` 各回一份可写的状态，写接口照
 * `lib/service.js` 的语义改它（接受提案 → 真的建一条工作项；确认 → status 变
 * done 且 review 清空；退回 → review 清空而 status 还是 doing）。
 */
function serveQueues({ tasks = [], proposals = [], registry = [] } = {}) {
  let board = tasks.slice()
  let queue = proposals.slice()
  const writes = []
  let created = 0
  const fetchStub = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    const answer = (data) => ({ ok: true, status: 200, json: async () => ({ ok: true, data }) })
    if (method === 'GET' && target.endsWith('/workspaces')) return answer(registry)
    if (method === 'GET' && target.endsWith('/proposals')) return answer(queue.filter((p) => p.state === 'pending'))
    if (method === 'GET') return answer(board)
    const body = init?.body === undefined ? undefined : JSON.parse(init.body)
    writes.push({ method, target, body })
    if (target.endsWith('/proposal/accept')) {
      const proposal = queue.find((p) => p.id === body.id)
      if (proposal === undefined) return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'not-found', message: '没有这个提案' } }) }
      proposal.state = 'accepted'
      created += 1
      board = [...board, detailTask({
        id: `t_new_${created}`,
        title: proposal.title,
        status: 'open',
        workspaceId: proposal.workspaceId,
        workspacePath: proposal.workspacePath,
        review: null,
        items: [],
        sessions: [],
        activity: [{ at: 1700000600000, by: 'human', kind: 'proposal-accepted', summary: proposal.id }],
      })]
      return answer(board.at(-1))
    }
    if (target.endsWith('/proposal/dismiss')) {
      const proposal = queue.find((p) => p.id === body.id)
      if (proposal === undefined) return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'not-found', message: '没有这个提案' } }) }
      proposal.state = 'dismissed'
      return answer(proposal)
    }
    if (target.includes('/confirm')) {
      const id = decodeURIComponent(/[?&]id=([^&]*)/.exec(target)?.[1] ?? '')
      board = board.map((t) => (t.id === id
        ? { ...t, status: 'done', doneAt: 1700000700000, review: null, completion: t.review?.summary ?? '' }
        : t))
      return answer(board.find((t) => t.id === id))
    }
    if (target.includes('/reject-claim')) {
      const id = decodeURIComponent(/[?&]id=([^&]*)/.exec(target)?.[1] ?? '')
      board = board.map((t) => (t.id === id ? { ...t, review: null } : t))
      return answer(board.find((t) => t.id === id))
    }
    return answer({})
  }
  return { fetchStub, writes, get board() { return board }, get queue() { return queue } }
}

/** 挂一个「有工作项 + 有待创建提案」的面板，装好假后端。 */
async function mountQueues(options = {}) {
  const panel = await mountPanel()
  const server = serveQueues(options)
  const realFetch = globalThis.fetch
  globalThis.fetch = server.fetchStub
  panel.draw(true)
  await panel.tick()
  await panel.tick()
  return { panel, server, restore: () => { globalThis.fetch = realFetch } }
}

/** 三个视图共用的一份数据：一条在做、一条等确认、一条已完成、一条待创建提案。 */
const QUEUE_BOARD = () => [
  detailTask({ id: 't_active', title: '在做的' }),
  reviewTask(),
  doneTask(),
]

test('the top bar offers all four views with the counts, and 「进行中」 is the default', async () => {
  const { panel, restore } = await mountQueues({ tasks: QUEUE_BOARD(), proposals: [pendingProposal()] })
  try {
    const tabs = viewTabs(panel)
    assert.deepEqual(tabs.map((tab) => tab.key), VIEW_TABS.map(([key]) => key), '五个视图都在，顺序固定')
    assert.deepEqual(tabs.map((tab) => tabText(tab.text)), VIEW_TABS.map(([, label]) => label))
    // 计数徽标：待创建 = 待处理的提案数，待确认 = `review.pending` 的行数。
    assert.match(tabs[1].text, /1/, `待创建要带计数：${tabs[1].text}`)
    assert.match(tabs[2].text, /1/, `待确认要带计数：${tabs[2].text}`)
    assert.deepEqual(tabs.filter((tab) => tab.active).map((tab) => tab.key), ['active'], '默认是「进行中」')
    // 进行中 = open/doing，且**不含** `review.pending` 的行（它有自己的视图）。
    assert.deepEqual(renderedRowTitles(panel), ['在做的'])
  } finally {
    restore()
  }
})

test('switching views renders each view\'s own set of rows', async () => {
  const { panel, restore } = await mountQueues({ tasks: QUEUE_BOARD(), proposals: [pendingProposal()] })
  try {
    assert.deepEqual(renderedRowTitles(panel), ['在做的'], '进行中：open/doing 且没有完成声明')
    assert.deepEqual(renderedRowTitles({ draw: () => clickView(panel, 'review') }), ['等确认的'], '待确认：review.pending 的行')
    assert.deepEqual(renderedRowTitles({ draw: () => clickView(panel, 'done') }), ['已经做完的'], '已完成：status=done')
    // 回到进行中：已完成和等确认的都不混进来。
    assert.deepEqual(renderedRowTitles({ draw: () => clickView(panel, 'active') }), ['在做的'])
  } finally {
    restore()
  }
})

test('the 「已完成」 view never renders a row whose review is still pending', async () => {
  const { panel, restore } = await mountQueues({ tasks: QUEUE_BOARD(), proposals: [] })
  try {
    clickView(panel, 'done')
    const view = panel.draw()
    const titles = renderedRowTitles(panel)
    assert.deepEqual(titles, ['已经做完的'], `待确认的行不许进已完成：${JSON.stringify(titles)}`)
    assert.equal(view.hosts.some((n) => n.props?.['data-row'] === 't_review'), false, '已完成视图里出现了 review.pending 的行')
    // 文案纪律：整个「已完成」视图里不许出现未完成态的徽标。
    assert.equal(reviewBadge(panel, 't_review'), undefined)
    assert.doesNotMatch(flattenText({ type: 'div', children: view.hosts }), /待你确认/,
      '「已完成」里不该出现「待你确认」')
    // 已完成里的行都是真做完的：勾选框是勾上的（"标记为未完成"只属于未完成的行）。
    assert.equal(view.hosts.some((n) => n.props?.['aria-label'] === '标记为完成'), false,
      '已完成里不该有"未勾上"的勾选框——那会把还没确认的渲染成没做完')
  } finally {
    restore()
  }
})

test('a review-pending row is badged 「待你确认」 everywhere, never as done', async () => {
  const { panel, restore } = await mountQueues({ tasks: QUEUE_BOARD(), proposals: [] })
  try {
    // 1) 待确认视图：每一行都带 review.summary、来源会话前 8 位与声明时刻。
    clickView(panel, 'review')
    const host = panel.draw().hosts.find((n) => n.props?.['data-queue'] === 't_review')
    assert.ok(host, '待确认视图里没有这一条')
    const text = flattenText(host)
    assert.match(text, /会话里说已经修好了/, `要显示 review.summary：${text}`)
    // 文案纪律：这一块和行上的徽标一样，只能写「待你确认」。
    assert.match(flattenText({ type: 'div', children: panel.draw().hosts }), /待你确认/, '待确认视图里要有「待你确认」')
    assert.doesNotMatch(text, /已完成/, `不许把完成声明说成完成：${text}`)
    assert.match(text, /sess-rev/, `要显示来源会话前 8 位：${text}`)
    assert.doesNotMatch(text, /sess-review-0000000000/, '来源会话只显示前 8 位')
    assert.match(text, /待你确认/, '待确认视图的文案是「待你确认」')
    assert.doesNotMatch(text, /已完成|完成 ✓|done/i, `不许渲染成完成态：${text}`)
    // 2) 主体行上的徽标也是「待你确认」。
    clickView(panel, 'active')
    assert.equal(reviewBadge(panel, 't_review'), undefined, '待确认的行不进进行中视图，也就没有徽标')
    // 3) 待创建视图：没有工作项行，也就没有任何"待你确认"之外的状态串味。
    clickView(panel, 'queue')
    assert.equal(panel.draw().hosts.some((n) => n.props?.['data-row'] !== undefined), false, '待创建里不该有工作项行')
    assert.equal(panel.draw().hosts.some((n) => n.props?.['data-queue'] !== undefined), false, '待确认的说明块只属于那一档')
  } finally {
    restore()
  }
})

test('a row with a pending claim belongs to one view only', async () => {
  // 一条既在做、又有完成声明的工作项只能出现在「待确认」里：两个视图都列它就
  // 等于给了两个"这件事算不算完"的入口。
  const { splitsActive } = await helpers()
  const pending = reviewTask()
  assert.equal(splitsActive(pending), false, 'review.pending 的行只属于「待确认」')
  assert.equal(splitsActive(detailTask()), true, '没有完成声明的 doing 行属于「进行中」')

  const { panel, restore } = await mountQueues({ tasks: [reviewTask()], proposals: [] })
  try {
    clickView(panel, 'review')
    const badge = reviewBadge(panel, 't_review')
    assert.ok(badge, '带 review.pending 的行上要有「待你确认」徽标')
    assert.equal(textOfNode(badge).trim(), '待你确认')
  } finally {
    restore()
  }
})

// ------------------------ spec §8.4：多个会话声称完成时的详情聚合
//
// `claimComplete` 只保留**最后一条** `review`，其余声明全部落进 activity。没有
// 聚合的话，人只看到一个会话"声称完成"，以为只有它说了——但另外两个会话也说过，
// 它们的说明只在时间线里。所以详情要显式说出来：几个会话声称过、几条还在等你
// 合并（= n - 1，当前 `review` 那条是唯一能被「确认完成」接住的一条）。

/**
 * 一条工作项 + 三次不同的 `claim-requested`，`review` 就是最新那次（`at` 相同）。
 * 这正是 `model.claimComplete` 连调三次之后的形状。
 */
const multiClaimTask = (claims = 3) => {
  const base = 1700000120000
  const at = (i) => base + i * 60000
  const activity = [
    { at: 1700000000000, by: 'human', kind: 'created' },
    { at: 1700000060000, by: 'human', kind: 'started', summary: 'sess-abcdef123456' },
  ]
  for (let i = 0; i < claims; i += 1) {
    activity.push({ at: at(i), by: 'agent', kind: 'claim-requested', summary: `第 ${i + 1} 个会话的说明` })
  }
  const last = claims === 0 ? null : {
    pending: true,
    at: at(claims - 1),
    by: 'agent',
    sessionId: `sess-claim-${String(claims).padStart(4, '0')}00`,
    summary: `第 ${claims} 个会话的说明`,
    artifacts: [],
  }
  return detailTask({ id: 't_multi', title: '三个会话都做完了', status: 'doing', review: last, activity })
}

/** 详情抽屉里那句聚合文案的宿主（`data-claims`），没有就是 `undefined`。 */
function claimsLine(panel, taskId) {
  return panel.draw().hosts.find((n) => n.props?.['data-claims'] === taskId)
}

/**
 * 一条按**真实操作顺序**长出 activity 的工作项：`steps` 是一串
 * `'claim' | 'reject'`，每步各落一条 activity，`review` 跟着变（与
 * `model.claimComplete` / `model.rejectClaim` 的写法一致：claim 写 `review`
 * 并追加 `claim-requested`，reject 清 `review` 并追加 `claim-dismissed`）。
 *
 * 时间从 1700000120000 起每条 +60s，严格递增——`rejectClaim` 在真实数据里
 * 必定晚于它所退回的那条声明，这个 fixture 也一样。
 */
const claimHistory = (steps) => {
  const base = 1700000120000
  const activity = [
    { at: 1700000000000, by: 'human', kind: 'created' },
    { at: 1700000060000, by: 'human', kind: 'started', summary: 'sess-abcdef123456' },
  ]
  let review = null
  steps.forEach((step, index) => {
    const at = base + index * 60000
    if (step === 'claim') {
      review = {
        pending: true,
        at,
        by: 'agent',
        sessionId: `sess-claim-${String(index).padStart(4, '0')}`,
        summary: `第 ${index + 1} 步的声明`,
        artifacts: [],
      }
      activity.push({ at, by: 'agent', kind: 'claim-requested', summary: review.summary })
    } else {
      review = null
      activity.push({ at, by: 'human', kind: 'claim-dismissed' })
    }
  })
  return detailTask({ id: 't_multi', title: '多个会话做过', status: 'doing', review, activity })
}

test('three sessions claimed completion: the drawer says so and counts the two awaiting a merge', async () => {
  const { panel, restore } = await mountQueues({ tasks: [multiClaimTask(3)], proposals: [] })
  try {
    clickView(panel, 'review')
    expandRow(panel, 't_multi')
    const line = claimsLine(panel, 't_multi')
    assert.ok(line, '多个会话声称完成时，详情里必须有一行聚合文案')
    assert.equal(textOfNode(line).trim(), '3 个会话声称完成，其中 2 条待你合并')
    // 它说的仍是"待确认"，不是完成。
    assert.doesNotMatch(textOfNode(line), /已完成/)
  } finally {
    restore()
  }
})

// 退回会抵消一次声称：`n = claim-requested 条数 - claim-dismissed 条数`。
// 否则一条被退回的声明会永远算在"待你合并"里，那个数字就再也对不上人眼前
// 真正等着处理的东西。

test('3 claims with 1 sent back counts 2, with 1 still awaiting a merge', async () => {
  // 真实顺序：A 声称 → B 声称 → 人退回了**当时最新的那条**（B）→ C 声称。
  const { panel, restore } = await mountQueues({
    tasks: [claimHistory(['claim', 'claim', 'reject', 'claim'])],
    proposals: [],
  })
  try {
    clickView(panel, 'review')
    expandRow(panel, 't_multi')
    const line = claimsLine(panel, 't_multi')
    assert.ok(line, '两条还开着的声称应当显示聚合行')
    assert.equal(textOfNode(line).trim(), '2 个会话声称完成，其中 1 条待你合并')
  } finally {
    restore()
  }
})

test('3 claims with 3 sent back renders no aggregate line at all', async () => {
  // 全退回了：照算术 n = 0，而且 `review` 已清空，行也不会进「待确认」。
  const { panel, restore } = await mountQueues({
    tasks: [claimHistory(['claim', 'reject', 'claim', 'reject', 'claim', 'reject'])],
    proposals: [],
  })
  try {
    // review 为 null，这一行不在任何队列里——直接展开看详情。
    expandRow(panel, 't_multi')
    assert.equal(claimsLine(panel, 't_multi'), undefined, '全退回了不该出现聚合行')
  } finally {
    restore()
  }
})

test('a claim after a rejection counts 1 (the old one cancelled out by its dismissal)', async () => {
  // 退回之后又有新声明：旧的那条被自己那条 dismissed 抵消，只剩当前这条。
  // n 必须是 1（不是 2：dismissed 没算；也不是 0：新声明没丢），于是 n ≤ 1 → 不渲染。
  const { panel, restore } = await mountQueues({
    tasks: [claimHistory(['claim', 'reject', 'claim'])],
    proposals: [],
  })
  try {
    clickView(panel, 'review')
    // 视图里确实只有这一条待确认（新声明还在）。
    assert.deepEqual(renderedRowTitles(panel), ['多个会话做过'])
    expandRow(panel, 't_multi')
    assert.equal(claimsLine(panel, 't_multi'), undefined, '只剩当前这一条时不渲染聚合行')
  } finally {
    restore()
  }
})

test('one claim renders no aggregate line (no noise on the ordinary case)', async () => {
  const { panel, restore } = await mountQueues({ tasks: [multiClaimTask(1)], proposals: [] })
  try {
    clickView(panel, 'review')
    expandRow(panel, 't_multi')
    assert.equal(claimsLine(panel, 't_multi'), undefined, '只有一次声称时不该出现这行')
  } finally {
    restore()
  }
})

test('the aggregate line appears only while a claim is pending, and the English wording follows the locale', async () => {
  // 没有待确认的声明（review 已清空）时，即使历史上有过三次声称也不显示：
  // 那时没有"待你合并"的东西。
  const settled = multiClaimTask(3)
  settled.review = null
  const first = await mountQueues({ tasks: [settled], proposals: [] })
  try {
    expandRow(first.panel, 't_multi')
    assert.equal(claimsLine(first.panel, 't_multi'), undefined, 'review 不在时不该显示聚合行')
  } finally {
    first.restore()
  }

  const panel = await mountPanel({ locale: 'en' })
  const server = serveQueues({ tasks: [multiClaimTask(3)], proposals: [] })
  const realFetch = globalThis.fetch
  globalThis.fetch = server.fetchStub
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    clickView(panel, 'review')
    expandRow(panel, 't_multi')
    const line = claimsLine(panel, 't_multi')
    assert.ok(line, '英文界面也要显示这行')
    assert.equal(textOfNode(line).trim(), '3 sessions claimed completion, 2 awaiting your merge')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a review badge on a row reaches the 「待确认」 view in one click', async () => {
  // 徽标是行进「待确认」的那扇门。点它必须真的把视图切过去——不是只改文案，
  // 也不是只更新 localStorage 而界面不动。
  const { panel, restore } = await mountQueues({ tasks: [reviewTask()], proposals: [] })
  try {
    // 从「已完成」出发（视图上有已知的、不同的内容）。
    clickView(panel, 'done')
    assert.deepEqual(viewTabs(panel).filter((tab) => tab.active).map((tab) => tab.key), ['done'])
    clickView(panel, 'review')
    const badge = reviewBadge(panel, 't_review')
    assert.ok(badge, '待确认视图里带 review.pending 的行要有徽标')

    // 先把视图放到别处，再点徽标。
    clickView(panel, 'done')
    assert.deepEqual(renderedRowTitles(panel), [], '已完成里没有它')
    badge.props.onClick()
    assert.deepEqual(viewTabs(panel).filter((tab) => tab.active).map((tab) => tab.key), ['review'],
      '点徽标要切到「待确认」')
    assert.deepEqual(renderedRowTitles(panel), ['等确认的'])
  } finally {
    restore()
  }
})

test('the review badge is the only route a row carries, and it writes the view preference', async () => {
  const { panel, restore } = await mountQueues({ tasks: [reviewTask()], proposals: [] })
  const realWindow = globalThis.window
  const written = []
  globalThis.window = {
    ...realWindow,
    localStorage: { getItem: () => null, setItem: (k, v) => { written.push([k, v]) } },
  }
  try {
    clickView(panel, 'review')
    const badge = reviewBadge(panel, 't_review')
    assert.ok(badge)
    badge.props.onClick()
    assert.deepEqual(written.at(-1), ['dsh-tasks.view', 'review'], '徽标和页签写的是同一个键、同一个值')
  } finally {
    globalThis.window = realWindow
    restore()
  }
})

test('the 「待创建」 queue shows title / reason / session / createdAt and accepts a proposal', async () => {
  const { panel, server, restore } = await mountQueues({
    tasks: [detailTask({ id: 't_active', title: '在做的' })],
    proposals: [pendingProposal()],
  })
  try {
    clickView(panel, 'queue')
    assert.deepEqual(renderedRowTitles(panel), [], '待创建视图里没有工作项行，只有提案')
    const row = proposalRow(panel, 'p_1')
    assert.ok(row, '待创建视图里没有那条提案')
    const text = flattenText(row)
    assert.match(text, /加一列导出/, `要显示 title：${text}`)
    assert.match(text, /要来回几轮才谈得清/, `要显示 reason：${text}`)
    assert.match(text, /sess-pro/, `要显示来源会话前 8 位：${text}`)
    assert.doesNotMatch(text, /sess-prop-abcdef12/, '来源会话只显示前 8 位')
    assert.doesNotMatch(text, /1700000500000/, 'createdAt 要格式化，不能是裸时间戳')

    const before = server.writes.length
    const accept = findFirst([row], (n) => n.type === 'button' && textOfNode(n).trim() === '接受')
    assert.ok(accept, '提案行上没有「接受」')
    await accept.props.onClick()
    await until(() => server.writes.length > before, '接受提案没有发出请求')
    assert.match(server.writes.at(-1).target, /\/proposal\/accept$/)
    assert.equal(server.writes.at(-1).body.id, 'p_1')
    await panel.tick()
    await panel.tick()

    // 一次操作两种变化：提案消失、列表里出现新工作项。
    assert.deepEqual(server.queue.filter((p) => p.state === 'pending'), [], '接受之后提案不该还挂着')
    assert.equal(proposalRow(panel, 'p_1'), undefined, '接受之后提案要从待创建里消失')
    clickView(panel, 'active')
    assert.ok(renderedRowTitles(panel).includes('加一列导出'), `接受之后要出现新工作项：${JSON.stringify(renderedRowTitles(panel))}`)
    // 待创建的计数跟着掉。
    assert.doesNotMatch(viewTabs(panel)[1].text, /\d/, `待创建计数应当归零：${viewTabs(panel)[1].text}`)
  } finally {
    restore()
  }
})

test('dismissing a proposal sends /proposal/dismiss and drops it without creating a row', async () => {
  const { panel, server, restore } = await mountQueues({
    tasks: [detailTask({ id: 't_active', title: '在做的' })],
    proposals: [pendingProposal()],
  })
  try {
    clickView(panel, 'queue')
    const row = proposalRow(panel, 'p_1')
    const dismiss = findFirst([row], (n) => n.type === 'button' && textOfNode(n).trim() === '驳回')
    assert.ok(dismiss, '提案行上没有「驳回」')
    const before = server.writes.length
    await dismiss.props.onClick()
    await until(() => server.writes.length > before, '驳回提案没有发出请求')
    assert.match(server.writes.at(-1).target, /\/proposal\/dismiss$/)
    await panel.tick()
    await panel.tick()
    assert.equal(proposalRow(panel, 'p_1'), undefined, '驳回之后提案要从待创建里消失')
    assert.equal(server.board.some((t) => t.title === '加一列导出'), false, '驳回不是接受：不许建工作项')
    assert.deepEqual(viewTabs(panel).filter((tab) => tab.active).map((tab) => tab.key), ['queue'], '驳完还留在待创建视图')
  } finally {
    restore()
  }
})

test('「确认完成」 sends POST /confirm?id=… and the item moves to 「已完成」', async () => {
  const { panel, server, restore } = await mountQueues({ tasks: [reviewTask()], proposals: [] })
  try {
    clickView(panel, 'review')
    const button = queueButton(panel, 't_review', '确认完成')
    const before = server.writes.length
    await button.props.onClick()
    await until(() => server.writes.length > before, '确认完成没有发出请求')
    const write = server.writes.at(-1)
    assert.equal(write.method, 'POST')
    assert.match(write.target, /\/confirm\?id=t_review$/, `确认完成的路径不对：${write.target}`)
    await panel.tick()
    await panel.tick()

    // 已经确认了：待确认空，已完成里是它。
    assert.equal(panel.draw().hosts.some((n) => n.props?.['data-queue'] === 't_review'), false, '确认之后它不该还在待确认里')
    assert.ok(viewEmpty(panel, 'review'), '待确认应当空下来')
    clickView(panel, 'done')
    assert.deepEqual(renderedRowTitles(panel), ['等确认的'], '确认完成之后才是已完成')
    assert.deepEqual(alertTexts(panel.draw()), [], '成功不该弹错误')
  } finally {
    restore()
  }
})

test('「退回」 sends POST /reject-claim?id=… and keeps the item out of 「已完成」', async () => {
  const { panel, server, restore } = await mountQueues({ tasks: [reviewTask()], proposals: [] })
  try {
    clickView(panel, 'review')
    const button = queueButton(panel, 't_review', '退回')
    const before = server.writes.length
    await button.props.onClick()
    await until(() => server.writes.length > before, '退回没有发出请求')
    const write = server.writes.at(-1)
    assert.equal(write.method, 'POST')
    assert.match(write.target, /\/reject-claim\?id=t_review$/, `退回的路径不对：${write.target}`)
    await panel.tick()
    await panel.tick()

    assert.ok(viewEmpty(panel, 'review'), '退回之后待确认为空')
    clickView(panel, 'done')
    assert.deepEqual(renderedRowTitles(panel), [], '退回 ≠ 完成：已完成里不许出现它')
    assert.equal(server.board.find((t) => t.id === 't_review').status, 'doing', '退回只清完成声明，状态不动')
  } finally {
    restore()
  }
})

test('the workspace filter stacks on top of the view', async () => {
  const registry = [
    { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
    { workspaceId: 'w_2', title: '项目乙', path: '/work/b' },
  ]
  const { panel, restore } = await mountQueues({
    registry,
    tasks: [
      detailTask({ id: 't_a', title: '甲的在做', workspaceId: 'w_1' }),
      detailTask({ id: 't_b', title: '乙的在做', workspaceId: 'w_2' }),
      reviewTask({ id: 't_ra', title: '甲的等确认', workspaceId: 'w_1' }),
      reviewTask({ id: 't_rb', title: '乙的等确认', workspaceId: 'w_2' }),
      doneTask({ id: 't_da', title: '甲的已完成', workspaceId: 'w_1' }),
      doneTask({ id: 't_db', title: '乙的已完成', workspaceId: 'w_2' }),
    ],
    proposals: [],
  })
  /** 顶栏工作区筛选：`全部` / `未安排` / 具体工作区。 */
  const topBar = () => {
    const select = panel.draw().hosts.find((n) => n.type === 'select'
      && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === '__none__'))
    assert.ok(select, '顶栏工作区筛选不见了')
    return select
  }
  const pick = (key, workspaceId) => {
    clickView(panel, key)
    topBar().props.onChange({ target: { value: workspaceId } })
    return renderedRowTitles(panel)
  }
  /** 只切视图，不动筛选。 */
  const switchTo = (key) => {
    clickView(panel, key)
    return renderedRowTitles(panel)
  }
  try {
    // 四档视图 × 三个筛选档：三档筛选正交地叠在每一个视图上。
    assert.deepEqual(pick('active', ''), ['甲的在做', '乙的在做'])
    assert.deepEqual(pick('active', 'w_1'), ['甲的在做'])
    assert.deepEqual(pick('review', ''), ['甲的等确认', '乙的等确认'])
    assert.deepEqual(pick('review', 'w_2'), ['乙的等确认'], '待确认视图也要按工作区筛')
    assert.deepEqual(pick('done', ''), ['甲的已完成', '乙的已完成'])
    assert.deepEqual(pick('done', 'w_1'), ['甲的已完成'], '已完成视图也要按工作区筛')
    // 切到「未安排」：这三个视图里的条目都绑着工作区，一条都不该出来。
    assert.deepEqual(pick('review', '__none__'), [], '未安排筛选下待确认为空')
    // 视图切换不丢筛选：到现在筛选停在「未安排」，直接切到待确认，筛选仍是它。
    assert.equal(topBar().props.value, '__none__', '切视图不动筛选的值')
    assert.deepEqual(switchTo('review'), [], '筛选还是「未安排」时待确认仍为空')
    // 换回 `w_2`：还是那一条——筛选和视图是两件分开的事。
    assert.deepEqual(pick('review', 'w_2'), ['乙的等确认'], '切视图之后筛选照样生效')
    assert.deepEqual(switchTo('done'), ['乙的已完成'], '筛选留着，视图换了')
  } finally {
    restore()
  }
})

test('the current view survives a reload through localStorage', async () => {
  const { readStoredView, writeStoredView, VIEW_KEYS } = await helpers()
  assert.deepEqual([...VIEW_KEYS], ['active', 'queue', 'review', 'done', 'week'])
  const realWindow = globalThis.window
  const store = new Map()
  globalThis.window = {
    ...realWindow,
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, value) },
    },
  }
  try {
    assert.equal(readStoredView(), 'active', '默认视图是进行中')
    writeStoredView('review')
    assert.equal(store.get('dsh-tasks.view'), 'review', '键名必须是 dsh-tasks.view')
    assert.equal(readStoredView(), 'review')
    // 存档里是个不认识的视图（版本回退 / 手工改过）：回落成进行中，不抛。
    store.set('dsh-tasks.view', 'nope')
    assert.equal(readStoredView(), 'active')
  } finally {
    globalThis.window = realWindow
  }

  // 面板真的从 localStorage 起手：记住「待确认」，挂载后直接就在那一档。
  const panel = await mountPanel()
  const server = serveQueues({ tasks: [reviewTask()], proposals: [] })
  const realFetch = globalThis.fetch
  const saved = globalThis.window
  const keep = new Map([['dsh-tasks.view', 'review']])
  globalThis.window = {
    ...saved,
    localStorage: { getItem: (k) => (keep.has(k) ? keep.get(k) : null), setItem: (k, v) => { keep.set(k, v) } },
  }
  globalThis.fetch = server.fetchStub
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    assert.deepEqual(viewTabs(panel).filter((tab) => tab.active).map((tab) => tab.key), ['review'], '记住的视图要生效')
    assert.deepEqual(renderedRowTitles(panel), ['等确认的'])
    // 切一档：写回同一个键。
    clickView(panel, 'done')
    assert.equal(keep.get('dsh-tasks.view'), 'done', '切换视图要写进 localStorage')
  } finally {
    globalThis.fetch = realFetch
    globalThis.window = saved
  }
})

test('getQueueView splits the board into the four views', async () => {
  const { getQueueView } = await helpers()
  assert.equal(typeof getQueueView, 'function', 'bundle 必须导出 getQueueView')
  const tasks = [
    detailTask({ id: 'open', status: 'open' }),
    detailTask({ id: 'doing', status: 'doing' }),
    reviewTask({ id: 'pending' }),
    doneTask({ id: 'done' }),
    detailTask({ id: 'cancelled', status: 'cancelled' }),
    // 旧数据 / Host 的边界：`review` 在但 `pending` 是假的，不算待确认。
    detailTask({ id: 'stale', status: 'doing', review: { pending: false, summary: '' } }),
    // 已经是 done 却还挂着 review（不该发生，但真发生了也只能进已完成）。
    doneTask({ id: 'done_with_review', review: { pending: true, summary: '旧声明' } }),
  ]
  const view = (key) => getQueueView(tasks, key).map((t) => t.id)
  assert.deepEqual(view('active'), ['open', 'doing', 'stale'])
  assert.deepEqual(view('review'), ['pending'])
  assert.deepEqual(view('done'), ['done', 'done_with_review'])
  // 坏输入不抛：面板在没有数据时也会渲染一次。
  for (const key of ['active', 'queue', 'review', 'done', 'nope']) {
    assert.deepEqual(getQueueView(undefined, key), [])
    assert.deepEqual(getQueueView([null, 42], key), [])
  }
})

test('the two counts on the tabs come from the same split as the views', async () => {
  const { getQueueView } = await helpers()
  const tasks = [detailTask({ id: 'a' }), reviewTask(), reviewTask({ id: 't_review2' }), doneTask()]
  assert.equal(getQueueView(tasks, 'review').length, 2, '徽标上的数就是视图里的行数')
  assert.equal(getQueueView(tasks, 'done').length, 1)
})

test('a failed 「确认完成」 is reported on the error banner, not swallowed', async () => {
  const { panel, server, restore } = await mountQueues({ tasks: [reviewTask()], proposals: [] })
  const failing = server.fetchStub
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/confirm')) {
      return { ok: false, status: 500, json: async () => ({ ok: false, error: { code: 'internal', message: 'confirm-broken' } }) }
    }
    return failing(url, init)
  }
  try {
    clickView(panel, 'review')
    await queueButton(panel, 't_review', '确认完成').props.onClick()
    await panel.tick()
    await panel.tick()
    const alerts = alertTexts(panel.draw())
    assert.equal(alerts.length, 1, `失败的确认必须看得见：${JSON.stringify(alerts)}`)
    assert.match(alerts[0], /confirm-broken/)
    // 没确认成功：它还在待确认里，没进已完成。
    assert.ok(panel.draw().hosts.some((n) => n.props?.['data-queue'] === 't_review'), '失败之后它仍该待确认')
  } finally {
    restore()
  }
})

test('the 「待创建」 view keeps proposals out of the workspace filter', async () => {
  // 视图与筛选正交：工作区筛选筛的是工作项，提案不在其中（提案还没有工作项
  // 的身份）。所以筛到某个工作区时，待创建里的提案照常全部可见。
  const registry = [{ workspaceId: 'w_1', title: '项目甲', path: '/work/a' }]
  const { panel, restore } = await mountQueues({
    registry,
    tasks: [detailTask({ id: 't_a', title: '甲的在做', workspaceId: 'w_1' })],
    proposals: [pendingProposal()],
  })
  try {
    clickView(panel, 'queue')
    const select = panel.draw().hosts.find((n) => n.type === 'select'
      && (n.children ?? []).flat().some((c) => c?.type === 'option' && c.props?.value === '__none__'))
    select.props.onChange({ target: { value: 'w_1' } })
    assert.ok(proposalRow(panel, 'p_1'), '筛到某个工作区时，待创建里的提案仍要看得到')
  } finally {
    restore()
  }
})

test('an empty view says so, and a view with items says nothing', async () => {
  const { panel, restore } = await mountQueues({ tasks: [detailTask({ id: 't_active', title: '在做的' })], proposals: [] })
  try {
    // 待创建与待确认都是空的：各占位置说一句，而不是一片空白。
    clickView(panel, 'queue')
    const queueEmpty = viewEmpty(panel, 'queue')
    assert.ok(queueEmpty, '空着的待创建要给一句空态')
    assert.match(flattenText(queueEmpty), /提案|待创建/)
    clickView(panel, 'review')
    assert.ok(viewEmpty(panel, 'review'), '空着的待确认要给一句空态')
    // 有内容的视图不渲染空态。
    clickView(panel, 'active')
    assert.equal(viewEmpty(panel, 'active'), undefined)
    assert.deepEqual(renderedRowTitles(panel), ['在做的'])
  } finally {
    restore()
  }
})

// --------------------------------- v2 Task 3: 面板 ↔ Host 的路径真的对得上
//
// 上面那些用例里的后端是假替身：它们只证明面板**发了**某个路径。这一条把
// `lib/routes.js` 的真身挂到一个端口上，让面板直接对着它点——路径、查询参数、
// 请求体的形状只要差一个字符，这里就红。

/**
 * 等一**趟**异步读完写回面板：`run()` 是先写后读，`busy` 只裹住写那一下，
 * 放开之后**读**还在飞（真的 HTTP 比假替身慢）。所以这里盯的是"面板上的数据
 * 真的换了"——给一个观察者，轮到它满足为止。
 *
 * 只数 tick 会在读回来之前就断言，那正是这个用例第一版踩的坑。
 */
async function untilObserved(panel, observed, why, budget = 600) {
  for (let at = 0; at < budget; at += 1) {
    await panel.tick()
    if (await observed()) return
  }
  assert.fail(why)
}

test('the queue buttons speak to the real surface: accept creates an item, confirm closes it', async () => {
  const { createServer } = await import('node:http')
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { createStore } = await import('../lib/store.js')
  const { createService } = await import('../lib/service.js')
  const { createRoutes } = await import('../lib/routes.js')

  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-client-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  // 一条已经开工、代理声明做完了的工作项，外加一条待创建提案。
  const claimed = await service.create({ title: '等确认的那件', workspaceId: 'w_1' })
  await service.claimComplete(claimed.id, { sessionId: 'sess-review-abcdef', summary: '会话里说改好了' })
  const proposal = await service.propose({ title: '提案来的那件', reason: '要来回几轮', sessionId: 'sess-prop-abcdef12' })

  const route = createRoutes({ service, logger: { warn() {} } })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const realFetch = globalThis.fetch

  const panel = await mountPanel()
  globalThis.fetch = (url, init) => {
    const target = String(url)
    // 面板发的是文档相对路径 `api/dsh-tasks/…`，Node 的 fetch 不认；换成真 origin。
    const prefix = 'api/dsh-tasks'
    const at = target.indexOf(prefix)
    return realFetch(at === -1 ? target : `${origin}${route.path}${target.slice(at + prefix.length)}`, init)
  }
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    await panel.tick()

    // 1) 「待确认」：真后端说它有一条，行上有两个按钮。
    clickView(panel, 'review')
    assert.deepEqual(renderedRowTitles(panel), ['等确认的那件'])
    assert.match(flattenText(panel.draw().hosts.find((n) => n.props?.['data-queue'] === claimed.id)), /会话里说改好了/)

    // 2) 点「退回」：真后端该清掉 review，状态还是 doing。
    await panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-reject'] === claimed.id).props.onClick()
    // `run()` 里先写后读，两步都是真的 HTTP：等面板上那条的 review 真的没了。
    await untilObserved(panel, () => panel.currentPanelState()[0]?.[0]?.review === null, '退回之后面板没有重读')
    const afterReject = await service.get(claimed.id)
    assert.equal(afterReject.review, null, '退回之后完成声明要被清掉')
    assert.notEqual(afterReject.status, 'done', '退回不是完成')

    // 3) 另一条：代理声明做完了，点「确认完成」——真后端该把它变成 done 并清空 review。
    //
    // 用**新的一条**而不是把上一条再声明一次：面板只在一次写之后重读，换视图
    // 本身不发请求（这是有意的，见 v0 的「切换筛选不发请求」）。新的一条在第一
    // 次读回来时就已经是 review.pending，正好演练"那条闸门"。
    const claimed2 = await service.create({ title: '第二条等确认的', workspaceId: 'w_1' })
    await service.claimComplete(claimed2.id, { sessionId: 'sess-review-fedcba', summary: '这条也改好了' })
    // 触发一次面板重读：接受一条新提案会走 `run()` → `reload()`。
    const kick = await service.propose({ title: '顺便的一条', reason: '触发重读' })
    const before = panel.currentPanelState()[1]?.map((p) => p.id) ?? []
    clickView(panel, 'queue')
    // 面板手里的那份提案列表是上一次 reload 读的，**新提的那条还不在里面**：
    // 所以用它来"触发重读"点不到。这里接受的是面板已经认识的那一条，新提的
    // 那条就是重读要带回来的新数据。
    const known = [...panel.draw().hosts]
      .filter((n) => n.type === 'button' && typeof n.props?.['data-proposal-accept'] === 'string')
      .at(-1)
    assert.ok(known, `待创建里没有可接受的提案：面板拿着 ${JSON.stringify(before)}，新提的是 ${kick.id}`)
    await known.props.onClick()
    // 这一趟写完之后面板会重读：等它带回来刚提的那条提案。
    await untilObserved(panel, () => (panel.currentPanelState()[1] ?? []).some((p) => p.id === kick.id), '接受提案之后面板没有重读')
    clickView(panel, 'review')
    assert.deepEqual(renderedRowTitles(panel), ['第二条等确认的'])
    await panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-confirm'] === claimed2.id).props.onClick()
    await untilObserved(panel, () => panel.currentPanelState()[0]?.find((t) => t.id === claimed2.id)?.status === 'done', '确认之后面板没有重读')
    const afterConfirm = await service.get(claimed2.id)
    assert.equal(afterConfirm.status, 'done', '确认完成之后才是 done')
    assert.equal(afterConfirm.review, null, '确认之后 review 清空')
    // 面板上：待确认空了，已完成里有它。
    assert.ok(viewEmpty(panel, 'review'), '确认之后待确认为空')
    clickView(panel, 'done')
    assert.ok(renderedRowTitles(panel).includes('第二条等确认的'), `已完成里要有它：${JSON.stringify(renderedRowTitles(panel))}`)
    // 退回的那一条（第 2 步）不在已完成里：退回不是完成。
    assert.equal(renderedRowTitles(panel).includes('等确认的那件'), false, '退回的那条不许进已完成')

    // 4) 「待创建」：接受提案 → 真后端建出工作项，那条提案从面板上消失。
    clickView(panel, 'queue')
    const stillPending = panel.currentPanelState()[1] ?? []
    assert.ok(stillPending.some((p) => p.id === kick.id), '面板手里应当还有刚提的那条')
    const countBefore = (await service.list()).length
    const acceptButton = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-proposal-accept'] === kick.id)
    assert.ok(acceptButton, '待创建里要有那条提案的「接受」')
    await acceptButton.props.onClick()
    await untilObserved(panel, () => (panel.currentPanelState()[1] ?? []).every((p) => p.id !== kick.id), '接受提案之后面板没有重读')
    const all = await service.list()
    assert.equal(all.length, countBefore + 1, '接受提案之后要出现新工作项')
    const created = all.find((task) => task.title === '顺便的一条')
    assert.ok(created, '新工作项的标题就是提案的标题')
    assert.equal(created.createdBy, 'human', '提案变工作项的那一刻是人拍的板')
    assert.equal((await service.listProposals()).some((p) => p.id === kick.id), false, '接受之后那条提案不再挂着')
    assert.equal(proposalRow(panel, kick.id), undefined, '面板上的提案也消失了')
    // 一次操作两种变化：待创建少一条，工作项列表多一条。
    clickView(panel, 'active')
    assert.ok(renderedRowTitles(panel).includes('顺便的一条'), `接受之后要出现新工作项：${JSON.stringify(renderedRowTitles(panel))}`)
    assert.deepEqual(alertTexts(panel.draw()), [], '一路都该成功，不该弹错误')
  } finally {
    globalThis.fetch = realFetch
    await new Promise((resolve) => server.close(resolve))
  }
})

// ------------------------ v2 Task 5: 会话头按钮与「把这段对话挂到工作项」页签
//
// 这一块是**会话域**的，两处宿主契约都按源码抄：
//
//  - `conversation.session.header.actions`：组件 props 里直接有 `sessionId`；
//  - `sidebar.right.pane.tab`：组件**唯一的实参**是 `useTabInfo`，
//    `sessionId` 在 `useTabInfo().sessionId`，不在 props 里。
//
// 每一步都要能静默降级：`sidebarRight` / `sidebarRightTabs` 是两项可选能力，
// 缺一项少注册一项，缺两项什么都不注册，插件其余功能照常。

const TAB_ID = 'dsh-tasks/panel'
const TAB_KIND = 'dsh-tasks'
const HEADER_SLOT = 'conversation.session.header.actions'
const TAB_SLOT = 'sidebar.right.pane.tab'
const LINK_SESSION_ID = 'sess-header-0123456789'

/**
 * `apply` 一次的记录：都注册了什么、按钮打开了什么、页签定义长什么样。
 *
 * 与 `mountPanel` 不同，这里**不渲染**主面板——要观察的是注册本身。
 */
async function applyPlugin({ services = undefined, locale = 'zh', react = undefined } = {}) {
  const spec = await loadBundle()
  // 组件引用的 `h` / hooks 是**注册那一刻**拿到的：要观察渲染，就得让 `apply`
  // 用 `mountPanel` 那套会记账的 React 替身（默认那套什么也不记）。
  const plugin = spec.factory(() => react ?? makeReact())
  const slots = []
  const opened = []
  const definitions = []
  const ctx = {
    locale: {
      register: () => () => {},
      getLocale: () => ({ active: locale }),
      subscribe: () => () => {},
    },
    effect: (fn) => { const dispose = fn(); return dispose ?? (() => {}) },
    slots: {
      // 宿主只在槽位存在时才调用注册函数；这个 fake 每个槽位都当场跑一遍，
      // 于是 `registrations` 上就多了属于新槽位的两条。
      inject: (_name, fn) => { fn(); return () => {} },
      register: (slotSpec, component) => { slots.push({ name: slotSpec?.name, spec: slotSpec, component }); return () => {} },
    },
  }
  // 两个可选能力经 `service(ctx, name)` 读到：在 ctx 上按名字放，`get` 照答。
  // `openTab` 包一层，把调用记下来（宿主的真实收益在浏览器里才看得见）。
  if (services?.sidebarRight !== undefined) {
    ctx.sidebarRight = {
      ...services.sidebarRight,
      openTab: (kind, options) => { opened.push({ kind, options }) },
    }
  }
  if (services?.sidebarRightTabs !== undefined) {
    ctx.sidebarRightTabs = {
      register: (definition) => { definitions.push(definition); return () => {} },
    }
  }
  // 其余浏览器服务（`sessions`：挂会话时靠它读这份对话的 cwd）原样挂上，
  // `service(ctx, name)` 就能在点击那一刻读到它。
  for (const [name, value] of Object.entries(services ?? {})) {
    if (name === 'sidebarRight' || name === 'sidebarRightTabs') continue
    ctx[name] = value
  }
  // 宿主能力可能**晚于**本插件出现：`ctx.inject` 就是等它的机制。这里的替身
  // 当场能就绪就当场跑，否则挂起，由用例在"能力出现后"调 `flush()`。
  const waiting = []
  ctx.inject = (deps, run) => {
    const ready = () => deps.every((name) => ctx[name] !== undefined)
    if (ready()) run(ctx)
    else waiting.push({ deps, run })
  }
  const flush = () => {
    for (let index = waiting.length - 1; index >= 0; index -= 1) {
      const entry = waiting[index]
      if (!entry.deps.every((name) => ctx[name] !== undefined)) continue
      waiting.splice(index, 1)
      entry.run(ctx)
    }
  }
  ctx.get = (name) => ctx[name]
  plugin.apply(ctx)
  return { slots, opened, definitions, ctx, flush }
}

/** 宿主给页签的 `useTabInfo()` 的形状（只抄这一块读的字段）。 */
const tabInfo = (sessionId) => ({ sessionId, tab: { id: 'tab_1', kind: TAB_KIND, navigation: {} } })

/**
 * 一个小挂载 helper：把**任意一个**宿主组件渲染进 `mountPanel` 的 React
 * 替身里，拿到扁平文本与 `fetch` 调用。
 *
 * 会话头与页签 body 各是一棵树：宿主传的实参不同（前者是 props，后者是
 * `useTabInfo`），所以这里只负责"渲染一个元素 + 跑它的 effect"。
 */
async function mountElement(element, panel = undefined) {
  panel = panel ?? await mountPanel()
  // 挂载 = 渲染一次 + 跑一次 effect（React 的 mount 顺序），再等读回来落到 state
  // 上。之后每次 `text()` / `draw()` 都重渲染并**替换**结果：几次渲染不能拼在
  // 一起，否则每读一次文本就多长一份。
  panel.renderElement(element)
  panel.mountEffects()
  await panel.tick()
  await panel.tick()
  // 读回来的数据落在 state 上之后写的那一版，`text()` / `draw()` 读到的就是它
  // （与 `refresh()` 同一个道理：事件、promise 之后要再渲染一次才看得见）。
  const draw = () => panel.renderElement(element)
  return {
    panel,
    host: draw,
    // 直接拼 `flatten` 收上来的文本：`hosts` 里每个节点还把子孙挂在
    // `children` 上，再包一层 `flattenText` 会把整棵树数两遍。
    text: () => draw().text.join(''),
    draw,
  }
}

/** 装一个会记账的假后端：`GET /list?status=active` 回这份工作项。 */
function serveLinkBoard(tasks, registry = LINK_REGISTRY) {
  const calls = []
  // 记真的：挂上之后重读，那一行要带着这个会话回来（Host 就是这么答的）。
  let board = tasks.slice()
  const fetchStub = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push({ url: String(url), method, body: init?.body === undefined ? undefined : JSON.parse(init.body) })
    // 工作区注册表：行上显示的是名字，不是 id。
    if (method === 'GET' && String(url).endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    if (method === 'GET') return { ok: true, status: 200, json: async () => ({ ok: true, data: board }) }
    if (String(url).includes('/link-session')) {
      const id = decodeURIComponent(/[?&]id=([^&]*)/.exec(String(url))?.[1] ?? '')
      const body = init?.body === undefined ? {} : JSON.parse(init.body)
      board = board.map((task) => (task.id === id
        ? { ...task, sessions: [...(task.sessions ?? []), { sessionId: body.sessionId, at: 1, kind: 'link' }] }
        : task))
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
  }
  return { calls, fetchStub, writes: () => calls.filter((c) => c.method !== 'GET') }
}

const LINK_REGISTRY = [{ workspaceId: 'w_1', title: '项目甲', path: '/work/a' }]

const LINK_BOARD = [
  detailTask({ id: 't_link_a', title: '修登录', workspaceId: 'w_1', sessions: [] }),
  detailTask({ id: 't_link_b', title: '写文档', workspaceId: '', sessions: [] }),
  // 已完成的与已取消的**不该**出现在「挂到哪一条」里。
  doneTask({ id: 't_link_done', title: '早做完的', workspaceId: 'w_1', sessions: [] }),
  detailTask({ id: 't_link_cx', title: '取消了的', status: 'cancelled', workspaceId: 'w_1', sessions: [] }),
]

/** 页签 body 的那一棵树（宿主用 `useTabInfo` 调用）。 */
async function mountTabBody({ tab = undefined, fetchStub = undefined, services = undefined } = {}) {
  const { slots, panel } = await applyWithPanelReact({
    // `services` 额外挂上浏览器服务（`sessions`：挂会话时要靠它算这份对话的工作区）。
    services: { sidebarRightTabs: {}, sidebarRight: { openTab: () => {} }, ...(services ?? {}) },
  })
  const registration = slots.find((r) => r.name === TAB_SLOT)
  assert.ok(registration, '右侧栏页签没注册 body')
  // 宿主把它当作组件渲染（`<LinkPanel useTabInfo/>` 那一层），所以这里也包一层
  // 元素：直接调用组件函数拿到的是它的返回值，hook 一次也不会跑。
  const useTabInfo = () => {
    if (tab === undefined) throw new Error('sidebarRight: tab is not committed in session')
    return tab
  }
  // 宿主把页签 body 当组件渲染，`useTabInfo` 走的是它的第一实参。替身里
  // `flatten` 只传 `node.type(node.props)`，所以把它挂在 props 上、由一个
  // 薄壳原样转发成实参——渲染路径仍然经过 `LinkPanel` 本身。
  // `flatten` only ever calls `node.type(node.props)`, so the first argument the
  // host passes (`useTabInfo`) travels in props and a thin shell hands it back
  // out as a **component element**: the walk must enter `LinkPanel` itself for
  // its hooks to run against a table (like any other function component).
  // 组件元素上直接带上 `useTabInfo`：`flatten` 会把它作为 props 传进 `LinkPanel`，
  // 而 `LinkPanel` 两种形状都认（实参 / props.useTabInfo）。
  const shell = (props) => ({ type: props.component, key: 'tab', props: { useTabInfo: props.useTabInfo }, children: [] })
  const rendered = {
    type: shell,
    key: 'tab',
    props: { component: registration.component, useTabInfo },
    children: [],
  }
  const realFetch = globalThis.fetch
  if (fetchStub !== undefined) globalThis.fetch = fetchStub
  try {
    const view = await mountElement(rendered, panel)
    return { ...view, restore: () => { globalThis.fetch = realFetch } }
  } catch (reason) {
    globalThis.fetch = realFetch
    throw reason
  }
}

/**
 * 让 `apply` 用**会记账的 React 替身**注册组件，再把注册结果交出来。
 *
 * `mountPanel` 的那套替身只能在它自己里面造：注册时传进去的 `h` / hooks 就是
 * 从此跟着那个组件一辈子的那一份。所以这里先挂一个面板，拿到它的 React，
 * 再用同一个 React 重新 `apply` 一次——注册表里的组件于是会真的按 hook 表渲染，
 * 也能被 `renderElement` 走进。
 */
async function applyWithPanelReact({ services = undefined, locale = 'zh' } = {}) {
  const probe = await mountPanel({ locale })
  return { ...(await applyPlugin({ services, locale, react: probe.React })), panel: probe, react: probe.React }
}

test('with both host services, one header button and one tab are registered', async () => {
  const { slots, definitions } = await applyPlugin({
    services: { sidebarRight: { openTab: () => {} }, sidebarRightTabs: {} },
  })
  const headers = slots.filter((r) => r.name === HEADER_SLOT)
  assert.equal(headers.length, 1, `会话头按钮应当注册 1 个，实际 ${headers.length}`)
  assert.equal(typeof headers[0].spec.id, 'string', '会话头要一个稳定的 id')
  assert.equal(typeof headers[0].component, 'function')

  assert.equal(definitions.length, 1, '页签类型应当注册 1 个')
  const definition = definitions[0]
  assert.equal(definition.id, TAB_ID)
  assert.equal(definition.kind, TAB_KIND, `kind 必须是 ${TAB_KIND}，会话头按钮要按它开页签`)
  assert.equal(typeof definition.title, 'function', 'title 必须是函数，语言切换才能生效')
  assert.equal(definition.title(), '工作项')
  assert.deepEqual(definition.guide.map((entry) => entry.id), ['tasks'])
  assert.deepEqual(definition.guide.map((entry) => entry.title()), ['工作项'])
  assert.equal(typeof definition.guide[0].description(), 'string')
  assert.notEqual(definition.guide[0].description(), '')

  const bodies = slots.filter((r) => r.name === TAB_SLOT)
  assert.equal(bodies.length, 1, '页签 body 应当注册 1 个')
  assert.equal(bodies[0].spec.key, TAB_ID, 'body 的 key 就是页签类型的 id')
  assert.equal(typeof bodies[0].component, 'function')
})

test('without sidebarRight the header button still registers and falls back to the board', async () => {
  // 回归：按钮曾经因为"注册那一刻 sidebarRight 还不在"而**永久消失**。
  // 现在无条件注册；没有右侧栏就打开主面板——按钮写"工作项"，就该到工作项去。
  const selected = []
  const { slots, definitions, ctx } = await applyPlugin({ services: { sidebarRightTabs: {} } })
  ctx.layout = { selectPanel: (id) => { selected.push(id) } }
  const header = slots.find((r) => r.name === HEADER_SLOT)
  assert.ok(header, '没有 sidebarRight 也必须注册会话头按钮')
  header.component({ sessionId: LINK_SESSION_ID }).props.onClick()
  assert.deepEqual(selected, ['dsh-tasks/tasks'], '没有右侧栏时点它就打开主面板')
  // 页签是另一项能力：它还在。
  assert.equal(definitions.length, 1, '少了 sidebarRight 不该连页签一起丢')
  assert.equal(slots.filter((r) => r.name === TAB_SLOT).length, 1)
})

test('a sidebar service that arrives after apply still registers the tab', async () => {
  // 用户实际遇到的场景：本插件比 ui-sidebar-right 先激活，那一刻能力是 undefined。
  // 一次性的快照会让页签永远不出现；`ctx.inject` 等它出现。
  const { slots, definitions, ctx, flush } = await applyPlugin({ services: {} })
  assert.equal(definitions.length, 0, '能力不在时先不注册')
  ctx.sidebarRightTabs = { register: (definition) => { definitions.push(definition); return () => {} } }
  ctx.slots = {
    inject: (_name, fn) => { fn(); return () => {} },
    register: (slotSpec) => { slots.push({ name: slotSpec?.name, spec: slotSpec }); return () => {} },
  }
  flush()
  assert.equal(definitions.length, 1, '能力晚到也要把页签类型注册上')
  assert.equal(slots.filter((r) => r.name === TAB_SLOT).length, 1, 'body 与类型同生共死')
})

test('without sidebarRightTabs the tab is not registered, and nothing throws', async () => {
  const { slots, definitions } = await applyPlugin({ services: { sidebarRight: { openTab: () => {} } } })
  assert.equal(definitions.length, 0, '没有 sidebarRightTabs 就不该注册页签类型')
  assert.equal(slots.filter((r) => r.name === TAB_SLOT).length, 0, '没有页签类型就不能注册 body')
  // 会话头是另一项能力：它还在。
  assert.equal(slots.filter((r) => r.name === HEADER_SLOT).length, 1, '少了 sidebarRightTabs 不该连按钮一起丢')
})

test('with neither host service the tab stays out but the header button and board still apply', async () => {
  const spec = await loadBundle()
  const plugin = spec.factory(() => makeReact())
  const ctx = makeCtx()
  assert.doesNotThrow(() => plugin.apply(ctx), '精简组合里不许抛')
  const names = ctx.registrations.map((r) => r.spec.name)
  assert.equal(names.includes(TAB_SLOT), false, '没有页签能力就不注册 body')
  assert.ok(names.includes(HEADER_SLOT), '会话头按钮无条件注册（点它退到主面板）')
  assert.ok(names.includes('main'), '主面板照常注册')
  assert.ok(names.includes('sidebar.panellist'), '侧栏入口照常注册')
})

test('the header button opens the dsh-tasks tab', async () => {
  const { slots, opened } = await applyPlugin({
    services: { sidebarRight: { openTab: () => {} }, sidebarRightTabs: {} },
  })
  const button = slots.find((r) => r.name === HEADER_SLOT).component({ sessionId: LINK_SESSION_ID })
  // 会话头就那么窄：一个带文案、可点、读屏认得出的按钮。
  assert.equal(button.type, 'button')
  assert.equal(textOfNode(button), '工作项')
  assert.equal(typeof button.props.title, 'string', '要有 title')
  assert.notEqual(button.props.title, '', 'title 不能是空的')
  assert.equal(typeof button.props['aria-label'], 'string')
  assert.notEqual(button.props['aria-label'], '', '要有 aria-label')
  assert.doesNotThrow(() => button.props.onClick())
  assert.equal(opened.length, 1, '点一下只开一次')
  assert.equal(opened[0].kind, TAB_KIND, `应当打开 ${TAB_KIND} 页签`)
})

test('a throwing openTab cannot escape the header button', async () => {
  // 边缘情况：宿主的 `openTab` 在会话还没恢复时可能抛。按钮不能把整个会话头
  // 一起带下去。
  const { slots } = await applyPlugin({
    services: { sidebarRight: { openTab: () => { throw new Error('no session') } }, sidebarRightTabs: {} },
  })
  const button = slots.find((r) => r.name === HEADER_SLOT).component({ sessionId: LINK_SESSION_ID })
  assert.doesNotThrow(() => button.props.onClick())
})

test('the link panel lists active work items with their workspace and a link button', async () => {
  const server = serveLinkBoard(LINK_BOARD)
  const view = await mountTabBody({ tab: tabInfo(LINK_SESSION_ID), fetchStub: server.fetchStub })
  try {
    const text = view.text()
    assert.match(text, /把这段对话挂到工作项/, `要有标题：${text}`)
    assert.match(text, /修登录/, `要列出工作项标题：${JSON.stringify(text)}`)
    assert.match(text, /写文档/, '要列出每一条')
    // 工作区：绑了工作区的显示注册表里的名字，没绑的说「待安排」。
    assert.match(text, /项目甲/, '要显示工作区名')
    assert.match(text, /待安排/, '未绑工作区的行要说清')
    // 会话 id 前 8 位在底部，好让人确认挂的是哪个对话。
    assert.match(text, /sess-hea/, '底部要显示当前 sessionId 的前 8 位')
    assert.doesNotMatch(text, /sess-header-0123456789/, '只显示前 8 位')
    const listCall = server.calls.find((c) => c.method === 'GET')
    assert.ok(listCall, '要真的去读工作项')
    // `GET /list?status=` 是精确匹配四个状态之一，没有 `active` 这个值：传了它
    // 只会稳定地拿到空列表。所以这里读整份、客户端再挑出进行中的。
    assert.match(listCall.url, /\/list(\?|$)/)
    assert.doesNotMatch(listCall.url, /status=active/, `不许发一个不存在 status 值：${listCall.url}`)
    // 已完成的与已取消的不在列表里。
    assert.doesNotMatch(text, /早做完的/, '已完成的不该出现在挂载列表里')
    assert.doesNotMatch(text, /取消了的/, '已取消的不该出现在挂载列表里')
    const buttons = view.draw().hosts.filter((n) => n.type === 'button' && textOfNode(n) === '挂到这')
    assert.equal(buttons.length, 2, '每条进行中的工作项一个「挂到这」')
  } finally {
    view.restore()
  }
})

test('clicking 「挂到这」 POSTs /link-session with the current sessionId', async () => {
  const server = serveLinkBoard(LINK_BOARD)
  const view = await mountTabBody({ tab: tabInfo(LINK_SESSION_ID), fetchStub: server.fetchStub })
  try {
    const button = view.draw().hosts.find((n) => n.type === 'button'
      && n.props?.['data-link'] === 't_link_a')
    assert.ok(button, '第一条没有「挂到这」')
    assert.equal(textOfNode(button), '挂到这')
    await button.props.onClick()
    await view.panel.tick()
    await view.panel.tick()
    const writes = server.writes()
    assert.equal(writes.length, 1, `应当只发一次写：${JSON.stringify(writes)}`)
    assert.equal(writes[0].method, 'POST')
    assert.match(writes[0].url, /\/link-session\?id=t_link_a$/, `路径不对：${writes[0].url}`)
    assert.deepEqual(writes[0].body, { sessionId: LINK_SESSION_ID }, 'body 要带当前会话 id')
    // 挂上了：那一行变成「取消挂」——挂错了要能在这里摘下来（以前它是禁用的
    // 「已挂」，挂上去之后就下不来了）。
    const after = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')
    assert.equal(textOfNode(after), '取消挂')
    assert.notEqual(after.props.disabled, true, '挂上之后要能取消')
  } finally {
    view.restore()
  }
})

test('a work item that already has this session offers 「取消挂」, not a dead 「已挂」', async () => {
  // 这条以前钉的是「已挂 + disabled」。用户报的正是那个缺口：挂上之后没法取消。
  // 所以现在它钉的是反面：同一个位置要有可点的「取消挂」。
  const already = detailTask({
    id: 't_link_c',
    title: '早挂过的',
    workspaceId: 'w_1',
    sessions: [{ sessionId: LINK_SESSION_ID, at: 1700000000000, kind: 'link' }],
  })
  const server = serveLinkBoard([already])
  const view = await mountTabBody({ tab: tabInfo(LINK_SESSION_ID), fetchStub: server.fetchStub })
  try {
    const button = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_c')
    assert.ok(button, '那一行没有按钮位')
    assert.equal(textOfNode(button), '取消挂')
    assert.notEqual(button.props.disabled, true, '已挂的行不许是点了没反应的那种')
    assert.equal(button.props['aria-label'], '取消挂', '读屏读到的也是「取消挂」')
  } finally {
    view.restore()
  }
})

test('with no work items the panel says so instead of rendering nothing', async () => {
  const server = serveLinkBoard([])
  const view = await mountTabBody({ tab: tabInfo(LINK_SESSION_ID), fetchStub: server.fetchStub })
  try {
    assert.match(view.text(), /还没有工作项/)
  } finally {
    view.restore()
  }
})

test('without a sessionId the panel says it cannot tell, and does not throw', async () => {
  // 两种拿不到：`useTabInfo` 还没提交（抛），和它答得出但没有 `sessionId`。
  const thrown = await mountTabBody({ tab: undefined })
  assert.match(thrown.text(), /无法确定当前会话/, '拿不到会话要说清，而不是崩')
  assert.doesNotThrow(() => thrown.text())

  const empty = await mountTabBody({ tab: {} })
  assert.match(empty.text(), /无法确定当前会话/)
  assert.equal(
    empty.draw().hosts.filter((n) => n.type === 'button' && textOfNode(n) === '挂到这').length,
    0,
    '不知道挂哪个对话，就不该给出按钮',
  )
})

test('the link panel falls back to props.sessionId when useTabInfo is unavailable', async () => {
  const { slots, panel, react } = await applyWithPanelReact({ services: { sidebarRightTabs: {}, sidebarRight: { openTab: () => {} } } })
  // 没有 `useTabInfo`：只有 `props.sessionId` 这一条路。
  const body = react.createElement(slots.find((r) => r.name === TAB_SLOT).component, { sessionId: LINK_SESSION_ID })
  const server = serveLinkBoard(LINK_BOARD)
  const realFetch = globalThis.fetch
  globalThis.fetch = server.fetchStub
  try {
    const view = await mountElement(body, panel)
    assert.match(view.text(), /修登录/, '退回 props.sessionId 之后照常列出工作项')
    assert.match(view.text(), /sess-hea/, '要显示这个会话的前 8 位')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('linkRows keeps only work still in progress, capped at the limit', async () => {
  const { linkRows, LINK_LIMIT } = await helpers()
  const rows = linkRows([
    detailTask({ id: 'a', status: 'open' }),
    detailTask({ id: 'b', status: 'doing' }),
    reviewTask({ id: 'c' }),
    doneTask({ id: 'd' }),
    detailTask({ id: 'e', status: 'cancelled' }),
    null,
    42,
  ])
  assert.deepEqual(rows.map((t) => t.id), ['a', 'b'], '待确认 / 已完成 / 已取消都不该出现在这里')
  // 坏输入不抛：页签在没有数据时也会渲染一次。
  assert.deepEqual(linkRows(undefined), [])
  assert.deepEqual(linkRows([]), [])
  const many = Array.from({ length: LINK_LIMIT + 5 }, (_, i) => detailTask({ id: `t${i}` }))
  assert.equal(linkRows(many).length, LINK_LIMIT)
})

test('the link tab speaks to the real surface: the click lands a session on the item', async () => {
  // 假替身只证明"发了某个路径"。这一条把 `lib/routes.js` 的真身挂上，让页签
  // 直接对着它点：路径、查询参数、请求体差一个字符就红。
  const { createServer } = await import('node:http')
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { createStore } = await import('../lib/store.js')
  const { createService } = await import('../lib/service.js')
  const { createRoutes } = await import('../lib/routes.js')

  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-link-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  const target = await service.create({ title: '真后端要挂的那条' })
  const finished = await service.create({ title: '真后端已完成的' })
  await service.setStatus(finished.id, 'done')

  const route = createRoutes({ service, logger: { warn() {} } })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const realFetch = globalThis.fetch

  const { slots, panel, react } = await applyWithPanelReact({
    services: { sidebarRightTabs: {}, sidebarRight: { openTab: () => {} } },
  })
  // 页签 body 与宿主一样：组件元素 + `useTabInfo`。
  const body = react.createElement(slots.find((r) => r.name === TAB_SLOT).component, {
    useTabInfo: () => tabInfo(LINK_SESSION_ID),
  })
  globalThis.fetch = (url, init) => {
    const raw = String(url)
    const prefix = 'api/dsh-tasks'
    const at = raw.indexOf(prefix)
    return realFetch(at === -1 ? raw : `${origin}${route.path}${raw.slice(at + prefix.length)}`, init)
  }
  try {
    const view = await mountElement(body, panel)
    const text = view.text()
    assert.match(text, /真后端要挂的那条/, `真后端里那条进行中的要列出来：${text}`)
    assert.doesNotMatch(text, /真后端已完成的/, '已完成的不在挂载列表里')

    const button = view.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-link'] === target.id)
    assert.ok(button, '真后端那条没有「挂到这」')
    assert.equal(textOfNode(button), '挂到这')
    await button.props.onClick()
    await view.panel.tick()
    await view.panel.tick()
    await view.panel.tick()

    // 真后端上：这一条挂上了这个会话，时间线上记成一次 `linked`。
    const after = await service.get(target.id)
    assert.deepEqual(after.sessions.map((s) => s.sessionId), [LINK_SESSION_ID], '真后端的 sessions 里要有这个会话')
    assert.ok(after.activity.some((a) => a.kind === 'linked'), '挂在时间线上要有一条 linked')
    // 页面上：那一行变成「取消挂」且可点（取消那条用例见下面单独一条）。
    const rerendered = view.draw().hosts.find((n) => n.props?.['data-link'] === target.id)
    assert.equal(textOfNode(rerendered), '取消挂')
    assert.notEqual(rerendered.props.disabled, true)
  } finally {
    globalThis.fetch = realFetch
    await new Promise((resolve) => server.close(resolve))
  }
})

// ------------------------------------------------- v2: 取消挂载会话（两个入口）
//
// 挂上有了、取消没有，是用户报的那条缺口。两条入口都测：右侧栏页签里的那一
// 行、以及面板详情抽屉的会话区。两条入口都必须真的发出 `DELETE /unlink-session`
// 带着 sessionId，而且**不等 reload** 就先把界面改回来（与「改绑工作区立即
// 生效」同一条约定）。

/** 页签里「这段对话已经挂在这条工作项上」的那一行。 */
const linkedRow = (tasks, id, sessionId = LINK_SESSION_ID) => detailTask({
  id,
  title: id === 't_link_a' ? '修登录' : '写文档',
  workspaceId: 'w_1',
  sessions: [{ sessionId, at: 1700000000000, kind: 'link' }],
})

test('clicking 「取消挂」 in the tab row DELETEs /unlink-session and swaps that row back immediately', async () => {
  const server = serveLinkBoard([linkedRow(null, 't_link_a')])
  const view = await mountTabBody({ tab: tabInfo(LINK_SESSION_ID), fetchStub: server.fetchStub })
  try {
    const before = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')
    assert.equal(textOfNode(before), '取消挂', `已挂的行要能取消：${textOfNode(before)}`)
    assert.notEqual(before.props.disabled, true, '「取消挂」必须是可点的')

    // 先把后端那一边改掉，但不让它有机会被读到：点完只渲染一次——没有 reload
    // 的话界面只能靠本地那次改写。
    const pending = before.props.onClick()
    const readCount = () => server.calls.filter((c) => c.method === 'GET').length
    const readsBefore = readCount()
    // 点击之后的那一版（还没等 promise、也没等重读）：
    const immediate = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')
    const writes = server.writes()
    assert.equal(writes.length, 1, `应当只发一次写：${JSON.stringify(writes)}`)
    assert.equal(writes[0].method, 'DELETE')
    assert.match(writes[0].url, /\/unlink-session\?id=t_link_a$/, `路径不对：${writes[0].url}`)
    assert.deepEqual(writes[0].body, { sessionId: LINK_SESSION_ID }, 'body 要带要摘的会话 id')

    await pending
    await until(() => textOfNode(view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')) === '挂到这',
      '取消之后那一行没有自己变回「挂到这」')
    assert.equal(readCount(), readsBefore, '取消挂不靠重读把界面改回来')
    const after = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')
    assert.equal(textOfNode(after), '挂到这', `取消之后这一行要变回「挂到这」：${textOfNode(after)}`)
    assert.notEqual(after.props.disabled, true, '变回「挂到这」之后要能再挂上')
    // 那一行确实不再带着这个会话（本地改写，不是重读来的）。
    assert.deepEqual(server.writes().length, 1, '不该顺手再发一次挂上')
  } finally {
    view.restore()
  }
})

test('a failed unlink in the tab surfaces through the panel error, and the row stays linked', async () => {
  const server = serveLinkBoard([linkedRow(null, 't_link_a')])
  const outer = server.fetchStub
  const failing = async (url, init) => {
    if ((init?.method ?? 'GET') === 'DELETE') {
      return { ok: false, status: 500, json: async () => ({ ok: false, error: { code: 'internal', message: '服务器内部错误' } }) }
    }
    return outer(url, init)
  }
  const view = await mountTabBody({ tab: tabInfo(LINK_SESSION_ID), fetchStub: failing })
  try {
    const button = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')
    await button.props.onClick()
    await view.panel.tick()
    // 失败不能吞：错误条要说出来。
    assert.match(view.text(), /服务器内部错误/, `失败要报到错误条上：${view.text()}`)
    const after = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')
    assert.equal(textOfNode(after), '取消挂', '失败时这一行不能先假装已经摘掉了')
  } finally {
    view.restore()
  }
})

test('the detail drawer unlinks a session with its own small 「取消挂」 button', async () => {
  const task = detailTask({
    id: 't_1',
    sessions: [
      { sessionId: 'sess-abcdef123456', at: 1700000000000, kind: 'link' },
      { sessionId: 'sess-other-999', at: 1700000009000, kind: 'link' },
    ],
  })
  // 详情区走的是面板的 `run()`：写完那一次 reload 读回来的就是服务端的那一版，
  // 所以假后端也得把这个 DELETE 真的做掉（真的那一条用例在下面挂着真路由）。
  const { panel, restore } = await mountBoard([task])
  const realFetch = globalThis.fetch
  const server = { writes: [] }
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    if (method !== 'GET') {
      server.writes.push({
        method,
        target: String(url),
        body: init?.body === undefined ? undefined : JSON.parse(init.body),
      })
      const id = decodeURIComponent(/[?&]id=([^&]*)/.exec(String(url))?.[1] ?? '')
      const sessionId = init?.body === undefined ? undefined : JSON.parse(init.body).sessionId
      if (method === 'DELETE' && String(url).includes('/unlink-session') && id === task.id) {
        task.sessions = task.sessions.filter((entry) => entry.sessionId !== sessionId)
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) }
    }
    return realFetch(url, init)
  }
  try {
    expandRow(panel, 't_1')
    const block = () => findFirst(
      [{ type: 'div', props: {}, children: detailNodes(panel, 't_1') }],
      (n) => n.props?.['data-block'] === 'sessions',
    )
    const unlinkButtons = () => panel.draw().hosts.filter((n) => n.type === 'button'
      && n.props?.['data-unlink'] !== undefined)
    assert.deepEqual(unlinkButtons().map((n) => n.props['data-unlink']), ['sess-abcdef123456', 'sess-other-999'],
      '每条会话右边一个「取消挂」')
    assert.ok(unlinkButtons().every((n) => textOfNode(n) === '取消挂'), '按钮文案走字典')

    const target = unlinkButtons()[0]
    await target.props.onClick()
    await until(() => unlinkButtons().length === 1, '摘掉的那条没有从会话区消失')
    const writes = server.writes.filter((w) => w.method === 'DELETE')
    assert.equal(writes.length, 1, `应当只发一次删除：${JSON.stringify(server.writes)}`)
    assert.match(writes[0].target, /\/unlink-session\?id=t_1$/, `路径不对：${writes[0].target}`)
    assert.deepEqual(writes[0].body, { sessionId: 'sess-abcdef123456' }, 'body 要带这一条会话的 id')
    // 会话区里只剩另一条。
    assert.deepEqual(unlinkButtons().map((n) => n.props['data-unlink']), ['sess-other-999'],
      '摘掉的那条立刻从会话区消失')
    assert.match(flattenText(block()), /sess-oth/, '另一条还在')
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})

test('an unlink that fails in the drawer goes to the panel error strip', async () => {
  const task = detailTask({ id: 't_1', sessions: [{ sessionId: 'sess-abcdef123456', at: 1, kind: 'link' }] })
  const { panel, restore } = await mountBoard([task])
  try {
    // 让 DELETE 失败：重新挂一个只会失败的后端。
    const readStub = globalThis.fetch
    globalThis.fetch = async (url, init) => {
      if ((init?.method ?? 'GET') === 'DELETE') {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: { code: 'internal', message: '服务器内部错误' } }) }
      }
      return readStub(url, init)
    }
    expandRow(panel, 't_1')
    const button = panel.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-unlink'] !== undefined)
    assert.ok(button, '会话区没有「取消挂」')
    await button.props.onClick()
    await panel.tick()
    assert.ok(alertTexts(panel.draw()).some((text) => text.includes('服务器内部错误')),
      `失败要报到面板错误条：${JSON.stringify(alertTexts(panel.draw()))}`)
  } finally {
    restore()
  }
})

test('the link panel speaks to the real surface: unlink takes the session back off the item', async () => {
  // 与「挂上」那条同一个道理：假替身只证明"发了某个路径"。这条把真路由挂上，
  // 点两次（挂上 → 取消）看真后端。
  const { createServer } = await import('node:http')
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { createStore } = await import('../lib/store.js')
  const { createService } = await import('../lib/service.js')
  const { createRoutes } = await import('../lib/routes.js')

  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-tasks-unlink-'))
  const store = createStore({ file: path.join(dir, 'tasks.json') })
  const service = createService({ store, config: {} })
  const target = await service.create({ title: '真后端要摘的那条' })
  const route = createRoutes({ service, logger: { warn() {} } })
  const server = createServer((req, res) => void route.handler(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const realFetch = globalThis.fetch

  const { slots, panel, react } = await applyWithPanelReact({
    services: { sidebarRightTabs: {}, sidebarRight: { openTab: () => {} } },
  })
  const body = react.createElement(slots.find((r) => r.name === TAB_SLOT).component, {
    useTabInfo: () => tabInfo(LINK_SESSION_ID),
  })
  globalThis.fetch = (url, init) => {
    const raw = String(url)
    const prefix = 'api/dsh-tasks'
    const at = raw.indexOf(prefix)
    return realFetch(at === -1 ? raw : `${origin}${route.path}${raw.slice(at + prefix.length)}`, init)
  }
  const settle = async (view) => {
    for (let i = 0; i < 4; i += 1) await view.panel.tick()
  }
  try {
    const view = await mountElement(body, panel)
    const link = view.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-link'] === target.id)
    assert.equal(textOfNode(link), '挂到这')
    await link.props.onClick()
    await settle(view)
    assert.deepEqual((await service.get(target.id)).sessions.map((s) => s.sessionId), [LINK_SESSION_ID])

    const unlink = view.draw().hosts.find((n) => n.type === 'button' && n.props?.['data-link'] === target.id)
    assert.ok(unlink, '真后端挂上之后那一行没有按钮位')
    assert.equal(textOfNode(unlink), '取消挂')
    await unlink.props.onClick()
    await settle(view)

    // 真后端上：会话摘掉了，时间线上记了一次 `unlinked`。
    const after = await service.get(target.id)
    assert.deepEqual(after.sessions, [], '真后端的 sessions 里不该再有这个会话')
    assert.ok(after.activity.some((a) => a.kind === 'unlinked'), '取消要在时间线上留一条 unlinked')
    // 界面上：那一行回到「挂到这」，可点。
    const back = view.draw().hosts.find((n) => n.props?.['data-link'] === target.id)
    assert.equal(textOfNode(back), '挂到这')
    assert.notEqual(back.props.disabled, true)
  } finally {
    globalThis.fetch = realFetch
    await new Promise((resolve) => server.close(resolve))
  }
})

// --------------------------------------------------- v3: 面板顶部的到期提醒条

/** localStorage stand-in: the panel guards every access, so this only has to exist. */
function makeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    clear: () => map.clear(),
  }
}

/** `setInterval` / `clearInterval` as a browser with a hand-cranked clock. */
function makeTimers() {
  const intervals = []
  const created = []
  const cleared = []
  return {
    intervals,
    cleared,
    // Every handle ever created, live or cleared: a case can fire one after it
    // was cleared to prove the timer really stopped doing work.
    created,
    setInterval(fn, ms) {
      const handle = { fn, ms, live: true }
      intervals.push(handle)
      created.push(handle)
      return handle
    },
    clearInterval(handle) {
      cleared.push(handle)
      if (handle) handle.live = false
      const at = intervals.indexOf(handle)
      if (at >= 0) intervals.splice(at, 1)
    },
    /** Run every live interval once, as 60 seconds passing would. */
    fire() { for (const handle of [...intervals]) handle.fn() },
  }
}

/**
 * The reminder bar's own words, taken from the rendered tree.
 *
 * It is found by its marker rather than by position: the bar sits between the
 * top bar and the list, and a case should not have to know which host node is
 * which.
 */
function reminderBar(view) {
  return view.hosts.find((n) => n.props?.['data-block'] === 'due')
}

/** Text of one node, resolving function components. */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node.type === 'function') return textOf(node.type(node.props))
  return textOf(node.children)
}

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
/** Fixed "now" so a reminder's words never depend on when the suite runs. */
const DUE_NOW = Date.parse('2026-11-26T12:00:00.000Z')

/**
 * Mount the panel against a canned `/due` answer and a fixed clock.
 *
 * Every other endpoint the panel reads answers empty, so a case only has to
 * describe the reminder list.
 */
async function mountDuePanel({
  items = [],
  tasks = [],
  notify = false,
  dueFails = false,
  storage = makeStorage(),
  notifications = undefined,
  hidden = false,
  options = {},
} = {}) {
  const panel = await mountPanel(options)
  const timers = makeTimers()
  const saved = {
    fetch: globalThis.fetch,
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    Notification: Object.getOwnPropertyDescriptor(globalThis, 'Notification'),
    now: Date.now,
  }
  const urls = []
  // A browser page keeps storage on `window`, and `window` is not the global
  // here (the bundle captures it once, at import). Point both at the same store.
  const savedWindow = globalThis.window
  globalThis.window = { ...(savedWindow ?? {}), localStorage: storage }
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).includes('due')) {
      if (dueFails) throw new Error('due-broken')
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { items, notify } }) }
    }
    if (/[?&/]list(?:[?&]|$)/.test(String(url))) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: tasks }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
  }
  // Node has a read-only `localStorage` global under some flags: define, never assign.
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: storage })
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: { hidden } })
  globalThis.setInterval = timers.setInterval
  globalThis.clearInterval = timers.clearInterval
  Date.now = () => DUE_NOW
  if (notifications === undefined) {
    delete globalThis.Notification
  } else {
    Object.defineProperty(globalThis, 'Notification', { configurable: true, writable: true, value: notifications })
  }
  const restore = () => {
    // `window` stays what the bundle captured at import when `restore` runs:
    // the object identity is kept, only the extra `localStorage` goes away.
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    globalThis.fetch = saved.fetch
    globalThis.setInterval = saved.setInterval
    globalThis.clearInterval = saved.clearInterval
    Date.now = saved.now
    for (const [key, value] of [
      ['localStorage', saved.localStorage],
      ['document', saved.document],
      ['Notification', saved.Notification],
    ]) {
      if (value === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, value)
    }
  }
  /**
   * Mount: draw, run every effect the tree declared (the panel's own reads and
   * any child's — the reminder bar's timer is one of them), let the reads land,
   * then draw what the user would see.
   */
  const start = async () => {
    panel.draw(true)
    panel.hooks.effects.mount()
    await panel.tick()
    return panel.draw()
  }
  return { panel, timers, storage, urls, restore, start }
}

test('an overdue item renders the reminder bar above the list, in the error colour', async () => {
  const view = await mountDuePanel({
    // 列表里要有一行：只比「bar 在列表上方」这一件事，不掺别的。
    tasks: [{ id: 't_plain', title: '另一条', description: '', status: 'open', items: [], sessions: [], activity: [] }],
    items: [{
      id: 't_late', title: '交周报', dueAt: '2026-11-23T12:00:00.000Z', state: 'overdue', overdueMs: 3 * DAY_MS,
    }],
  })
  try {
    const shown = await view.start()
    // The bar is a request the panel makes on its own, with the user's clock.
    assert.ok(view.urls.some((url) => url.includes('due') && url.includes(`now=${DUE_NOW}`)),
      `挂载时没有按客户端时钟请求 /due：${view.urls.join(', ')}`)
    // The client must pass a lead: without one the Host hides everything due
    // "today", which is exactly what the bar is for.
    assert.ok(view.urls.some((url) => /due\?[^ ]*leadMs=\d+/.test(url)), '请求 /due 必须带 leadMs')

    const bar = reminderBar(shown)
    assert.ok(bar, '有已逾期的项却没有提醒条')
    const text = textOf(bar)
    assert.match(text, /交周报/)
    assert.match(text, /逾期 3 天/, `提醒条没有说逾期多久：${text}`)
    // Overdue is the error colour; today is the warn colour. Both are aliases.
    assert.match(JSON.stringify(bar), /--dsw-alias-state-error-primary/)

    // Above the list: the bar comes before the rows in document order.
    const positions = shown.hosts.map((n) => n.props?.['data-block'] ?? n.props?.['data-row'])
    const barAt = positions.indexOf('due')
    assert.ok(barAt >= 0, '没有提醒条就没有「在上方」可谈')
    // 行节点带的是 `data-row` = 工作项 id（不是字面量 'data-row'）。
    const bars = shown.hosts
    const rowAt = bars.findIndex((n) => n.props?.['data-row'] === 't_plain')
    // 这一条本身就是「bar 在列表上方」的断言：列表里没有一行时它无从谈起，
    // 所以必须真的渲染出行来再比位置（原先的 `listAt >= 0 || barAt >= 0` 恒真）。
    assert.ok(rowAt >= 0, `列表里至少要有一行才能比位置：${JSON.stringify(positions)}`)
    assert.ok(barAt < rowAt, `提醒条必须在列表上方：bar=${barAt} row=${rowAt}`)
    assert.equal(bar.props?.role, 'status', '提醒条是状态提示，不是错误横幅')
    assert.equal(shown.hosts.some((n) => n.props?.role === 'alert'), false, '提醒条不许污染错误横幅')
  } finally {
    view.restore()
  }
})

test('nothing due means no bar at all, not an empty box', async () => {
  const view = await mountDuePanel({ items: [] })
  try {
    const shown = await view.start()
    assert.equal(reminderBar(shown), undefined, '没有到期项时必须整条不渲染')
  } finally {
    view.restore()
  }
})

test('at most two items on one line, the rest counted as +N', async () => {
  const items = [3, 2, 1].map((days, index) => ({
    id: `t_${index}`,
    title: `第 ${index + 1} 条`,
    dueAt: new Date(DUE_NOW - days * DAY_MS).toISOString(),
    state: 'overdue',
    overdueMs: days * DAY_MS,
  }))
  const view = await mountDuePanel({ items })
  try {
    const bar = reminderBar(await view.start())
    assert.ok(bar)
    const text = textOf(bar)
    const buttons = (node, out = []) => {
      if (Array.isArray(node)) { node.forEach((child) => buttons(child, out)); return out }
      if (node === null || typeof node !== 'object') return out
      if (node.type === 'button' && node.props?.['data-due-item'] !== undefined) out.push(node)
      buttons(node.children, out)
      return out
    }
    const shown = buttons(bar)
    assert.equal(shown.length, 2, `一行最多 2 条，实际渲染了 ${shown.length}`)
    assert.match(text, /\+1/, `超出的一条要计成 +N：${text}`)
    assert.doesNotMatch(text, /第 3 条/)
  } finally {
    view.restore()
  }
})

test('a long title is cut at 24 characters', async () => {
  const title = '这条工作项的标题非常非常长长长长长长长长长长长长长长长长长长到放不下'
  const view = await mountDuePanel({
    items: [{ id: 't_long', title, dueAt: new Date(DUE_NOW - HOUR_MS).toISOString(), state: 'overdue', overdueMs: HOUR_MS }],
  })
  try {
    const bar = reminderBar(await view.start())
    const text = textOf(bar)
    assert.doesNotMatch(text, new RegExp(title), '标题没有截断')
    assert.match(text, new RegExp(title.slice(0, 24)))
    assert.match(text, /…/)
  } finally {
    view.restore()
  }
})

test('a today item is the warn colour and says 今天到期', async () => {
  const view = await mountDuePanel({
    items: [{ id: 't_today', title: '今天的事', dueAt: new Date(DUE_NOW + HOUR_MS).toISOString(), state: 'today', overdueMs: 0 }],
  })
  try {
    const bar = reminderBar(await view.start())
    const text = textOf(bar)
    assert.match(text, /今天到期/)
    assert.match(JSON.stringify(bar), /--dsw-alias-state-warn-primary/)
    assert.doesNotMatch(JSON.stringify(bar), /--dsw-alias-state-error-primary/)
  } finally {
    view.restore()
  }
})

test('「知道了」 records id + dueAt, and the same batch stops being shown', async () => {
  const items = [
    { id: 't_a', title: '甲', dueAt: '2026-11-24T12:00:00.000Z', state: 'overdue', overdueMs: 2 * DAY_MS },
    { id: 't_b', title: '乙', dueAt: '2026-11-25T12:00:00.000Z', state: 'overdue', overdueMs: DAY_MS },
  ]
  const view = await mountDuePanel({ items })
  try {
    const shown = await view.start()
    const ack = shown.hosts.find((n) => n.type === 'button' && n.props?.['data-due'] === 'ack')
    assert.ok(ack, '提醒条上没有「知道了」')
    await ack.props.onClick()
    await view.panel.tick()

    const stored = JSON.parse(view.storage.getItem('dsh-tasks.dueAck'))
    assert.ok(stored !== null && typeof stored === 'object', `没收进 localStorage：${view.storage.getItem('dsh-tasks.dueAck')}`)
    const flat = JSON.stringify(stored)
    for (const item of items) {
      assert.ok(flat.includes(item.id), `ack 里没有 ${item.id}`)
      assert.ok(flat.includes(item.dueAt), `ack 里没有 ${item.id} 的 dueAt`)
    }

    // Same batch, rendered again: nothing left to say.
    assert.equal(reminderBar(view.panel.draw()), undefined, '知道了之后同一批不该再提示')

    // A new deadline for the same item is news again. The Host re-reads on the
    // next tick (here: fired by hand), so the new dueAt reaches the bar.
    items[0] = { ...items[0], dueAt: '2026-11-26T11:00:00.000Z', overdueMs: HOUR_MS }
    view.timers.fire()
    await view.panel.tick()
    const again = reminderBar(view.panel.draw())
    assert.ok(again, 'dueAt 变了必须重新提示')
    assert.match(textOf(again), /甲/)
    assert.doesNotMatch(textOf(again), /乙/, '乙没变，仍不该提示')
  } finally {
    view.restore()
  }
})

test('a corrupt ack record is ignored instead of breaking the bar', async () => {
  const storage = makeStorage({ 'dsh-tasks.dueAck': '{ not json' })
  const view = await mountDuePanel({
    storage,
    items: [{ id: 't_a', title: '甲', dueAt: '2026-11-24T12:00:00.000Z', state: 'overdue', overdueMs: 2 * DAY_MS }],
  })
  try {
    assert.ok(reminderBar(await view.start()), '损坏的 ack 必须当作"没有记录"处理')
  } finally {
    view.restore()
  }
})

test('clicking an item expands that work item in the list', async () => {
  // The bar's click opens the ordinary drawer, so the item has to be in the
  // list the panel reads — the bar itself only carries id/title/state.
  const view = await mountDuePanel({
    tasks: [{ id: 't_late', title: '交周报', description: '', status: 'doing', items: [], sessions: [], activity: [] }],
    items: [{ id: 't_late', title: '交周报', dueAt: '2026-11-23T12:00:00.000Z', state: 'overdue', overdueMs: 3 * DAY_MS }],
  })
  try {
    await view.start()
    const chip = view.panel.draw().hosts.find((n) => n.props?.['data-due-item'] === 't_late')
    assert.ok(chip, '提醒条里每一条都要可点')
    chip.props.onClick()
    await view.panel.tick()
    // `expanded` is the panel's own state (see `PanelBody`): reusing it is the
    // whole point — one click opens the drawer no matter which view is showing.
    // `expanded` is the panel's own state, so it is one of the table's entries:
    // the only string that switched from '' to a task id. Reading it by value
    // rather than by index keeps this case from breaking when the panel grows
    // another piece of state above or below it.
    const expanded = view.panel.panelState().find((value) => value === 't_late')
    assert.ok(expanded, `面板状态里没有 t_late：${JSON.stringify(view.panel.panelState())}`)
    assert.equal(expanded, 't_late', `点击没有展开那一条：${String(expanded)}`)
  } finally {
    view.restore()
  }
})

test('a failed /due read renders nothing and leaves the error banner alone', async () => {
  const view = await mountDuePanel({ dueFails: true })
  try {
    const shown = await view.start()
    assert.equal(reminderBar(shown), undefined)
    assert.equal(shown.hosts.some((n) => n.props?.role === 'alert'), false, '读失败不许写进错误横幅')
  } finally {
    view.restore()
  }
})

test('mounting arms one 60-second interval; unmounting clears it; a hidden page skips the round', async () => {
  const view = await mountDuePanel({ items: [], hidden: false })
  try {
    await view.start()
    assert.equal(view.timers.intervals.length, 1, `setInterval 应被调用一次，实际 ${view.timers.intervals.length}`)
    assert.equal(view.timers.intervals[0].ms, 60_000)

    // One tick re-reads /due with a fresh `now` (no sleeping in the suite).
    const before = view.urls.filter((url) => url.includes('due')).length
    view.timers.fire()
    await view.panel.tick()
    assert.equal(view.urls.filter((url) => url.includes('due')).length, before + 1, '定时器那一轮没有重算')

    // A hidden page costs nothing: the round is skipped outright.
    globalThis.document.hidden = true
    view.timers.fire()
    await view.panel.tick()
    assert.equal(view.urls.filter((url) => url.includes('due')).length, before + 1, 'document.hidden 时必须跳过')
    globalThis.document.hidden = false

    // Unmount: React runs every cleanup its effects returned, and the one that
    // owns the reminder timer must stop it. Two intervals were armed over the
    // mount plus the tick above? No — one effect, one interval, cleared once.
    const cleanups = view.panel.hooks.effects.runCleanups()
    assert.ok(cleanups.length >= 1, '定时器必须由 effect 的 cleanup 管')
    assert.equal(view.timers.cleared.length, 1, '卸载时必须 clearInterval')
    assert.equal(view.timers.intervals.length, 0)
    // And a cleared timer does nothing more, even if the clock keeps ticking.
    const after = view.urls.filter((url) => url.includes('due')).length
    for (const handle of view.timers.created) if (handle.live) handle.fn()
    await view.panel.tick()
    assert.equal(view.urls.filter((url) => url.includes('due')).length, after, '清掉之后不该再发请求')
  } finally {
    view.restore()
  }
})

/** A `Notification` stand-in: records what was asked and what was shown. */
function makeNotifications({ permission = 'granted' } = {}) {
  const shown = []
  const asked = []
  const state = { permission }
  class FakeNotification {
    constructor(title, options) { shown.push({ title, options }) }
    static get permission() { return state.permission }
    static requestPermission() { asked.push(true); return Promise.resolve(state.permission) }
  }
  return { FakeNotification, shown, asked, state }
}

test('the 开启通知 button asks for permission only when clicked', async () => {
  const notifications = makeNotifications({ permission: 'default' })
  const view = await mountDuePanel({
    notify: true,
    notifications: notifications.FakeNotification,
    items: [{ id: 't_a', title: '甲', dueAt: '2026-11-24T12:00:00.000Z', state: 'overdue', overdueMs: 2 * DAY_MS }],
  })
  try {
    const shown = await view.start()
    assert.deepEqual(notifications.asked, [], '挂载时绝不许自动请求通知权限')
    const enable = shown.hosts.find((n) => n.type === 'button' && n.props?.['data-due'] === 'notify')
    assert.ok(enable, '通知可用时提醒条上要有「开启通知」')
    await enable.props.onClick()
    await view.panel.tick()
    assert.equal(notifications.asked.length, 1, '点击「开启通知」才请求权限')

    // With permission granted, a new overdue item is announced once — and only once.
    notifications.state.permission = 'granted'
    view.timers.fire()
    await view.panel.tick()
    assert.equal(notifications.shown.length, 1, `新出现的 overdue 项应各发一次通知：${notifications.shown.length}`)
    view.timers.fire()
    await view.panel.tick()
    assert.equal(notifications.shown.length, 1, '同一 id 同一 dueAt 只发一次')
  } finally {
    view.restore()
  }
})

test('an upcoming item says 即将到期, not 今天到期', async () => {
  // `/due` accepts a larger `leadMs`, so the bar can honestly receive an item
  // that is not due yet. Painting it 「今天到期」 would be a lie; the state is
  // passed through as-is and only the wording is ours.
  const view = await mountDuePanel({
    items: [{ id: 't_next', title: '准备评审', dueAt: '2026-11-27T12:00:00.000Z', state: 'upcoming', overdueMs: 0 }],
  })
  try {
    const shown = await view.start()
    const bar = reminderBar(shown)
    assert.ok(bar, 'upcoming 也必须出现在提醒条里')
    const text = textOf(bar)
    assert.match(text, /准备评审/)
    assert.match(text, /即将到期/, `upcoming 的文案应是「即将到期」：${text}`)
    assert.doesNotMatch(text, /今天到期/, `upcoming 不许写成今天到期：${text}`)
    assert.doesNotMatch(text, /逾期/, `upcoming 不许写成逾期：${text}`)
  } finally {
    view.restore()
  }
})

test('a refused notification permission is reported instead of silently doing nothing', async () => {
  // 字典里早就有 `due.notifyDenied`，但没人用——用户点「开启通知」被拒之后
  // 面板一点反应都没有，只能反复点。拒绝必须说出来。
  const notifications = makeNotifications({ permission: 'denied' })
  const view = await mountDuePanel({
    notify: true,
    notifications: notifications.FakeNotification,
    items: [{ id: 't_a', title: '甲', dueAt: '2026-11-24T12:00:00.000Z', state: 'overdue', overdueMs: 2 * DAY_MS }],
  })
  try {
    const shown = await view.start()
    const enable = shown.hosts.find((n) => n.type === 'button' && n.props?.['data-due'] === 'notify')
    assert.ok(enable, '通知可用时提醒条上要有「开启通知」')
    await enable.props.onClick()
    for (let i = 0; i < 4; i += 1) await view.panel.tick()
    const text = view.panel.draw().hosts.map((n) => textOf(n)).join('\n')
    assert.match(text, /浏览器没有给通知权限/, `被拒之后要说出原因：${text.slice(0, 600)}`)
    assert.equal(notifications.shown.length, 0, '没权限就不该发通知')
  } finally {
    view.restore()
  }
})

test('without config.notify neither the button nor any notification appears', async () => {
  const notifications = makeNotifications({ permission: 'granted' })
  const view = await mountDuePanel({
    notify: false,
    notifications: notifications.FakeNotification,
    items: [{ id: 't_a', title: '甲', dueAt: '2026-11-24T12:00:00.000Z', state: 'overdue', overdueMs: 2 * DAY_MS }],
  })
  try {
    const shown = await view.start()
    assert.equal(shown.hosts.some((n) => n.props?.['data-due'] === 'notify'), false, 'notify 关着就不该有按钮')
    assert.deepEqual(notifications.asked, [])
    assert.deepEqual(notifications.shown, [], 'notify 关着不许发通知')
  } finally {
    view.restore()
  }
})

test('without a Notification global the 开启通知 button is not rendered', async () => {
  const view = await mountDuePanel({
    notify: true,
    items: [{ id: 't_a', title: '甲', dueAt: '2026-11-24T12:00:00.000Z', state: 'overdue', overdueMs: 2 * DAY_MS }],
  })
  try {
    const shown = await view.start()
    assert.equal(shown.hosts.some((n) => n.props?.['data-due'] === 'notify'), false)
    assert.ok(reminderBar(shown), '提醒条本身照常')
  } finally {
    view.restore()
  }
})

// --------------------------------------------------- v3/v4: 「总结」视图（key 是 week）
//
// 一块纯文本的周报：四个大数字 + 两张表。**不做图表**（spec §2）。口径不在
// 浏览器里：数字全部来自 `GET /report`（`lib/report.js`），这里只管"怎么显示"。

/** A report document shaped like `service.report`'s answer. */
function weekReport(overrides = {}) {
  return {
    range: { from: '2026-11-20', to: '2026-11-26' },
    // 没有 `alive` 字段：这是 v4 之前的 Host，面板要答 0（见「存活 N is 0」那条）。
    totals: { created: 5, started: 3, done: 2, cancelled: 1, open: 4, doing: 2 },
    byDay: [
      { date: '2026-11-24', created: 2, started: 1, done: 0 },
      { date: '2026-11-25', created: 3, started: 2, done: 2 },
    ],
    byWorkspace: [
      { workspaceId: 'w_1', workspacePath: '/work/a', created: 4, done: 2 },
      { workspaceId: 'w_2', workspacePath: '/work/b', created: 1, done: 0 },
    ],
    tasks: [],
    ...overrides,
  }
}

/**
 * Mount a panel whose `/report` answers `report` (or throws when `fails`).
 * Everything else answers like an empty board, so the week view is the only
 * thing under test.
 */
async function mountWeekPanel({
  report = undefined, fails = false, tasks = [], registry = SAMPLE_WORKSPACES,
  storage = makeStorage(), options = {},
} = {}) {
  const panel = await mountPanel(options)
  const saved = {
    fetch: globalThis.fetch,
    window: globalThis.window,
  }
  const urls = []
  globalThis.window = { ...(saved.window ?? {}), localStorage: storage }
  globalThis.fetch = async (url) => {
    const target = String(url)
    urls.push(target)
    if (/[?&/]report(?:[?&]|$)/.test(target)) {
      if (fails) throw new Error('report-broken')
      return { ok: true, status: 200, json: async () => ({ ok: true, data: report ?? weekReport() }) }
    }
    if (/[?&/]list(?:[?&]|$)/.test(target)) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: tasks }) }
    }
    if (/[?&/]workspaces(?:[?&]|$)/.test(target)) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: registry }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
  }
  return {
    panel,
    urls,
    storage,
    reportCalls: () => urls.filter((url) => /report/.test(url)),
    restore: () => {
      globalThis.fetch = saved.fetch
      globalThis.window = saved.window
    },
  }
}

/** The text of one element in the rendered tree (children resolved). */
const nodeText = (node) => textOfNode(node).replace(/\s+/g, ' ').trim()

/** Every `td` / `th` of a table found by `data-week`. */
function weekTable(panel, name) {
  const table = panel.draw().hosts.find((n) => n.type === 'table' && n.props?.['data-week'] === name)
  assert.ok(table, `周报里没有 data-week=${name} 的表`)
  return table
}

/**
 * Rows of a week table as arrays of cell texts. The `<thead>` row is first.
 * `table.children` follow `h('table', …, h('thead', …), h('tbody', …))`, so the
 * sections are read by tag rather than by position.
 */
function weekRows(panel, name) {
  const table = weekTable(panel, name)
  /** `tr` elements under one section (`thead` / `tbody`). */
  const rowsOf = (section) => {
    const found = (table.children ?? []).flat().find((child) => child?.type === section)
    if (found === undefined) return []
    return (found.children ?? []).flat()
      .filter((row) => row?.type === 'tr')
      .map((row) => (row.children ?? []).flat().map(nodeText))
  }
  const head = rowsOf('thead')
  assert.equal(head.length, 1, `${name} 的表头只有一行`)
  return { head: head[0], body: rowsOf('tbody') }
}

/** The four big numbers, as rendered. */
function weekTotals(panel) {
  return [...panel.draw().hosts]
    .filter((n) => typeof n.props?.['data-total'] === 'string')
    .map((n) => ({ key: n.props['data-total'], value: nodeText(n) }))
}

test('the top bar has a fifth view 「总结」 and switching to it keeps the choice', async () => {
  const week = await mountWeekPanel()
  try {
    week.panel.draw(true)
    await week.panel.tick()
    const tabs = viewTabs(week.panel)
    assert.deepEqual(tabs.map((tab) => tab.key), ['active', 'queue', 'review', 'done', 'week'], '总结是第五档，key 仍是 week')
    assert.equal(tabText(tabs[4].text), '总结')
    assert.deepEqual(tabs.filter((tab) => tab.active).map((tab) => tab.key), ['active'])

    clickView(week.panel, 'week')
    assert.equal(week.storage.map.get('dsh-tasks.view'), 'week', '切到总结要写进 localStorage（key 仍是 week）')
    // …and it comes back on the next mount from that key.
    const { readStoredView } = await helpers()
    globalThis.window = { ...(globalThis.window ?? {}), localStorage: week.storage }
    assert.equal(readStoredView(), 'week', 'readStoredView 认得 week')
  } finally {
    week.restore()
  }
})

test('the summary view renders four totals, 存量, both tables and the scope note', async () => {
  const week = await mountWeekPanel({ report: weekReport() })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    // Four big numbers, labelled 新建 / 开工 / 完成 / 取消.
    assert.deepEqual(weekTotals(week.panel), [
      { key: 'created', value: '5' },
      { key: 'started', value: '3' },
      { key: 'done', value: '2' },
      { key: 'cancelled', value: '1' },
    ])
    const text = week.panel.draw().text.join(' ')
    assert.match(text, /新建/, '要有「新建」这个标签')
    assert.match(text, /开工/)
    assert.match(text, /完成/)
    assert.match(text, /取消/)
    // 存量 is current stock, not this week's activity.
    assert.match(nodeText(week.panel.draw().hosts.find((n) => n.props?.['data-stock'] !== undefined)), /存量[：:]\s*进行中 2/)

    // byDay: 日期 | 新建 | 开工 | 完成 | 存活, one row per date, MM-DD.
    const day = weekRows(week.panel, 'byDay')
    assert.deepEqual(day.head, ['日期', '新建', '开工', '完成', '存活'])
    assert.deepEqual(day.body, [
      ['11-24', '2', '1', '0', '0'],
      ['11-25', '3', '2', '2', '0'],
    ])

    // byWorkspace: 工作区 | 新建 | 完成.
    const workspace = weekRows(week.panel, 'byWorkspace')
    assert.deepEqual(workspace.head, ['工作区', '新建', '完成'])
    assert.deepEqual(workspace.body, [
      ['项目甲', '4', '2'],
      ['项目乙', '1', '0'],
    ])

    // The report is global: say so, because the top bar's filter does not apply.
    assert.match(text, /统计范围：全部工作区/)
  } finally {
    week.restore()
  }
})

test('the summary view never reads on mount, and only reads when told to', async () => {
  const week = await mountWeekPanel({ report: weekReport() })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    await week.panel.tick()
    // Mounting on 「进行中」 must not touch /report: one `list` + `proposals`,
    // and the reminder bar's `due`, but no report read.
    assert.deepEqual(week.reportCalls(), [], '挂载时不该拉总结')

    // v4: opening the view is not a request either. The range is the user's to
    // choose, and a request fired on entry would answer a question nobody asked.
    clickView(week.panel, 'week')
    await week.panel.tick()
    await week.panel.tick()
    assert.deepEqual(week.reportCalls(), [], '进这一档也不该自动拉：点「生成总结」才拉')

    // The button is the one trigger, and it sends the range the inputs show.
    summaryButton(week.panel).props.onClick()
    // While the read is in flight the panel says so — never a table of zeros.
    assert.match(week.panel.draw().text.join(' '), /正在统计/)
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, 1)
    assert.deepEqual(weekTotals(week.panel)[0], { key: 'created', value: '5' })
    // The query carries the default seven days the inputs started on.
    assert.match(week.reportCalls()[0], /[?&]from=\d{4}-\d{2}-\d{2}&to=\d{4}-\d{2}-\d{2}$/)

    // Leaving and coming back shows the same result: nothing is re-read.
    clickView(week.panel, 'active')
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, 1, '回来的还是上次那份，不再拉一次')
  } finally {
    week.restore()
  }
})

test('an all-zero summary says 「这段时间还没有动静」 and no tables', async () => {
  const empty = weekReport({
    totals: { created: 0, started: 0, done: 0, cancelled: 0, open: 0, doing: 0 },
    byDay: [],
    byWorkspace: [],
  })
  const week = await mountWeekPanel({ report: empty })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    const text = week.panel.draw().text.join(' ')
    assert.match(text, /这段时间还没有动静/)
    assert.equal(week.panel.draw().hosts.some((n) => n.type === 'table' && n.props?.['data-week']), false, '空周不该有表')
    // The four numbers are still 0 — the empty sentence is a caption, not a blank page.
    assert.deepEqual(weekTotals(week.panel).map((t) => t.value), ['0', '0', '0', '0'])
  } finally {
    week.restore()
  }
})

test('a failed week read shows the reason and a retry that re-reads', async () => {
  const week = await mountWeekPanel({ fails: true })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    const alerts = alertTexts(week.panel.draw())
    assert.equal(alerts.length >= 1, true, '拉取失败必须说出来')
    assert.match(alerts.join(' '), /report-broken/)
    const retry = week.panel.draw().hosts
      .find((n) => n.type === 'button' && n.props?.['data-week-retry'] !== undefined)
    assert.ok(retry, '失败时要有一个重试按钮')
    assert.equal(nodeText(retry), '重试')
    // It really re-reads (and still fails, because the fake still throws).
    retry.props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, 2)
    assert.match(alertTexts(week.panel.draw()).join(' '), /report-broken/)
  } finally {
    week.restore()
  }
})

test('the report ignores the workspace filter: it is the whole board\'s week', async () => {
  const week = await mountWeekPanel({ report: weekReport() })
  // The top bar's select is the only `select` in the panel.
  const workspaceFilter = (panel) => panel.draw().hosts.find((n) => n.type === 'select')
  try {
    week.panel.draw(true)
    await week.panel.tick()
    // Filter on one workspace, then open the week view.
    workspaceFilter(week.panel).props.onChange({ target: { value: 'w_1' } })
    week.panel.refresh()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    // Both workspaces are still there: the filter narrows the board, not the report.
    assert.deepEqual(weekRows(week.panel, 'byWorkspace').body, [
      ['项目甲', '4', '2'],
      ['项目乙', '1', '0'],
    ])
    assert.match(week.panel.draw().text.join(' '), /统计范围：全部工作区/)
    // …and the note is still there with no filter at all.
    workspaceFilter(week.panel).props.onChange({ target: { value: '' } })
    week.panel.refresh()
    assert.match(week.panel.draw().text.join(' '), /统计范围：全部工作区/)
  } finally {
    week.restore()
  }
})

test('weekTotals and formatWeekDay are pure and tolerate a malformed report', async () => {
  const { weekTotals: totalsOf, formatWeekDay, weekSummaryLine } = await helpers()
  assert.equal(typeof totalsOf, 'function', 'bundle 必须导出 weekTotals')
  assert.deepEqual(totalsOf(undefined).map((item) => item.key), ['created', 'started', 'done', 'cancelled'])
  assert.deepEqual(totalsOf({ totals: { created: 'x', done: -1 } }).map((item) => item.value), [0, 0, 0, 0])
  assert.equal(formatWeekDay('2026-11-24'), '11-24')
  assert.equal(formatWeekDay('2026-11-24T10:00:00.000Z'), '11-24')
  assert.equal(formatWeekDay('nope'), 'nope')
  // The empty-week line is one sentence, shared by the view and the Agent brief.
  assert.match(weekSummaryLine(undefined), /这段时间还没有动静/)
  assert.match(weekSummaryLine(weekReport()), /新建 5/)
  assert.match(weekSummaryLine(weekReport()), /完成 2/)
})

// ---------------------------- v4: 「总结」——一个可选的时间范围（闭区间，首尾都算）
//
// 这一档**不自动请求**：两个日期输入改完只在本地落一份偏好，点「生成总结」才发
// `GET /report?from=&to=`。区间非法（from > to）时按钮禁用、给一行提示，**一个
// 请求都不发**——一个会发出去的按钮没法向人解释它为什么没结果。

/** 「生成总结」那个按钮（只在「总结」这一档、日期合法时出现）。 */
function summaryButton(panel) {
  return panel.draw().hosts
    .find((n) => n.type === 'button' && n.props?.['data-summary-action'] === 'generate')
}

/** 两个日期输入：`[{ which: 'from' | 'to', value, min, max }]`。 */
function dateInputs(panel) {
  return panel.draw().hosts
    .filter((n) => n.type === 'input' && n.props?.type === 'date')
    .map((n) => ({
      which: n.props['data-range'],
      value: n.props.value,
      min: n.props.min,
      max: n.props.max,
      onChange: n.props.onChange,
    }))
}

/** Change one date input, then re-render (the stand-in only commits on the next pass). */
function setDate(panel, which, value) {
  const input = dateInputs(panel).find((item) => item.which === which)
  assert.ok(input, `「总结」里没有 ${which} 这个日期输入`)
  input.onChange({ target: { value } })
  return panel.refresh()
}

/** 面板里那行红字（错误条）。没有就返回 ''。 */
const summaryNotice = (panel) => alertTexts(panel.draw()).join(' ')

/** 今天（UTC）往前几天 —— 与 Host 的 `resolveRange` 同一个口径，只为了不写死日期。 */
const utcDayOffset = (days) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10)

test('the fifth view is called 「总结」 but keeps the stored key `week`', async () => {
  const week = await mountWeekPanel()
  try {
    week.panel.draw(true)
    await week.panel.tick()
    const tabs = viewTabs(week.panel)
    assert.equal(tabs[4].key, 'week', 'key 沿用 week：已经存进 localStorage 的偏好不能因为改名失效')
    assert.equal(tabText(tabs[4].text), '总结', '显示名是「总结」，不是「本周」')
    // 整个面板上不再有「本周」这个说法。
    assert.doesNotMatch(week.panel.draw().text.join(' '), /本周/)
    clickView(week.panel, 'week')
    assert.equal(week.storage.map.get('dsh-tasks.view'), 'week', '写进 localStorage 的仍是 week')
    // 旧值 'week' 继续有效：它就是这一档。
    const { readStoredView, VIEW_KEYS } = await helpers()
    assert.deepEqual([...VIEW_KEYS], ['active', 'queue', 'review', 'done', 'week'])
    assert.equal(readStoredView(), 'week')
  } finally {
    week.restore()
  }
})

test('the summary view renders two date inputs and a 「生成总结」 button', async () => {
  const week = await mountWeekPanel()
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()

    const inputs = dateInputs(week.panel)
    assert.deepEqual(inputs.map((input) => input.which), ['from', 'to'], '两个原生 type=date 输入，从 / 到')
    // 默认最近 7 个日历日（含今天）。
    assert.deepEqual([inputs[0].value, inputs[1].value], [utcDayOffset(-6), utcDayOffset(0)])

    const button = summaryButton(week.panel)
    assert.ok(button, '「总结」里必须有一个「生成总结」按钮')
    assert.equal(nodeText(button), '生成总结')
    assert.notEqual(button.props.disabled, true, '默认区间合法，按钮可点')

    const text = week.panel.draw().text.join(' ')
    assert.match(text, /从/)
    assert.match(text, /到/)
  } finally {
    week.restore()
  }
})

test('editing a date sends nothing; only 「生成总结」 reads, with from/to in the URL', async () => {
  const week = await mountWeekPanel()
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    await week.panel.tick()
    const before = week.reportCalls().length

    // 改两个日期：一个请求都不发。
    setDate(week.panel, 'from', '2026-11-01')
    setDate(week.panel, 'to', '2026-11-07')
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, before, '改日期不该自动发请求')

    // 点按钮才发，而且 URL 带上用户选的区间。
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, before + 1)
    const url = week.reportCalls().at(-1)
    assert.match(url, /[?&]from=2026-11-01(?:&|$)/, `URL 要带 from：${url}`)
    assert.match(url, /[?&]to=2026-11-07(?:&|$)/, `URL 要带 to：${url}`)
  } finally {
    week.restore()
  }
})

test('from > to disables 「生成总结」, says why, and sends nothing', async () => {
  const week = await mountWeekPanel()
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    await week.panel.tick()
    const before = week.reportCalls().length

    setDate(week.panel, 'from', '2026-11-20')
    setDate(week.panel, 'to', '2026-11-07')
    await week.panel.tick()

    const button = summaryButton(week.panel)
    assert.ok(button, '区间非法时按钮仍在（只是禁用），不是消失')
    assert.equal(button.props.disabled, true, 'from > to 时「生成总结」必须禁用')
    assert.match(summaryNotice(week.panel), /晚于|不能早于|晚/, '要有一行提示说清为什么不发')
    // 即使有人绕过 disabled 点了它，也不发请求。
    button.props.onClick?.()
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, before, '区间非法时一个请求都不发')

    // 改回合法区间：按钮恢复，提示消失。
    setDate(week.panel, 'to', '2026-11-27')
    await week.panel.tick()
    assert.notEqual(summaryButton(week.panel).props.disabled, true)
    assert.doesNotMatch(summaryNotice(week.panel), /晚于/)
  } finally {
    week.restore()
  }
})

test('the chosen range survives a reload and comes back on the next visit', async () => {
  const storage = makeStorage()
  const week = await mountWeekPanel({ storage })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    setDate(week.panel, 'from', '2026-11-01')
    setDate(week.panel, 'to', '2026-11-07')
    await week.panel.tick()
    // 改完就落盘：不点「生成总结」也是一种选择，下次进来要还在。
    assert.equal(storage.map.get('dsh-tasks.range'), JSON.stringify({ from: '2026-11-01', to: '2026-11-07' }))
  } finally {
    week.restore()
  }

  // 刷新（新挂载）→ 进这一档 → 两个输入还是上次那个区间。
  const again = await mountWeekPanel({ storage })
  try {
    again.panel.draw(true)
    await again.panel.tick()
    clickView(again.panel, 'week')
    await again.panel.tick()
    assert.deepEqual(
      dateInputs(again.panel).map((input) => input.value),
      ['2026-11-01', '2026-11-07'],
      '上次选的区间要恢复',
    )
  } finally {
    again.restore()
  }
})

test('a corrupt range in localStorage falls back to the default seven days', async () => {
  const cases = ['not json at all', '{"from":"2026-11-01"}', 'null', '[]', '{"from":5,"to":{}}', '{"from":"2026-11-0"}']
  for (const raw of cases) {
    const storage = makeStorage({ 'dsh-tasks.range': raw })
    const week = await mountWeekPanel({ storage })
    try {
      week.panel.draw(true)
      await week.panel.tick()
      clickView(week.panel, 'week')
      await week.panel.tick()
      assert.deepEqual(
        dateInputs(week.panel).map((input) => input.value),
        [utcDayOffset(-6), utcDayOffset(0)],
        `坏掉的范围（${raw}）要回落成默认 7 天，不能抛、也不能半信半疑`,
      )
    } finally {
      week.restore()
    }
  }
})

test('leaving and coming back restores the range and the result without re-reading', async () => {
  const week = await mountWeekPanel()
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, 0, '进来不拉：范围要人先选')

    // 选一个区间、生成一份。
    setDate(week.panel, 'from', '2026-11-01')
    setDate(week.panel, 'to', '2026-11-07')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, 1)

    // 离开再回来：区间还在，结果还在，**不重新拉**。
    clickView(week.panel, 'active')
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(week.reportCalls().length, 1, '离开再回来不该重新拉：这是一份「我选了才生成」的报告')
    assert.deepEqual(dateInputs(week.panel).map((input) => input.value), ['2026-11-01', '2026-11-07'])
    // 结果也还在：四个数字不是 0，表格也在。
    assert.equal(weekTotals(week.panel).length, 4)
    assert.ok(weekTable(week.panel, 'byDay'), '回来的还是上次那份结果')
  } finally {
    week.restore()
  }
})

test('the top bar shows 存活 N from totals.alive, explained in a title', async () => {
  const report = weekReport({
    totals: { created: 5, started: 3, done: 2, cancelled: 1, open: 4, doing: 2, alive: 7 },
  })
  const week = await mountWeekPanel({ report })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    const alive = week.panel.draw().hosts.find((n) => n.props?.['data-alive'] === 'summary')
    assert.ok(alive, '顶部要有「存活 N」')
    assert.match(nodeText(alive), /存活 7/)
    assert.match(String(alive.props.title ?? ''), /到区间末尾仍未结束/, '要有 title 说明这个数是什么')
    // 四个事件数原样保留。
    assert.deepEqual(weekTotals(week.panel).map((t) => t.key), ['created', 'started', 'done', 'cancelled'])
    // 0 也照显：它回答的是"还有没有欠着的"，不显示就分不清"没有"和"没算"。
    const zero = week.panel.draw().hosts
    assert.ok(zero.length > 0)
  } finally {
    week.restore()
  }
})

test('存活 N is 0 when the report has no alive total (an older Host)', async () => {
  const week = await mountWeekPanel({ report: weekReport() })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    const alive = week.panel.draw().hosts.find((n) => n.props?.['data-alive'] === 'summary')
    assert.ok(alive, '旧 Host 没有 alive 字段，也要有这一格')
    assert.match(nodeText(alive), /存活 0/)
  } finally {
    week.restore()
  }
})

test('the byDay table has a 存活 column, and a day with none shows 0', async () => {
  const report = weekReport({
    byDay: [
      { date: '2026-11-24', created: 2, started: 1, done: 0, alive: 3 },
      { date: '2026-11-25', created: 3, started: 2, done: 2, alive: 0 },
    ],
  })
  const week = await mountWeekPanel({ report })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    const day = weekRows(week.panel, 'byDay')
    // 列**始终存在**：藏起来会让人以为表格结构变了；没有存货的那天写 0。
    assert.deepEqual(day.head, ['日期', '新建', '开工', '完成', '存活'])
    assert.deepEqual(day.body, [
      ['11-24', '2', '1', '0', '3'],
      ['11-25', '3', '2', '2', '0'],
    ])
    // 旧 Host 的 byDay 没有 alive 字段：这一列照样在，写 0。
    const older = weekReport()
    clickView(week.panel, 'active')
    const second = await mountWeekPanel({ report: older })
    try {
      second.panel.draw(true)
      await second.panel.tick()
      clickView(second.panel, 'week')
      await second.panel.tick()
      summaryButton(second.panel).props.onClick()
      await second.panel.tick()
      await second.panel.tick()
      const rows = weekRows(second.panel, 'byDay')
      assert.deepEqual(rows.head, ['日期', '新建', '开工', '完成', '存活'])
      assert.deepEqual(rows.body.map((row) => row.at(-1)), ['0', '0'])
    } finally {
      second.restore()
    }
  } finally {
    week.restore()
  }
})

test('the range helpers are pure: default range, validation, and the stored shape', async () => {
  const { defaultSummaryRange, readStoredRange, writeStoredRange, isSummaryRangeValid, summaryRangeQuery } = await helpers()
  assert.equal(typeof defaultSummaryRange, 'function', 'bundle 必须导出 defaultSummaryRange')
  // 固定在 2026-11-27 12:00Z：最近 7 个日历日 = 11-21 .. 11-27（含今天）。
  assert.deepEqual(defaultSummaryRange(Date.parse('2026-11-27T12:00:00.000Z')), { from: '2026-11-21', to: '2026-11-27' })
  assert.deepEqual(defaultSummaryRange(Date.parse('2026-11-27T23:59:59.999Z')), { from: '2026-11-21', to: '2026-11-27' })
  assert.deepEqual(defaultSummaryRange(Date.parse('2026-11-27T00:00:00.000Z')), { from: '2026-11-21', to: '2026-11-27' })

  assert.equal(isSummaryRangeValid({ from: '2026-11-01', to: '2026-11-07' }), true)
  assert.equal(isSummaryRangeValid({ from: '2026-11-07', to: '2026-11-07' }), true, '同一天是合法区间（闭区间）')
  assert.equal(isSummaryRangeValid({ from: '2026-11-08', to: '2026-11-07' }), false)
  assert.equal(isSummaryRangeValid({ from: '', to: '2026-11-07' }), false)
  assert.equal(isSummaryRangeValid({ from: '2026-11-01', to: undefined }), false)

  assert.equal(summaryRangeQuery({ from: '2026-11-01', to: '2026-11-07' }), 'from=2026-11-01&to=2026-11-07')
  assert.equal(summaryRangeQuery({ from: '', to: '' }), '', '没有区间就是缺省区间：不带参数')

  // localStorage 的形状 `{from,to}`；坏掉的一律当没有。
  const realWindow = globalThis.window
  const map = new Map()
  globalThis.window = { ...realWindow, localStorage: makeStorage() }
  try {
    assert.equal(readStoredRange(), null, '没存过 → null（调用方用默认值）')
    writeStoredRange({ from: '2026-11-01', to: '2026-11-07' })
    assert.deepEqual(readStoredRange(), { from: '2026-11-01', to: '2026-11-07' })
    for (const raw of ['{', 'null', '[]', '{"from":"x","to":"y"}', '{"from":"2026-11-01"}']) {
      globalThis.window.localStorage.setItem('dsh-tasks.range', raw)
      assert.equal(readStoredRange(), null, `${raw} 要容错成 null`)
    }
    void map
  } finally {
    globalThis.window = realWindow
  }
})

// ------------------------------- v3/v4: 「让 Agent 写总结」（现有开工链路的只读版）
//
// 计划允许两档实现，这里选的是**成本更低**的那一档：不做新的写路径，也把
// `sessions.create` + `openSession` + `requestDraftInitialization` 这套**现有**
// 链路复用起来（与 `launchTask` 同形，但不针对工作项、不 `POST /started`）。
// 没有会话服务时，才退到"复制数据"。

/** 三个浏览器服务 + 记录顺序，与 `makeLaunchDeps` 同形，只是没有 Host 记账。 */
function makeWeekDeps(overrides = {}) {
  const trace = []
  const deps = {
    sessions: {
      create: async (input) => {
        trace.push(['create', input])
        if (overrides.createThrows) throw new Error('create boom')
        return 's_week'
      },
      retain: (id, options) => {
        trace.push(['retain', { id, options }])
        return {
          binding: { sessionId: id, token: 'b_week' },
          ready: Promise.resolve(),
          release: () => { trace.push(['release', id]) },
        }
      },
    },
    uiWorkspace: { openSession: (id) => { trace.push(['openSession', id]) } },
    conversation: {
      input: {
        requestDraftInitialization: (binding, request) => {
          trace.push(['draft', { binding, request }])
          return overrides.draftReturns ?? 'applied'
        },
      },
    },
  }
  return { deps, trace }
}

test('launchWeekReport opens a session with the report as its draft and writes nothing', async () => {
  const { launchWeekReport } = await helpers()
  const { deps, trace } = makeWeekDeps()
  const prompt = '周报：新建 5 / 完成 2'
  // No Host api argument at all: this path must not have one to call. If it ever
  // grows a `POST /started`-shaped call, it cannot compile without the parameter
  // being added, and the reviewer sees it in the diff.
  const result = await launchWeekReport(prompt, {}, deps)
  assert.deepEqual(result, { ok: true, sessionId: 's_week', mode: 'draft' })
  // create → retain → openSession → draft → release: the launch chain, no write.
  assert.deepEqual(trace.map(([what]) => what), ['create', 'retain', 'openSession', 'draft', 'release'])
  // The report is the whole board's, so no workspace is forced on the session.
  assert.deepEqual(trace[0][1], {}, '不该把顶栏筛的那个工作区塞进会话')
  assert.equal(trace.find(([what]) => what === 'draft')[1].request.prompt, prompt)
  assert.equal(trace.find(([what]) => what === 'draft')[1].request.whenDraftExists, 'keep')
})

test('launchWeekReport degrades honestly: no sessions, create failure, blocked draft', async () => {
  const { launchWeekReport } = await helpers()
  const none = await launchWeekReport('x', {}, {})
  assert.equal(none.ok, false)
  assert.equal(none.code, 'create-failed')
  assert.match(none.message, /会话服务/)

  const boom = makeWeekDeps({ createThrows: true })
  const failed = await launchWeekReport('x', {}, boom.deps)
  assert.equal(failed.ok, false)
  assert.match(failed.message, /create boom/)
  assert.deepEqual(boom.trace.map(([what]) => what), ['create'], '建会话失败就到此为止')

  const blocked = await launchWeekReport('x', {}, makeWeekDeps({ draftReturns: 'blocked' }).deps)
  assert.equal(blocked.ok, true, '会话已经打开、只是没预填：仍算成功')
  assert.equal(blocked.mode, 'opened-without-draft')
})

// ---------------------------- v4 Task 3: 提示词瘦身
//
// 交给 Agent 的是一段**凝练的简报**，不是一份 report JSON：数字给齐，项只给
// 标题，会话 / 产出 / activity 一律不进。原先塞进去的整份 JSON 又长又吵，而且
// Agent 真正需要的只是「这段时间有哪些事」和「哪些还欠着」。
//
// 硬约束（与任务书逐条对应）：
//  - 总长 ≤ 1200 字符；
//  - 不出现 `sessions` / `activity` / `completion` / `workspacePath` 这些原始字段名；
//  - 标题超过 20 字截断加 `…`；
//  - 列**全部**进入总结的项，仍在进行排在前；
//  - `noEvents` 的存活项必须列（那是"老账"，最值钱）；
//  - 超过 8 条只列前 8 条 + `……还有 N 条`，「仍在进行」这一组优先占位。

/** 一条 `tasks[]` 行；缺省是"区间内做完的"。 */
function summaryTaskRow(id, title, overrides = {}) {
  return {
    id,
    title,
    status: 'done',
    createdAt: 0,
    startedAt: null,
    doneAt: 0,
    workspacePath: '/work/a',
    sessions: [{ sessionId: `s_${id}`, at: 0, kind: 'launch' }],
    completion: { summary: '做完了', artifacts: [] },
    aliveAtEnd: false,
    noEvents: false,
    ...overrides,
  }
}

/** 一份带项的 report，`tasks` 只放测试要的那几行。 */
const summaryReport = (tasks, totals = {}) => weekReport({
  range: { from: '2026-11-01T00:00:00.000Z', to: '2026-11-07T23:59:59.999Z' },
  totals: {
    created: 5, started: 1, done: 3, cancelled: 1, open: 0, doing: 0, alive: 2,
    ...totals,
  },
  tasks,
})

test('buildSummaryPrompt gives the range, the numbers and both groups — 仍在进行 first', async () => {
  const { buildSummaryPrompt } = await helpers()
  assert.equal(typeof buildSummaryPrompt, 'function', 'bundle 必须导出 buildSummaryPrompt')
  const prompt = buildSummaryPrompt(summaryReport([
    summaryTaskRow('t_done_c', '标题C', { status: 'done' }),
    summaryTaskRow('t_alive_a', '标题A', { status: 'open', aliveAtEnd: true, noEvents: true }),
    summaryTaskRow('t_done_d', '标题D', { status: 'done' }),
    summaryTaskRow('t_alive_b', '标题B', { status: 'doing', aliveAtEnd: true }),
  ]))
  // 头一句：日期取前 10 位，闭区间明说。
  assert.match(prompt, /^请总结 2026-11-01 至 2026-11-07 的工作（闭区间/)
  // 四个事件数 + 存活数。
  assert.match(prompt, /新建 5 · 开工 1 · 完成 3 · 取消 1 · 到期末仍未结束 2/)
  // 两个分组，存活排在前。
  const aliveAt = prompt.indexOf('仍在进行（2）：')
  const doneAt = prompt.indexOf('已完成（2）：')
  assert.ok(aliveAt >= 0, `缺「仍在进行」这一组：\n${prompt}`)
  assert.ok(doneAt >= 0, `缺「已完成」这一组：\n${prompt}`)
  assert.ok(aliveAt < doneAt, '仍在进行必须排在已完成之前——那才是人最需要催的')
  const groupLine = (prefix) => prompt.split('\n').find((text) => text.includes(prefix)) ?? ''
  assert.match(groupLine('仍在进行'), /标题A \/ 标题B/, prompt)
  assert.match(groupLine('已完成'), /标题C \/ 标题D/, prompt)
  // 收尾一句还是那份要求。
  assert.match(prompt, /要求：不超过 150 字/)
})

test('buildSummaryPrompt stays short and never carries the raw JSON', async () => {
  const { buildSummaryPrompt } = await helpers()
  const long = buildSummaryPrompt(summaryReport(Array.from({ length: 40 }, (_, i) => summaryTaskRow(
    `t_${i}`,
    `一条名字挺长的工作项标题第${i}条`,
    { aliveAtEnd: i % 2 === 0, noEvents: i % 2 === 0 },
  ))))
  assert.ok(long.length <= 1200, `prompt 只有 ${long.length} 字符，超了 1200`)
  for (const prompt of [long, buildSummaryPrompt(summaryReport([summaryTaskRow('t_1', '标题A', { aliveAtEnd: true })]))]) {
    for (const field of ['sessions', 'activity', 'completion', 'workspacePath']) {
      assert.equal(prompt.includes(field), false, `prompt 里出现了原始字段名 ${field}：\n${prompt}`)
    }
    // 连一段 JSON 都不该有：引号与花括号都不出现。
    assert.equal(prompt.includes('"'), false, 'prompt 里不该有 JSON 的引号')
    assert.equal(prompt.includes('{'), false, 'prompt 里不该有 JSON 的括号')
  }
})

test('buildSummaryPrompt lists every row when the range holds more than a handful', async () => {
  const { buildSummaryPrompt } = await helpers()
  // 用户实测反馈：8 条上限把两条已完成挤成了「还有 2 条」。40 条以内应当全列。
  const alive = Array.from({ length: 5 }, (_, i) => summaryTaskRow(
    `a_${i}`, `进行中的第${i}条`, { status: 'doing', aliveAtEnd: true, noEvents: i === 0 },
  ))
  const done = Array.from({ length: 10 }, (_, i) => summaryTaskRow(`d_${i}`, `做完的第${i}条`))
  const prompt = buildSummaryPrompt(summaryReport([...alive, ...done]))
  assert.equal(prompt.includes('……还有'), false, `15 条不该被截：\n${prompt}`)
  for (const row of alive) assert.ok(prompt.includes(row.title), `少列了 ${row.title}`)
  for (const row of done) assert.ok(prompt.includes(row.title), `少列了 ${row.title}`)
  // 分组标题报的是全组条数。
  assert.match(prompt, /仍在进行（5）：/, prompt)
  assert.match(prompt, /已完成（10）：/, prompt)
})

test('buildSummaryPrompt caps at 40 rows and reports the remainder', async () => {
  const { buildSummaryPrompt } = await helpers()
  const alive = Array.from({ length: 5 }, (_, i) => summaryTaskRow(
    `a_${i}`, `进行中的第${i}条`, { status: 'doing', aliveAtEnd: true },
  ))
  const done = Array.from({ length: 45 }, (_, i) => summaryTaskRow(`d_${i}`, `做完的第${i}条`))
  const prompt = buildSummaryPrompt(summaryReport([...alive, ...done]))
  // 50 条进总结，列 40 条，余 10 条。
  assert.match(prompt, /……还有 10 条/, `超过 40 条要报余额：\n${prompt}`)
  // 「仍在进行」优先，5 条全在。
  for (const row of alive) assert.ok(prompt.includes(row.title), `「仍在进行」的 ${row.title} 被截掉了`)
})

test('buildSummaryPrompt keeps a 已取消 group instead of lumping it into 已完成', async () => {
  const { buildSummaryPrompt } = await helpers()
  // 用户实测发现「已完成（7）」与「完成 6」对不上：已取消的项曾被并进「已完成」。
  const done = Array.from({ length: 3 }, (_, i) => summaryTaskRow(`d_${i}`, `做完的第${i}条`))
  const cancelled = [summaryTaskRow('c_0', '取消掉的那条', { status: 'cancelled' })]
  const prompt = buildSummaryPrompt(summaryReport([...done, ...cancelled]))
  assert.match(prompt, /已完成（3）：/, `已完成组只数真正完成的：\n${prompt}`)
  assert.match(prompt, /已取消（1）：取消掉的那条/, `取消要单独一组：\n${prompt}`)
  assert.equal(prompt.includes('已完成（4）'), false, '取消项不该算进已完成')
})

test('buildSummaryPrompt keeps one 已完成 row even when 仍在进行 fills the budget', async () => {
  const { buildSummaryPrompt } = await helpers()
  // 回归护栏：「仍在进行」优先占位**但不独占**——一整组凭空消失比多列几条更糟。
  const alive = Array.from({ length: 39 }, (_, i) => summaryTaskRow(
    `a_${i}`, `进行中的第${i}条`, { status: 'doing', aliveAtEnd: true },
  ))
  const done = Array.from({ length: 3 }, (_, i) => summaryTaskRow(`d_${i}`, `做完的第${i}条`))
  const prompt = buildSummaryPrompt(summaryReport([...alive, ...done]))
  assert.ok(prompt.includes('仍在进行（39）'), `缺「仍在进行」分组：\n${prompt}`)
  assert.ok(prompt.includes('已完成（3）'), `存活占满预算时「已完成」整组被吞掉了：\n${prompt}`)
  assert.match(prompt, /……还有 2 条/, `余额对不上：\n${prompt}`)
})

test('buildSummaryPrompt cuts a title longer than 80 characters', async () => {
  const { buildSummaryPrompt } = await helpers()
  const long = '一二三四五六七八九十'.repeat(10) // 100 字
  const prompt = buildSummaryPrompt(summaryReport([
    summaryTaskRow('t_long', long, { status: 'open', aliveAtEnd: true, noEvents: true }),
  ]))
  const cut = `${'一二三四五六七八九十'.repeat(8)}…`
  assert.equal(Array.from(cut).length, 81, '80 字 + 一个省略号')
  assert.ok(prompt.includes(cut), `100 字标题要截到 80 字 + …：\n${prompt}`)
  assert.equal(prompt.includes(long), false, '整条长标题不该还在')
  // 正好 80 字：一个字都不动。
  const exact = '一二三四五六七八九十'.repeat(8)
  assert.ok(buildSummaryPrompt(summaryReport([
    summaryTaskRow('t_exact', exact, { status: 'open', aliveAtEnd: true }),
  ])).includes(exact), '80 字以内不该被截')
})

test('buildSummaryPrompt drops the 仍在进行 line when nothing is still open', async () => {
  const { buildSummaryPrompt } = await helpers()
  // 全是 `aliveAtEnd: false` 的行：一个还欠着的都没有。
  const report = summaryReport([summaryTaskRow('t_c', 'C1'), summaryTaskRow('t_d', 'D1')], { alive: 0 })
  report.tasks.forEach((row) => { row.aliveAtEnd = false })
  const prompt = buildSummaryPrompt(report)
  assert.equal(prompt.includes('仍在进行'), false, `没有存活项时整行都该省掉：\n${prompt}`)
  assert.match(prompt, /已完成（2）：C1 \/ D1/, prompt)
  // 全空（连一项都没有）也是一段可用的 prompt，不是 undefined 拼出来的。
  const empty = buildSummaryPrompt(undefined)
  assert.equal(typeof empty, 'string')
  assert.equal(empty.includes('undefined'), false)
  assert.equal(empty.includes('仍在进行'), false, empty)
  assert.equal(empty.includes('已完成'), false, empty)
})

test('buildSummaryPrompt lists a noEvents 存活项 — that is the 老账', async () => {
  const { buildSummaryPrompt } = await helpers()
  const prompt = buildSummaryPrompt(summaryReport([
    summaryTaskRow('t_old', '十月就挂着的那件事', {
      status: 'open', createdAt: Date.parse('2026-10-01T00:00:00.000Z'),
      doneAt: null, aliveAtEnd: true, noEvents: true,
    }),
    summaryTaskRow('t_done', '标题C'),
  ]))
  const line = prompt.split('\n').find((text) => text.startsWith('仍在进行'))
  assert.ok(line, `区间内一点动静都没有的存活项也必须列：\n${prompt}`)
  assert.match(line, /十月就挂着的那件事/)
})

test('the summary view offers 「让 Agent 写总结」 only once the data is in hand', async () => {
  const week = await mountWeekPanel({ report: weekReport() })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    const action = () => week.panel.draw().hosts
      .find((n) => n.type === 'button' && n.props?.['data-week-action'] === 'write')
    assert.equal(action(), undefined, '还在进行中这一档时没有这个按钮')
    clickView(week.panel, 'week')
    // v4: entering reads nothing; the data arrives when 「生成总结」 is pressed.
    assert.equal(action(), undefined, '还没生成，不能写')
    summaryButton(week.panel).props.onClick()
    // Mid-read: nothing to write from yet.
    assert.equal(action(), undefined, '数据还没到，不能写')
    await week.panel.tick()
    await week.panel.tick()
    const button = action()
    assert.ok(button, '数据到了就该有「让 Agent 写总结」')
    assert.equal(nodeText(button), '让 Agent 写总结')
  } finally {
    week.restore()
  }
})

test('the two inline dictionaries have the same keys and no duplicates', async () => {
  const source = readFileSync(path.join(root, 'client.js'), 'utf8')
  const at = (needle) => source.indexOf(needle)
  const zh = source.slice(at('const zh = {'), at('const en = {'))
  const en = source.slice(at('const en = {'), at('const DICTS'))
  const keys = (text) => [...text.matchAll(/^\s*'([a-zA-Z.]+)':/gm)].map((m) => m[1])
  const zhKeys = keys(zh)
  const enKeys = keys(en)
  // Duplicates are invisible in a render (the last one wins) and are exactly how
  // an English block once landed inside the Chinese dictionary. Fail loudly.
  for (const [name, list] of [['zh', zhKeys], ['en', enKeys]]) {
    const seen = new Set()
    for (const key of list) {
      assert.equal(seen.has(key), false, `${name} 里 ${key} 出现了两次`)
      seen.add(key)
    }
  }
  assert.deepEqual([...zhKeys].sort(), [...enKeys].sort(), '两份字典的键集必须一致')
  // v3/v4「总结」视图用到的键，一个都不能漏。
  for (const key of [
    'view.week', 'week.loading', 'week.created', 'week.started', 'week.done',
    'week.cancelled', 'week.stock', 'week.scope', 'week.empty', 'week.col.date',
    'week.col.workspace', 'week.write',
    // v4：时间范围选择器 + 存活口径
    'week.alive', 'week.col.alive', 'week.aliveHint', 'week.range.from',
    'week.range.to', 'week.range.generate', 'week.range.invalid',
    // v5：写总结落到哪个工作区（说出了名字 / 退回默认 / 常驻那句提示）。
    'week.written', 'week.writtenDefault', 'week.noSummaryWorkspace', 'week.failed',
  ]) {
    assert.ok(zhKeys.includes(key), `zh 缺 ${key}`)
    assert.ok(enKeys.includes(key), `en 缺 ${key}`)
  }
})

// ------------------------- v5: 写总结的会话自动落到 summary 工作区
//
// 人单独建了一个 `summary` 工作区，希望"所有总结都在一个工作区里"。所以开写
// 总结的会话时，从**已加载的注册表**里认一个总结工作区，认出就落进去，认不出
// 就退回宿主默认工作区，并在这个视图里说明一句。
//
// 不硬编码 UUID：那个 id 只属于这台机器，写死会让插件在别人的 profile 里失效。

/** 这台机器上的真实形状（只是测试数据，不是插件里认的 id）。 */
const SUMMARY_WORKSPACE_ID = 'd7722f0b-550a-48a5-97fb-ba4504b873a8'

test('summaryWorkspaceId: a title that is exactly summary wins, trimmed and case-insensitive', async () => {
  const { summaryWorkspaceId } = await helpers()
  assert.equal(typeof summaryWorkspaceId, 'function', 'bundle 必须导出 summaryWorkspaceId')
  for (const title of ['summary', 'Summary', ' summary ', 'SUMMARY', '\tSummary\n']) {
    assert.equal(
      summaryWorkspaceId([{ workspaceId: 'w_s', title, path: '/Users/x/repos/summary' }]),
      'w_s',
      `${JSON.stringify(title)} 应该认出是总结工作区`,
    )
  }
  // 每个工作区对象里 `title` 与 `path` 各一条：path 换了也一样（靠的是标题）。
  assert.equal(
    summaryWorkspaceId([{ workspaceId: 'w_s', title: 'Summary', path: '/somewhere/else' }]),
    'w_s',
  )
})

test('summaryWorkspaceId: a title containing summary matches; a Chinese title does not', async () => {
  const { summaryWorkspaceId } = await helpers()
  assert.equal(summaryWorkspaceId([{ workspaceId: 'w_a', title: 'my summary', path: '/a' }]), 'w_a')
  assert.equal(summaryWorkspaceId([{ workspaceId: 'w_a', title: 'My Summary Notes', path: '/a' }]), 'w_a')
  // 复数不匹配：`Summaries` 里没有 `summary` 这个子串，规则就是子串匹配。
  assert.equal(summaryWorkspaceId([{ workspaceId: 'w_a', title: 'Work Summaries', path: '/a' }]), '')
  // 不拿中文去猜：用户用的是 `summary`，猜「工作总结」会落进一个不相干的工作区。
  assert.equal(summaryWorkspaceId([{ workspaceId: 'w_a', title: '工作总结', path: '/work/summary-beifen' }]), '')
  assert.equal(summaryWorkspaceId([{ workspaceId: 'w_a', title: '项目甲', path: '/work/a' }]), '')
})

test('summaryWorkspaceId: several candidates → the first one in the list, no sorting', async () => {
  const { summaryWorkspaceId } = await helpers()
  assert.equal(summaryWorkspaceId([
    { workspaceId: 'w_z', title: 'zeta summary', path: '/z' },
    { workspaceId: 'w_a', title: 'alpha summary', path: '/a' },
  ]), 'w_z', '列表顺序就是优先级，不排字母序')
  // 精确标题优先于"包含"：精确那条排后面也要它。
  assert.equal(summaryWorkspaceId([
    { workspaceId: 'w_contain', title: 'my summary', path: '/a' },
    { workspaceId: 'w_exact', title: 'SUMMARY', path: '/b' },
  ]), 'w_exact', '标题正好等于 summary 的比"包含 summary"的优先')
  // 两条都精确：仍然是列表里靠前的那条。
  assert.equal(summaryWorkspaceId([
    { workspaceId: 'w_first', title: 'summary', path: '/a' },
    { workspaceId: 'w_second', title: 'Summary', path: '/b' },
  ]), 'w_first')
})

test('summaryWorkspaceId: a path whose last segment is summary matches, after titles lose', async () => {
  const { summaryWorkspaceId } = await helpers()
  assert.equal(summaryWorkspaceId([
    { workspaceId: 'w_t', title: '项目甲', path: '/work/a' },
    { workspaceId: 'w_p', title: '项目乙', path: '/Users/someone/repos/summary' },
  ]), 'w_p')
  // 尾段比较是大小写不敏感的，但没有 `summary` 的尾段不算。
  assert.equal(summaryWorkspaceId([{ workspaceId: 'w_p', title: 'x', path: '/repos/Summary' }]), 'w_p')
  assert.equal(summaryWorkspaceId([{ workspaceId: 'w_p', title: 'x', path: '/repos/summary-old' }]), '')
  // 尾段比较前忽略结尾的斜杠。
  assert.equal(summaryWorkspaceId([{ workspaceId: 'w_p', title: 'x', path: '/repos/summary/' }]), 'w_p')
  // 标题命中优先于路径命中，哪怕路径那条排在前面。
  assert.equal(summaryWorkspaceId([
    { workspaceId: 'w_path', title: '项目乙', path: '/repos/summary' },
    { workspaceId: 'w_title', title: 'my summary', path: '/b' },
  ]), 'w_title', '标题规则整体优先于路径规则')
})

test('summaryWorkspaceId: no match, empty and malformed input all answer an empty id', async () => {
  const { summaryWorkspaceId } = await helpers()
  assert.equal(summaryWorkspaceId([]), '')
  assert.equal(summaryWorkspaceId([...SAMPLE_WORKSPACES]), '', '样本注册表里没有总结工作区')
  // 不抛：注册表读失败时调用方传进来的是 `[]`，但别让它因为脏数据炸掉整个视图。
  for (const weird of [undefined, null, 'nope', 42, {}, [null, undefined, {}, { title: null, path: null }]]) {
    assert.equal(summaryWorkspaceId(weird), '', `${JSON.stringify(weird)} 应该答 ''`)
  }
  // 没有 id 的工作区不能"命中然后又给出空 id 以外的价值"——它就是一个空答案。
  assert.equal(summaryWorkspaceId([{ title: 'summary', path: '/repos/summary' }]), '')
})

test('writing the summary lands the session in the summary workspace', async () => {
  const registry = [
    { workspaceId: 'w_1', title: '项目甲', path: '/work/a' },
    { workspaceId: SUMMARY_WORKSPACE_ID, title: 'summary', path: '/tmp/fixture/summary' },
  ]
  const write = makeWriteServices()
  const week = await mountWeekPanel({ report: weekReport(), registry, options: { services: write.services } })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    writeAction(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(write.createCalls.length, 1, '写总结要建一个会话')
    assert.deepEqual(
      write.createCalls[0], { workspaceId: SUMMARY_WORKSPACE_ID },
      '会话必须落在 summary 工作区里',
    )
    // 反馈里带上工作区名：人要知道总结写进哪儿了。
    assert.match(nodeText(writeAction(week.panel)), /让 Agent 写总结/, '按钮文字不变')
    // 成功提示走 notice 通道，**不进** alert：红色告警 + 重试按钮会被读成失败。
    const banner = noticeTexts(week.panel.draw()).join(' ')
    assert.match(banner, /总结草稿/, `成功提示要带工作区：${banner}`)
    assert.match(banner, /工作区.*summary/, `提示里要说出工作区名：${banner}`)
    // 认出来了就不该再提"默认工作区"。
    assert.equal(banner.includes('默认工作区'), false, banner)
    // 而且它绝不能出现在错误条里。
    assert.equal(alertTexts(week.panel.draw()).length, 0, '成功不该渲染成 role="alert"')
    // 认出来了就没有那行提示。
    const hint = week.panel.draw().hosts.find((n) => n.props?.['data-week'] === 'noworkspace')
    assert.equal(hint, undefined, '认出工作区时不该有"没找到"那行')
  } finally {
    week.restore()
  }
})

test('without a summary workspace the write falls back to the default one and says so', async () => {
  // 注册表里没有总结工作区（SAMPLE_WORKSPACES 就是这种）。
  const write = makeWriteServices()
  const week = await mountWeekPanel({
    report: weekReport(), registry: [...SAMPLE_WORKSPACES], options: { services: write.services },
  })
  try {
    week.panel.draw(true)
    await week.panel.tick()
    clickView(week.panel, 'week')
    await week.panel.tick()
    summaryButton(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    // 认不出时**仍然要能写**：这不是错误，只是落到默认工作区。
    assert.ok(writeAction(week.panel), '认不出工作区也要有按钮')
    writeAction(week.panel).props.onClick()
    await week.panel.tick()
    await week.panel.tick()
    assert.equal(write.createCalls.length, 1, '认不出也要照常建会话')
    assert.deepEqual(write.createCalls[0], {}, '认不出时一个工作区都不塞进去（宿主默认）')
    const banner = noticeTexts(week.panel.draw()).join(' ')
    assert.match(banner, /默认工作区/, `提示要说清落到哪了：${banner}`)
    assert.equal(alertTexts(week.panel.draw()).length, 0, '落到默认工作区不是错误，不该报警')
    // 常驻小字：告诉人该建一个，而不是每次写完才想起来。
    const hint = week.panel.draw().hosts.find((n) => n.props?.['data-week'] === 'noworkspace')
    assert.ok(hint, '认不出时视图里要有一行常驻说明')
    assert.match(nodeText(hint), /summary/, `说明里要提到 summary：${nodeText(hint)}`)
    assert.match(nodeText(hint), /默认工作区/, nodeText(hint))
  } finally {
    week.restore()
  }
})

/**
 * Fakes for the three browser services the write path reaches for. They are
 * handed in through `mountPanel`'s `services` (the same route the start-up
 * cases use), so `service(ctx, name)` answers them at click time.
 *
 * @returns {{ services: object, createCalls: Array<object> }}
 */
function makeWriteServices() {
  const createCalls = []
  const services = {
    sessions: {
      create: async (input) => {
        createCalls.push(input ?? null)
        return 's_summary'
      },
      retain: (id) => ({
        binding: { sessionId: id, token: 'b' },
        ready: Promise.resolve(),
        release: () => {},
      }),
    },
    uiWorkspace: { openSession: () => {} },
    conversation: { input: { requestDraftInitialization: () => 'applied' } },
  }
  return { services, createCalls }
}

/** The 「让 Agent 写总结」 button of the rendered panel. */
function writeAction(panel) {
  return panel.draw().hosts
    .find((n) => n.type === 'button' && n.props?.['data-week-action'] === 'write')
}

// =========================================== v6: 一条工作项可以挂多个工作区
//
// 两条用户需求（原话）：
//   「工作项在挂载那个工作区的时候，允许多选。并且这个多选是我可以一次勾选多个，
//     不需要你勾选一个之后它又自动关闭。」
//   「如果挂载了对话的话，这个地方可以自动添加对话所属的工作区。」
//
// Host 侧已经改完：task 上有 `workspaces: [{ id, path }]`（有序、去重），
// `workspaceId` / `workspacePath` 仍是**第一个**的镜像；`PATCH /update` 收
// `{ workspaces }`；`POST /link-session` 收 `{ sessionId, workspaceId?, workspacePath? }`
// 并且是"并进列表"（不动主工作区）。下面钉的是浏览器那一半。

/** 注册表：三条，前缀故意叠在一起，用来验最长前缀匹配。 */
const MULTI_REGISTRY = [
  { workspaceId: 'w_1', title: 'popup_rec', path: '/repo/popup_rec' },
  { workspaceId: 'w_2', title: '项目乙', path: '/repo/a' },
  { workspaceId: 'w_3', title: '项目丙', path: '/repo/a/b' },
]

/**
 * 一条带 `workspaces` 的工作项。`workspaceId` / `workspacePath` 照 Host 的口径写成
 * 第一个的镜像：老客户端只读这两个字段时看到的仍是主工作区。
 */
function multiTask({ id = 't_multi', title = '多绑定的一条', ids = [], registry = MULTI_REGISTRY, ...rest } = {}) {
  const listed = ids.map((value) => {
    const found = registry.find((item) => item.workspaceId === value)
    return { id: value, path: found?.path ?? '' }
  })
  return {
    ...detailTask({ id, title, ...rest }),
    workspaces: listed,
    workspaceId: listed[0]?.id ?? null,
    workspacePath: listed[0]?.path ?? '',
  }
}

// ------------------------------------------------------ v6: 纯函数

test('workspaceOfCwd matches exactly, then by the LONGEST prefix, and says null otherwise', async () => {
  const { workspaceOfCwd } = await helpers()
  assert.equal(typeof workspaceOfCwd, 'function', 'bundle 必须导出 workspaceOfCwd')
  // 精确命中优先。
  assert.deepEqual(workspaceOfCwd(MULTI_REGISTRY, '/repo/a'), { id: 'w_2', path: '/repo/a' })
  assert.deepEqual(workspaceOfCwd(MULTI_REGISTRY, '/repo/popup_rec'), { id: 'w_1', path: '/repo/popup_rec' })
  // ★ 最长前缀：`/repo/a/b` 命中 `/repo/a/b`（精确），`/repo/a/b/src` 命中 `/repo/a/b`
  // 而不是 `/repo/a`——两个前缀都成立时，取更长的那个。
  assert.deepEqual(workspaceOfCwd(MULTI_REGISTRY, '/repo/a/b/src/deep'), { id: 'w_3', path: '/repo/a/b' })
  assert.deepEqual(workspaceOfCwd(MULTI_REGISTRY, '/repo/a/b'), { id: 'w_3', path: '/repo/a/b' })
  // 前缀必须落在路径分隔符上：`/repo/ab` 不是 `/repo/a` 的子目录。
  assert.equal(workspaceOfCwd(MULTI_REGISTRY, '/repo/ab'), null)
  // 都没有 → null；cwd 空着 / 不是字符串 → null。
  assert.equal(workspaceOfCwd(MULTI_REGISTRY, '/elsewhere/x'), null)
  assert.equal(workspaceOfCwd(MULTI_REGISTRY, ''), null)
  assert.equal(workspaceOfCwd(MULTI_REGISTRY, undefined), null)
  assert.equal(workspaceOfCwd(MULTI_REGISTRY, null), null)
  // 坏输入不抛。
  assert.equal(workspaceOfCwd(undefined, '/repo/a'), null)
  assert.equal(workspaceOfCwd([null, 42, { workspaceId: 'w_x', path: '' }], '/repo/a'), null)
})

test('filterByWorkspace shows a task under EVERY workspace it is bound to', async () => {
  const { filterByWorkspace, UNASSIGNED } = await helpers()
  const both = { id: 't_both', workspaceId: 'w_1', workspacePath: '/work/a', workspaces: [
    { id: 'w_1', path: '/work/a' }, { id: 'w_2', path: '/work/b' },
  ] }
  // 需求原文：「挂载那个工作区的时候，允许多选」——筛任何一个都得看得见它。
  assert.deepEqual(filterByWorkspace([both], 'w_1').map((t) => t.id), ['t_both'], '筛 w_1 要看得见')
  assert.deepEqual(filterByWorkspace([both], 'w_2').map((t) => t.id), ['t_both'], '筛 w_2 要看得见')
  assert.deepEqual(filterByWorkspace([both], 'w_3').map((t) => t.id), [], '没挂的工作区不该看见')
  assert.deepEqual(filterByWorkspace([both], UNASSIGNED).map((t) => t.id), [], '挂了工作区就不是「未安排」')
  // 老数据（没有 `workspaces` 字段）：照旧按 `workspaceId` 认。
  const legacy = { id: 't_old', workspaceId: 'w_2', workspacePath: '/work/b' }
  assert.deepEqual(filterByWorkspace([legacy], 'w_2').map((t) => t.id), ['t_old'])
  // `workspaces: []` 但 `workspaceId` 还留着（老 Host / 老数据）时，仍按镜像算已绑定。
  const emptyList = { id: 't_e', workspaceId: 'w_1', workspaces: [] }
  assert.deepEqual(filterByWorkspace([emptyList], 'w_1').map((t) => t.id), ['t_e'])
  assert.deepEqual(filterByWorkspace([emptyList], UNASSIGNED).map((t) => t.id), [])
})

// ------------------------------------------------------ v6: 行上的多选面板

/**
 * 行上那个 `RowWorkspace` **元素**（从这一次 render 的结果里取，不另外多渲染一次：
 * 面板那一版 `tasks` 与这次 render 是同一份，多渲染一次只会多一张 hook 表）。
 */
function workspacePickerElement(panel, title) {
  const hosts = panel.draw().hosts
  const at = hosts.findIndex((n) => n.props?.role === 'listitem'
    && findFirst([n], (c) => c.type === 'span' && c.children?.join?.('') === title) !== undefined)
  assert.ok(at >= 0, `找不到标题为「${title}」的行`)
  // 点开之后行里那一格是一个 `position: relative` 的盒子，里面装着按钮与浮层。
  const cell = (hosts[at].children ?? []).flat().find((c) => typeof c?.type === 'function'
    && c.type.name === 'RowWorkspace')
  assert.ok(cell, `「${title}」这一行里没有 RowWorkspace`)
  return cell
}

/**
 * 在**自己的一张 hook 表**里渲染一次 `RowWorkspace`，返回它的整棵元素树。
 *
 * 面板那张表不能借用：`Row` 自己也用 `useState`，两边串槽会让「面板开着」读成
 * 面板的某个无关状态。
 */
function renderElement(element, panel, state = undefined) {
  const outer = {
    slots: panel.hooks.slots, cursor: panel.hooks.cursor,
    scope: panel.hooks.scope, rendering: panel.hooks.rendering,
  }
  const table = state ?? []
  panel.hooks.slots = table
  panel.hooks.cursor = 0
  panel.hooks.rendering = true
  try {
    const tree = element.type(element.props)
    // 一个元素（不是数组）：下面的 `findFirst` 收的是节点列表。收起态是按钮，
    // 展开态是外面那个 `position: relative` 的盒子，两者都在这一棵里。
    const node = Array.isArray(tree) ? { type: 'span', props: {}, children: tree } : tree
    return { tree: node, table }
  } finally {
    Object.assign(panel.hooks, outer)
  }
}

/**
 * 取一次元素 + 渲染一次：`state` 给上一次的表，就相当于"同一格再渲染一遍"。
 *
 * `element` 也要能传进来：面板重画时会**按同一份 `tasks`** 再渲染一遍开着的
 * 那一格（`open` 在它自己的表里，于是浮层出现），那一次渲染会把下一次读到的
 * 树换成另一张表——所以点开之后一律复用点开前取到的那一个元素。
 */
function renderPicker(panel, title, state = undefined, element = undefined) {
  return renderElement(element ?? workspacePickerElement(panel, title), panel, state)
}

/**
 * 等面板把手头这一笔写**整条**做完（写 + 随后的对账读）。
 *
 * 只等"列表变成 N 个"不够：合并是写完之后立刻做的，Host 随后答的还是旧列表，
 * 那一次对账会把合并盖掉。真 React 里用户看到的是**最后**那一版，所以要等到
 * 没有新请求为止。
 */
async function settle(queries = async () => 0) {
  // "没有新请求"要连着几次都是同一份：一笔写之后紧跟的那次对账读通常就在同一次
  // 宏任务里。`queries` 可以返回 Promise（比如 fetch 还没回来时还记不上账）。
  let last = -1
  let stable = 0
  for (let at = 0; at < 200 && stable < 5; at += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    const now = Number(await queries()) || 0
    if (now === last) stable += 1
    else { stable = 0; last = now }
  }
}

/**
 * 面板那一版 `tasks` 里这一条（`workspaceId` 读的是**面板的**状态，不是渲染快照）。
 *
 * 真 React 在 `setTasks` 之后会把行重绘一次，`RowWorkspace` 收到的是新的 `task`；
 * 替身 `mountPanel` 只在用例主动重画时才重绘。所以重画一次、取这一刻的元素、再把
 * `task` 换成面板里那一条——这就是"写完之后 React 会给它什么"。
 */
function freshPicker(panel, title) {
  const element = workspacePickerElement(panel, title)
  const live = panelTasks(panel).find((item) => item?.id === element.props?.task?.id)
  return live === undefined ? element : { ...element, props: { ...element.props, task: live } }
}

/** 渲染出来的浮层里所有 `<input type="checkbox">`（每个旁边一个 `<label>`）。 */
function checkboxes(tree) {
  const found = []
  const walk = (value) => {
    // `h(type, props, [a, b])` 的孩子是**一个数组**（JSX 才是平铺的），两种都要走。
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (value === null || value === undefined || typeof value !== 'object') return
    if (value.type === 'input' && value.props?.type === 'checkbox') found.push(value)
    walk(value.children ?? [])
  }
  walk([tree])
  return found
}

/** 一个按 `data-workspace-option` 认出来的复选项（'' = 「未安排」那一项）。 */
function optionBox(tree, id) {
  const node = checkboxes(tree).find((n) => n.props?.['data-workspace-option'] === id)
  assert.ok(node, `面板里没有「${id === '' ? '未安排' : id}」那一项：${checkboxes(tree).map((n) => n.props?.['data-workspace-option'])}`)
  return node
}

test('a row bound to several workspaces shows the primary title and +N', async () => {
  const { stub } = serveMultiBoard(multiTask({ ids: ['w_1', 'w_2'] }))
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = stub
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    // 多个：主工作区标题 + ` +N`（N 是**其余**的个数）。
    assert.equal(flattenText(workspaceButton(panel, '多绑定的一条')), 'popup_rec +1')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('the row workspace cell says 待安排 / one title / title +N', async () => {
  // 三态放在一起钉：一条没绑、一条绑一个、一条绑三个。
  const board = [
    multiTask({ id: 't_none', title: '没绑的' }),
    multiTask({ id: 't_one', title: '绑一个的', ids: ['w_2'] }),
    multiTask({ id: 't_many', title: '绑三个的', ids: ['w_1', 'w_2', 'w_3'] }),
  ]
  const { stub } = serveStaleBoard(board[0], MULTI_REGISTRY)
  const serveAll = async (url, init) => {
    if ((init?.method ?? 'GET') === 'GET' && String(url).endsWith('/list')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: board }) }
    }
    return stub(url, init)
  }
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = serveAll
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    assert.equal(flattenText(workspaceButton(panel, '没绑的')), '待安排')
    assert.equal(flattenText(workspaceButton(panel, '绑一个的')), '项目乙')
    const many = workspaceButton(panel, '绑三个的')
    assert.equal(flattenText(many), 'popup_rec +2')
    // 悬停给完整标题：按钮上永远放不下。
    assert.match(many.props.title, /popup_rec/)
    assert.equal(many.props['aria-expanded'], false, '收起态要说自己是收起的')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('ticking a second and third workspace PATCHes the whole list and keeps the panel open', async () => {
  const task = multiTask({ ids: ['w_1'] })
  // 真 Host：写进去的列表，下一次读回来就是它。多选面板要连点三次，所以这里
  // 用的替身必须和 Host 一样"记账"，而不是 `serveStaleBoard` 那种"读停在旧版"。
  const { stub, state } = serveMultiBoard(task)
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = stub
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()

    // 1) 点开：浮层里每个工作区一个复选框，当前绑着的那个是勾上的。
    //    元素在**开之前**取：开之后面板重画会把这个开着的格子也渲染出来。
    const cell = workspacePickerElement(panel, '多绑定的一条')
    const opened = renderPicker(panel, '多绑定的一条', undefined, cell)
    // 点按钮 → `open` 成为 true（同一个 hook 表再渲染一次）。
    const trigger = findFirst([opened.tree], (n) => n.type === 'button' && n.props?.['data-workspace'] === 'w_1')
    assert.ok(trigger, `收起态应当有一个工作区按钮：${flattenText(opened.tree)}`)
    assert.equal(trigger.props['aria-expanded'], false)
    trigger.props.onClick()
    const open = renderPicker(panel, '多绑定的一条', opened.table, cell)
    assert.ok(checkboxes(open.tree).length >= MULTI_REGISTRY.length, `点开之后每个工作区一个复选框：${JSON.stringify(open.tree, (k, v) => (typeof v === 'function' ? '<fn>' : v)).slice(0, 900)}`)
    // 面板是 `role="group"`，按钮说自己是展开的。
    const group = findFirst([open.tree], (n) => n.props?.role === 'group')
    assert.ok(group, '浮层要是 role="group"')
    const openTrigger = findFirst([open.tree], (n) => n.type === 'button' && n.props?.['aria-expanded'] !== undefined)
    assert.equal(openTrigger?.props['aria-expanded'], true, '点开之后按钮要说自己是展开的')
    assert.equal(optionBox(open.tree, 'w_1').props.checked, true, '已绑的 w_1 是勾上的')
    assert.equal(optionBox(open.tree, 'w_2').props.checked, false)
    // 主工作区在行尾标「主」。
    assert.match(flattenText(group), /主/, '第一位要标「主」')

    // 2) 勾第二个：PATCH 发出**整份**列表，面板不关。
    const writesBefore = state.writes.length
    await optionBox(open.tree, 'w_2').props.onChange({ target: { checked: true } })
    await until(() => state.writes.length > writesBefore, '勾第二个工作区没有发出 PATCH')
    const first = state.writes.at(-1)
    assert.equal(first.method, 'PATCH')
    assert.match(first.target, /\/update\?id=t_multi$/)
    assert.deepEqual(first.body, { workspaces: [
      { id: 'w_1', path: '/repo/popup_rec' }, { id: 'w_2', path: '/repo/a' },
    ] }, `body 要带完整列表：${JSON.stringify(first.body)}`)
    // 等这一笔写**整个**走完（写 + 随后的对账读）：真 React 这时已经重绘过这一行。
    // 只看"列表变成 2 个"会在中途放行——Host 答应的是旧列表，紧接着又把合并盖掉。
    await settle(() => state.calls.length)
    // ★ 「不需要你勾选一个之后它又自动关闭」：同一张表再渲染，复选框还在。
    const stillOpen = renderPicker(panel, '多绑定的一条', opened.table, freshPicker(panel, '多绑定的一条'))
    assert.ok(checkboxes(stillOpen.tree).length >= MULTI_REGISTRY.length,
      '勾完一项面板不许关：还要看得到复选框')
    assert.equal(optionBox(stillOpen.tree, 'w_2').props.checked, true)
    assert.equal(optionBox(stillOpen.tree, 'w_1').props.checked, true)

    // 3) 再勾第三个：列表变成 3 个，新勾的追加在末尾。
    await optionBox(stillOpen.tree, 'w_3').props.onChange({ target: { checked: true } })
    await until(() => state.writes.length > writesBefore + 1, '勾第三个工作区没有发出 PATCH')
    const second = state.writes.at(-1)
    assert.deepEqual(second.body.workspaces.map((item) => item.id), ['w_1', 'w_2', 'w_3'],
      '新勾的追加在末尾')

    // 4) 再点一次第三个 → 取消：列表回到 2 个，顺序不乱。
    await settle(() => state.calls.length)
    const again = renderPicker(panel, '多绑定的一条', opened.table, freshPicker(panel, '多绑定的一条'))
    await optionBox(again.tree, 'w_3').props.onChange({ target: { checked: false } })
    await until(() => state.writes.length > writesBefore + 2, '取消勾选没有发出 PATCH')
    assert.deepEqual(state.writes.at(-1).body.workspaces.map((item) => item.id), ['w_1', 'w_2'])

    // 5) 「完成」按钮关掉它。
    const finish = findFirst([again.tree], (n) => n.type === 'button' && /完成/.test(flattenText(n)))
    assert.ok(finish, '面板底部要有「完成」按钮')
    finish.props.onClick()
    const closed = renderPicker(panel, '多绑定的一条', opened.table, freshPicker(panel, '多绑定的一条'))
    assert.equal(checkboxes(closed.tree).length, 0, '点了「完成」就收起')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('unticking the primary workspace promotes the next one', async () => {
  const task = multiTask({ ids: ['w_1', 'w_2', 'w_3'] })
  const { stub, state } = serveMultiBoard(task)
  const panel = await mountPanel()
  const realFetch = globalThis.fetch
  globalThis.fetch = stub
  try {
    panel.draw(true)
    await panel.tick()
    await panel.tick()
    const cell = workspacePickerElement(panel, '多绑定的一条')
    const opened = renderPicker(panel, '多绑定的一条', undefined, cell)
    const trigger = findFirst([opened.tree], (n) => n.type === 'button' && n.props?.['data-workspace'] === 'w_1')
    trigger.props.onClick()
    const open = renderPicker(panel, '多绑定的一条', opened.table, cell)

    // 勾掉第一位：剩下第一个顺位成为主（顺序即数组顺序，不再排序）。
    await optionBox(open.tree, 'w_1').props.onChange({ target: { checked: false } })
    await until(() => state.writes.length > 0, '勾掉主工作区没有发出 PATCH')
    assert.deepEqual(state.writes.at(-1).body.workspaces.map((item) => item.id), ['w_2', 'w_3'],
      '主工作区要顺延到原来第二个')

    await settle(() => state.calls.length)
    const after = renderPicker(panel, '多绑定的一条', opened.table, freshPicker(panel, '多绑定的一条'))
    // 「主」标在现在的第一项上（w_2），不是原来那一位。
    const primaryRow = findFirst([after.tree], (n) => n.props?.['data-workspace-row'] === 'w_2')
    assert.ok(primaryRow, '每一行要有 data-workspace-row')
    assert.match(flattenText(primaryRow), /主/)
    const staleRow = findFirst([after.tree], (n) => n.props?.['data-workspace-row'] === 'w_3')
    assert.doesNotMatch(flattenText(staleRow), /主/)

    // 「未安排」= 清空整张表。
    await optionBox(after.tree, '').props.onChange({ target: { checked: true } })
    await until(() => state.writes.length > 1, '「未安排」没有发出 PATCH')
    assert.deepEqual(state.writes.at(-1).body, { workspaces: [] })
    await settle(() => state.calls.length)
    const empty = renderPicker(panel, '多绑定的一条', opened.table, freshPicker(panel, '多绑定的一条'))
    const emptyTrigger = findFirst([empty.tree], (n) => n.type === 'button' && n.props?.['data-workspace'] === '')
    assert.equal(flattenText(emptyTrigger), '待安排', '清空之后回到「待安排」')
  } finally {
    globalThis.fetch = realFetch
  }
})

// ------------------------------------------------------ v6: 挂会话自动带上工作区

/** 一个假会话服务：`list.getSnapshot()` 答 `byId`，当前会话的 cwd 就是这里给的。 */
function fakeSessions(byId) {
  return { list: { getSnapshot: () => ({ byId }) } }
}

test('linking a session carries the workspace that session runs in', async () => {
  const server = serveLinkBoard(LINK_BOARD, MULTI_REGISTRY)
  // 会话跑在 `/repo/a/b/src` 里：最长前缀 → `w_3`（`/repo/a/b`），不是 `w_2`。
  const view = await mountTabBody({
    tab: tabInfo(LINK_SESSION_ID),
    fetchStub: server.fetchStub,
    services: { sessions: fakeSessions({ [LINK_SESSION_ID]: { sessionId: LINK_SESSION_ID, cwd: '/repo/a/b/src' } }) },
  })
  try {
    const button = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')
    assert.ok(button, '第一条没有「挂到这」')
    await button.props.onClick()
    await view.panel.tick()
    await view.panel.tick()
    const writes = server.writes()
    assert.equal(writes.length, 1, `应当只发一次写：${JSON.stringify(writes)}`)
    assert.equal(writes[0].method, 'POST')
    assert.deepEqual(writes[0].body, {
      sessionId: LINK_SESSION_ID,
      workspaceId: 'w_3',
      workspacePath: '/repo/a/b',
    }, '挂上会话时要把它所属的工作区一起带上（并进列表，不动主工作区）')
  } finally {
    view.restore()
  }
})

test('a session whose cwd matches no workspace links without a workspaceId', async () => {
  const server = serveLinkBoard(LINK_BOARD, MULTI_REGISTRY)
  const view = await mountTabBody({
    tab: tabInfo(LINK_SESSION_ID),
    fetchStub: server.fetchStub,
    services: { sessions: fakeSessions({ [LINK_SESSION_ID]: { sessionId: LINK_SESSION_ID, cwd: '/nowhere/at/all' } }) },
  })
  try {
    const button = view.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a')
    await button.props.onClick()
    await view.panel.tick()
    await view.panel.tick()
    const body = server.writes()[0].body
    assert.equal(body.sessionId, LINK_SESSION_ID)
    assert.equal('workspaceId' in body, false, `对不上任何工作区就别带：${JSON.stringify(body)}`)
    assert.equal('workspacePath' in body, false)
  } finally {
    view.restore()
  }
})

test('a page with no session service, or a session without a cwd, links exactly as before', async () => {
  // 没有会话服务：保持现状，不报错。
  const noService = serveLinkBoard(LINK_BOARD, MULTI_REGISTRY)
  const first = await mountTabBody({ tab: tabInfo(LINK_SESSION_ID), fetchStub: noService.fetchStub })
  try {
    await first.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a').props.onClick()
    await first.panel.tick()
    await first.panel.tick()
    assert.deepEqual(noService.writes()[0].body, { sessionId: LINK_SESSION_ID })
  } finally {
    first.restore()
  }

  // 会话服务在，但这条会话没有 cwd：同样不带。
  const noCwd = serveLinkBoard(LINK_BOARD, MULTI_REGISTRY)
  const second = await mountTabBody({
    tab: tabInfo(LINK_SESSION_ID),
    fetchStub: noCwd.fetchStub,
    services: { sessions: fakeSessions({ [LINK_SESSION_ID]: { sessionId: LINK_SESSION_ID } }) },
  })
  try {
    await second.draw().hosts.find((n) => n.props?.['data-link'] === 't_link_a').props.onClick()
    await second.panel.tick()
    await second.panel.tick()
    assert.deepEqual(noCwd.writes()[0].body, { sessionId: LINK_SESSION_ID })
  } finally {
    second.restore()
  }
})

test('typing in the description textarea survives the next render', async () => {
  // 用户报过"描述里不太能打字"。数据通路（onChange → 草稿 → PATCH）一直是对的，
  // 但没人钉住**渲染出来的值**：受控输入必须在下一次渲染时等于用户敲的那一版，
  // 否则每敲一下都会被一次重渲染打回去。
  const { panel } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    const textareaOf = () => findFirst([detailBlock(panel, 't_1')], (n) => n.type === 'textarea')
    const area = textareaOf()
    assert.equal(area.props.value, '登录态过期')

    area.props.onChange({ target: { value: '登录态过期（复现步骤已补）' } })
    // 事件之后必须重渲染一次，值要跟着走。
    assert.equal(textareaOf().props.value, '登录态过期（复现步骤已补）', '敲进去的字被渲染打回去了')

    // 连续敲（不等保存）：每一次都要保留。
    textareaOf().props.onChange({ target: { value: '登录态过期（复现步骤已补）\n第二行' } })
    assert.equal(textareaOf().props.value, '登录态过期（复现步骤已补）\n第二行')
  } finally {
    // 收尾：不留草稿给别的用例。
    const { panel: p } = { panel }
    assert.ok(p)
  }
})

test('a save that lands late must not overwrite what the user typed since', async () => {
  // 真实场景：敲完点别处（触发保存）→ 又点回来接着敲。PATCH + reload 回来后，
  // 代码把编辑器的值拉回"服务端那一版"（= 保存时的旧文本），用户刚敲的字被抹掉。
  // 表现就是"描述里不太能打字"：每敲几下就被打回上一版。
  const { panel, restore } = await mountBoard([detailTask()])
  const realFetch = globalThis.fetch
  let releaseWrite
  const gate = new Promise((resolve) => { releaseWrite = resolve })
  let board = [detailTask()]
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: target.endsWith('/list') ? board : [] }) }
    }
    const body = init?.body === undefined ? undefined : JSON.parse(init.body)
    // 写在这里"卡住"，模拟慢网：让用户有机会在它回来之前继续敲。
    await gate
    board = board.map((task) => (task.id === 't_1' ? { ...task, ...body } : task))
    return { ok: true, status: 200, json: async () => ({ ok: true, data: board[0] }) }
  }
  try {
    expandRow(panel, 't_1')
    const area = () => findFirst([detailBlock(panel, 't_1')], (n) => n.type === 'textarea')
    // 1) 敲一版，失焦 → 保存开始（在飞）
    area().props.onChange({ target: { value: '第一版' } })
    area().props.onBlur()
    // 2) 保存还没回来，用户接着敲
    area().props.onChange({ target: { value: '第一版 + 我又敲了一些' } })
    // 3) 慢写回来了
    releaseWrite()
    await panel.tick()
    await panel.tick()
    await panel.tick()
    // ★ 用户后敲的那一版必须还在。
    assert.equal(area().props.value, '第一版 + 我又敲了一些', '在飞的保存把后来敲的字覆盖掉了')
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})

test('typing in the description re-renders, so React cannot revert the DOM value', async () => {
  // 用户实测：「光标能点进去，敲一个字立刻消失，输入法都打不出来」。
  //
  // 根因不是数据通路，而是**没有触发重渲染**：React 处理完一个 input 事件后会把
  // DOM 的值恢复成"当前 props 里的 value"。描述框的 onChange 只改了一个普通对象
  // （`detailDrafts[taskId].description`），没有 setState，于是 React 认为值没变，
  // 把刚敲的字还原掉。IME 因此连候选都组不出来。
  //
  // 这条用例钉的是那条契约：**敲一个字必须让组件重渲染一次**。
  const { panel } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    const area = () => findFirst([detailBlock(panel, 't_1')], (n) => n.type === 'textarea')
    // 取值本身会渲染一次，所以基线要在拿到节点**之后**再记。
    const node = area()
    const baseline = panel.hooks.renders
    node.props.onChange({ target: { value: '登录态过期（复现）' } })
    assert.ok(
      panel.hooks.renders > baseline,
      '描述框改了内容却没有重渲染——React 会把 DOM 值恢复成旧 props，用户敲的字立刻消失',
    )
    assert.equal(area().props.value, '登录态过期（复现）')
  } finally {
    assert.ok(panel)
  }
})

test('typing in a sub-item re-renders too', async () => {
  // 子项输入是同一个毛病：`editItem` 只改 `draft.items`，没有 setState。
  const { panel } = await mountBoard([detailTask()])
  try {
    expandRow(panel, 't_1')
    const inputOf = () => findFirst([detailBlock(panel, 't_1')],
      (n) => n.type === 'input' && n.props?.['data-item'] !== undefined)
    const node = inputOf()
    const baseline = panel.hooks.renders
    node.props.onChange({ target: { value: '复现步骤补齐' } })
    assert.ok(panel.hooks.renders > baseline, '子项输入改了内容却没有重渲染')
    assert.equal(inputOf().props.value, '复现步骤补齐')
  } finally {
    assert.ok(panel)
  }
})

test('a successful blur-save keeps the text the user typed', async () => {
  // 用户实测：「失焦之后内容变回去了，但是 cmd+enter 又出来了」。
  //
  // 保存成功后，代码要从"服务端那一版"取回描述填回编辑器。但它读的是
  // `tasksRef.current` —— 那是**发起保存那一帧**的列表快照（`reload()` 的
  // `setTasks` 还没重渲染），于是拿到的是写之前的旧描述，编辑器被改回去。
  const { panel, restore } = await mountBoard([detailTask()])
  const realFetch = globalThis.fetch
  let board = [detailTask()]
  globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    const target = String(url)
    if (method === 'GET' && target.endsWith('/workspaces')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [] }) }
    }
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: target.endsWith('/list') ? board : [] }) }
    }
    const body = init?.body === undefined ? undefined : JSON.parse(init.body)
    board = board.map((task) => (task.id === 't_1' ? { ...task, ...body } : task))
    return { ok: true, status: 200, json: async () => ({ ok: true, data: board[0] }) }
  }
  try {
    expandRow(panel, 't_1')
    const area = () => findFirst([detailBlock(panel, 't_1')], (n) => n.type === 'textarea')
    area().props.onChange({ target: { value: '新写的内容' } })
    area().props.onBlur()
    await panel.tick()
    await panel.tick()
    await panel.tick()
    assert.equal(area().props.value, '新写的内容', '失焦保存把用户写的内容改回旧版了')
    assert.equal(board.length, 1)
    assert.equal(board[0].description, '新写的内容', '服务端确实存住了')
  } finally {
    globalThis.fetch = realFetch
    restore()
  }
})
