import { sanitizeText } from './telemetry/sanitizer.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { appendSqlDdlFallbackRule } from './pendingSqlPolicy.js'
import { prependWindowsExecutionInstructions } from './windowsExecution.js'
import { resolveAntigravityExecutable } from './antigravityRuntime.js'

const MAX_STDOUT_BUFFER = 2 * 1024 * 1024
const TURN_TIMEOUT_MS = 15 * 60 * 1_000 + 5_000
const IDLE_TIMEOUT_MS = 2 * 60 * 1_000
const TRANSCRIPT_RELATIVE = join('.system_generated', 'logs', 'transcript.jsonl')
const TRANSCRIPT_CLOCK_TOLERANCE_MS = 2_000
const TRANSCRIPT_RETRY_DELAYS_MS = [0, 60, 180] as const
const STARTUP_RETRY_DELAY_MS = 1_500
const BACKGROUND_CONTINUE_DELAY_MS = 2_000
const MAX_STARTUP_RETRIES = 1
const MAX_BACKGROUND_CONTINUATIONS = 6
const BACKGROUND_CONTINUE_PROMPT = '继续处理上一轮已启动的后台任务。读取任务结果并完成剩余工作；在得到最终结论前不要仅回复“请稍候”。'

export interface AntigravityTurnCtx {
  text: string
  developerInstructions?: string
  additionalDirectories?: string[]
  cwd: string
  model?: string
  reasoningEffort?: string
  permissionMode: string
  sdkSessionId?: string
  signal: AbortSignal
  emit: (event: Record<string, unknown>) => void
  setSdkSessionId: (id: string) => void
}

export interface ParsedAntigravityLine {
  sessionId?: string
  events: Array<Record<string, unknown>>
}

export function readLatestAntigravityResponse(
  conversationId: string | undefined,
  turnStartedAt: number,
  antigravityRoot = join(process.env.USERPROFILE || process.env.HOME || '', '.gemini', 'antigravity-cli'),
): string | undefined {
  if (!conversationId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(conversationId)) return undefined
  const transcript = join(antigravityRoot, 'brain', conversationId, TRANSCRIPT_RELATIVE)
  try {
    if (statSync(transcript).mtimeMs + TRANSCRIPT_CLOCK_TOLERANCE_MS < turnStartedAt) return undefined
    const lines = readFileSync(transcript, 'utf8').split(/\r?\n/)
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]?.trim()
      if (!line) continue
      try {
        const event = JSON.parse(line) as Record<string, unknown>
        if (event.source === 'MODEL' && event.type === 'PLANNER_RESPONSE'
          && typeof event.content === 'string' && event.content.trim()) {
          const createdAt = typeof event.created_at === 'string' ? Date.parse(event.created_at) : Number.NaN
          if (Number.isFinite(createdAt) && createdAt + TRANSCRIPT_CLOCK_TOLERANCE_MS < turnStartedAt) continue
          return event.content
        }
      } catch { /* A concurrently appended partial JSONL line is retried after process close. */ }
    }
  } catch { return undefined }
  return undefined
}

