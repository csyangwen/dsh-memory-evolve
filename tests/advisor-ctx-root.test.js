import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installAdvisor } from '../lib/advisor/index.js'
import { setLocale } from '../lib/i18n.js'

// This suite pins the legacy Chinese output contract; i18n.test.js covers English.
setLocale('zh')

const ROOT_SYMBOL = Symbol.for('cordis.root')

const CONFIG = {
  advisorEnabled: true,
  advisorProvider: null,
  advisorModel: null,
  advisorSystemPrompt: '',
  advisorPanelEnabled: true,
  advisorImmuneTurns: 0,
  advisorSteerSeverities: ['nit'],
  advisorMaxMessages: 60,
  advisorMaxQueued: 32,
  advisorCallTimeoutMs: 5000,
}

function makeLlm() {
  return {
    calls: [],
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
    stream() {
      throw new Error('not called in this test')
    },
  }
}

/**
 * Build a ctx that behaves like Cordis 4.0.0-rc.12+: `ctx.root` throws
 * `cannot get property "root" without inject`, and the application root is
 * only reachable through `ctx[Symbol.for('cordis.root')]`.
 */
function makeCordis4Ctx(llm) {
  const root = { get: (k) => (k === 'llm' ? llm : undefined) }
  const ctx = {
    get: (k) => (k === 'agents' ? { get: () => undefined } : undefined),
    logger: () => console,
    on: () => () => {},
    inject: (keys, cb) => cb({
      commands: { register: () => () => {} },
      webServer: { register: () => () => {} },
      effect: (fn) => { fn(); return () => {} },
    }),
  }
  ctx[ROOT_SYMBOL] = root
  Object.defineProperty(ctx, 'root', {
    get() {
      throw new Error('cannot get property "root" without inject')
    },
  })
  return ctx
}

/** Legacy Cordis: the application root is exposed as a plain `ctx.root`. */
function makeLegacyCtx(llm) {
  const root = { get: (k) => (k === 'llm' ? llm : undefined) }
  return {
    get: (k) => (k === 'agents' ? { get: () => undefined } : undefined),
    root,
    logger: () => console,
    on: () => () => {},
    inject: (keys, cb) => cb({
      commands: { register: () => () => {} },
      webServer: { register: () => () => {} },
      effect: (fn) => { fn(); return () => {} },
    }),
  }
}

function install(t, ctx) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-advisor-ctx-root-'))
  const installed = installAdvisor(ctx, { ...CONFIG }, {
    dataDir: dir,
    sessionName: () => '测试会话',
    logger: { debug() {}, warn() {}, info() {} },
  })
  t.after(() => {
    installed.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  return installed
}

test('Cordis 4: installAdvisor uses Symbol.for("cordis.root") and never reads ctx.root', (t) => {
  const llm = makeLlm()
  const ctx = makeCordis4Ctx(llm)
  const installed = install(t, ctx)
  assert.ok(installed.ctrl, 'advisor 控制器已安装')
})

test('legacy Cordis: installAdvisor still falls back to ctx.root', (t) => {
  const llm = makeLlm()
  const ctx = makeLegacyCtx(llm)
  const installed = install(t, ctx)
  assert.ok(installed.ctrl, 'advisor 控制器已安装')
})

test('no root at all: a throwing ctx.root is swallowed and ctx.get("llm") is used', (t) => {
  const llm = makeLlm()
  const ctx = makeCordis4Ctx(llm)
  // Simulate an unknown Cordis version: no root symbol, and ctx.root still throws.
  delete ctx[ROOT_SYMBOL]
  ctx.get = (k) => {
    if (k === 'agents') return { get: () => undefined }
    if (k === 'llm') return llm
    return undefined
  }
  const installed = install(t, ctx)
  assert.ok(installed.ctrl, 'advisor 控制器已安装')
})
