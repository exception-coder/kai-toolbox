import assert from 'node:assert/strict'
import test from 'node:test'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CODEX_WS_CONTEXT_BUDGET_BYTES, type CodexTransportSelection } from './codexTransportPolicy.js'
import { callAppServer, createCodexPredictionProcess, runCodexAppServerTurn, steerCodexAppServerTurn, requestCodexAppServerCleanup, CodexAppServerTurnError } from './codexAppServer.js'
import { codexPredictions, CodexPredictionCoordinator, readCodexPrediction } from './codexPrediction.js'
import { observeCodexProcess } from './codexProcessLifetime.js'
import { CONSULT_READONLY_PROMPT } from './codexSecurity.js'
import { buildCodexConfig, runCodexTurn } from './codexEngine.js'
import { once } from 'node:events'
import { codexResidentAppServers } from './codexResidentAppServer.js'

// Real pipes and EOF, with a local JSON-RPC peer: no account, tools or model calls.
function fixture(mode: 'resident' | 'skillPriority' | 'browserDenied' | 'consultPlugins' | 'managedConsult' | 'consultFinal' | 'consultConfigMissing' | 'nativeStatus' | 'nativeFailure' | 'complete' | 'warnings' | 'hold' | 'holdError' | 'holdCancel' | 'cancel' | 'rpcError' | 'resumeError' | 'slowResume' | 'lostTerminal' | 'crash' | 'steer' | 'transport' | 'externalSource' | 'externalSourceUnexpected' = 'complete', rolloutPath?: string) {
  const child = spawn(process.execPath, ['-e', `
    const mode = ${JSON.stringify(mode)};
    const rolloutPath = ${JSON.stringify(rolloutPath)};
    const rl = require('node:readline').createInterface({input:process.stdin});
    const send = value => process.stdout.write(JSON.stringify(value)+'\\n');
    const watchdog = setTimeout(() => process.exit(91), 20000);
    let draining = false;
    function drain() {
      if (draining) return;
      draining = true;
      clearTimeout(watchdog);
      let pending = 2;
      const done = () => { if (--pending === 0) process.exit(0); };
      process.stdout.write('o'.repeat(1024*1024), done);
      process.stderr.write('e'.repeat(1024*1024), done);
    }
    let resumeRequest;
    let turnNumber = 0;
    const calls = [];
    const turns = new Map();
    process.on('message', message => {
      if (message === 'release') drain();
      if (message === 'crash') process.exit(23);
      if (message?.complete) {
        const threadId = message.complete;
        const id = turns.get(threadId);
        send({method:'item/completed',params:{threadId,turnId:id,item:{type:'agentMessage',id:'answer',text:threadId}}});
        send({method:'turn/completed',params:{threadId,turn:{id,status:'completed'}}});
      }
      if (message === 'resume' && resumeRequest) send({id:resumeRequest.id,result:{thread:{id:'lifecycle-thread'}}});
    });
    process.stdin.on('end', () => { if (!mode.startsWith('hold')) drain(); });
    function complete() {
      send({method:'item/completed',params:{threadId:'lifecycle-thread',turnId:'lifecycle-turn',
        item:{type:'agentMessage',id:'answer',text:mode === 'externalSource' ? '{"answer":true}' : 'fixture answer',
          ...(mode === 'externalSource' || mode === 'consultFinal' ? {phase:'final_answer'} : {})}}});
      if (mode !== 'lostTerminal') send({method:'turn/completed',params:{threadId:'lifecycle-thread',turn:{id:'lifecycle-turn',status:'completed'}}});
    }
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.id == null) return;
      if (mode === 'resident') {
        calls.push(m.method);
        if (m.method === 'turn/start') {
          const threadId = m.params.threadId;
          const id = 'turn-' + ++turnNumber;
          if (turns.has(threadId)) {
            send({method:'turn/completed',params:{threadId,turn:{id:turns.get(threadId),status:'completed'}}});
          }
          turns.set(threadId, id);
          send({id:m.id,result:{turn:{id}}});
          process.send({threadId,id,calls:[...calls]});
          return;
        }
        if (m.method === 'thread/resume' || m.method === 'thread/start') {
          send({id:m.id,result:{thread:{id:m.params.threadId || 'new-thread'}}});
          return;
        }
        if (m.method === 'thread/sample') {
          if (m.params.expectedTurnId === 'cancel-sample') {
            process.send({sampleRequestId:m.id});
            return;
          }
          if (m.params.expectedTurnId !== turns.get(m.params.threadId) || !m.params.disableMcp) {
            send({id:m.id,error:{message:'Unexpected sample scope'}});
            return;
          }
          send({id:m.id,result:{sourceTurnId:m.params.expectedTurnId,text:'resident suggestion'}});
          return;
        }
        if (m.method === 'thread/sample/cancel') {
          process.send({sampleCancelled:m.params.requestId});
          send({id:m.id,result:{}});
          return;
        }
      }
      if (mode === 'rpcError' || mode === 'holdError') { send({id:m.id,error:{message:'fixture RPC failed'}}); return; }
      if (m.method === 'initialize' && mode === 'warnings') {
        send({method:'configWarning',params:{summary:'Ignored setting.\\n user: node_repl.type',details:null}});
        send({method:'warning',params:{message:'Ignored setting. user: node_repl.type'}});
        send({method:'warning',params:{message:'Independent warning'}});
        send({id:m.id,result:{}});
      } else if (m.method === 'skills/list' && mode === 'skillPriority') {
        send({id:m.id,result:{data:[{skills:[{name:'openspec-auto',path:rolloutPath}]}]}});
      } else if (m.method === 'config/read') {
        send({id:m.id,result:mode === 'consultConfigMissing' ? {} : {config:{model_provider:'openai',plugins:{'writer@example':{enabled:true},'unified-computer-use@openai-bundled':{enabled:true}}}}});
      } else if (m.method === 'thread/read' && rolloutPath) {
        send({id:m.id,result:{thread:{path:rolloutPath,modelProvider:'openai'}}});
      } else if (m.method === 'thread/start' || m.method === 'thread/resume') {
        if (m.params.config.developer_instructions === 'external-user-rules'
          && m.params.developerInstructions !== 'external-user-rules') {
          send({id:m.id,error:{message:'Persistent instructions missing on resume'}}); return;
        }
        if (mode === 'skillPriority' && m.params.config['skills.config']?.[0]?.enabled !== false) {
          send({id:m.id,error:{message:'Project priority missing before thread startup'}}); return;
        }
        if (mode === 'consultPlugins' && (m.params.config.features?.plugins !== true
          || m.params.config.plugins?.['writer@example']?.enabled !== false
          || m.params.config.plugins?.['unified-computer-use@openai-bundled']?.enabled !== true
          || !m.params.developerInstructions?.includes('第一步调用 consult_web DISCOVER'))) {
          send({id:m.id,error:{message:'Consultation plugin boundary not applied'}}); return;
        }
        if (mode === 'managedConsult' && (['plugins','computer_use','browser_use','browser_use_external']
          .some(flag => m.params.config.features?.[flag] !== false)
          || m.params.config.plugins?.['unified-computer-use@openai-bundled']?.enabled !== false
          || m.params.config.plugins?.['writer@example']?.enabled !== false
          || !m.params.config.mcp_servers?.['consult-readonly']?.enabled_tools.includes('consult_web')
          || !m.params.developerInstructions?.includes('第一步调用 consult_web DISCOVER')
          || m.params.developerInstructions.includes('浏览器动态节点恢复'))) {
          send({id:m.id,error:{message:'Managed account turn received the wrong browser policy'}}); return;
        }
        if (m.method === 'thread/resume' && m.params.excludeTurns !== true) {
          send({id:m.id,error:{message:'Full history hydration is not allowed'}}); return;
        }
        if (mode === 'resumeError') { send({id:m.id,error:{message:'fixture restore unavailable'}}); return; }
        if (mode === 'slowResume') { resumeRequest = m; process.send?.('resuming'); return; }
        if (mode === 'transport' && (m.params.modelProvider !== 'forge_openai_https'
          || m.params.config['model_providers.forge_openai_https']?.supports_websockets !== false)) {
          send({id:m.id,error:{message:'Oversized context would retry WebSocket five times'}}); return;
        }
        send({id:m.id,result:{thread:{id:'lifecycle-thread'}}});
      } else if (m.method === 'mcpServerStatus/list' && mode.startsWith('externalSource')) {
        const server = (name, tool) => ({ name, tools: { [tool]: { name: tool } } });
        const data = [server('consult-readonly', 'source_read')];
        if (mode === 'externalSourceUnexpected') data.push(server('local-writer', 'write'));
        send({id:m.id,result:{data}});
      } else if (m.method === 'thread/turns/list') {
        if (m.params.limit !== 1 || m.params.sortDirection !== 'desc' || m.params.itemsView !== 'notLoaded') {
          send({id:m.id,error:{message:'Unbounded turn history'}}); return;
        }
        send({id:m.id,result:{data:[{id:'lifecycle-turn',status:'completed'}]}});
      } else if (m.method === 'turn/start') {
        send({id:m.id,result:{turn:{id:'lifecycle-turn'}}});
        process.send?.('turn-started');
        if (m.params.outputSchema) process.send?.({ outputSchema: m.params.outputSchema, input: m.params.input });
        if (mode === 'externalSource' || mode === 'consultFinal') {
          send({method:'item/agentMessage/delta',params:{threadId:'lifecycle-thread',turnId:'lifecycle-turn',itemId:'comment',delta:'Inspecting image'}});
          send({method:'item/completed',params:{threadId:'lifecycle-thread',turnId:'lifecycle-turn',
            item:{type:'agentMessage',id:'comment',phase:'commentary',text:'Inspecting image'}}});
        }
        if (mode === 'browserDenied') {
          send({method:'item/completed',params:{threadId:'lifecycle-thread',turnId:'lifecycle-turn',
            item:{type:'mcpToolCall',id:'denied-browser',server:'cua_repl',tool:'js',status:'completed',
              result:{content:[{type:'text',text:'browsers: []; Browsers: Error: Local browser use is disabled in Work settings'}]}}}});
        }
        if (mode === 'nativeFailure') {
          send({method:'turn/completed',params:{threadId:'lifecycle-thread',turn:{id:'lifecycle-turn',status:'failed',
            error:{message:'Fixture limit',codexErrorInfo:'usageLimitExceeded'}}}});
          return;
        }
        if (mode === 'nativeStatus') {
          send({method:'thread/status/changed',params:{threadId:'child-thread',status:{type:'systemError'}}});
          for (const flag of ['waitingOnApproval','waitingOnUserInput']) {
            send({method:'thread/status/changed',params:{threadId:'lifecycle-thread',status:{type:'active',activeFlags:[flag]}}});
          }
          send({method:'error',params:{threadId:'lifecycle-thread',turnId:'lifecycle-turn',willRetry:true,
            error:{message:'Fixture retry',codexErrorInfo:'serverOverloaded'}}});
          send({method:'thread/status/changed',params:{threadId:'lifecycle-thread',status:{type:'idle'}}});
        }
        if (mode === 'cancel' || mode === 'holdCancel') return;
        if (mode === 'crash') { process.exit(23); return; }
        if (mode === 'steer') {
          setTimeout(() => send({method:'item/agentMessage/delta',params:{threadId:'lifecycle-thread',turnId:'lifecycle-turn',delta:'ready'}}), 20);
          return;
        }
        setImmediate(complete);
      } else if (m.method === 'turn/steer') {
        complete(); // The turn ends without acknowledging the concurrent steer.
      } else if (m.method === 'turn/interrupt') {
        send({id:m.id,result:{}});
        if (mode === 'holdCancel') return;
        send({method:'turn/completed',params:{threadId:'lifecycle-thread',turn:{id:'lifecycle-turn',status:'interrupted'}}});
      } else if (m.method === 'thread/prediction/request') {
        send({id:m.id,result:{}});
        send({method:'thread/prediction/updated',params:{threadId:'lifecycle-thread',sourceTurnId:'lifecycle-turn',
          result:{type:'completed',text:'fixture suggestion'}}});
      } else if (m.method === 'thread/name/set') {
        process.send?.({name:m.params.name,threadId:m.params.threadId});
        send({id:m.id,result:{}});
      } else send({id:m.id,result:{data:[]}});
    });
  `], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true }) as ChildProcessWithoutNullStreams
  const lifetime = observeCodexProcess(child)
  let stops = 0
  let opens = 0
  const runtime = {
    open: () => { opens++; return child },
    stop: () => {
      stops++
      if ((mode === 'resumeError' || mode === 'slowResume') && child.connected) child.send('release')
    },
    closeTimeoutMs: mode.startsWith('hold') ? 50 : 2_000,
  }
  return { child, lifetime, runtime, get stops() { return stops }, get opens() { return opens },
    async release() {
      if (child.connected) child.send('release')
      child.stdin.end()
      child.stdout.resume()
      child.stderr.resume()
      assert.equal(await lifetime.wait(3_000), true, 'fixture must close without termination')
    },
  }
}

