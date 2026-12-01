import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildAntigravityArgs,
  antigravityToolProgress,
  antigravityQuietStatus,
  decideAntigravityRecovery,
  explainAntigravityFailure,
  isAntigravityProgressOnlyReply,
  isRetryableAntigravityStartupFailure,
  parseAntigravityLine,
  readLatestAntigravityResponse,
  reconcileAntigravityReply,
  resolveAntigravityTerminal,
  summarizeAntigravityError,
} from './antigravityEngine.js'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('args use an explicit conversation and never global continue', () => {
  const args = buildAntigravityArgs({
    text: 'fix it',
    additionalDirectories: ['D:\\repo-2'],
    model: 'gemini-3.1-pro',
    reasoningEffort: 'high',
    permissionMode: 'acceptEdits',
    sdkSessionId: 'conversation-1',
  })
  assert.deepEqual(args.slice(0, 2), ['--print', args[1]])
  assert.ok(args.includes('stream-json'))
  assert.equal(args[args.indexOf('--print-timeout') + 1], '15m')
  assert.ok(args.includes('--conversation'))
  assert.ok(args.includes('conversation-1'))
  assert.equal(args[args.indexOf('--effort') + 1], 'high')
  assert.ok(args.includes('accept-edits'))
  assert.equal(args.includes('--continue'), false)
  assert.equal(args.includes('-c'), false)
})

test('headless default uses safe edit mode while bypass remains explicit', () => {
  assert.ok(buildAntigravityArgs({ text: 'x', permissionMode: 'bypassPermissions' }).includes('--dangerously-skip-permissions'))
  assert.equal(buildAntigravityArgs({ text: 'x', permissionMode: 'default' }).includes('--dangerously-skip-permissions'), false)
  assert.ok(buildAntigravityArgs({ text: 'x', permissionMode: 'default' }).includes('accept-edits'))
  assert.ok(buildAntigravityArgs({ text: 'x', permissionMode: 'default' }).includes('--new-project'))
})

test('nested tool lifecycle is normalized', () => {
  const active = parseAntigravityLine(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: 'conversation-3', step_index: 4, step_type: 'tool', state: 'ACTIVE', tool_name: 'view_file', tool_info: { parameters: { AbsolutePath: 'README.md' } } },
  }))
  const done = parseAntigravityLine(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: 'conversation-3', step_index: 4, step_type: 'tool', state: 'DONE', tool_name: 'view_file', tool_info: { output: '20 lines' } },
  }))
  assert.equal(active.events[0]?.type, 'toolUse')
  assert.equal(done.events[0]?.type, 'toolResult')
})

test('nested error result never becomes a successful turn result', () => {
  const parsed = parseAntigravityLine(JSON.stringify({
    event: 'result',
    result: { conversation_id: 'conversation-4', status: 'ERROR', error: 'Agent failed' },
  }))
  assert.deepEqual(parsed.events, [{ type: 'error', code: 'ANTIGRAVITY_ERROR', message: 'Agent failed' }])
})

test('stream parser captures conversation id and assistant text', () => {
  const parsed = parseAntigravityLine(JSON.stringify({
    type: 'message', conversation_id: 'conversation-2', role: 'assistant', text: 'done',
  }))
  assert.equal(parsed.sessionId, 'conversation-2')
  assert.deepEqual(parsed.events, [{ type: 'assistantDelta', text: 'done' }])
})

test('stream parser maps result usage', () => {
  const parsed = parseAntigravityLine(JSON.stringify({ type: 'result', response: 'final', usage: { input_tokens: 12 } }))
  assert.equal(parsed.events[0]?.type, 'assistantDelta')
  assert.equal(parsed.events[1]?.type, 'result')
})

test('stream parser maps Antigravity 1.1.13 nested step and result events', () => {
  const step = parseAntigravityLine(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conversation-3',
      step_type: 'agent_response',
      text_delta: 'OK\n',
    },
  }))
  const result = parseAntigravityLine(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conversation-3',
      status: 'SUCCESS',
      response: 'OK\n',
      usage: { input_tokens: 10, output_tokens: 2 },
    },
  }))

  assert.equal(step.sessionId, 'conversation-3')
  assert.deepEqual(step.events, [{ type: 'assistantDelta', text: 'OK\n' }])
  assert.equal(result.sessionId, 'conversation-3')
  assert.deepEqual(result.events, [
    { type: 'assistantDelta', text: 'OK\n', finalFallback: true },
    { type: 'result', usage: { input_tokens: 10, output_tokens: 2 }, stopReason: 'end_turn' },
  ])
})