/** Read a bounded tail of native task receipts, scoped to this attempt and conversation. */
export function antigravityQuietStatus(conversation: string | undefined, started: number,
  root = join(process.env.USERPROFILE || process.env.HOME || '', '.gemini', 'antigravity-cli')): string {
  const unknown = '执行状态待核对，正在等待 Antigravity 返回'
  if (!conversation || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(conversation)) return unknown
  const directory = join(root, 'brain', conversation)
  let fd: number | undefined
  try {
    fd = openSync(join(directory, TRANSCRIPT_RELATIVE), 'r')
    const size = fstatSync(fd).size
    const tail = Buffer.alloc(Math.min(size, 512 * 1024))
    const count = readSync(fd, tail, 0, tail.length, size - tail.length)
    const tasks = new Map<string, string>()
    const exits = new Map<string, string>()
    for (const line of tail.toString('utf8', 0, count).split(/\r?\n/)) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (event?.source !== 'MODEL' || event.type !== 'GENERIC' || typeof event.content !== 'string'
        || !(Date.parse(event.created_at) >= Math.floor(started / 1000) * 1000)) continue
      const header = event.content.split(/\r?\nLog output:/, 1)[0]
      const match = /^(?:Tool is running as a background task with task id: |Task: )([\da-f-]+)\/(task-\d+)\s*$/im.exec(header)
      if (match?.[1] !== conversation) continue
      const status = /^Status: ([A-Z_]+)\s*$/m.exec(header)?.[1]
      const exit = /^Exit code: (-?\d+)\s*$/im.exec(header)
      if (exit) exits.set(match[2], exit[1])
      if (status || header.includes('Tool is running as a background task')) tasks.set(match[2], status ?? 'RUNNING')
    }
    for (const [id, status] of tasks) {
      if (status !== 'RUNNING') continue
      try {
        const updated = statSync(join(directory, '.system_generated', 'tasks', id + '.log')).mtimeMs
        if (updated >= started && Date.now() - updated < IDLE_TIMEOUT_MS) return '后台任务日志有更新，正在等待引擎汇总'
      } catch { /* Some native tasks produce no log. */ }
      return '后台任务上次报告运行中，正在核对结果'
    }
    const last = [...tasks.keys()].at(-1)
    if (last && exits.has(last)) return `后台任务 ${last} 已退出（exit ${exits.get(last)}），等待引擎汇总`
    return tasks.size ? '后台任务已有状态回执，正在等待引擎汇总' : unknown
  } catch { return unknown }
  finally { if (fd !== undefined) closeSync(fd) }
}

export function reconcileAntigravityReply(
  streamedText: string,
  authoritativeText: string | undefined,
): Array<Record<string, unknown>> {
  if (authoritativeText && authoritativeText !== streamedText) {
    return [{ type: 'assistantSnapshot', text: authoritativeText }]
  }
  if (!authoritativeText && streamedText.includes('\uFFFD')) {
    return [{
      type: 'warning',
      code: 'ANTIGRAVITY_TEXT_INTEGRITY_UNVERIFIED',
      message: 'Antigravity 实时输出包含损坏字符，但当前 transcript 尚不可用；请重新进入会话以读取原始记录。',
    }]
  }
  return []
}

export function isRetryableAntigravityStartupFailure(
  diagnostic: string,
  sawText: boolean,
): boolean {
  if (sawText) return false
  if (/(?:RESOURCE_EXHAUSTED|quota\s+(?:exceeded|exhausted|limit)|rate[\s_-]*limit|PERMISSION_DENIED|User location is not supported)/i.test(diagnostic)) {
    return false
  }
  return /You are not logged into Antigravity|Eligibility check failed[\s\S]*?(?:UNAVAILABLE|503)|failed to get load code assist response[\s\S]*?(?:UNAVAILABLE|503)/i.test(diagnostic)
}

export function isAntigravityProgressOnlyReply(text: string | undefined): boolean {
  const normalized = text?.trim() ?? ''
  if (!normalized || normalized.length > 240) return false
  const reportsActiveWork = /正在|已(?:启动|提交|进入)|后台任务|(?:运行|执行|验证|处理中)/.test(normalized)
  const asksToWait = /请稍候|请等待|稍等|等待.{0,20}(?:完成|结果)|完成后.{0,12}(?:核对|汇总|同步)/.test(normalized)
  return reportsActiveWork && asksToWait
}

export type AntigravityRecoveryAction = 'finish' | 'retryStartup' | 'continueBackground' | 'backgroundExhausted'

