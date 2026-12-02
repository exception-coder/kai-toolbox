import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { Session, SessionManager } from './sessionManager.js'
import { SessionModelSync } from './sessionModelSync.js'
import { runCodexTurn } from './codexEngine.js'
import type { EngineCatalog } from './engine/engineCatalog.js'

test('multi-engine selection keeps the Forge ID and starts each selected runtime without sending a prompt', async () => {
  const events: Array<{ session: string; event: Record<string, unknown> }> = []
  const manager = new SessionManager((session, event) => events.push({ session, event }),
    { selectableNow: () => true } as unknown as EngineCatalog)
  const run = mock.method(Session.prototype, 'runTurn', async () => {
    assert.fail('selecting an engine must not run a model turn')
  })
  const models = mock.method(SessionModelSync.prototype, 'emitCachedModels', () => {})
  const caps = mock.method(Session.prototype, 'refreshCapabilities', () => {})
  const sessions = (manager as unknown as { sessions: Map<string, Session> }).sessions
  const cwd = process.cwd()
  try {
    manager.start('retired-session', cwd, undefined, 'default', 'trae')
    assert.equal(sessions.has('retired-session'), false)
    assert.equal(events.at(-1)?.event.code, 'ENGINE_UNAVAILABLE')
    manager.start('forge-one', cwd, undefined, 'default', 'codex')
    for (const [index, engine] of ['claude', 'antigravity', 'deepseekHarness', 'hermes', 'zcode', 'pi', 'qwen', 'copilot', 'opencode', 'codex'].entries()) {
      const old = sessions.get('forge-one')
      const native = engine === 'deepseekHarness' ? 'separate-native-id' : undefined
      if (engine === 'deepseekHarness') {
        manager.selectMultiEngine('forge-one', 'unsupported-mode', engine, native, { cwd, mode: 'plan' })
        assert.equal(sessions.get('forge-one'), old)
        assert.equal(events.at(-1)?.event.type, 'multiEngineSelectionFailed')
      }
      const mode = engine === 'deepseekHarness' || engine === 'codex' ? 'default' : 'plan'
      manager.selectMultiEngine('forge-one', String(index), engine, native, { cwd, mode, autoApprove: false })
      assert.deepEqual([...sessions.keys()], ['forge-one'])
      const current = sessions.get('forge-one')
      assert.notEqual(current, old)
      assert.equal(current?.engine, engine)
      assert.equal(current?.sdkSessionId, native)
      assert.equal(current?.permissionMode, mode)
      assert.equal(events.at(-1)?.session, 'forge-one')
      assert.equal(events.at(-1)?.event.selectionRequestId, String(index))
    }
    manager.selectMultiEngine('forge-one', 'retired', 'trae', undefined, { cwd })
    assert.equal(sessions.get('forge-one')?.engine, 'codex')
    assert.equal(events.at(-1)?.event.type, 'multiEngineSelectionFailed')
    manager.selectMultiEngine('forge-one', 'unsupported', 'unknown', undefined, { cwd })
    assert.equal(sessions.get('forge-one')?.engine, 'codex')
    assert.equal(events.at(-1)?.event.type, 'multiEngineSelectionFailed')
    assert.equal(run.mock.callCount(), 0)
  } finally {
    await sessions.get('forge-one')?.dispose()
    run.mock.restore()
    models.mock.restore()
    caps.mock.restore()
  }
})

test('isolated handoffs preserve source until commit and restore each native handle on round trips', async () => {
  const events: Record<string, unknown>[] = []
  const manager = new SessionManager((_id, event) => events.push(event),
    { selectableNow: () => true } as unknown as EngineCatalog)
  const source = new Session('forge', process.cwd(), event => events.push(event))
  source.engine = 'codex'
  source.sdkSessionId = 'codex-native'
  const sessions = (manager as unknown as { sessions: Map<string, Session> }).sessions
  sessions.set('forge', source)
  const observed: Array<{ engine: string; handle?: string; policy: string }> = []
  const run = mock.method(Session.prototype, 'runTurn', async function(this: Session, prompt: string) {
    assert.notEqual(this, source)
    assert.equal(this.strictNativeResume, true)
    if (this.engine === 'codex') {
      assert.equal(this.codexHandoffConfirmation, true)
      assert.equal(this.apiBaseUrl, undefined)
      assert.equal(this.authToken, undefined)
    }
    observed.push({ engine: this.engine, handle: this.sdkSessionId, policy: this.toolPolicy })
    this.sdkSessionId ??= `${this.engine}-native`
    const emit = (this as unknown as { emitRaw: (event: Record<string, unknown>) => void }).emitRaw
    emit({ type: 'assistantDelta', text: `FORGE_HANDOFF_ACK:${prompt}` })
    emit({ type: 'result', stopReason: 'end_turn' })
  })
  source.apiBaseUrl = 'https://source-provider.invalid'
  source.authToken = 'fixture-only'
  const models = mock.method(SessionModelSync.prototype, 'emitCachedModels', () => {})
  try {
    for (const [index, engine] of ['claude', 'pi', 'codex', 'claude'].entries()) {
      const before: string = source.engine
      const native = index >= 2 ? `${engine}-native` : undefined
      await manager.prepareEngineHandoff('forge', String(index), engine, native, String(index))
      assert.equal(source.engine, before)
      const receipt = events.at(-1)!
      assert.equal(receipt.type, 'engineHandoffPrepared')
      assert.equal(receipt.sdkSessionId, `${engine}-native`)
      manager.switchEngine('forge', engine, String(receipt.sdkSessionId))
      assert.equal(source.engine, engine)
    }
    assert.deepEqual(observed, [
      { engine: 'claude', handle: undefined, policy: 'disabled' },
      { engine: 'pi', handle: undefined, policy: 'disabled' },
      { engine: 'codex', handle: 'codex-native', policy: 'review-only' },
      { engine: 'claude', handle: 'claude-native', policy: 'disabled' },
    ])
  } finally { run.mock.restore(); models.mock.restore(); await source.dispose() }
})