test('CLI usage output keeps the actionable diagnostic instead of the help footer', () => {
  const stderr = [
    'invalid value "900" for flag -print-timeout: time: missing unit in duration "900"',
    'Usage of agy.exe:',
    '  --sandbox  Run in a sandbox with terminal restrictions enabled',
    'Available subcommands:',
    '  update  Update CLI',
  ].join('\n')

  assert.equal(
    summarizeAntigravityError(stderr, 2),
    'invalid value "900" for flag -print-timeout: time: missing unit in duration "900"',
  )
})

test('location rejection is reported as an authenticated upstream restriction', () => {
  assert.match(
    explainAntigravityFailure(
      'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
      'Agent execution terminated due to error.',
    ),
    /CLI 已登录.*网络出口地区不受支持/,
  )
})

test('successful keyring authentication overrides transient startup not-logged messages', () => {
  const message = explainAntigravityFailure([
    'Skipping telemetry propagation because user is not logged in',
    'ChainedAuth: authenticated via keyring',
    'OAuth: authenticated successfully as user@example.com',
    'invalid model selection',
  ].join('\n'), 'Agent execution terminated due to error.')
  assert.equal(message, 'Agent execution terminated due to error.')
})

test('only pre-acceptance authentication and eligibility failures are retryable', () => {
  assert.equal(isRetryableAntigravityStartupFailure(
    'Eligibility check failed: failed to get load code assist response: UNAVAILABLE (code 503)',
    false,
  ), true)
  assert.equal(isRetryableAntigravityStartupFailure('You are not logged into Antigravity.', false), true)
  assert.equal(isRetryableAntigravityStartupFailure('You are not logged into Antigravity.', true), false)
  assert.equal(isRetryableAntigravityStartupFailure(
    'RESOURCE_EXHAUSTED: quota exceeded; failed to get load code assist response: UNAVAILABLE',
    false,
  ), false)
  assert.equal(isRetryableAntigravityStartupFailure(
    'FAILED_PRECONDITION: User location is not supported for the API use',
    false,
  ), false)
})

test('progress-only background handoffs are not substantive terminal replies', () => {
  assert.equal(isAntigravityProgressOnlyReply('正在运行单元测试基线验证，请稍候...'), true)
  assert.equal(isAntigravityProgressOnlyReply('后台任务已启动，请等待执行结果。'), true)
  assert.equal(isAntigravityProgressOnlyReply('测试已完成，全部 42 项通过。'), false)
  assert.equal(isAntigravityProgressOnlyReply('请稍候，我先解释一下最终结果：权限范围已正确生效。'), false)
})

test('recovery policy is bounded and requires the original conversation for background continuation', () => {
  const base = {
    aborted: false,
    timedOut: false,
    exitCode: 0,
    hasPendingError: false,
    sawText: true,
    diagnostic: '',
    terminalText: '正在使用 Java 21 环境验证测试，请稍候...',
    conversationId: '33ca067c-a135-40e5-860d-0df70e880098',
    startupRetries: 0,
    backgroundContinuations: 0,
  }
  assert.equal(decideAntigravityRecovery(base), 'continueBackground')
  assert.equal(decideAntigravityRecovery({ ...base, conversationId: undefined }), 'backgroundExhausted')
  assert.equal(decideAntigravityRecovery({ ...base, backgroundContinuations: 6 }), 'backgroundExhausted')
  assert.equal(decideAntigravityRecovery({ ...base, terminalText: '测试完成，42 项通过。' }), 'finish')
  assert.equal(decideAntigravityRecovery({
    ...base,
    sawText: false,
    terminalText: undefined,
    diagnostic: 'Eligibility check failed: UNAVAILABLE (code 503)',
  }), 'retryStartup')
  assert.equal(decideAntigravityRecovery({
    ...base,
    sawText: false,
    terminalText: undefined,
    diagnostic: 'Eligibility check failed: UNAVAILABLE (code 503)',
    startupRetries: 1,
  }), 'finish')
})

test('authenticated quotaProject metadata is not exposed as a provider error', () => {
  const diagnostic = [
    'ChainedAuth: authenticated via keyring',
    'ERROR: logging before google.Init: I0816 03:02:12.550002 1 server_oauth.go:189] applyAuthResult: email=user@example.com, authMethod=consumer, quotaProject=',
    'OAuth: authenticated successfully as user@example.com',
  ].join('\n')

  assert.equal(
    explainAntigravityFailure(diagnostic, 'Antigravity 本轮没有生成可见回复。'),
    'Antigravity 本轮没有生成可见回复。',
  )
})