export function decideAntigravityRecovery(input: {
  aborted: boolean
  timedOut: boolean
  exitCode: number | null
  hasPendingError: boolean
  sawText: boolean
  diagnostic: string
  terminalText?: string
  conversationId?: string
  startupRetries: number
  backgroundContinuations: number
}): AntigravityRecoveryAction {
  if (input.aborted || input.timedOut) return 'finish'
  if (isRetryableAntigravityStartupFailure(input.diagnostic, input.sawText)
    && input.startupRetries < MAX_STARTUP_RETRIES) return 'retryStartup'
  if (input.exitCode !== 0 || input.hasPendingError || !isAntigravityProgressOnlyReply(input.terminalText)) return 'finish'
  if (input.conversationId && input.backgroundContinuations < MAX_BACKGROUND_CONTINUATIONS) return 'continueBackground'
  return 'backgroundExhausted'
}

interface AntigravityRunState {
  deadline: number
  startupRetries: number
  backgroundContinuations: number
}

function waitForAntigravityRetry(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function readAntigravityResponseAfterClose(
  conversationId: string | undefined,
  turnStartedAt: number,
): Promise<string | undefined> {
  for (const delay of TRANSCRIPT_RETRY_DELAYS_MS) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay))
    const response = readLatestAntigravityResponse(conversationId, turnStartedAt)
    if (response) return response
  }
  return undefined
}

function pickString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && value.length > 0)
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

function safeText(value: unknown): string {
  if (value == null) return ''
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > 8_000 ? `${text.slice(0, 8_000)}…(truncated)` : text
}

export function buildAntigravityArgs(ctx: Pick<AntigravityTurnCtx,
  'text' | 'developerInstructions' | 'additionalDirectories' | 'model' | 'reasoningEffort' | 'permissionMode' | 'sdkSessionId'>): string[] {
  const prompt = ctx.developerInstructions ? `${ctx.developerInstructions}\n\n${ctx.text}` : ctx.text
  const args = [
    '--print',
    prependWindowsExecutionInstructions(appendSqlDdlFallbackRule(prompt)),
    '--output-format',
    'stream-json',
    '--print-timeout',
    '15m',
  ]
  for (const directory of ctx.additionalDirectories ?? []) args.push('--add-dir', directory)
  if (ctx.model) args.push('--model', ctx.model)
  const effort = ctx.reasoningEffort?.toLowerCase()
  if (effort === 'low' || effort === 'medium' || effort === 'high') args.push('--effort', effort)
  if (ctx.sdkSessionId) args.push('--conversation', ctx.sdkSessionId)
  else args.push('--new-project')
  if (ctx.permissionMode === 'plan') args.push('--mode', 'plan')
  if (ctx.permissionMode === 'default' || ctx.permissionMode === 'acceptEdits') args.push('--mode', 'accept-edits')
  if (ctx.permissionMode === 'bypassPermissions') args.push('--dangerously-skip-permissions')
  return args
}

/** Tolerant JSONL mapping; provider-native fields never escape this adapter. */
const nativeToolActions = new Map([
  ['read_file', '读取文件'], ['view_file', '读取文件'], ['edit_file', '编辑文件'],
  ['write_file', '写入文件'], ['run_command', '执行命令'], ['manage_task', '管理后台任务'],
])

export function antigravityToolProgress(tool: unknown, result: boolean, failed: boolean): string {
  const action = typeof tool === 'string' ? nativeToolActions.get(tool) : undefined
  if (!action) return result ? (failed ? '工具返回错误' : '已收到工具结果') : '正在执行工具'
  if (!result) return '正在' + action
  return action + (failed ? '返回错误' : '已返回结果')
}