const turnOptions = (sessionId: string, events: Record<string, unknown>[] = [], signal = new AbortController().signal) => ({
  sessionId, threadId: 'lifecycle-thread', cwd: process.cwd(), codexHome: `/nonexistent/${sessionId}`,
  sandbox: 'read-only' as const, approvalPolicy: 'never' as const,
  input: [{ type: 'text', text: 'fixture only' }], signal, emit: (event: Record<string, unknown>) => { events.push(event) },
  setThreadId: () => {},
})

test('only interactive consultation requests a prediction after a safe completed turn', async t => {
  const home = await mkdtemp(join(tmpdir(), 'consult-prediction-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const start = t.mock.method(codexPredictions, 'start', () => {})
  for (const [sessionId, externalSourceScope, queueReleaseSafe] of [
    ['consult-interactive', false, true], ['consult-external', true, true], ['consult-unsafe', false, false],
  ] as const) {
    await runCodexTurn({
      sessionId, externalSourceScope, text: '下一步在哪操作', cwd: home, codexHome: home,
      toolPolicy: 'consult-readonly', permissionMode: 'bypassPermissions', signal: new AbortController().signal,
      emit: () => {}, setSdkSessionId: () => {},
    }, async options => {
      assert.equal(options.finalAnswerOnly, true)
      options.setThreadId('consult-thread')
      options.emit({ type: 'forkAnchor', anchor: 'consult-turn' })
      options.emit({ type: 'result', usage: {}, stopReason: 'end_turn', queueReleaseSafe })
    })
  }
  assert.equal(start.mock.callCount(), 1)
  const [prediction] = start.mock.calls[0].arguments
  assert.ok(prediction)
  assert.equal(prediction.sessionId, 'consult-interactive')
  assert.equal(prediction.threadId, 'consult-thread')
  assert.equal(prediction.sourceTurnId, 'consult-turn')
  assert.equal(prediction.sample, true)
})

test('interactive consultation delivers one native final answer after the progress updates', async t => {
  const home = await mkdtemp(join(tmpdir(), 'consult-final-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const peer = fixture('consultFinal')
  t.after(() => peer.release())
  t.mock.method(codexPredictions, 'start', () => {})
  const events: Record<string, unknown>[] = []
  await runCodexTurn({
    sessionId: 'consult', text: '缺货排单怎么算', cwd: home, codexHome: home,
    toolPolicy: 'consult-readonly', consultToolAssembly: { mcpServers: [], tools: [] },
    permissionMode: 'bypassPermissions', signal: new AbortController().signal,
    emit: event => events.push(event), setSdkSessionId: () => {},
  }, options => runCodexAppServerTurn(options, peer.runtime))
  assert.deepEqual(events.filter(event => event.type === 'assistantDelta' || event.type === 'assistantSnapshot'),
    [{ type: 'assistantSnapshot', text: 'fixture answer' }])
  assert.equal(events.find(event => event.type === 'result')?.stopReason, 'end_turn')
})

test('Vibe Connect starts an isolated native text turn with no executable tools', async t => {
  const home = await mkdtemp(join(tmpdir(), 'vibe-connect-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await writeFile(join(home, 'config.toml'), '[mcp_servers.local]\ncommand = "fixture"\n')
  const peer = fixture('consultFinal')
  t.after(() => peer.release())
  const events: Record<string, unknown>[] = []
  await runCodexTurn({
    text: '整理这一段文字', developerInstructions: 'text only', cwd: home, codexHome: home,
    toolPolicy: 'connect-text', finalAnswerOnly: true, permissionMode: 'bypassPermissions',
    signal: new AbortController().signal, emit: event => events.push(event), setSdkSessionId: () => {},
  }, options => {
    assert.equal(options.threadId, undefined)
    assert.equal(options.resident, false)
    assert.equal(options.sandbox, 'read-only')
    assert.equal(options.approvalPolicy, 'never')
    assert.equal(options.forbidMcpTools, true)
    assert.equal(options.config?.web_search, 'disabled')
    assert.deepEqual(options.config?.mcp_servers, { local: { enabled: false } })
    assert.equal((options.config?.features as Record<string, unknown>).shell_tool, false)
    return runCodexAppServerTurn(options, peer.runtime)
  })
  assert.equal(events.find(event => event.type === 'assistantSnapshot')?.text, 'fixture answer')
  assert.equal(events.find(event => event.type === 'result')?.stopReason, 'end_turn')
})

test('external user resumes the exact native thread with independent instructions and a marked title', async t => {
  const home = await mkdtemp(join(tmpdir(), 'external-consult-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const peer = fixture()
  t.after(() => peer.release())
  const names: unknown[] = []
  peer.child.on('message', message => { names.push(message) })
  const events: Record<string, unknown>[] = []
  let nativeId: string | undefined
  const outputSchema = { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] }
  await runCodexTurn({
    text: '手机端呢', cwd: home, codexHome: home, model: 'fixture', permissionMode: 'bypassPermissions',
    sdkSessionId: 'lifecycle-thread', strictThreadContinuity: true, threadTitle: 'user-a-实施答疑',
    finalAnswerOnly: true, outputSchema, images: [{ mediaType: 'image/png', data: 'aW1hZ2U=' }],
    developerInstructions: 'external-user-rules', toolPolicy: 'disabled', signal: new AbortController().signal,
    emit: event => events.push(event), setSdkSessionId: id => { nativeId = id },
  }, options => {
    assert.equal(options.threadId, 'lifecycle-thread')
    assert.equal(options.sandbox, 'read-only')
    assert.equal(options.forbidMcpTools, true)
    assert.equal(options.config?.developer_instructions, 'external-user-rules')
    assert.equal((options.config?.features as Record<string, unknown>).shell_tool, false)
    assert.equal(options.input[0]?.text, '手机端呢')
    return runCodexAppServerTurn(options, peer.runtime)
  })
  assert.ok(names.some(message => {
    const sent = message as { outputSchema?: unknown; input?: Array<{ type: string; url?: string }> }
    return JSON.stringify(sent?.outputSchema) === JSON.stringify(outputSchema)
      && sent.input?.[1]?.type === 'image' && sent.input[1].url === 'data:image/png;base64,aW1hZ2U='
  }))
  assert.equal(nativeId, 'lifecycle-thread')
  assert.deepEqual(events.filter(event => event.type === 'assistantSnapshot'),
    [{ type: 'assistantSnapshot', text: 'fixture answer' }])
  assert.ok(names.some(message => (message as { name?: string }).name === 'user-a-实施答疑'))
  assert.equal(events.find(event => event.type === 'result')?.stopReason, 'end_turn')
})

test('external source turn admits the consultation tool and rejects unexpected inventory', async t => {
  for (const mode of ['externalSource', 'externalSourceUnexpected'] as const) {
    const peer = fixture(mode)
    t.after(() => peer.release())
    const events: Record<string, unknown>[] = []
    const execution = runCodexAppServerTurn({
      ...turnOptions(mode, events), enforceMcpToolAllowlist: true, finalAnswerOnly: true,
      requiredMcpTools: [{ server: 'consult-readonly', tool: 'source_read' }],
    }, peer.runtime)
    if (mode === 'externalSource') {
      await execution
      assert.deepEqual(events.filter(event => event.type === 'assistantSnapshot'),
        [{ type: 'assistantSnapshot', text: '{"answer":true}' }])
      assert.ok(events.findIndex(event => event.type === 'assistantSnapshot') <
        events.findIndex(event => event.type === 'forkAnchor'))
      assert.equal(events.some(event => event.type === 'assistantDelta'), false)
      assert.equal(events.find(event => event.type === 'result')?.stopReason, 'end_turn')
    } else {
      await assert.rejects(execution, /检测到未授权的 MCP/)
      assert.equal(events.some(event => event.type === 'assistantDelta'), false)
    }
  }
})

test('ordinary resident turns and prediction share a process with separate threads and one handshake', async t => {
  const peer = fixture('resident')
  t.after(() => peer.release())
  const home = `/nonexistent/resident-${process.pid}`
  const aEvents: Record<string, unknown>[] = [], bEvents: Record<string, unknown>[] = []
  const a = { ...turnOptions('resident-a', aEvents), codexHome: home, resident: true, threadId: 'thread-a' }
  const b = { ...turnOptions('resident-b', bEvents), codexHome: home, resident: true, threadId: 'thread-b' }
  const start = async (options: typeof a) => {
    const ready = once(peer.child, 'message')
    const execution = runCodexAppServerTurn(options, peer.runtime)
    void execution.catch(() => undefined)
    const [message] = await Promise.race([ready, execution.then(() => { throw new Error('Turn ended before start') })])
    return { message, execution }
  }
  const first = await start(a)
  const parallel = await start(b)
  assert.equal(parallel.message.threadId, 'thread-b')
  assert.equal(peer.opens, 1)
  await assert.rejects(runCodexAppServerTurn({ ...a, sessionId: 'different-owner' }, peer.runtime), /属于另一个 Forge 会话/)
  peer.child.send({ complete: 'thread-a' })
  await first.execution
  assert.equal(bEvents.some(event => event.type === 'result'), false)
  const prediction = await readCodexPrediction({ ...a, sourceTurnId: first.message.id }, a.signal,
    { timeoutMs: 2000, open: () => { throw new Error('Must not start an auxiliary process') } })
  assert.equal(prediction, 'resident suggestion')
  const sampled = once(peer.child, 'message')
  const controller = new AbortController()
  const pendingPrediction = readCodexPrediction({ ...a, sourceTurnId: 'cancel-sample' }, controller.signal)
  const [sample] = await sampled
  const sampleCancellation = once(peer.child, 'message')
  controller.abort()
  assert.equal(await pendingPrediction, null)
  const [cancelled] = await sampleCancellation
  assert.equal(cancelled.sampleCancelled, sample.sampleRequestId)
  const continued = await start(a)
  assert.equal(continued.message.calls.filter((method: string) => method === 'initialize').length, 1)
  assert.equal(continued.message.calls.filter((method: string) => method === 'thread/resume').length, 2)
  assert.equal(aEvents.filter(event => event.type === 'result').length, 1, 'late terminal must not complete the new turn')
  peer.child.send({ complete: 'thread-b' })
  peer.child.send({ complete: 'thread-a' })
  await Promise.all([continued.execution, parallel.execution])
  assert.equal(aEvents.filter(event => event.type === 'result').length, 2)
  assert.equal(bEvents.filter(event => event.type === 'result').length, 1)
  await codexResidentAppServers.withIsolatedThread(a, async () => {
    assert.equal(await peer.lifetime.wait(0), true, 'isolated writer waits for the resident owner to exit')
  })
})

test('resident crash fails both accepted turns without replay and a later turn reopens only its thread', async t => {
  const old = fixture('resident'), replacement = fixture('resident')
  t.after(() => replacement.release())
  const home = `/nonexistent/recovery-${process.pid}`
  const a = { ...turnOptions('crash-a'), codexHome: home, resident: true, threadId: 'thread-a' }
  const b = { ...turnOptions('crash-b'), codexHome: home, resident: true, threadId: 'thread-b' }
  const start = async (options: typeof a, peer: typeof old) => {
    const ready = once(peer.child, 'message')
    const execution = runCodexAppServerTurn(options, peer.runtime)
    void execution.catch(() => undefined)
    const [message] = await Promise.race([ready, execution.then(() => { throw new Error('Turn ended before start') })])
    return { message, execution }
  }
  const one = await start(a, old)
  const two = await start(b, old)
  old.child.send('crash')
  for (const running of [one, two]) await assert.rejects(running.execution, error =>
    error instanceof CodexAppServerTurnError && !error.retrySafe && error.outcomeUnknown && /异常退出/.test(error.message))
  assert.equal(old.opens, 1)
  const recovered = await start(a, replacement)
  assert.equal(recovered.message.threadId, 'thread-a')
  assert.equal(recovered.message.calls.filter((method: string) => method === 'thread/resume').length, 1)
  assert.equal(recovered.message.calls.filter((method: string) => method === 'turn/start').length, 1)
  replacement.child.send({ complete: 'thread-a' })
  await recovered.execution
})

test('authorization homes keep separate children and rotating one never stops an active peer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'forge-resident-home-'))
  const events: Record<string, unknown>[] = []
  const a = { ...turnOptions('isolation-a', events), codexHome: join(root, 'a'), resident: true, threadId: 'thread-a' }
  const b = { ...turnOptions('isolation-b'), codexHome: join(root, 'b') }
  await Promise.all([mkdir(a.codexHome), mkdir(b.codexHome)])
  const first = fixture('resident'), second = fixture('resident'), newFirst = fixture('resident')
  t.after(async () => {
    await Promise.all([first.release(), second.release(), newFirst.release()])
    await rm(root, { recursive: true, force: true })
  })
  const left = await codexResidentAppServers.acquire(a, first.runtime, a.signal)
  const right = await codexResidentAppServers.acquire(b, second.runtime, b.signal)
  assert.notEqual(left.child.pid, right.child.pid)
  await writeFile(join(a.codexHome, 'config.toml'), 'model = "changed"\n')

  const controller = new AbortController()
  const cancelled = codexResidentAppServers.acquire(a, newFirst.runtime, controller.signal)
  controller.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  assert.equal(newFirst.opens, 0)
  assert.equal(left.active.has(a.sessionId), true)

  const timeout = t.mock.method(first.lifetime, 'wait', async () => false)
  const timedOut: Record<string, unknown>[] = []
  try {
    await runCodexTurn({
      text: 'fixture only', cwd: root, codexHome: a.codexHome, sessionId: a.sessionId,
      sdkSessionId: a.threadId, permissionMode: 'bypassPermissions', signal: a.signal,
      emit: event => timedOut.push(event), setSdkSessionId: () => {},
    }, options => runCodexAppServerTurn({ ...options, resident: true }, newFirst.runtime))
  } finally {
    timeout.mock.restore()
  }
  assert.equal(timedOut.find(event => event.type === 'error')?.code, 'CODEX_RESIDENT_WAIT_TIMEOUT')
  assert.equal(timedOut.find(event => event.type === 'result')?.stopReason, 'admission_rejected')
  assert.equal(newFirst.opens, 0)

  let notifyWaiting!: () => void
  const waiting = new Promise<void>(resolve => { notifyWaiting = resolve })
  const started = once(newFirst.child, 'message')
  const execution = runCodexAppServerTurn({ ...a, emit(event) {
    events.push(event)
    if (event.type === 'codexWorkerWait' && event.waiting) notifyWaiting()
  } }, newFirst.runtime)
  const prematureFinish = execution.then(() => { throw new Error('Turn ended before start') })
  await Promise.race([waiting, prematureFinish])
  assert.equal(newFirst.opens, 0)
  left.end(a.sessionId, false)
  const [message] = await Promise.race([started, prematureFinish])
  assert.equal(await first.lifetime.wait(0), true)
  assert.equal(second.child.exitCode, null)
  assert.equal(newFirst.opens, 1)
  assert.equal(message.threadId, 'thread-a')
  assert.equal(message.calls.filter((method: string) => method === 'turn/start').length, 1)
  newFirst.child.send({ complete: 'thread-a' })
  await execution
  assert.deepEqual(events.filter(event => event.type === 'codexWorkerWait').map(event => event.waiting), [true, false])
  assert.equal(events.filter(event => event.type === 'result').length, 1)
  right.end(b.sessionId, false)
})

test('project skill selection and execution share one initialized process for new and resumed threads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forge-single-start-'))
  const project = join(root, 'project'), plugin = join(root, 'plugin')
  const globalSkill = join(plugin, 'skills/openspec-auto/SKILL.md')
  try {
    await mkdir(join(project, '.agents/skills/openspec-auto'), { recursive: true })
    await writeFile(join(project, '.agents/skills/openspec-auto/SKILL.md'), 'project skill')
    await mkdir(join(plugin, 'skills/openspec-auto'), { recursive: true })
    await writeFile(globalSkill, 'global skill')
    await mkdir(join(plugin, '.claude-plugin'))
    await writeFile(join(plugin, '.claude-plugin/plugin.json'), '{"name":"team-standards"}')
    await mkdir(join(plugin, 'scripts'))
    await writeFile(join(plugin, 'scripts/openspec-auto.mjs'), `
      export function codexConfig(project,plugin,config,paths) {
        return {args:['-c','skills.config=[]'],skillConfig:paths.map(path=>({path,enabled:false}))};
      }`)
    for (const threadId of [undefined, 'lifecycle-thread']) {
      const peer = fixture('skillPriority', globalSkill)
      try {
        await runCodexAppServerTurn({ ...turnOptions('single-start'), cwd: project, threadId }, peer.runtime)
        assert.equal(peer.opens, 1, 'preflight must not launch a second native process')
      } finally { await peer.release() }
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('new and resumed consultations send the current account routing instructions and plugin policy', async () => {
  for (const threadId of [undefined, 'lifecycle-thread']) {
    const peer = fixture('consultPlugins')
    try {
      await runCodexAppServerTurn({ ...turnOptions('consult-plugins'), threadId, consultReadonly: true,
        config: { developer_instructions: CONSULT_READONLY_PROMPT } }, peer.runtime)
    } finally { await peer.release() }
  }
})

test('consultation refuses incomplete effective plugin configuration before starting a turn', async () => {
  const peer = fixture('consultConfigMissing')
  try {
    await assert.rejects(runCodexAppServerTurn({ ...turnOptions('consult-config-missing'), consultReadonly: true }, peer.runtime), /无法核对咨询插件配置/)
  } finally { await peer.release() }
})

test('new and resumed managed consultations expose the signed web tool without directing the user to the desktop host', async () => {
  const sessionId = 'consult-managed'
  const config = buildCodexConfig('default', 'consult-readonly', '/nonexistent/managed-consult', sessionId,
    false, undefined, process.cwd(), [], { mcpServers: ['consult-readonly'], tools: ['consult_web'],
      runtimeSessionId: sessionId, runtimeToken: 't'.repeat(43), managedWebAccount: true })
  for (const threadId of [undefined, 'lifecycle-thread']) {
    const peer = fixture('managedConsult')
    const events: Record<string, unknown>[] = []
    try {
      await runCodexAppServerTurn({ ...turnOptions(sessionId, events), threadId, consultReadonly: true,
        config, input: [{ type: 'text', text: '点击业务菜单' }] }, peer.runtime)
      assert.equal(events.some(event => event.code === 'CODEX_CONSULT_BROWSER_UNAVAILABLE'), false)
      assert.ok(events.some(event => event.type === 'result' && event.stopReason === 'end_turn'))
    } finally { await peer.release() }
  }
})

test('native status and retry notifications never produce a terminal result or accept child-thread state', async () => {
  const peer = fixture('nativeStatus')
  const events: Record<string, unknown>[] = []
  try {
    await runCodexAppServerTurn(turnOptions('native-status', events), peer.runtime)
    const states = events.filter(e => e.type === 'nativeStatus').map(e => (e.status as { state: string }).state)
    assert.ok(states.includes('awaitingApproval'))
    assert.ok(states.includes('awaitingInput'))
    assert.ok(states.includes('retrying'))
    assert.ok(states.includes('idle'))
    assert.ok(!states.includes('failed'))
    assert.deepEqual(events.filter(e => e.type === 'result').map(e => e.stopReason), ['end_turn'])
    assert.equal(events.find(e => e.type === 'result')?.failure, undefined)
    assert.equal(await peer.lifetime.wait(0), true)
  } finally { await peer.release() }
})

test('native failed turn preserves its typed cause and cannot release queued work as success', async () => {
  const peer = fixture('nativeFailure')
  const events: Record<string, unknown>[] = []
  try {
    await runCodexAppServerTurn(turnOptions('native-failure', events), peer.runtime)
    const results = events.filter(e => e.type === 'result')
    assert.equal(results.length, 1)
    assert.equal(results[0].stopReason, 'failed')
    assert.equal(results[0].queueReleaseSafe, false)
    assert.deepEqual(results[0].failure, { category: 'quota', code: 'usageLimitExceeded' })
    assert.equal(await peer.lifetime.wait(0), true)
  } finally { await peer.release() }
})

test('normalizes and coalesces initialization warnings without interrupting the turn', async () => {
  const process = fixture('warnings')
  const events: Record<string, unknown>[] = []
  try {
    await runCodexAppServerTurn(turnOptions('configuration-warnings', events), process.runtime)
    const warnings = events.filter(event => event.code === 'CODEX_APP_SERVER_WARNING')
    assert.deepEqual(warnings.map(event => event.message), ['Ignored setting.\n user: node_repl.type', 'Independent warning'])
    assert.equal(events.filter(event => event.type === 'result').length, 1)
    assert.equal(process.opens, 1)
  } finally { await process.release() }
})

test('a failed restore still hands the selected transport to fallback after native cleanup', async () => {
  const process = fixture('resumeError')
  let selection: CodexTransportSelection | undefined
  try {
    await assert.rejects(runCodexAppServerTurn({ ...turnOptions('resume-fallback'),
      onTransportSelected: value => { selection = value } }, process.runtime), error =>
      error instanceof CodexAppServerTurnError && error.retrySafe && /restore unavailable/.test(error.message))
    assert.ok(selection)
    assert.equal(await process.lifetime.wait(0), true)
  } finally { await process.release() }
})

test('a restore may pass the former 20-second deadline and still complete without replay', async t => {
  const process = fixture('slowResume')
  const resuming = new Promise<void>(resolve => process.child.once('message', () => resolve()))
  const events: Record<string, unknown>[] = []
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = runCodexAppServerTurn(turnOptions('slow-resume', events), process.runtime)
  void pending.catch(() => undefined)
  try {
    await resuming
    t.mock.timers.tick(20_001)
    t.mock.timers.reset()
    process.child.send('resume')
    await pending
    assert.equal(events.filter(event => event.type === 'result').length, 1)
    assert.equal(process.opens, 1)
  } finally { await process.release(); await pending.catch(() => undefined) }
})

test('cancelling a pending restore stops before turn/start and is not reported as success', async () => {
  const process = fixture('slowResume')
  const resuming = new Promise<void>(resolve => process.child.once('message', () => resolve()))
  const controller = new AbortController()
  const events: Record<string, unknown>[] = []
  const pending = runCodexAppServerTurn(turnOptions('cancel-resume', events, controller.signal), process.runtime)
  const rejected = assert.rejects(pending, /中断/)
  try {
    await resuming
    controller.abort()
    await rejected
    assert.equal(events.some(event => event.type === 'result'), false)
    assert.equal(await process.lifetime.wait(0), true)
  } finally { await process.release(); await pending.catch(() => undefined) }
})

test('a lost terminal notification is reconciled with a bounded page and actual process exit', async () => {
  const process = fixture('lostTerminal')
  const events: Record<string, unknown>[] = []
  try {
    await runCodexAppServerTurn(turnOptions('lost-terminal', events), process.runtime)
    assert.equal(events.filter(event => event.type === 'result').length, 1)
    assert.equal(events.find(event => event.type === 'result')?.queueReleaseSafe, true)
    assert.equal(await process.lifetime.wait(0), true)
  } finally { await process.release() }
})

test('oversized context selects HTTPS before each of two fresh native processes accepts a message', async t => {
  const home = await mkdtemp(join(tmpdir(), 'forge-native-transport-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'sessions'))
  const path = join(home, 'sessions', 'rollout-lifecycle-thread.jsonl')
  await writeFile(path, JSON.stringify({ type: 'compacted', payload: { replacement_history: [
    { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'a'.repeat(CODEX_WS_CONTEXT_BUDGET_BYTES) }] },
  ] } }) + '\n')
  for (let turn = 0; turn < 2; turn++) {
    const process = fixture('transport', path)
    const events: Record<string, unknown>[] = []
    let selection: CodexTransportSelection | undefined
    try {
      await runCodexAppServerTurn({ ...turnOptions('transport', events), codexHome: home,
        onTransportSelected: value => { selection = value } }, process.runtime)
      assert.equal(selection?.modelProvider, 'forge_openai_https', 'fallback must receive the selected transport')
      assert.equal(events.filter(event => event.type === 'result').length, 1)
      assert.equal(events.find(event => event.type === 'result')?.stopReason, 'end_turn')
      assert.equal(process.opens, 1)
      assert.equal(process.stops, 0)
    } finally { await process.release() }
  }
})

test('consecutive main sends interleaved with predictions wait for native close and drain both pipes', async () => {
  const events: Record<string, unknown>[] = []
  for (let index = 0; index < 2; index++) {
    const main = fixture()
    try {
      await runCodexAppServerTurn(turnOptions('consecutive', events), main.runtime)
      assert.equal(await main.lifetime.wait(0), true)
      assert.equal(main.stops, 0)
    } finally { await main.release() }
    const prediction = fixture()
    const coordinator = new CodexPredictionCoordinator((options, signal) => readCodexPrediction(options, signal, {
      open: () => createCodexPredictionProcess(undefined, prediction.runtime), timeoutMs: 2_000,
    }))
    try {
      coordinator.start({ ...turnOptions('consecutive', events), sourceTurnId:'lifecycle-turn' })
      assert.equal(await prediction.lifetime.wait(3_000), true)
      // Close wakes native observers before the coordinator publishes its result.
      await new Promise(resolve => setImmediate(resolve))
      await coordinator.cancel('lifecycle-thread', '/nonexistent/consecutive')
      assert.equal(prediction.stops, 0)
    } finally { await prediction.release() }
  }
  const results = events.filter(event => event.type === 'result')
  assert.equal(results.length, 2)
  assert.ok(results.every(event => event.queueReleaseSafe === true))
  assert.equal(events.filter(event => event.type === 'codexPrediction').length, 2)
})

test('main cleanup failure rejects two more sends without spawning, then recovers after original close', async () => {
  const stuck = fixture('hold')
  const events: Record<string, unknown>[] = []
  const options = turnOptions('cleanup-barrier', events)
  try {
    await assert.rejects(runCodexAppServerTurn(options, stuck.runtime), error =>
      error instanceof CodexAppServerTurnError && !error.retrySafe && /清理超时/.test(error.message))
    assert.equal(events.some(event => event.type === 'result'), false)
    for (let index = 0; index < 2; index++) {
      await assert.rejects(runCodexAppServerTurn(options, stuck.runtime), /已阻止新轮次/)
    }
    assert.equal(stuck.opens, 1)
    assert.equal(stuck.stops, 1)
  } finally { await stuck.release() }
  for (let index = 0; index < 2; index++) {
    const next = fixture()
    try { await runCodexAppServerTurn(options, next.runtime) } finally { await next.release() }
  }
  assert.equal(events.filter(event => event.type === 'result').length, 2)
})

test('one-shot success and RPC failure both close native pipes before resolving or rejecting', async () => {
  for (const mode of ['complete', 'rpcError'] as const) {
    const process = fixture(mode)
    try {
      const result = callAppServer('model/list', {}, undefined, process.runtime)
      if (mode === 'rpcError') await assert.rejects(result, /fixture RPC failed/)
      else assert.deepEqual(await result, {data:[]})
      assert.equal(await process.lifetime.wait(0), true)
      assert.equal(process.stops, 0)
    } finally { await process.release() }
  }
})

test('one-shot cleanup failure preserves the RPC error as well as the release error', async () => {
  const process = fixture('holdError')
  try {
    await assert.rejects(callAppServer('model/list', {}, undefined, process.runtime), error => {
      assert.ok(error instanceof Error)
      assert.match(error.message, /进程清理失败/)
      assert.ok(error.cause instanceof AggregateError)
      assert.match(error.cause.errors[0].message, /fixture RPC failed/)
      assert.match(error.cause.errors[1].message, /仍未退出/)
      return true
    })
  } finally { await process.release() }
})

test('cancellation after turn acceptance closes cleanly and does not release the queue as success', async () => {
  const process = fixture('cancel')
  const controller = new AbortController()
  const events: Record<string, unknown>[] = []
  process.child.once('message', () => controller.abort())
  try {
    await runCodexAppServerTurn(turnOptions('cancelled', events, controller.signal), process.runtime)
    assert.equal(await process.lifetime.wait(0), true)
    const result = events.find(event => event.type === 'result')
    assert.equal(result?.queueReleaseSafe, false)
    assert.equal(result?.stopReason, 'interrupted')
  } finally { await process.release() }
})

test('repeated cancellation can clean the owned process after protocol cleanup already ran', async () => {
  const process = fixture('holdCancel')
  const controller = new AbortController()
  const events: Record<string, unknown>[] = []
  const started = new Promise<void>(resolve => process.child.once('message', () => resolve()))
  let stops = 0
  const runtime = { ...process.runtime, closeTimeoutMs: 2_000, stop: () => {
    stops++
    if (stops === 2 && process.child.connected) process.child.send('release')
  } }
  const pending = runCodexAppServerTurn(turnOptions('retry-cancel', events, controller.signal), runtime)
  const rejected = assert.rejects(pending, error => error instanceof CodexAppServerTurnError && !error.retrySafe)
  try {
    await started
    controller.abort()
    assert.equal(await requestCodexAppServerCleanup('another-session'), false)
    assert.equal(stops, 0)
    assert.equal(await requestCodexAppServerCleanup('retry-cancel'), true)
    assert.equal(stops, 1)
    assert.equal(await requestCodexAppServerCleanup('retry-cancel'), true)
    await rejected
    assert.equal(await process.lifetime.wait(0), true)
    assert.equal(stops, 2)
    assert.equal(events.some(event => event.type === 'result'), false)
    assert.equal(await requestCodexAppServerCleanup('retry-cancel'), false)
  } finally { await process.release() }
})

test('cancellation during successful protocol cleanup retains the owned process until real exit', async () => {
  const process = fixture('hold')
  const controller = new AbortController()
  const events: Record<string, unknown>[] = []
  let stops = 0
  const pending = runCodexAppServerTurn(turnOptions('cleanup-cancel', events, controller.signal), {
    ...process.runtime, closeTimeoutMs: 2_000,
    stop: () => { stops++; if (process.child.connected) process.child.send('release') },
  })
  try {
    const deadline = Date.now() + 1_500
    while (!process.child.stdin.writableEnded && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(process.child.stdin.writableEnded, true, 'protocol completion has started cleanup')
    assert.equal(await steerCodexAppServerTurn('cleanup-cancel', []), false)
    assert.equal(events.some(event => event.type === 'result'), false)
    controller.abort() // Its protocol listener has already been removed by cleanup.
    assert.equal(await requestCodexAppServerCleanup('cleanup-cancel'), true)
    await pending
    assert.equal(stops, 1)
    assert.equal(await process.lifetime.wait(0), true)
    assert.equal(events.filter(event => event.type === 'result').length, 1)
    assert.equal(await requestCodexAppServerCleanup('cleanup-cancel'), false)
  } finally { await process.release(); await pending.catch(() => undefined) }
})

test('an accepted turn that crashes is not safe to replay; an already-aborted turn never spawns', async () => {
  const process = fixture('crash')
  try {
    await assert.rejects(runCodexAppServerTurn(turnOptions('crashed'), process.runtime), error =>
      error instanceof CodexAppServerTurnError && !error.retrySafe && /异常退出/.test(error.message))
    assert.equal(await process.lifetime.wait(0), true)
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(runCodexAppServerTurn(turnOptions('aborted', [], controller.signal), process.runtime), /abort/i)
    assert.equal(process.opens, 1)
  } finally { await process.release() }
})

test('ending a turn settles a pending steer and removes its active routing entry', async () => {
  const process = fixture('steer')
  let outcome = 'pending'
  const options = turnOptions('pending-steer')
  options.emit = event => {
    if (event.type === 'assistantDelta') {
      void steerCodexAppServerTurn(options.sessionId, [{ type: 'text', text: 'more' }]).then(
        () => { outcome = 'accepted' }, error => { outcome = (error as Error).message },
      )
    }
  }
  try {
    await runCodexAppServerTurn(options, process.runtime)
    await new Promise(resolve => setImmediate(resolve))
    assert.match(outcome, /轮次已结束/)
    assert.equal(await steerCodexAppServerTurn(options.sessionId, []), false)
  } finally { await process.release() }
})


test('completed browser RPC with Work denial emits a failed tool result and activity', async () => {
  const peer = fixture('browserDenied')
  const events: Record<string, unknown>[] = []
  try {
    await runCodexAppServerTurn({ ...turnOptions('browser-denied', events), consultReadonly: true }, peer.runtime)
    const result = events.find(e => e.type === 'toolResult' && e.toolCallId === 'denied-browser')
    assert.equal(result?.isError, true)
    assert.match(JSON.stringify(events), /宿主明确拒绝本地浏览器访问/)
  } finally { await peer.release() }
})