test('real quota exhaustion remains actionable', () => {
  assert.match(
    explainAntigravityFailure('RESOURCE_EXHAUSTED: quota exceeded for requests', 'fallback'),
    /RESOURCE_EXHAUSTED.*quota exceeded/,
  )
})

test('failed result and non-zero process exit collapse into one terminal error', () => {
  const terminal = resolveAntigravityTerminal({
    aborted: false,
    timedOut: false,
    exitCode: 1,
    sawText: false,
    pendingError: { type: 'error', code: 'ANTIGRAVITY_ERROR', message: 'Agent execution terminated due to error.' },
    diagnostic: 'FAILED_PRECONDITION (code 400): User location is not supported for the API use.',
  })
  assert.equal(terminal.type, 'error')
  assert.equal(terminal.code, 'ANTIGRAVITY_ERROR')
  assert.match(String(terminal.message), /网络出口地区不受支持/)
})

test('successful but empty result fails closed instead of pretending completion', () => {
  const terminal = resolveAntigravityTerminal({
    aborted: false,
    timedOut: false,
    exitCode: 0,
    sawText: false,
    pendingResult: { type: 'result', usage: {}, stopReason: 'end_turn' },
    diagnostic: '',
  })
  assert.equal(terminal.code, 'ANTIGRAVITY_EMPTY_RESPONSE')
  assert.match(String(terminal.message), /生成或工具调用阶段提前结束.*原会话上下文已保留/)
})

test('terminal transcript snapshot repairs damaged Chinese streaming text', () => {
  assert.deepEqual(reconcileAntigravityReply('避免跨项目污���', '避免跨项目污染'), [
    { type: 'assistantSnapshot', text: '避免跨项目污染' },
  ])
  assert.deepEqual(reconcileAntigravityReply('支持独立目录切换', '支持独立目录切换'), [])
})

test('damaged streaming text remains observable when transcript is unavailable', () => {
  const events = reconcileAntigravityReply('支持独立目录切���', undefined)
  assert.equal(events[0]?.type, 'warning')
  assert.equal(events[0]?.code, 'ANTIGRAVITY_TEXT_INTEGRITY_UNVERIFIED')
})

test('transcript reader accepts only current UUID-scoped UTF-8 planner responses', () => {
  const root = mkdtempSync(join(tmpdir(), 'antigravity-transcript-'))
  const conversationId = '33ca067c-a135-40e5-860d-0df70e880098'
  const transcript = join(root, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl')
  mkdirSync(join(transcript, '..'), { recursive: true })
  writeFileSync(transcript, [
    JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '你好' }),
    JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: new Date().toISOString(), content: '避免跨项目污染；支持独立目录切换' }),
  ].join('\n'), 'utf8')

  assert.equal(
    readLatestAntigravityResponse(conversationId, Date.now() - 1_000, root),
    '避免跨项目污染；支持独立目录切换',
  )
  assert.equal(readLatestAntigravityResponse('../outside', 0, root), undefined)
  assert.equal(readLatestAntigravityResponse(conversationId, Date.now() + 10_000, root), undefined)
})

test('live progress distinguishes command receipts from completed background work', () => {
  assert.equal(antigravityToolProgress('edit_file', false, false), '正在编辑文件')
  assert.equal(antigravityToolProgress('run_command', true, false), '执行命令已返回结果')
  assert.equal(antigravityToolProgress('manage_task', true, true), '管理后台任务返回错误')
  assert.equal(antigravityToolProgress(undefined, false, false), '正在执行工具')
})

test('quiet checks use only current-turn native task receipts', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-quiet-'))
  const id = '619c4c5c-3344-4b29-8fca-3f31d7d1f02a'
  const dir = join(root, 'brain', id, '.system_generated', 'logs')
  mkdirSync(dir, { recursive: true })
  const started = Date.now()
  const receipt = { source: 'MODEL', type: 'GENERIC', created_at: new Date(started).toISOString(),
    content: 'Task: ' + id + '/task-84\nStatus: RUNNING' }
  const file = join(dir, 'transcript.jsonl')
  writeFileSync(file, JSON.stringify(receipt))
  assert.match(antigravityQuietStatus(id, started, root), /报告运行中/)
  assert.match(antigravityQuietStatus(id, started + 2000, root), /待核对/)
  writeFileSync(file, JSON.stringify({ ...receipt, content: receipt.content.replace('RUNNING', 'DONE') }))
  assert.match(antigravityQuietStatus(id, started, root), /已有状态回执/)
  assert.ok(isAntigravityProgressOnlyReply('前端生产构建正在执行，完成后我将核对结果并自动提交本次修复。'))
})