export function parseAntigravityLine(line: string): ParsedAntigravityLine {
  const object = JSON.parse(line) as Record<string, unknown>
  const nested = asObject(object.message)
  const stepUpdate = asObject(object.step_update)
  const result = asObject(object.result)
  const error = asObject(object.error)
  const sessionId = pickString(
    object.conversation_id, object.conversationId, object.session_id, object.sessionId,
    stepUpdate?.conversation_id, result?.conversation_id,
  )
  const type = pickString(object.type, object.event, object.kind)?.toLowerCase()
  const events: Array<Record<string, unknown>> = []
  if (type === 'step_update') {
    const stepType = pickString(stepUpdate?.step_type)?.toLowerCase()
    const state = pickString(stepUpdate?.state)?.toUpperCase()
    const toolInfo = asObject(stepUpdate?.tool_info)
    const text = pickString(stepUpdate?.text_delta, stepUpdate?.text, stepUpdate?.content)
    if (text) events.push({ type: 'assistantDelta', text })
    if (stepType === 'error_message') {
      const message = pickString(
        stepUpdate?.error_message,
        stepUpdate?.message,
        stepUpdate?.error,
        toolInfo?.error,
      )
      if (message) events.push({ type: 'error', code: 'ANTIGRAVITY_ERROR', message })
    }
    if (stepType === 'tool' && state === 'ACTIVE') {
      events.push({
        type: 'toolUse',
        toolCallId: `antigravity-step-${String(stepUpdate?.step_index ?? 'unknown')}`,
        toolName: pickString(stepUpdate?.tool_name, toolInfo?.name) ?? 'tool',
        input: toolInfo?.parameters ?? {},
      })
    }
    if (stepType === 'tool' && state !== 'ACTIVE') {
      const toolError = asObject(toolInfo?.error)
      events.push({
        type: 'toolResult',
        toolCallId: `antigravity-step-${String(stepUpdate?.step_index ?? 'unknown')}`,
        toolName: pickString(stepUpdate?.tool_name, toolInfo?.name) ?? 'tool',
        output: safeText(toolInfo?.output ?? toolError?.message),
        isError: state === 'ERROR' || Boolean(toolInfo?.error),
      })
    }
  } else if (type === 'message' || type === 'assistant' || type === 'assistant_delta' || type === 'content_block_delta') {
    const role = pickString(object.role, nested?.role)
    const text = pickString(object.delta, object.text, object.content, object.response, nested?.text, nested?.content)
    if (role !== 'user' && text) events.push({ type: 'assistantDelta', text })
  } else if (type === 'tool_use' || type === 'tool_call') {
    events.push({
      type: 'toolUse',
      toolCallId: pickString(object.tool_id, object.toolId, object.id) ?? `antigravity-tool-${Date.now()}`,
      toolName: pickString(object.name, object.tool, object.tool_name) ?? 'tool',
      input: object.input ?? object.arguments ?? object.parameters ?? {},
    })
  } else if (type === 'tool_result') {
    events.push({
      type: 'toolResult',
      toolCallId: pickString(object.tool_id, object.toolId, object.id) ?? 'antigravity-tool',
      toolName: pickString(object.name, object.tool, object.tool_name) ?? 'tool',
      output: safeText(object.output ?? object.result ?? object.content ?? object.error),
      isError: Boolean(object.error || object.is_error || object.isError || object.status === 'failed'),
    })
  } else if (type === 'error') {
    events.push({
      type: 'error',
      code: 'ANTIGRAVITY_ERROR',
      message: pickString(
        object.message,
        typeof object.error === 'string' ? object.error : undefined,
        error?.message,
      ) ?? 'Antigravity 执行失败',
    })
  } else if (type === 'result' || type === 'completed' || type === 'completion') {
    const status = pickString(result?.status, object.status)?.toUpperCase()
    const response = pickString(object.response, object.text, object.content, result?.response, result?.text, result?.content)
    if (response) events.push({ type: 'assistantDelta', text: response, finalFallback: true })
    if (status && status !== 'SUCCESS') {
      events.push({
        type: 'error',
        code: `ANTIGRAVITY_${status}`,
        message: pickString(result?.error, object.error, result?.message, object.message) ?? `Antigravity 执行${status}`,
      })
    } else {
      events.push({ type: 'result', usage: object.usage ?? object.stats ?? result?.usage ?? result?.stats ?? {}, stopReason: 'end_turn' })
    }
  }
  return { sessionId, events }
}

