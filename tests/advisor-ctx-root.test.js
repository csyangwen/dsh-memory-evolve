/**
 * Regression: DSH 0.3 / Cordis 4 no longer allows reading `ctx.root`;
 * the advisor must resolve the root context through `Symbol.for('cordis.root')`.
 * This stub throws on any un-injected `ctx.<name>` access just like Cordis 4.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installAdvisor } from '../lib/advisor/index.js'
import { validateRuntimePatch } from '../lib/index.js'

const ROOT = Symbol.for('cordis.root')

function makeStrictCtx() {
  const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }) }
  const root = { get: (key) => (key === 'llm' ? llm : undefined) }
  const target = {
    get: (key) => {
      if (key === 'agents') return { get: () => undefined }
      if (key === 'llm') return undefined // force the root-context lookup
      if (key === 'root') return undefined // like Cordis 4: no service named root
      return undefined
    },
    on: () => () => {},
    inject: (keys, cb) => cb({
      commands: { register: () => () => {} },
      webServer: { register: () => () => {} },
      effect: (fn) => { fn(); return () => {} },
    }),
    logger: () => console,
    [ROOT]: root,
  }
  // Cordis 4 throws when a plugin reads an un-injected service property.
  return new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === 'root') throw new Error('cannot get property "root" without inject')
      return Reflect.get(obj, prop, receiver)
    },
  })
}

test('advisor resolves the root LLM adapter through the Cordis root Symbol', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-advisor-root-'))
  const ctx = makeStrictCtx()
  const config = {
    advisorEnabled: true,
    advisorDataDir: dir,
    advisorProvider: null,
    advisorModel: null,
    advisorSystemPrompt: '',
    advisorPanelEnabled: true,
    advisorImmuneTurns: 0,
    advisorSteerSeverities: ['nit', 'concern', 'blocker'],
    advisorMaxMessages: 60,
    advisorMaxQueued: 32,
    advisorCallTimeoutMs: 5000,
  }
  let installed
  try {
    // Old code (`ctx.get?.('root') ?? ctx.root`) throws here.
    installed = installAdvisor(ctx, config, {
      dataDir: dir,
      sessionName: () => 'test session',
      logger: { debug() {}, warn() {}, info() {} },
      validatePatch: validateRuntimePatch,
    })
    assert.ok(installed.ctrl, 'advisor controller should be installed')
  } finally {
    try { installed?.dispose() } catch { /* ignore cleanup */ }
    rmSync(dir, { recursive: true, force: true })
  }
})