test('Codex handoff reaches native confirmation in a project directory with text-only restrictions', async () => {
  const events: Record<string, unknown>[] = []
  const ctx = {
    cwd: process.cwd(), text: 'handoff', sdkSessionId: 'codex-native',
    toolPolicy: 'review-only', permissionMode: 'bypassPermissions',
    signal: new AbortController().signal, emit: (event: Record<string, unknown>) => events.push(event),
    setSdkSessionId() {},
  }
  let reachedNative = false
  const runNative: NonNullable<Parameters<typeof runCodexTurn>[1]> = async options => {
    reachedNative = true
    assert.equal(options.cwd, ctx.cwd)
    assert.equal(options.threadId, ctx.sdkSessionId)
    assert.equal(options.sandbox, 'read-only')
    assert.equal(options.approvalPolicy, 'never')
    assert.equal(options.forbidMcpTools, true)
    assert.equal(options.config?.web_search, 'disabled')
    assert.equal(options.config?.project_doc_max_bytes, 0)
    const features = options.config?.features as Record<string, unknown>
    for (const tool of ['shell_tool', 'unified_exec', 'hooks', 'browser_use', 'plugins']) {
      assert.equal(features[tool], false)
    }
  }
  await runCodexTurn(ctx, runNative)
  assert.equal(events[0]?.code, 'REVIEW_WORKSPACE_FORBIDDEN')
  assert.equal(reachedNative, false)
  await runCodexTurn({ ...ctx, handoffConfirmation: true }, runNative)
  assert.equal(reachedNative, true)
})

test('saved conversation can hand off without loading the unavailable source engine', async () => {
  const events: Record<string, unknown>[] = []
  const manager = new SessionManager((_id, event) => events.push(event),
    { selectableNow: () => false } as unknown as EngineCatalog)
  const run = mock.method(Session.prototype, 'runTurn', async function(this: Session, prompt: string) {
    assert.equal(this.engine, 'codex')
    assert.equal(this.cwd, process.cwd())
    assert.equal(this.codexHome, 'saved-codex-home')
    assert.equal(this.codexHandoffConfirmation, true)
    this.sdkSessionId = 'target-native'
    const emit = (this as unknown as { emitRaw: (event: Record<string, unknown>) => void }).emitRaw
    emit({ type: 'assistantDelta', text: `FORGE_HANDOFF_ACK:${prompt}` })
    emit({ type: 'result', stopReason: 'end_turn' })
  })
  const models = mock.method(SessionModelSync.prototype, 'emitCachedModels', () => {})
  try {
    manager.resume('saved', 'old-native', process.cwd(), 'antigravity')
    assert.equal(manager.runtimeState('saved').sessionPresent, false)
    const activation = { cwd: process.cwd(), codexHome: 'saved-codex-home', mode: 'plan' }
    await manager.prepareEngineHandoff('saved', 'handoff', 'codex', undefined, 'handoff', activation)
    assert.equal(events.at(-1)?.type, 'engineHandoffPrepared')
    assert.equal(manager.runtimeState('saved').sessionPresent, false)

    manager.switchEngine('saved', 'codex', 'target-native', undefined, undefined, false, activation)
    assert.equal(manager.runtimeState('saved').sessionPresent, false)
    manager.switchEngine('saved', 'codex', 'target-native', undefined, undefined, true, activation)
    assert.equal(manager.runtimeState('saved').sessionPresent, true)
    assert.deepEqual(events.at(-1)?.type, 'init')
    assert.equal(events.at(-1)?.sdkSessionId, 'target-native')
  } finally {
    run.mock.restore()
    models.mock.restore()
  }
})

test('saved source context cannot bypass an active or pending native turn', async () => {
  const events: Record<string, unknown>[] = []
  const manager = new SessionManager((_id, event) => events.push(event))
  const sourceState = manager.runtimeState('busy')
  const snapshot = mock.method(manager, 'runtimeState', () => ({ ...sourceState, active: true }))
  const runner = mock.method(Session.prototype, 'runTurn')
  try {
    await manager.prepareEngineHandoff('busy', 'handoff', 'codex', undefined, 'handoff', { cwd: process.cwd() })
    assert.equal(events.at(-1)?.type, 'engineHandoffFailed')
    assert.equal(runner.mock.callCount(), 0)
    snapshot.mock.mockImplementation(() => ({ ...sourceState, pendingDecision: true }))
    await manager.prepareEngineHandoff('busy', 'pending', 'codex', undefined, 'pending', { cwd: process.cwd() })
    assert.equal(events.at(-1)?.type, 'engineHandoffFailed')
    assert.equal(runner.mock.callCount(), 0)
  } finally {
    runner.mock.restore()
    snapshot.mock.restore()
  }
})