export function summarizeAntigravityError(stderr: string, exitCode: number | null): string {
  const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  const diagnostic = lines.find(line => /^(invalid|error|failed|fatal|unknown)\b/i.test(line))
    ?? lines.find(line => !/^Usage of |^Available subcommands:|^--?\w|^[a-z]+\s{2,}/i.test(line))
  return diagnostic?.slice(0, 500) || `agy 退出码 ${exitCode ?? 'unknown'}`
}

export function explainAntigravityFailure(rawDiagnostic: string, fallback: string): string {
  const diagnostic = rawDiagnostic.replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '***').slice(-16_000)
  const authenticated = /ChainedAuth: authenticated|authenticated successfully/i.test(diagnostic)
  if (/User location is not supported for the API use/i.test(diagnostic)) {
    return 'Antigravity CLI 已登录，但当前网络出口地区不受支持（User location is not supported）。请切换到 Antigravity 支持的网络环境后重试。'
  }
  if (!authenticated && /You are not logged into Antigravity|not logged in/i.test(diagnostic)) {
    return 'Antigravity CLI 尚未完成登录，请先在同一 Windows 用户下打开终端运行 agy 并完成登录。'
  }
  const providerError = diagnostic.split(/\r?\n/)
    .map(line => line.trim())
    .find(line => /(FAILED_PRECONDITION|PERMISSION_DENIED|UNAUTHENTICATED|RESOURCE_EXHAUSTED|quota\s+(?:exceeded|exhausted|limit)|rate[\s_-]*limit)/i.test(line))
  return providerError?.replace(/^.*?(FAILED_PRECONDITION|PERMISSION_DENIED|UNAUTHENTICATED|RESOURCE_EXHAUSTED)/i, '$1').slice(0, 500)
    || fallback
}

export function resolveAntigravityTerminal(input: {
  aborted: boolean
  timedOut: boolean
  exitCode: number | null
  sawText: boolean
  pendingResult?: Record<string, unknown>
  pendingError?: Record<string, unknown>
  diagnostic: string
}): Record<string, unknown> {
  if (input.aborted) return { type: 'result', usage: {}, stopReason: 'interrupted' }
  if (input.timedOut) {
    return {
      type: 'error',
      code: 'ANTIGRAVITY_TIMEOUT',
      message: 'Antigravity 已达到本轮总时限，已停止等待；请核对后台任务结果后再继续。',
    }
  }
  if (input.pendingError || input.exitCode !== 0) {
    const fallback = typeof input.pendingError?.message === 'string'
      ? input.pendingError.message
      : summarizeAntigravityError(input.diagnostic, input.exitCode)
    return {
      type: 'error',
      code: typeof input.pendingError?.code === 'string'
        ? input.pendingError.code
        : `ANTIGRAVITY_EXIT_${input.exitCode}`,
      message: explainAntigravityFailure(input.diagnostic, fallback),
    }
  }
  if (input.pendingResult && input.sawText) return input.pendingResult
  if (input.pendingResult) {
    return {
      type: 'error',
      code: 'ANTIGRAVITY_EMPTY_RESPONSE',
      message: explainAntigravityFailure(input.diagnostic, 'Antigravity 在生成或工具调用阶段提前结束，未返回可见回复；原会话上下文已保留，请重试本轮。'),
    }
  }
  if (input.sawText) return { type: 'result', usage: {}, stopReason: 'end_turn' }
  return {
    type: 'error',
    code: 'ANTIGRAVITY_EMPTY_RESPONSE',
    message: explainAntigravityFailure(input.diagnostic, 'Antigravity 未返回结构化结果。'),
  }
}

function createTurnLogPath(): string | undefined {
  const home = process.env.USERPROFILE || process.env.HOME
  if (!home) return undefined
  try {
    const directory = join(home, '.kai-toolbox', 'antigravity-turn-logs')
    mkdirSync(directory, { recursive: true })
    return join(directory, `${randomUUID()}.log`)
  } catch {
    return undefined
  }
}

