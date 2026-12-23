/**
 * 回归测试：advisor 装配阶段不得以字符串属性读取 `ctx.root`。
 *
 * 背景（issue）：
 * DSH 启动时 `installAdvisor()` 在 `llm` 解析处执行 `ctx.get?.('root') ?? ctx.root`。
 * `root` 不是可 inject 的服务，Cordis 的已装配插件上下文读取未知属性 `ctx.root`
 * 会抛 `cannot get property "root" without inject`；而 `installAdvisor()` 在插件
 * `apply()` 末尾无条件调用，导致整个 dsh-memory-evolve 插件启动加载失败（fiber
 * failed），只能启动后手动重启（走 fiber-less 的未检查访问）才侥幸成功。
 *
 * 修复：根上下文改经 Cordis 的 root 符号 `Symbol.for('cordis.root')` 读取，
 * 保留「从应用根取 llm 适配器」的原始意图。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installAdvisor } from '../lib/advisor/index.js'

const CORDIS_ROOT = Symbol.for('cordis.root')

function stubAgent(id) {
  const events = []
  const session = {
    id,
    header: { cwd: `/proj/${id}` },
    events,
    deriveMessages: () => events
      .filter((e) => e.type === 'user/message' || e.type === 'assistant/message')
      .map((e) => (e.type === 'user/message' ? e.data : e.data.message)),
  }
  const agent = {
    id,
    options: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
    session,
    steer: () => {},
    inject: () => {},
  }
  return { agent, session, events }
}

function stubLlm() {
  const calls = []
  return {
    calls,
    resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }] } }),
    stream(options) {
      calls.push(options)
      const text = '{"note":"建议","severity":"nit"}'
      return {
        [Symbol.asyncIterator]() {
          let done = false
          return {
            next: async () => (done ? { done: true, value: undefined } : (done = true, { done: false, value: { type: 'text-delta', text } })),
          }
        },
      }
    },
  }
}

/**
 * 模拟 Cordis 插件上下文：读取未声明的字符串属性抛 access error；符号属性
 * （如 root 符号）按特殊属性放行。根上下文提供独立的 llm 适配器。
 */
function makeCordisLikeCtx() {
  const listeners = {}
  const agents = new Map()
  const commands = []
  const rootLlm = stubLlm()
  const localLlm = stubLlm()
  const rootCtx = { get: (key) => (key === 'llm' ? rootLlm : undefined) }
  const target = {
    get(key) {
      if (key === 'agents') return { get: (id) => agents.get(id) }
      if (key === 'llm') return localLlm
      return undefined
    },
    llm: localLlm,
    logger: () => console,
    on: (event, fn) => {
      ;(listeners[event] ??= []).push(fn)
      return () => {
        listeners[event] = listeners[event].filter((f) => f !== fn)
      }
    },
    inject: (keys, cb) => cb({
      commands: { register: (def) => { commands.push(def); return () => {} } },
      webServer: { register: () => () => {} },
      effect: (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} },
    }),
    sessionTitle: { get: () => ({ title: '测试会话' }) },
    commands,
  }
  target[CORDIS_ROOT] = rootCtx
  const ctx = new Proxy(target, {
    get(t, prop, recv) {
      if (typeof prop === 'string' && !(prop in t)) {
        throw new Error(`cannot get property "${prop}" without inject`)
      }
      return Reflect.get(t, prop, recv)
    },
  })
  return { ctx, agents, rootLlm, localLlm, listeners, commands }
}

function makeConfig(overrides = {}) {
  return {
    advisorEnabled: true,
    advisorProvider: null,
    advisorModel: null,
    advisorSystemPrompt: '',
    advisorPanelEnabled: true,
    advisorImmuneTurns: 0,
    advisorSteerSeverities: ['nit', 'concern', 'blocker'],
    advisorMaxMessages: 60,
    advisorMaxQueued: 32,
    advisorCallTimeoutMs: 5000,
    ...overrides,
  }
}

function feedRound(rig, sessionId = 'session-1') {
  const { agent, session, events } = stubAgent(sessionId)
  rig.agents.set(sessionId, agent)
  rig.listeners['agent/created']?.[0]?.({ agent })
  let seq = 0
  const feed = (e) => {
    session.events.push(e)
    rig.listeners['session/event']?.forEach((fn) => fn(session, e))
  }
  const event = (type, data, surfaceOp) => ({ type, seq: ++seq, data, surfaceOp })
  feed(event('user/message', { id: 'm1', role: 'user', content: [{ type: 'text', text: '帮我写个函数' }], source: { kind: 'user' } }, 'append'))
  feed(event('step/start', { turn: 1 }))
  feed(event('assistant/message', { message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '好的' }], source: { kind: 'model' } } }, 'append'))
  feed(event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
}

test('启动装配：ctx 读取未声明字符串属性 root 抛错时 installAdvisor 不失败，并从根上下文取 llm', async (t) => {
  const { ctx, agents, rootLlm, localLlm, listeners } = makeCordisLikeCtx()
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-advisor-root-'))
  const config = makeConfig()

  // 修复前此处会抛 `cannot get property "root" without inject`
  const installed = installAdvisor(ctx, config, {
    dataDir,
    sessionName: () => '测试会话',
    logger: { debug() {}, warn() {}, info() {} },
  })
  t.after(() => {
    installed.dispose()
    rmSync(dataDir, { recursive: true, force: true })
  })
  assert.ok(installed.ctrl, 'installAdvisor 应装配成功')

  // 根上下文 llm 应被解析用于评审（而不是当前作用域可能缺适配器的 localLlm）
  installed.ctrl.setSessionOverride('session-1', true)
  feedRound({ agents, listeners, rootLlm, localLlm }, 'session-1')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.ok(rootLlm.calls.length > 0, '评审应调用根上下文 llm')
  assert.equal(localLlm.calls.length, 0, '不应误用当前作用域 llm')
})