function readAndRemoveTurnLog(path: string | undefined): string {
  if (!path) return ''
  try {
    return readFileSync(path, 'utf8').slice(-32_000)
  } catch {
    return ''
  } finally {
    try { rmSync(path, { force: true }) } catch { /* ignore */ }
  }
}

export async function runAntigravityTurn(ctx: AntigravityTurnCtx): Promise<void> {
  return runAntigravityAttempt(ctx, {
    deadline: Date.now() + TURN_TIMEOUT_MS,
    startupRetries: 0,
    backgroundContinuations: 0,
  })
}

async function runAntigravityAttempt(ctx: AntigravityTurnCtx, runState: AntigravityRunState): Promise<void> {
  const turnStartedAt = Date.now()
  const remainingMs = runState.deadline - turnStartedAt
  if (remainingMs <= 0) {
    ctx.emit({ type: 'error', code: 'ANTIGRAVITY_TIMEOUT', message: 'Antigravity 单轮执行超过 15 分钟，已终止' })
    return
  }
  const cwd = existsSync(ctx.cwd) ? ctx.cwd : (process.env.USERPROFILE || process.env.HOME || process.cwd())
  const executable = resolveAntigravityExecutable()
  const args = buildAntigravityArgs(ctx)
  const turnLogPath = createTurnLogPath()
  if (turnLogPath) args.push('--log-file', turnLogPath)
  return new Promise(resolve => {
    let child: ChildProcess
    try {
      child = spawn(executable, args, { cwd, env: { ...process.env }, windowsHide: true })
    } catch (error) {
      ctx.emit({ type: 'error', code: 'ANTIGRAVITY_SPAWN_FAILED', message: error instanceof Error ? error.message : String(error) })
      resolve()
      return
    }
    let stdoutBuffer = ''
    let stderr = ''
    let sawText = false
    let assistantText = ''
    let pendingResult: Record<string, unknown> | undefined
    let pendingError: Record<string, unknown> | undefined
    let reportedSessionId = ctx.sdkSessionId
    let timedOut = false
    let finished = false
    let idleTimer: NodeJS.Timeout
    const resetIdleTimer = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        if (finished || timedOut || ctx.signal.aborted) return
        ctx.emit({ type: 'antigravityQuiet', title: antigravityQuietStatus(reportedSessionId, turnStartedAt) })
        resetIdleTimer()
      }, IDLE_TIMEOUT_MS)
    }
    const onAbort = () => { try { child.kill() } catch { /* ignore */ } }
    ctx.signal.addEventListener('abort', onAbort, { once: true })
    const timeout = setTimeout(() => {
      timedOut = true
      try { child.kill() } catch { /* ignore */ }
    }, Math.min(TURN_TIMEOUT_MS, remainingMs))
    resetIdleTimer()
    const processLine = (raw: string): void => {
      const line = raw.trim()
      if (!line) return
      if (!finished) resetIdleTimer()
      try {
        const parsed = parseAntigravityLine(line)
        if (parsed.sessionId && parsed.sessionId !== reportedSessionId) {
          reportedSessionId = parsed.sessionId
          ctx.setSdkSessionId(parsed.sessionId)
          ctx.emit({ type: 'init', sdkSessionId: parsed.sessionId })
        }
        for (const event of parsed.events) {
          if (event.type === 'assistantDelta') {
            if (event.finalFallback && sawText) continue
            sawText = true
            assistantText += typeof event.text === 'string' ? event.text : ''
          }
          if (event.type === 'result') {
            pendingResult = event
            continue
          }
          if (event.type === 'error') {
            pendingError = event
            continue
          }
          const { finalFallback: _finalFallback, ...publicEvent } = event
          ctx.emit(publicEvent)
        }
      } catch {
        console.warn('[antigravity] ignored non-JSON output:', line.slice(0, 200))
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += chunk
      if (stdoutBuffer.length > MAX_STDOUT_BUFFER) {
        stderr = 'Antigravity 单条结构化输出超过 2 MiB 安全上限'
        try { child.kill() } catch { /* ignore */ }
        return
      }
      let newline = stdoutBuffer.indexOf('\n')
      while (newline >= 0) {
        processLine(stdoutBuffer.slice(0, newline))
        stdoutBuffer = stdoutBuffer.slice(newline + 1)
        newline = stdoutBuffer.indexOf('\n')
      }
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-8_000) })
    child.on('error', error => {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      clearTimeout(idleTimer)
      ctx.signal.removeEventListener('abort', onAbort)
      readAndRemoveTurnLog(turnLogPath)
      ctx.emit({ type: 'error', code: 'ANTIGRAVITY_SPAWN_FAILED', message: error.message })
      resolve()
    })
    child.on('close', code => {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      clearTimeout(idleTimer)
      ctx.signal.removeEventListener('abort', onAbort)
      processLine(stdoutBuffer)
      const logText = readAndRemoveTurnLog(turnLogPath)
      const diagnostic = `${stderr}\n${logText}`
      const canReconcile = !ctx.signal.aborted && !timedOut && !pendingError && code === 0 && sawText
      const authoritativePromise = canReconcile
        ? readAntigravityResponseAfterClose(reportedSessionId, turnStartedAt)
        : Promise.resolve(undefined)
      void authoritativePromise.then(async authoritativeText => {
        const recovery = decideAntigravityRecovery({
          aborted: ctx.signal.aborted,
          timedOut,
          exitCode: code,
          hasPendingError: Boolean(pendingError),
          sawText,
          diagnostic,
          terminalText: authoritativeText ?? assistantText,
          conversationId: reportedSessionId,
          startupRetries: runState.startupRetries,
          backgroundContinuations: runState.backgroundContinuations,
        })
        if (recovery === 'retryStartup') {
          if (await waitForAntigravityRetry(STARTUP_RETRY_DELAY_MS, ctx.signal)) {
            await runAntigravityAttempt({ ...ctx, sdkSessionId: reportedSessionId }, {
              ...runState,
              startupRetries: runState.startupRetries + 1,
            })
          }
          resolve()
          return
        }
        if (recovery === 'continueBackground') {
          if (await waitForAntigravityRetry(BACKGROUND_CONTINUE_DELAY_MS, ctx.signal)) {
            await runAntigravityAttempt({
              ...ctx,
              text: BACKGROUND_CONTINUE_PROMPT,
              developerInstructions: undefined,
              sdkSessionId: reportedSessionId,
            }, {
              ...runState,
              backgroundContinuations: runState.backgroundContinuations + 1,
            })
            resolve()
            return
          }
          resolve()
          return
        }
        if (recovery === 'backgroundExhausted') {
          ctx.emit({
            type: 'error',
            code: 'ANTIGRAVITY_BACKGROUND_CONTINUATION_EXHAUSTED',
            message: 'Antigravity 后台任务多次仅返回进行中状态，未能在本轮限制内形成最终结果；会话上下文已保留，可稍后重试。',
          })
          resolve()
          return
        }
        for (const event of reconcileAntigravityReply(assistantText, authoritativeText)) ctx.emit(event)
        const terminal = resolveAntigravityTerminal({
          aborted: ctx.signal.aborted,
          timedOut,
          exitCode: code,
          sawText,
          pendingResult,
          pendingError,
          diagnostic,
        })
        if (terminal.type === 'error') {
          console.warn('[antigravity] turn failed', JSON.stringify({
            conversationId: reportedSessionId, exitCode: code, elapsedMs: Date.now() - turnStartedAt,
            code: terminal.code, message: sanitizeText(terminal.message),
          }))
        }
        ctx.emit(terminal)
        resolve()
      })
    })
  })
}
