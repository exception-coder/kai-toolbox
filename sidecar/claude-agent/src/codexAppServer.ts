import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { codexSessionStatus, classifyTurnFailure, retryCounts, type TurnFailure } from './engine/nativeSessionStatus.js'
import { createInterface } from 'node:readline'
import { prepareCodexTransport, type CodexTransportSelection } from './codexTransportPolicy.js'
import { CodexRpcTimeoutError, codexRpcTimeoutMs, observeCodexRpc } from './engine/codexRpcPolicy.js'
import { logCodexTransportError } from './engine/codexTransportDiagnostics.js'
import { createPredictionClose } from './codexPredictionCleanup.js'
import { codexCleanupBarriers, observeCodexProcess } from './codexProcessLifetime.js'
import { jsonLineWriter } from './jsonLineWriter.js'
import { createCodexAppServerConnection } from './codexAppServerConnection.js'
import { codexResidentAppServers, CodexResidentAppServerBusy, codexThreadConfigKey } from './codexResidentAppServer.js'
export { classifyCodexAppServerMessage } from './codexAppServerConnection.js'
import { codexCleanupSnapshot } from './codexProcessCleanup.js'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { activityOutputTail, elapsedSince, emitToolActivity, summarizeToolInput } from './toolActivity.js'
import { browserHostEnvironmentPresence, browserToolDiagnostic, computerUseFailureTitle, consultBrowserNotice, withConsultComputerUse } from './codexComputerUsePolicy.js'
import { codexProjectSkillArgs, hasProjectTaskSkill, type SkillMetadataRequest } from './projectSkillPriority.js'
import type { CodexRealtimeCall } from './codexRealtime.js'
import { classifyCommandResult } from './commandExecution.js'
import {
  CodexTurnCompletionGate,
  codexFinalizingTurnMessage,
  codexIncompleteTurnMessage,
} from './codexTurnCompletion.js'
import { configuredMcpServerNames, type RequiredMcpTool } from './codexSecurity.js'
import { CodexMcpStartupWarnings } from './codexMcpStartupWarnings.js'
import { CodexAppServerWarnings, codexAppServerWarning, codexWarningMessage } from './codexAppServerWarnings.js'
import { codexSpeedTiers, speedFields, type CodexSpeedTier } from './codexSpeedTiers.js'
import {
  buildCodexCapabilitySnapshot,
  parseMcpCapabilities,
  type CapabilitySnapshot,
} from './sessionCapabilities.js'

const require = createRequire(import.meta.url)
// Windows 上 taskkill /T 需要等待命令子树和 stdio 句柄逐级关闭；3 秒会把正常清理误报成失败。
const PROCESS_CLOSE_TIMEOUT_MS = 10_000
// 切换网络后旧连接的 TCP/TLS 失效检测和上游退避可能持续数十秒。
// 这里只兜底真正“长期无任何活动”的轮次，不能抢在 Codex 自身重试完成前误杀。
const RECONNECT_IDLE_TIMEOUT_MS = 5 * 60_000
const LEGACY_FINAL_RECONNECT_GRACE_MS = 60_000
const MODEL_PAGE_SIZE = 100
const MAX_MODEL_PAGES = 20
const MCP_STATUS_PAGE_SIZE = 100
const MAX_MCP_STATUS_PAGES = 20
const MAX_COMMAND_OUTPUT_CHARS = 8_000
const COMMAND_OUTPUT_EMIT_INTERVAL_MS = 250
const SUB_AGENT_FINALIZING_RECHECK_MS = 1_500
const TURN_COMPLETION_RECONCILE_INITIAL_MS = 2_000
const TURN_COMPLETION_RECONCILE_INTERVAL_MS = 10_000
const TERMINAL_TURN_STATUSES = new Set(['completed', 'failed', 'interrupted', 'cancelled', 'canceled', 'aborted'])
const REALTIME_THREAD_CONFIG = {
  'features.realtime_conversation': true,
  suppress_unstable_features_warning: true,
} as const

type JsonRpcResponse = {
  id?: number
  method?: string
  result?: JsonRpcResult
  error?: {
    code?: number
    message?: string
  }
}

type JsonRpcResult = Record<string, unknown> & {
  thread?: {
    id?: string
    turns?: Array<{ id?: string; status?: string; error?: unknown }>
  }
  data?: unknown[]
  nextCursor?: string | null
}

type AppServerModel = {
  id?: string
  model?: string
  displayName?: string
  description?: string
  hidden?: boolean
  isDefault?: boolean
  defaultReasoningEffort?: string
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>
  additionalSpeedTiers?: string[]
  serviceTiers?: Array<{ id?: string; name?: string; description?: string }>
}

export type CodexModelInfo = {
  value: string
  displayName: string
  description: string
  reasoningEfforts: string[]
  defaultReasoningEffort: string | null
  fastSupported: boolean
  speedTiers?: CodexSpeedTier[]
  isDefault: boolean
}

type CommandActivityState = {
  command: string
  cwd: string
  output: string
  startedAt: number
}

type McpActivityState = {
  toolName: string
  startedAt: number
}

type AppServerTurnOptions = {
  resident?: boolean
  voice?: CodexRealtimeCall
  /** Forge 会话 id，用于把运行中的追加消息路由到当前 App Server turn。 */
  sessionId: string
  threadId?: string
  threadTitle?: string
  cwd: string
  model?: string
  reasoningEffort?: string
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  approvalPolicy: 'never' | 'on-request' | 'on-failure' | 'untrusted'
  config?: Record<string, unknown>
  input: Array<Record<string, unknown>>
  outputSchema?: unknown
  codexHome?: string
  signal: AbortSignal
  emit: (event: Record<string, unknown>) => void
  setThreadId: (threadId: string) => void
  onTransportSelected?: (selection: CodexTransportSelection) => void
  canUseTool?: (
    toolName: string,
    input: Record<string, unknown>,
    options: { signal?: AbortSignal },
  ) => Promise<Record<string, unknown>>
  mcpServers?: Array<{ name: string; status: string }>
  consultReadonly?: boolean
  requiredMcpTools?: RequiredMcpTool[]
  /** review-only 必须在 turn/start 前确认没有任何运行时 MCP Tool，发现旁路即失败关闭。 */
  forbidMcpTools?: boolean
  enforceMcpToolAllowlist?: boolean
  finalAnswerOnly?: boolean
}

export class CodexAppServerTurnError extends Error {
  constructor(message: string, readonly retrySafe: boolean, readonly failure?: TurnFailure, readonly outcomeUnknown = false) {
    super(message)
    this.name = 'CodexAppServerTurnError'
  }
}

type AppServerRequest = (method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>

/** New official Codex threads opt into realtime up front so a later voice request can reuse their history. */
export function withRealtimeConversationConfig(config: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...config, ...REALTIME_THREAD_CONFIG }
}

export function isUnsupportedRealtimeThreadError(error: unknown): boolean {
  return error instanceof Error && /thread\s+.+\s+does not support realtime conversation/i.test(error.message)
}

type VoiceThreadRecoveryOptions = {
  voice: Pick<CodexRealtimeCall, 'start'>
  request: AppServerRequest
  threadId: string
  resumedThreadId?: string
  cwd: string
  model?: string
  approvalPolicy: AppServerTurnOptions['approvalPolicy']
  sandbox: AppServerTurnOptions['sandbox']
  config: Record<string, unknown>
  setThreadId: (threadId: string) => void
  onIdleClose: () => void
}

/** Forks a legacy text-only thread with its history when Codex refuses to upgrade it in place. */
export async function startVoiceWithLegacyThreadRecovery(options: VoiceThreadRecoveryOptions): Promise<string> {
  try {
    await options.voice.start(options.threadId, options.request, options.onIdleClose)
    return options.threadId
  } catch (error) {
    if (!options.resumedThreadId || !isUnsupportedRealtimeThreadError(error)) throw error
    const forkResult = await options.request('thread/fork', {
      threadId: options.resumedThreadId,
      excludeTurns: true,
      cwd: options.cwd,
      model: options.model ?? null,
      approvalPolicy: options.approvalPolicy,
      sandbox: options.sandbox,
      config: options.config,
    })
    const forkedThreadId = asString(asRecord(forkResult.thread)?.id)
    if (!forkedThreadId) throw new Error('Codex App Server 未返回语音兼容 thread id')
    options.setThreadId(forkedThreadId)
    await options.voice.start(forkedThreadId, options.request, options.onIdleClose)
    return forkedThreadId
  }
}

/** A missing native thread is a stale session reference, not an MCP or authentication failure. */
export function isMissingCodexThreadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /(?:^|\b)thread not found\s*:/i.test(message)
}

type McpRuntimeStatus = {
  name: string
  tools: Set<string>
}

export type CodexAppServerErrorNotice = {
  message: string
  willRetry: boolean
  retryExhausted: boolean
  attempt?: number
  maxAttempts?: number
}

/**
 * App Server 的 error 通知并不一定是终态。新版协议用 willRetry 明示，旧版只在文案中输出
 * `Reconnecting... n/m`；结构化字段优先，文案仅用于兼容旧 CLI。
 */
export function classifyCodexAppServerError(params: Record<string, unknown>): CodexAppServerErrorNotice {
  const error = asRecord(params.error) ?? params
  const message = notificationMessage(error)
  const reconnect = message.match(/\bReconnecting\.{3}\s*(\d+)\s*\/\s*(\d+)\b/i)
  const structuredWillRetry = typeof params.willRetry === 'boolean' ? params.willRetry : undefined
  const attempt = reconnect ? Number(reconnect[1]) : undefined
  const maxAttempts = reconnect ? Number(reconnect[2]) : undefined
  const retryExhausted = structuredWillRetry == null && attempt != null && maxAttempts != null
    && attempt >= maxAttempts
  return {
    message,
    willRetry: structuredWillRetry ?? (reconnect != null && !retryExhausted),
    retryExhausted,
    ...(reconnect ? { attempt, maxAttempts } : {}),
  }
}

/**
 * 重连后任意 turn/item 进展都证明本轮上游流已经恢复。不能只等待 assistant 文本：
 * Sol 推理、MCP 和长命令可能先持续发送各自的增量事件。
 */
export function isCodexAppServerRecoverySignal(method: string): boolean {
  return method === 'thread/tokenUsage/updated'
    || method === 'thread/status/changed'
    || method === 'model/rerouted'
    || method.startsWith('turn/')
    || method.startsWith('item/')
    || method.startsWith('hook/')
}

type ActiveCodexTurn = {
  steer: (input: Array<Record<string, unknown>>) => Promise<void>
}

const activeCodexTurns = new Map<string, ActiveCodexTurn>()
// 清理期仍持有进程所有权；不能随 steer 入口一起提前删除。
const codexCleanupRequests = new Map<string, { released: () => Promise<boolean>; stop: () => void }>()

/** 仅重试本会话拥有的原生进程清理；true 表示已请求，不代表已确认退出。 */
export async function requestCodexAppServerCleanup(sessionId: string): Promise<boolean> {
  const owned = codexCleanupRequests.get(sessionId)
  if (!owned || await owned.released() || codexCleanupRequests.get(sessionId) !== owned) return false
  owned.stop()
  return true
}

/** 将新输入追加到当前活跃 Codex turn；false 表示该会话已经没有可 steer 的轮次。 */
export async function steerCodexAppServerTurn(
  sessionId: string,
  input: Array<Record<string, unknown>>,
): Promise<boolean> {
  const activeTurn = activeCodexTurns.get(sessionId)
  if (!activeTurn) return false
  await activeTurn.steer(input)
  return true
}


type ServerRequestResolution = {
  result?: Record<string, unknown>
  error?: { code: number; message: string }
}

export async function resolveCodexAppServerRequest(
  method: string,
  params: Record<string, unknown>,
  canUseTool: AppServerTurnOptions['canUseTool'],
  signal?: AbortSignal,
): Promise<ServerRequestResolution> {
  if (method === 'currentTime/read') return { result: { currentTimeAt: Math.floor(Date.now() / 1000) } }
  if (!canUseTool) return unsupportedServerRequest(method)
  try {
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const input = { command: params.command, cwd: params.cwd, reason: params.reason }
        const decision = await canUseTool('Bash', input, { signal })
        return { result: { decision: decision.behavior === 'allow' ? 'accept' : 'decline' } }
      }
      case 'item/fileChange/requestApproval': {
        const decision = await canUseTool('Edit', { grantRoot: params.grantRoot, reason: params.reason }, { signal })
        return { result: { decision: decision.behavior === 'allow' ? 'accept' : 'decline' } }
      }
      case 'execCommandApproval': {
        const decision = await canUseTool('Bash', { command: params.command, cwd: params.cwd, reason: params.reason }, { signal })
        return { result: { decision: decision.behavior === 'allow' ? 'approved' : { denied: { rejection: decision.message ?? '用户已拒绝' } } } }
      }
      case 'applyPatchApproval': {
        const decision = await canUseTool('Edit', { fileChanges: params.fileChanges, grantRoot: params.grantRoot }, { signal })
        return { result: { decision: decision.behavior === 'allow' ? 'approved' : { denied: { rejection: decision.message ?? '用户已拒绝' } } } }
      }
      case 'item/tool/requestUserInput': {
        const decision = await canUseTool('AskUserQuestion', { questions: params.questions }, { signal })
        if (decision.behavior !== 'allow') return { result: { answers: {} } }
        return { result: { answers: normalizeUserInputAnswers(asRecord(decision.updatedInput)?.answers) } }
      }
      case 'item/permissions/requestApproval': {
        const decision = await canUseTool('request_permissions', {
          permissions: params.permissions,
          cwd: params.cwd,
          reason: params.reason,
        }, { signal })
        const requested = asRecord(params.permissions) ?? {}
        return {
          result: {
            permissions: decision.behavior === 'allow'
              ? Object.fromEntries(Object.entries(requested).filter(([, value]) => value != null))
              : {},
            scope: 'turn',
          },
        }
      }
      default:
        return unsupportedServerRequest(method)
    }
  } catch (error) {
    return {
      error: {
        code: -32_000,
        message: `App Server 请求 ${method} 处理失败：${error instanceof Error ? error.message : String(error)}`,
      },
    }
  }
}

/** WebSocket 重试耗尽后的 HTTPS 降级仍属于当前轮次，不是持久告警或终态。 */
export function isCodexTransportFallbackWarning(message: string): boolean {
  return /^Falling back from WebSockets to HTTPS transport\.\s/i.test(message.trim())
}

function unsupportedServerRequest(method: string): ServerRequestResolution {
  return { error: { code: -32_601, message: `Kai Toolbox 不支持 App Server 反向请求：${method}` } }
}

function normalizeUserInputAnswers(value: unknown): Record<string, { answers: string[] }> {
  const answers = asRecord(value) ?? {}
  return Object.fromEntries(Object.entries(answers).map(([key, raw]) => {
    const nested = asRecord(raw)?.answers
    const values = Array.isArray(nested)
      ? nested
      : Array.isArray(raw) ? raw : [nested ?? raw]
    return [key, { answers: values.filter(item => item != null).map(String) }]
  }))
}

/**
 * App Server broadcasts root and sub-agent notifications over the same connection.
 * Only notifications correlated to the current root thread/turn may drive its UI or lifecycle.
 * Missing ids are accepted for backwards compatibility with older/global notifications.
 */
export function isCurrentCodexTurnNotification(
  params: Record<string, unknown>,
  currentThreadId?: string,
  currentTurnId?: string,
): boolean {
  const notificationThreadId = asString(params.threadId)
  if (currentThreadId && notificationThreadId && notificationThreadId !== currentThreadId) return false

  const notificationTurnId = asString(params.turnId) || asString(asRecord(params.turn)?.id)
  return !(currentTurnId && notificationTurnId && notificationTurnId !== currentTurnId)
}

export type CodexTerminalTurn = {
  id: string
  status: string
  errorMessage?: string
  failure?: TurnFailure
}

/** Match the exact native turn; another turn's terminal state cannot release this queue. */
export function findCodexTerminalTurn(result: JsonRpcResult, expectedTurnId: string): CodexTerminalTurn | undefined {
  const turn = asRecord((result.data ?? result.thread?.turns ?? []).find(candidate => asRecord(candidate)?.id === expectedTurnId))
  const status = asString(turn?.status).toLowerCase()
  if (!turn?.id || !TERMINAL_TURN_STATUSES.has(status)) return undefined
  const errorMessage = asString(asRecord(turn.error)?.message)
  const info = asRecord(turn.error)?.codexErrorInfo
  return { id: asString(turn.id), status, ...(errorMessage ? { errorMessage } : {}),
    ...(info ? { failure: classifyTurnFailure(info) } : {}) }
}

export function shouldReconcileCodexTurnAfterItem(
  phase: 'inProgress' | 'completed',
  item: Record<string, unknown> | undefined,
): boolean {
  return phase === 'completed'
    && asString(item?.type) === 'agentMessage'
    && !asString(item?.author).startsWith('/root/')
}

/** 结构化 willRetry=false 会立即终止；这里只为仍在重试和旧版最终重试提供防永久挂起兜底。 */
export function codexReconnectDeadlineMs(notice: CodexAppServerErrorNotice): number {
  return notice.retryExhausted ? LEGACY_FINAL_RECONNECT_GRACE_MS : RECONNECT_IDLE_TIMEOUT_MS
}

function parseMcpRuntimeStatuses(result: JsonRpcResult): McpRuntimeStatus[] {
  return parseMcpCapabilities(result).map(server => ({
    name: server.name,
    tools: new Set(server.tools.map(tool => tool.name)),
  }))
}

function validateRequiredMcpTools(statuses: McpRuntimeStatus[], required: RequiredMcpTool[]): void {
  const missing = required.filter(expected => {
    const server = statuses.find(status => status.name === expected.server)
    return !server?.tools.has(expected.tool)
  })
  if (missing.length === 0) return
  const names = missing.map(item => `${item.server}.${item.tool}`).join('、')
  throw new CodexAppServerTurnError(`当前会话所需工具未就绪：${names}`, false)
}

function normalizeCodexHome(value?: string): string | undefined {
  const raw = value?.trim()
  if (!raw) return undefined
  return resolve(raw
    .replace(/^~(?=[\\/]|$)/, homedir())
    .replace(/%([^%]+)%/g, (_, name: string) => process.env[name] ?? `%${name}%`)
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, name: string) => process.env[name] ?? `$env:${name}`))
}

function appServerEnv(codexHome?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // 业务会话必须使用它自己选择的授权目录，不能继承启动 kai-toolbox 的 Codex 会话身份。
  delete env.CODEX_THREAD_ID
  delete env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE
  const home = normalizeCodexHome(codexHome)
  if (home) env.CODEX_HOME = home
  return env
}

function codexCliEntrypoint(): string {
  const packageJson = require.resolve('@openai/codex/package.json')
  return join(dirname(packageJson), 'bin', 'codex.js')
}

/** Keep Windows Forge diagnostics separate from desktop Codex, with one directory per auth profile. */
export function codexAppServerLogArgs(codexHome?: string, platform = process.platform): string[] {
  if (platform !== 'win32') return []
  const home = normalizeCodexHome(codexHome) ?? join(homedir(), '.codex')
  const profile = createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 24)
  const logDirectory = join(homedir(), '.kai-toolbox', 'codex-app-server-logs', profile)
  return ['-c', `log_dir=${JSON.stringify(logDirectory)}`]
}

function closeInput(child: ChildProcessWithoutNullStreams): void {
  if (!child.stdin.destroyed) child.stdin.end()
}

function forceStop(child: ChildProcessWithoutNullStreams): void {
  closeInput(child)
  if (child.killed || child.exitCode != null) return
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.once('error', () => {
        if (!child.killed && child.exitCode == null) child.kill()
      })
      killer.unref()
      return
    } catch {
      // Fall through to Node's direct-child termination when taskkill cannot start.
    }
  }
  child.kill()
}

const appServerRuntime = {
  open: (codexHome?: string, args: string[] = []): ChildProcessWithoutNullStreams => {
    const env = appServerEnv(codexHome)
    return spawn(process.execPath, [codexCliEntrypoint(), ...codexAppServerLogArgs(env.CODEX_HOME), ...args, 'app-server', '--stdio'],
      { env, stdio: 'pipe', windowsHide: true })
  },
  stop: forceStop,
  closeTimeoutMs: PROCESS_CLOSE_TIMEOUT_MS,
}

function isReasoningEffort(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)
}

export function normalizeCodexModel(item: AppServerModel): CodexModelInfo | null {
  const value = item.model?.trim() || item.id?.trim()
  if (!value || item.hidden === true) return null
  const reasoningEfforts = (item.supportedReasoningEfforts ?? [])
    .map(option => option.reasoningEffort)
    .filter(isReasoningEffort)
  return {
    value,
    displayName: item.displayName?.trim() || value,
    description: item.description ?? '',
    reasoningEfforts,
    defaultReasoningEffort: isReasoningEffort(item.defaultReasoningEffort)
      ? item.defaultReasoningEffort
      : null,
    ...speedFields(codexSpeedTiers(item.serviceTiers, item.additionalSpeedTiers)),
    isDefault: item.isDefault === true,
  }
}

/** 只接受 App Server 显式标记的默认模型；目录顺序不具备默认语义。 */
export function findDefaultCodexModel(models: readonly CodexModelInfo[]): CodexModelInfo | undefined {
  return models.find(model => model.isDefault === true)
}

export type MetadataDiagnostics = { method: string; phase: string; elapsedMs: number; sessionId?: string }
type MetadataOptions = {
  signal?: AbortSignal
  sessionId?: string
  observe?: (event: MetadataDiagnostics) => void
  initializeTimeoutMs?: number
  requestTimeoutMs?: number
}

/** One handshake for a bounded batch. Request clocks start only after initialization. */
export function callAppServerBatch(requests: SkillMetadataRequest[], codexHome?: string,
  runtime = { ...appServerRuntime, closeTimeoutMs: 2_000 }, options: MetadataOptions = {}): Promise<JsonRpcResult[]> {
  if (!requests.length) return Promise.resolve([])
  options.signal?.throwIfAborted()
  return new Promise((resolvePromise, rejectPromise) => {
    const started = Date.now()
    const child = runtime.open(codexHome)
    const lifetime = observeCodexProcess(child)
    const lines = createInterface({ input: child.stdout })
    const pending = new Map<number, ReturnType<typeof setTimeout>>()
    const results: JsonRpcResult[] = []
    let stderr = '', settled = false, initialized = false
    const phase = (method: string, name: string) => {
      const event = { method, phase: name, elapsedMs: Date.now() - started,
        ...(options.sessionId ? { sessionId: options.sessionId } : {}) }
      options.observe?.(event)
      console.info(JSON.stringify({ event: 'codex_metadata_rpc', ...event }))
    }
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      clearTimeout(initializeTimer)
      for (const timer of pending.values()) clearTimeout(timer)
      pending.clear()
      options.signal?.removeEventListener('abort', onAbort)
      lifetime.drain(lines)
      void waitForManagedProcessRelease(() => closeInput(child),
        () => lifetime.wait(runtime.closeTimeoutMs), () => runtime.stop(child)).then(() => {
        phase('metadata', 'process_released')
        if (error) rejectPromise(error)
        else resolvePromise(results)
      }, cleanupError => rejectPromise(new Error('Codex metadata 进程清理失败', {
        cause: new AggregateError([...(error ? [error] : []), cleanupError]),
      })))
    }
    const onAbort = () => finish(options.signal?.reason instanceof Error ? options.signal.reason : new Error('Codex 前置检查已取消'))
    const initializeMs = options.initializeTimeoutMs ?? codexRpcTimeoutMs('initialize')
    const initializeTimer = setTimeout(() => {
      phase('initialize', 'timeout')
      finish(new CodexRpcTimeoutError(requests.map(request => request.method).join(', '), initializeMs, 'initialize'))
    }, initializeMs)
    const send = jsonLineWriter(child.stdin, error => finish(error), () => settled)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000) })
    child.on('error', error => finish(error))
    lines.on('error', error => finish(error))
    child.stderr.on('error', error => finish(error))
    child.once('exit', code => {
      void lifetime.wait(runtime.closeTimeoutMs).then(() => {
        if (!settled) finish(new Error(`Codex App Server 异常退出（${code ?? 'unknown'}）${stderr.trim() ? `：${stderr.trim()}` : ''}`))
      })
    })
    options.signal?.addEventListener('abort', onAbort, { once: true })
    lines.on('line', line => {
      let message: JsonRpcResponse
      try { message = JSON.parse(line) as JsonRpcResponse } catch { return }
      if (!message || typeof message !== 'object' || Array.isArray(message) || settled) return
      // Reverse requests use their own id namespace; they are not responses to our metadata calls.
      if (message.method) {
        if (message.id != null) send({ id: message.id, error: { code: -32_601, message: 'Metadata client does not execute server requests' } })
        return
      }
      if (!Object.hasOwn(message, 'result') && !message.error) return
      if (message.id === 0 && !initialized) {
        if (message.error) { finish(new Error(message.error.message ?? 'Codex App Server 初始化失败')); return }
        initialized = true
        clearTimeout(initializeTimer)
        phase('initialize', 'completed')
        send({ method: 'initialized', params: {} })
        requests.forEach(({ method, params }, index) => {
          if (settled) return
          const id = index + 1
          const timeoutMs = options.requestTimeoutMs ?? codexRpcTimeoutMs(method)
          pending.set(id, setTimeout(() => {
            phase(method, 'timeout')
            finish(new CodexRpcTimeoutError(method, timeoutMs))
          }, timeoutMs))
          phase(method, 'request_sent')
          send({ method, params, id })
        })
        return
      }
      if (typeof message.id !== 'number' || !pending.has(message.id)) return
      clearTimeout(pending.get(message.id))
      pending.delete(message.id)
      const method = requests[message.id - 1]!.method
      if (message.error) { phase(method, 'rpc_error'); finish(new Error(message.error.message ?? `Codex ${method} 失败`)); return }
      phase(method, 'completed')
      results[message.id - 1] = message.result ?? {}
      if (!pending.size) finish()
    })
    phase('initialize', 'request_sent')
    send({ method: 'initialize', id: 0, params: {
      clientInfo: { name: 'kai_toolbox', title: 'Kai Toolbox', version: '0.1.0' }, capabilities: { experimentalApi: true },
    } })
    if (options.signal?.aborted) onAbort()
  })
}

export async function callAppServer(method: string, params: Record<string, unknown>, codexHome?: string,
  runtime = { ...appServerRuntime, closeTimeoutMs: 2_000 }, observe?: (phase: string, elapsedMs: number) => void): Promise<JsonRpcResult> {
  const results = await callAppServerBatch([{ method, params }], codexHome, runtime,
    { observe: event => observe?.(event.phase, event.elapsedMs) })
  return results[0]!
}

/** Retry read-only preflight once, only after the previous child has been released. */
export async function prepareCodexProjectSkills(options: Pick<AppServerTurnOptions, 'cwd' | 'codexHome' | 'signal' | 'sessionId' | 'emit'>,
  onInstruction: (instruction: string, effectiveInstructions: string) => void, runtime = appServerRuntime,
  diagnostics: MetadataOptions = {}): Promise<string[]> {
  if (!hasProjectTaskSkill(options.cwd)) return []
  for (let attempt = 0; ; attempt++) {
    options.signal.throwIfAborted()
    try {
      return await codexProjectSkillArgs(options.cwd, { batch: requests => callAppServerBatch(requests, options.codexHome, runtime,
        { ...diagnostics, signal: options.signal, sessionId: options.sessionId }) }, onInstruction)
    } catch (error) {
      if (attempt > 0 || !(error instanceof CodexRpcTimeoutError) || options.signal.aborted) throw error
      options.emit({ type: 'warning', code: 'CODEX_SKILL_PREFLIGHT_RETRY',
        message: `项目 Skill 前置检查${error.phase === 'initialize' ? '初始化' : '读取'}超时，已确认进程退出，正在重试（1/1）；尚未发送开发任务。` })
    }
  }
}

/** Returns the picker-visible model catalog for the selected Codex authorization directory. */
export async function listCodexModels(codexHome?: string): Promise<CodexModelInfo[]> {
  const models: CodexModelInfo[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined

  for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
    const result = await callAppServer('model/list', {
      limit: MODEL_PAGE_SIZE,
      includeHidden: false,
      ...(cursor ? { cursor } : {}),
    }, codexHome)

    for (const item of result.data ?? []) {
      const model = normalizeCodexModel(item as AppServerModel)
      if (model) models.push(model)
    }

    const nextCursor = result.nextCursor?.trim()
    if (!nextCursor || seenCursors.has(nextCursor)) break
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }

  return models
}

/** 通过 Codex App Server 的稳定 thread/fork API 复制到指定 turn（含）为止。 */
export async function forkCodexThread(
  threadId: string,
  options: { lastTurnId?: string; codexHome?: string } = {},
): Promise<string> {
  const result = await callAppServer('thread/fork', {
    threadId,
    excludeTurns: true,
    ...(options.lastTurnId ? { lastTurnId: options.lastTurnId } : {}),
  }, options.codexHome)
  const forkedId = result.thread?.id
  if (!forkedId) throw new Error('Codex thread/fork 未返回新 thread id')
  return forkedId
}

/** 读取当前 thread 最新一轮的 turn id，作为消息底部“从这里分叉”的锚点。 */
export async function latestCodexTurnId(threadId: string, codexHome?: string): Promise<string | undefined> {
  const result = await callAppServer('thread/turns/list', {
    threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded',
  }, codexHome)
  return asString(asRecord(result.data?.[0])?.id) || undefined
}

type CodexCapabilityInspectionOptions = {
  threadId?: string
  cwd: string
  codexHome?: string
  configuredMcpServers?: Array<{ name: string; status: string }>
  forceReload?: boolean
}

/** MCP 目录参与权限校验；分页未读全时必须失败，不能把缺失的工具当成不存在。 */
export async function listCodexMcpStatuses(
  threadId: string,
  request: typeof callAppServer = callAppServer,
  codexHome?: string,
): Promise<JsonRpcResult> {
  const data: unknown[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_MCP_STATUS_PAGES; page += 1) {
    const result = await request('mcpServerStatus/list', {
      threadId,
      detail: 'toolsAndAuthOnly',
      limit: MCP_STATUS_PAGE_SIZE,
      ...(cursor ? { cursor } : {}),
    }, codexHome)
    data.push(...(result.data ?? []))
    const nextCursor = result.nextCursor?.trim()
    if (!nextCursor) return { data }
    if (seenCursors.has(nextCursor)) throw new Error('MCP 运行时目录返回重复分页游标')
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
  throw new Error(`MCP 运行时目录超过 ${MAX_MCP_STATUS_PAGES} 页，无法完成能力校验`)
}

/** 只有受管进程真正退出后，原生 thread writer 才可视为已释放。 */
export async function waitForManagedProcessRelease(
  closeGracefully: () => void,
  waitForClose: () => Promise<boolean>,
  forceClose: () => void,
): Promise<'natural' | 'forced'> {
  closeGracefully()
  if (await waitForClose()) return 'natural'
  forceClose()
  if (await waitForClose()) return 'forced'
  throw new Error('Codex App Server 进程树强制清理后仍未退出')
}

/** A bounded auxiliary process; close resolves only after its native writer is released. */
export function createCodexPredictionProcess(codexHome?: string, runtime = { ...appServerRuntime, closeTimeoutMs: 2_000 }) {
  const child = runtime.open(codexHome)
  const lifetime = observeCodexProcess(child)
  let closed = false
  child.once('close', () => { closed = true })
  const waitForPredictionClose = () => lifetime.wait(runtime.closeTimeoutMs)
  const close = createPredictionClose(
    () => waitForManagedProcessRelease(
      () => closeInput(child), waitForPredictionClose, () => runtime.stop(child),
    ),
    waitForPredictionClose,
    () => ({ pid: child.pid, closed, exitCode: child.exitCode, signalCode: child.signalCode }),
  )
  return {
    child,
    close,
  }
}

/**
 * 使用当前 Auth 目录的 App Server 读取会话能力目录。三个目录相互隔离：某一项失败时仍返回
 * 其余成功结果，避免插件远端目录异常把已经验证的 MCP Tool 一并抹掉。
 */
export async function inspectCodexSessionCapabilities(
  options: CodexCapabilityInspectionOptions,
  request: typeof callAppServer = callAppServer,
): Promise<CapabilitySnapshot> {
  const authGlobalMcpServerNames = configuredMcpServerNames(options.codexHome)
  const tasks = [
    options.threadId
      ? listCodexMcpStatuses(options.threadId, request, options.codexHome)
      : Promise.resolve(undefined),
    request('skills/list', {
      cwds: [options.cwd],
      forceReload: options.forceReload === true,
    }, options.codexHome),
    request('plugin/list', {
      cwds: [options.cwd],
      forceRefetch: options.forceReload === true,
    }, options.codexHome),
  ] as const
  const [mcp, skills, plugins] = await Promise.allSettled(tasks)
  const errors: string[] = []
  const resultOf = (label: string, result: PromiseSettledResult<JsonRpcResult | undefined>): unknown => {
    if (result.status === 'fulfilled') return result.value
    errors.push(`${label}：${result.reason instanceof Error ? result.reason.message : String(result.reason)}`)
    return undefined
  }
  // 独立探测进程未加载线程不代表持久化历史不存在；诊断不得修改会话关联。
  const mcpResult = resultOf('MCP 运行时目录', mcp)
  const skillsResult = resultOf('Skills 目录', skills)
  const pluginsResult = resultOf('Plugin 目录', plugins)
  return buildCodexCapabilitySnapshot({
    ...(mcpResult !== undefined ? { mcpResult } : {}),
    ...(skillsResult !== undefined ? { skillsResult } : {}),
    ...(pluginsResult !== undefined ? { pluginsResult } : {}),
    configuredMcpServers: options.configuredMcpServers,
    authGlobalMcpServerNames,
    errors,
  })
}

/** Permanently removes an ephemeral Codex thread from the selected authorization directory. */
export async function deleteCodexThread(threadId: string, codexHome?: string): Promise<void> {
  await codexResidentAppServers.withIsolatedThread({ threadId, codexHome, sessionId: 'delete' },
    () => callAppServer('thread/delete', { threadId }, codexHome))
}

/** 执行一轮并转换客户端事件。普通开发轮次可复用其授权环境的原生进程。 */
export async function runCodexAppServerTurn(options: AppServerTurnOptions, runtime = appServerRuntime): Promise<void> {
  if (options.resident) {
    for (let attempt = 0; ; attempt++) {
      try { return await executeCodexAppServerTurn(options, runtime) }
      catch (error) {
        if (!(error instanceof CodexResidentConfigChanged) || attempt > 0) throw error
      }
    }
  }
  return codexResidentAppServers.withIsolatedThread(options, () => executeCodexAppServerTurn(options, runtime))
}

class CodexResidentConfigChanged extends Error {}

async function executeCodexAppServerTurn(options: AppServerTurnOptions, runtime: typeof appServerRuntime): Promise<void> {
  options.signal.throwIfAborted()
  await codexCleanupBarriers.verify(options.sessionId, options.threadId, options.codexHome, runtime.closeTimeoutMs)
  options.signal.throwIfAborted()
  let waitingForWorker = false
  const worker = options.resident ? await codexResidentAppServers.acquire(options, runtime, options.signal, () => {
    if (waitingForWorker) return
    waitingForWorker = true
    options.emit({ type: 'codexWorkerWait', waiting: true })
  }) : undefined
  if (waitingForWorker) options.emit({ type: 'codexWorkerWait', waiting: false })
  const child = worker?.child ?? runtime.open(options.codexHome)
  const connection = worker?.connection ?? createCodexAppServerConnection(child, runtime.closeTimeoutMs, 'exclusive')
  const { lifetime } = connection
  let initialized = false
  let emittedActivity = false
  let threadId = options.threadId
  let turnId: string | undefined
  let transportSelection: CodexTransportSelection | undefined
  const completedVoiceTurns = new Set<string>()
  let turnAccepted = false
  let finished = false
  let lastUsage: Record<string, unknown> = {}
  let abortFallback: NodeJS.Timeout | undefined
  let reconnectDeadline: NodeJS.Timeout | undefined
  let finalizingRecheck: NodeJS.Timeout | undefined
  let completionReconcile: NodeJS.Timeout | undefined
  let completionReconcileInFlight = false
  let completionReconcileWarningEmitted = false
  let abortCompletion: ((error: Error) => void) | undefined
  let handleMessage: ((message: Record<string, unknown>, kind: 'serverRequest' | 'notification') => void) | undefined
  const openingMessages: Array<{ message: Record<string, unknown>; kind: 'serverRequest' | 'notification' }> = []
  let channel: ReturnType<typeof connection.attach>
  try {
    channel = connection.attach({
      threadId: () => threadId,
      turnId: () => turnId,
      onFailure: error => abortCompletion?.(error),
      onMessage: (message, kind) => {
        if (worker && !turnId) {
          if (turnAccepted && openingMessages.length < 128) openingMessages.push({ message, kind })
          else if (kind === 'serverRequest') channel.send({ id: message.id,
            error: { code: -32_601, message: 'Codex turn has no confirmed owner yet' } })
          return
        }
        handleMessage?.(message, kind)
      },
    })
  } catch (error) {
    worker?.end(options.sessionId, true)
    throw error
  }
  let reconnectActivityId: string | undefined
  let terminalEvent: Record<string, unknown> | undefined
  const commandActivities = new Map<string, CommandActivityState>()
  const commandActivityEmittedAt = new Map<string, number>()
  const mcpActivities = new Map<string, McpActivityState>()
  const mcpStartupWarnings = new CodexMcpStartupWarnings()
  const appServerWarnings = new CodexAppServerWarnings()
  let completionGate = new CodexTurnCompletionGate()
  let finishVoiceIdle: (() => void) | undefined

  const cleanup = (force = false) => {
    if (finished) return
    finished = true
    options.voice?.dispose()
    activeCodexTurns.delete(options.sessionId)
    options.signal.removeEventListener('abort', onAbort)
    if (abortFallback) clearTimeout(abortFallback)
    if (reconnectDeadline) clearTimeout(reconnectDeadline)
    if (finalizingRecheck) clearTimeout(finalizingRecheck)
    if (completionReconcile) clearTimeout(completionReconcile)
    channel.detach()
    if (worker) return
    connection.dispose()
    if (force) runtime.stop(child)
    else closeInput(child)
  }
  const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
    observeCodexRpc(method, () => channel.request(method, params, codexRpcTimeoutMs(method)),
      { sessionId: options.sessionId, threadId })
  let effectiveConfigRead: Promise<Record<string, unknown>> | undefined
  const request: AppServerRequest = (method, params) => {
    if (!worker) return rpc(method, params)
    if (method === 'config/batchWrite') effectiveConfigRead = undefined
    if (method === 'config/read' && params.cwd === options.cwd && params.includeLayers === false) {
      return effectiveConfigRead ??= rpc(method, params)
    }
    return rpc(method, params)
  }
  const emitActivity = (event: Record<string, unknown>) => {
    emittedActivity = true
    options.emit(event)
  }
  const clearReconnectDeadline = () => {
    if (!reconnectDeadline) return
    clearTimeout(reconnectDeadline)
    reconnectDeadline = undefined
  }
  const finishReconnectActivity = (status: 'completed' | 'failed', detail?: string) => {
    clearReconnectDeadline()
    if (!reconnectActivityId) return
    if (status === 'completed') options.emit({ type: 'nativeStatus', status: { source: 'codex', state: 'running' } })
    emitActivity({
      type: 'codexActivity', activityType: 'connection', itemId: reconnectActivityId, status,
      title: status === 'completed' ? 'Codex 本轮上游连接已恢复' : 'Codex 本轮上游重连失败', detail,
    })
    reconnectActivityId = undefined
  }
  const armReconnectDeadline = (timeoutMs: number, detail: string) => {
    clearReconnectDeadline()
    reconnectDeadline = setTimeout(() => {
      finishReconnectActivity('failed', detail)
      abortCompletion?.(new Error(detail))
    }, timeoutMs)
    reconnectDeadline.unref?.()
  }
  const onAbort = () => {
    if (threadId && turnId && initialized) {
      void request('turn/interrupt', { threadId, turnId }).catch(() => undefined)
      abortFallback = setTimeout(() => {
        abortCompletion?.(new Error('Codex App Server 中断后未返回终态，已强制清理'))
      }, 2_500)
      abortFallback.unref?.()
      return
    }
    abortCompletion?.(new Error('Codex App Server 执行已中断'))
  }
  options.signal.addEventListener('abort', onAbort, { once: true })

  let nativeFailure: TurnFailure | undefined
  let finalAnswer: string | undefined
  let unphasedAnswer = ''
  const completion = new Promise<void>((resolveCompletion, rejectCompletion) => {
    finishVoiceIdle = () => {
      terminalEvent ??= { type: 'result', usage: normalizeUsage(lastUsage),
        stopReason: options.voice?.failure ? 'error' : 'end_turn', queueReleaseSafe: !options.voice?.failure }
      cleanup()
      resolveCompletion()
    }
    const finishError = (error: Error) => {
      if (finished) return
      options.voice?.reportFailure(error.message)
      closeOpenCodexAppServerActivities(
        emitActivity,
        commandActivities,
        mcpActivities,
        error.message,
      )
      commandActivityEmittedAt.clear()
      channel.detach(error)
      cleanup(true)
      rejectCompletion(new CodexAppServerTurnError(error.message, !turnAccepted && !emittedActivity, nativeFailure,
        Boolean(worker && turnAccepted)))
    }
    abortCompletion = finishError

    let pendingRootCompletion: { status: string; turnId?: string; activityId: string } | undefined
    const finishRootTurn = (
      status: string,
      completedTurnId?: string,
      finalizingRecheckComplete = false,
      turnErrorMessage?: string,
    ) => {
      if (finished) return
      const completionAssessment = completionGate.assess(status, finalizingRecheckComplete)
      if (status === 'failed') {
        if (options.voice) void options.voice.stop()
        options.emit({
          type: 'error',
          code: 'CODEX_APP_SERVER_TURN_FAILED',
          message: turnErrorMessage || 'Codex App Server 轮次执行失败',
        })
      } else if (!completionAssessment.queueReleaseSafe) {
        options.emit({
          type: 'warning',
          code: 'CODEX_TURN_INCOMPLETE',
          message: codexIncompleteTurnMessage(completionAssessment),
        })
      }
      const stopReason = status !== 'completed'
        ? status
        : completionAssessment.queueReleaseSafe ? 'end_turn' : 'incomplete'
      if (options.finalAnswerOnly && stopReason === 'end_turn') {
        options.emit({ type: 'assistantSnapshot', text: finalAnswer ?? unphasedAnswer })
      }
      if (completedTurnId) options.emit({ type: 'forkAnchor', anchor: completedTurnId })
      options.emit({
        type: 'turnInfo', requestedModel: options.model ?? null, responseModel: options.model ?? null,
        viaGateway: false, baseUrl: null, transport: 'appServer',
      })
      closeOpenCodexAppServerActivities(
        emitActivity,
        commandActivities,
        mcpActivities,
        status === 'completed'
          ? 'Codex 回合已结束，但工具没有返回独立终态'
          : `Codex 回合以 ${status} 状态结束`,
      )
      commandActivityEmittedAt.clear()
      terminalEvent = {
        type: 'result',
        usage: normalizeUsage(lastUsage),
        stopReason,
        queueReleaseSafe: completionAssessment.queueReleaseSafe,
        ...(status === 'failed' ? { failure: nativeFailure ?? classifyTurnFailure(undefined) }
          : stopReason === 'incomplete' ? { failure: classifyTurnFailure('incomplete') } : {}),
      }
      if (options.voice?.completeNativeTurn()) {
        if (completedTurnId) completedVoiceTurns.add(completedTurnId)
        turnId = undefined
        return
      }
      cleanup()
      resolveCompletion()
    }

    const scheduleTurnCompletionReconcile = (delayMs: number) => {
      if (finished || completionReconcile) return
      completionReconcile = setTimeout(() => {
        completionReconcile = undefined
        if (finished || completionReconcileInFlight || !threadId || !turnId) return
        completionReconcileInFlight = true
        void request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' })
          .then(result => {
            if (finished || !turnId) return
            const terminalTurn = findCodexTerminalTurn(result, turnId)
            if (terminalTurn) {
              nativeFailure = terminalTurn.failure ?? nativeFailure
              acceptRootTerminalTurn(terminalTurn.status, terminalTurn.id, terminalTurn.errorMessage)
              return
            }
            scheduleTurnCompletionReconcile(TURN_COMPLETION_RECONCILE_INTERVAL_MS)
          })
          .catch(error => {
            if (finished) return
            if (!completionReconcileWarningEmitted) {
              completionReconcileWarningEmitted = true
              options.emit({
                type: 'warning',
                code: 'CODEX_TURN_RECONCILE_FAILED',
                message: `Codex 最终回复后的原生终态复核失败，将继续自动复核：${error instanceof Error ? error.message : String(error)}`,
              })
            }
            scheduleTurnCompletionReconcile(TURN_COMPLETION_RECONCILE_INTERVAL_MS)
          })
          .finally(() => { completionReconcileInFlight = false })
      }, delayMs)
      completionReconcile.unref?.()
    }

    const completeFinalizingRecheck = () => {
      const pendingCompletion = pendingRootCompletion
      if (!pendingCompletion || finished) return
      pendingRootCompletion = undefined
      if (finalizingRecheck) clearTimeout(finalizingRecheck)
      finalizingRecheck = undefined
      const latestAssessment = completionGate.assess(pendingCompletion.status)
      emitActivity({
        type: 'codexActivity',
        activityType: 'agent',
        itemId: pendingCompletion.activityId,
        status: 'completed',
        title: latestAssessment.queueReleaseSafe ? 'Codex 多 Agent 状态已收口' : 'Codex 主轮完成状态已复核',
        detail: latestAssessment.queueReleaseSafe
          ? '最新 agentsStates 已确认子 Agent 收口。'
          : '根线程已有最终回复并已完成，本轮按根线程权威终态收口。',
      })
      finishRootTurn(pendingCompletion.status, pendingCompletion.turnId, true)
    }

    const acceptRootTerminalTurn = (status: string, completedTurnId?: string, turnErrorMessage?: string) => {
      if (pendingRootCompletion || finished) return
      finishReconnectActivity('completed')
      const completionAssessment = completionGate.assess(status)
      if (completionAssessment.finalizingRequired) {
        const activityId = `${completedTurnId || 'current'}-sub-agent-finalizing`
        pendingRootCompletion = { status, turnId: completedTurnId, activityId }
        emitActivity({
          type: 'codexActivity',
          activityType: 'agent',
          itemId: activityId,
          status: 'inProgress',
          title: 'Codex 正在收口多 Agent 状态',
          detail: codexFinalizingTurnMessage(completionAssessment),
        })
        finalizingRecheck = setTimeout(completeFinalizingRecheck, SUB_AGENT_FINALIZING_RECHECK_MS)
        return
      }
      finishRootTurn(status, completedTurnId, false, turnErrorMessage)
    }

    handleMessage = (message, messageKind) => {
      if (messageKind === 'serverRequest') {
        const requestId = message.id as number | string
        const requestMethod = asString(message.method)
        const requestParams = asRecord(message.params) ?? {}
        if (worker && !isCurrentCodexTurnNotification(requestParams, threadId, turnId)) {
          channel.send({ id: requestId, error: { code: -32_601, message: 'Codex approval belongs to a different turn' } })
          return
        }
        void resolveCodexAppServerRequest(requestMethod, requestParams, options.canUseTool, options.signal)
          .then(resolution => channel.send({ id: requestId, ...resolution }))
          .catch(error => abortCompletion?.(
            new Error(`Codex App Server 反向请求回包失败：${error instanceof Error ? error.message : String(error)}`),
          ))
        return
      }
      if (messageKind !== 'notification') return
      const method = asString(message.method)
      const params = asRecord(message.params) ?? {}
      if (!method) return
      const incomingTurnId = asString(params.turnId) || asString(asRecord(params.turn)?.id)
      if (worker && method === 'turn/completed' && incomingTurnId !== turnId) return
      if (options.voice && incomingTurnId && completedVoiceTurns.has(incomingTurnId)) return
      if (options.voice?.observe(method, params)) return
      if (options.voice && method === 'turn/started' && params.threadId === threadId && incomingTurnId !== turnId) {
        turnId = asString(asRecord(params.turn)?.id)
        completionGate = new CodexTurnCompletionGate()
        terminalEvent = undefined
        pendingRootCompletion = undefined
        if (completionReconcile) clearTimeout(completionReconcile)
        completionReconcile = undefined
      }
      // 同一 App Server 会广播子 Agent 自己的 delta/item/error/turn completion。
      // 它们不能冒充根线程输出，更不能触发根线程 cleanup；仅无关联 id 的全局通知兼容放行。
      if (!isCurrentCodexTurnNotification(params, threadId, turnId)) return
      // App Server 没有独立的“reconnected”成功通知。任意本轮进展事件都说明
      // 上游流已经重新活动，包括当前 UI 尚未渲染的 reasoning delta。
      if (reconnectActivityId && isCodexAppServerRecoverySignal(method)) {
        finishReconnectActivity('completed')
      }
      switch (method) {
        case 'thread/status/changed': {
          if (!threadId || params.threadId !== threadId) break
          const status = codexSessionStatus(params.status)
          if (status && (status.state !== 'idle' || turnAccepted)) options.emit({ type: 'nativeStatus', status })
          break
        }
        case 'mcpServer/startupStatus/updated': {
          const warning = mcpStartupWarnings.accept(params)
          if (warning) {
            console.error(JSON.stringify({ event: 'codex_mcp_startup_failed', sessionId: options.sessionId,
              threadId, server: warning.server, reason: warning.reason }))
            options.emit({
              type: 'warning',
              code: 'CODEX_MCP_STARTUP_FAILED',
              message: warning.message,
            })
          }
          break
        }
        case 'item/agentMessage/delta': {
          finishReconnectActivity('completed')
          const text = asString(params.delta)
          if (text && !options.finalAnswerOnly) emitActivity({ type: 'assistantDelta', text })
          break
        }
        case 'item/started':
        case 'item/completed': {
          finishReconnectActivity('completed')
          const item = asRecord(params.item)
          const phase = method === 'item/completed' ? 'completed' : 'inProgress'
          if (phase === 'completed' && item) {
            if (options.finalAnswerOnly && shouldReconcileCodexTurnAfterItem(phase, item)) {
              if (item.phase === 'final_answer') finalAnswer = asString(item.text)
              else if (item.phase == null) unphasedAnswer = asString(item.text)
            }
            const diagnostic = browserToolDiagnostic(item)
            if (diagnostic) console.info(JSON.stringify({ event: options.consultReadonly ? 'codex_consult_browser_call' : 'codex_computer_use_call',
              sessionId: options.sessionId, threadId, turnId: asString(params.turnId) || turnId,
              itemId: asString(item.id), ...diagnostic }))
          }
          completionGate.observeItem(phase, item)
          if (shouldReconcileCodexTurnAfterItem(phase, item)) {
            scheduleTurnCompletionReconcile(TURN_COMPLETION_RECONCILE_INITIAL_MS)
          } else if (asString(item?.type) !== 'agentMessage' && completionReconcile) {
            clearTimeout(completionReconcile)
            completionReconcile = undefined
          }
          handleAppServerItem(
            phase,
            item,
            emitActivity,
            commandActivities,
            mcpActivities,
          )
          const commandItemId = asString(item?.id)
          if (asString(item?.type) === 'commandExecution' && commandItemId) {
            if (method === 'item/completed') commandActivityEmittedAt.delete(commandItemId)
            else commandActivityEmittedAt.set(commandItemId, Date.now())
          }
          if (pendingRootCompletion && completionGate.assess(pendingRootCompletion.status).queueReleaseSafe) {
            completeFinalizingRecheck()
          }
          break
        }
        case 'item/mcpToolCall/progress': {
          const itemId = asString(params.itemId)
          if (!itemId) break
          const activity = mcpActivities.get(itemId)
          emitToolActivity(emitActivity, {
            toolCallId: itemId,
            toolName: activity?.toolName ?? 'MCP',
            status: 'inProgress',
            title: 'MCP 工具执行中',
            detail: asString(params.message) || '工具正在处理请求',
            elapsedMs: elapsedSince(activity?.startedAt),
            outcome: 'working',
            severity: 'info',
          })
          break
        }
        case 'item/commandExecution/outputDelta': {
          const itemId = asString(params.itemId)
          const delta = asString(params.delta)
          if (!itemId || !delta) break
          const state = commandActivities.get(itemId) ?? { command: '', cwd: '', output: '', startedAt: Date.now() }
          state.output = tail(state.output + delta, MAX_COMMAND_OUTPUT_CHARS)
          commandActivities.set(itemId, state)
          const now = Date.now()
          if (now - (commandActivityEmittedAt.get(itemId) ?? 0) >= COMMAND_OUTPUT_EMIT_INTERVAL_MS) {
            commandActivityEmittedAt.set(itemId, now)
            emitCommandActivity(emitActivity, itemId, 'inProgress', state)
          }
          break
        }
        case 'turn/plan/updated':
          finishReconnectActivity('completed')
          emitActivity({
            type: 'codexActivity', activityType: 'plan', itemId: asString(params.turnId),
            status: 'inProgress', title: asString(params.explanation) || '执行计划', data: params.plan ?? [],
          })
          break
        case 'turn/diff/updated':
          finishReconnectActivity('completed')
          emitActivity({
            type: 'codexActivity', activityType: 'diff', itemId: asString(params.turnId),
            status: 'inProgress', title: '本轮文件变更', detail: asString(params.diff),
          })
          break
        case 'thread/tokenUsage/updated': {
          const usage = asRecord(params.tokenUsage)
          lastUsage = asRecord(usage?.last) ?? lastUsage
          const outputTokens = asNumber(lastUsage.outputTokens) + asNumber(lastUsage.reasoningOutputTokens)
          options.emit({ type: 'turnProgress', outputTokens })
          break
        }
        case 'model/rerouted':
          finishReconnectActivity('completed')
          emitActivity({
            type: 'codexActivity', activityType: 'model', itemId: asString(params.turnId),
            status: 'completed', title: '模型已自动路由',
            detail: `${asString(params.fromModel)} → ${asString(params.toModel)}${asString(params.reason) ? `：${asString(params.reason)}` : ''}`,
          })
          break
        case 'warning':
        case 'configWarning': {
          const warningMessage = codexWarningMessage(params)
          if (method === 'warning' && isCodexTransportFallbackWarning(warningMessage)) {
            reconnectActivityId ??= `${asString(params.turnId) || turnId || threadId || 'current'}-reconnect`
            emitActivity({
              type: 'codexActivity', activityType: 'connection', itemId: reconnectActivityId,
              status: 'inProgress', title: 'Codex 已切换 HTTPS，当前轮次继续执行', detail: warningMessage,
            })
            armReconnectDeadline(
              RECONNECT_IDLE_TIMEOUT_MS,
              `Codex 切换 HTTPS 后 ${RECONNECT_IDLE_TIMEOUT_MS / 1_000} 秒仍无任何活动`,
            )
            break
          }
          const uniqueMessage = appServerWarnings.accept(params)
          if (uniqueMessage) options.emit({ type: 'warning', ...codexAppServerWarning(uniqueMessage) })
          break
        }
        case 'error': {
          const notice = classifyCodexAppServerError(params)
          logCodexTransportError({ sessionId: options.sessionId, threadId, execution: 'appServer', selection: transportSelection }, notice.message)
          if (notice.willRetry || notice.retryExhausted) {
            options.emit({ type: 'nativeStatus', status: { source: 'codex', state: 'retrying',
              ...retryCounts(notice.attempt, notice.maxAttempts) } })
            reconnectActivityId ??= `${asString(params.turnId) || turnId || threadId || 'current'}-reconnect`
            const progress = notice.attempt && notice.maxAttempts ? `${notice.attempt}/${notice.maxAttempts}` : '重试中'
            const finalAttempt = notice.retryExhausted
            emitActivity({
              type: 'codexActivity', activityType: 'connection', itemId: reconnectActivityId,
              status: 'inProgress', title: finalAttempt
                ? `Codex 本轮上游最后一次重连 · ${progress}`
                : `Codex 正在恢复本轮上游连接 · ${progress}`,
              detail: notice.message,
            })
            const deadlineMs = codexReconnectDeadlineMs(notice)
            armReconnectDeadline(
              deadlineMs,
              finalAttempt
                ? `Codex 本轮上游连接在最后一次重连后 ${deadlineMs / 1_000} 秒仍无活动`
                : `Codex 本轮上游连接连续 ${deadlineMs / 1_000} 秒无任何活动`,
            )
            break
          }
          finishReconnectActivity('failed', notice.message)
          nativeFailure = classifyTurnFailure(asRecord(params.error)?.codexErrorInfo)
          finishError(new Error(notice.message))
          break
        }
        case 'turn/completed': {
          const turn = asRecord(params.turn)
          if (turn?.status === 'failed') nativeFailure = classifyTurnFailure(asRecord(turn.error)?.codexErrorInfo)
          const status = asString(turn?.status) || 'completed'
          const completedTurnId = asString(turn?.id) || turnId
          acceptRootTerminalTurn(status, completedTurnId, asString(asRecord(turn?.error)?.message))
          break
        }
      }
    }
  })
  // 初始化请求可能先于 completion 的 await 失败；提前挂拒绝处理，避免进程级 unhandledRejection。
  void completion.catch(() => undefined)

  const cleanupRequest = {
    released: () => worker ? Promise.resolve(finished) : lifetime.wait(0),
    stop: () => {
      const error = new Error('用户重试终止，正在清理本会话 Codex 进程')
      if (!finished) abortCompletion?.(error)
      else if (!worker) {
        channel.detach(error)
        runtime.stop(child)
      }
    },
  }
  codexCleanupRequests.set(options.sessionId, cleanupRequest)

  try {
    if (worker) await worker.initialize(request, channel.send)
    else {
      await request('initialize', {
        clientInfo: { name: 'kai_toolbox', title: 'Kai Toolbox', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      })
      channel.send({ method: 'initialized', params: {} })
    }
    initialized = true
    const transport = await prepareCodexTransport(options, request)
    transportSelection = transport
    options.onTransportSelected?.(transport)
    options.signal.throwIfAborted()
    let threadConfig = withRealtimeConversationConfig(transport.config)
    // 在当前已初始化进程读取项目优先策略，避免前置探测重复启动整个原生宿主。
    // 配置仍在 thread/start 或 resume 前生效；SDK/Exec 路径继续使用 CLI 参数适配。
    let skillInstruction = '', effectiveInstructions = ''
    await codexProjectSkillArgs(options.cwd, request, (instruction, effective) => {
      skillInstruction = instruction; effectiveInstructions = effective
    }, config => { threadConfig['skills.config'] = config })
    options.signal.throwIfAborted()
    if (options.consultReadonly) {
      // Read the merged account/project policy, not just CODEX_HOME/config.toml.
      // If discovery fails, do not open plugins with an incomplete deny list.
      const result = await request('config/read', { cwd: options.cwd, includeLayers: false })
      const effective = asRecord(result.config)
      if (!effective) throw new CodexAppServerTurnError('无法核对咨询插件配置，已停止启动以保留工具权限边界', false)
      threadConfig = withConsultComputerUse(threadConfig, effective)
    }
    if (skillInstruction) threadConfig.developer_instructions = [
      threadConfig.developer_instructions ?? effectiveInstructions, skillInstruction,
    ].filter(Boolean).join('\n\n')
    const providerOverride = transport.modelProvider ? { modelProvider: transport.modelProvider } : {}
    // Resume must use this turn's platform policy as its explicit instruction override.
    const consultInstructions = (options.consultReadonly || options.threadTitle) && typeof threadConfig.developer_instructions === 'string'
      ? { developerInstructions: threadConfig.developer_instructions } : {}
    const effective = worker ? await request('config/read', { cwd: options.cwd, includeLayers: false }) : undefined
    if (worker && !asRecord(effective?.config)) {
      throw new CodexAppServerTurnError('无法确认常驻 Codex 线程的有效配置，本轮开发任务尚未发送', false)
    }
    const configKey = worker && codexThreadConfigKey([options.cwd, options.sandbox, options.approvalPolicy, options.model, options.reasoningEffort,
      transport.modelProvider, threadConfig, effective?.config])
    const loadedConfig = threadId && worker?.threads.get(threadId)?.configKey
    if (loadedConfig && loadedConfig !== configKey) throw new CodexResidentConfigChanged('Codex 线程配置已变化，需要重新装载')
    const threadResult = loadedConfig ? undefined : await request(threadId ? 'thread/resume' : 'thread/start', threadId
      ? { threadId, excludeTurns: true, cwd: options.cwd, model: options.model ?? null, approvalPolicy: options.approvalPolicy, sandbox: options.sandbox, config: threadConfig, ...providerOverride, ...consultInstructions }
      : { cwd: options.cwd, model: options.model ?? null, approvalPolicy: options.approvalPolicy, sandbox: options.sandbox, config: threadConfig, ...providerOverride, ...consultInstructions })
    const thread = asRecord(threadResult?.thread)
    if (threadId && thread && thread.id !== threadId) {
      throw new CodexAppServerTurnError('Codex 返回的线程身份与现有会话不一致，本轮开发任务尚未发送', false)
    }
    threadId = asString(thread?.id) || threadId
    if (!threadId) throw new Error('Codex App Server 未返回 thread id')
    if (worker) worker.claim(threadId, options.sessionId, configKey || undefined)
    if (worker) console.info(JSON.stringify({ event: 'codex_resident_thread_ready', pid: child.pid,
      sessionId: options.sessionId, threadId, reused: Boolean(loadedConfig) }))
    options.setThreadId(threadId)
    if (options.threadTitle) {
      await request('thread/name/set', { threadId, name: options.threadTitle })
    }
    let runtimeStatuses: McpRuntimeStatus[] = []
    let mcpRuntimeResult: JsonRpcResult | undefined
    let mcpRuntimeError: string | undefined
    let skillsRuntimeResult: JsonRpcResult | undefined
    let skillsRuntimeError: string | undefined
    try {
      mcpRuntimeResult = await listCodexMcpStatuses(threadId, request)
      runtimeStatuses = parseMcpRuntimeStatuses(mcpRuntimeResult)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      mcpRuntimeError = `MCP 运行时目录：${message}`
      if (options.requiredMcpTools || options.forbidMcpTools) {
        throw new CodexAppServerTurnError(`受控 MCP 工具状态校验失败：${message}`, false)
      }
      options.emit({ type: 'warning', code: 'CODEX_MCP_STATUS_UNAVAILABLE', message: `MCP 状态查询失败：${message}` })
    }
    try {
      skillsRuntimeResult = await request('skills/list', { cwds: [options.cwd], forceReload: false })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      skillsRuntimeError = `Skills 运行时目录：${message}`
    }
    if ((options.mcpServers?.length ?? 0) > 0 || options.requiredMcpTools || options.forbidMcpTools) {
      if (options.requiredMcpTools) validateRequiredMcpTools(runtimeStatuses, options.requiredMcpTools)
      if (options.enforceMcpToolAllowlist && runtimeStatuses.some(status => [...status.tools].some(tool =>
        !options.requiredMcpTools?.some(allowed => allowed.server === status.name && allowed.tool === tool)))) {
        throw new CodexAppServerTurnError('咨询分析检测到未授权的 MCP 能力，已停止本轮', false)
      }
      if (options.forbidMcpTools) {
        const exposed = runtimeStatuses.filter(status => status.tools.size > 0)
        if (exposed.length > 0) {
          const names = exposed.map(status => status.name).join('、')
          throw new CodexAppServerTurnError(`计划评审检测到未关闭的 MCP 能力：${names}`, false)
        }
      }
      const configuredNames = new Set((options.mcpServers ?? []).map(server => server.name))
      const unavailable = [...configuredNames].filter(name => {
        const status = runtimeStatuses.find(item => item.name === name)
        return !status || status.tools.size === 0
      })
      if (unavailable.length > 0 && !options.requiredMcpTools && !options.forbidMcpTools) {
        options.emit({
          type: 'warning',
          code: 'CODEX_MCP_DEGRADED',
          message: `以下扩展能力暂不可用，会话仍可继续：${unavailable.join('、')}`,
        })
      }
    }
    const capabilitySnapshot = buildCodexCapabilitySnapshot({
      ...(mcpRuntimeResult ? { mcpResult: mcpRuntimeResult } : {}),
      ...(skillsRuntimeResult ? { skillsResult: skillsRuntimeResult } : {}),
      configuredMcpServers: options.mcpServers,
      authGlobalMcpServerNames: configuredMcpServerNames(options.codexHome),
      ...((mcpRuntimeError || skillsRuntimeError)
        ? { errors: [mcpRuntimeError, skillsRuntimeError].filter((value): value is string => Boolean(value)) }
        : {}),
    })
    options.emit({ type: 'init', sdkSessionId: threadId, ...capabilitySnapshot })
    {
      const desktopEnabled = asRecord(threadConfig.features)?.computer_use !== false
      console.info(JSON.stringify({ event: options.consultReadonly ? 'codex_consult_browser_runtime' : 'codex_computer_use_runtime', sessionId: options.sessionId,
        threadId, transport: 'app-server', desktopEnabled,
        cliVersion: require('@openai/codex/package.json').version,
        inventoryVerified: Boolean(mcpRuntimeResult),
        nativeTools: ['js', 'js_reset', 'turn_ended'].filter(tool => runtimeStatuses
          .some(server => server.name === 'cua_repl' && server.tools.has(tool))),
        inheritedHostEnvironment: browserHostEnvironmentPresence(appServerEnv(options.codexHome)),
        hostConnectionVerified: false }))
      const message = options.consultReadonly && desktopEnabled ? consultBrowserNotice(options.input, mcpRuntimeResult ? runtimeStatuses : undefined) : undefined
      if (message) options.emit({ type: 'warning', code: 'CODEX_CONSULT_BROWSER_UNAVAILABLE', message })
    }
    options.signal.throwIfAborted()
    if (finished) await completion
    // 请求一旦发出，服务端就可能已经开始调用工具；从这里起禁止 SDK 自动重放，避免双执行。
    turnAccepted = true
    if (options.voice) {
      const originalThreadId = threadId
      threadId = await startVoiceWithLegacyThreadRecovery({
        voice: options.voice,
        request,
        threadId,
        resumedThreadId: options.threadId,
        cwd: options.cwd,
        model: options.model,
        approvalPolicy: options.approvalPolicy,
        sandbox: options.sandbox,
        config: threadConfig,
        setThreadId: options.setThreadId,
        onIdleClose: () => finishVoiceIdle?.(),
      })
      if (threadId !== originalThreadId) {
        options.emit({ type: 'init', sdkSessionId: threadId, ...capabilitySnapshot })
      }
      if (!finished) activeCodexTurns.set(options.sessionId, { steer: input => options.voice!.appendText(input) })
    } else {
      const turnResult = await request('turn/start', {
        threadId,
        input: options.input,
        ...(options.outputSchema != null ? { outputSchema: options.outputSchema } : {}),
        cwd: options.cwd,
        approvalPolicy: options.approvalPolicy,
        model: options.model ?? null,
        effort: options.reasoningEffort ?? null,
      })
      turnId = asString(asRecord(turnResult.turn)?.id)
      if (!turnId) throw new Error('Codex App Server turn/start 未返回 turn id')
      for (const { message, kind } of openingMessages.splice(0)) {
        if (finished) break
        handleMessage?.(message, kind)
      }
      const activeThreadId = threadId
      const activeTurnId = turnId
      if (!finished) activeCodexTurns.set(options.sessionId, {
        steer: async input => {
          await request('turn/steer', {
            threadId: activeThreadId,
            expectedTurnId: activeTurnId,
            input,
          })
        },
      })
    }
    await completion
    if (!terminalEvent) {
      throw new CodexAppServerTurnError('Codex App Server 未生成轮次终态', false)
    }
    if (worker) {
      worker.end(options.sessionId, false)
      options.emit(terminalEvent)
      return
    }
    // 同一原生 thread 只允许一个 writer。业务终态不能早于受管进程退出对外释放队列。
    const cleanupStarted = Date.now()
    const release = await waitForManagedProcessRelease(
      () => closeInput(child),
      async () => {
        const closed = await lifetime.wait(runtime.closeTimeoutMs)
        if (!closed) console.error(JSON.stringify({
          event: 'codex_process_cleanup_timeout', sessionId: options.sessionId,
          elapsedMs: Date.now() - cleanupStarted,
          ...await codexCleanupSnapshot(child),
        }))
        return closed
      },
      () => runtime.stop(child),
    )
    console.error(JSON.stringify({ event: 'codex_process_cleanup_complete',
      sessionId: options.sessionId, pid: child.pid, release,
      elapsedMs: Date.now() - cleanupStarted, exitCode: child.exitCode, signalCode: child.signalCode }))
    if (release === 'forced') {
      options.emit({
        type: 'warning',
        code: 'CODEX_APP_SERVER_CLEANUP_TIMEOUT',
        message: `Codex App Server 轮次已完成，但进程树在 ${runtime.closeTimeoutMs}ms 内未自然退出，已执行兜底清理。`,
      })
    }
    options.emit(terminalEvent)
  } catch (error) {
    options.voice?.reportFailure(error instanceof Error ? error.message : String(error))
    cleanup(true)
    channel.detach(error instanceof Error ? error : new Error(String(error)))
    if (worker) {
      worker.end(options.sessionId, true)
      // This check runs before turn/start, so the same turn can wait for the next worker.
      if (error instanceof CodexResidentConfigChanged && worker.active.size) throw error
      const message = error instanceof Error ? error.message : String(error)
      const failure = error instanceof CodexAppServerTurnError ? error.failure : undefined
      if (worker.active.size) throw new CodexAppServerTurnError(
        `${message}；同授权环境仍有其他轮次，已保留写入保护`, false, failure, turnAccepted,
      )
      try { await worker.close() } catch (cleanupError) {
        throw new CodexAppServerTurnError(`${message}；${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          false, failure, turnAccepted)
      }
      if (error instanceof CodexResidentConfigChanged || error instanceof CodexAppServerTurnError
        || error instanceof CodexResidentAppServerBusy) throw error
      throw new CodexAppServerTurnError(message, !turnAccepted && !emittedActivity, failure, turnAccepted)
    }
    if (!await lifetime.wait(runtime.closeTimeoutMs)) {
      codexCleanupBarriers.retain(lifetime, options.sessionId, threadId, options.codexHome)
      throw new CodexAppServerTurnError(
        `Codex App Server 进程树清理超时，已阻止自动重试以避免重复执行：${error instanceof Error ? error.message : String(error)}`,
        false,
      )
    }
    if (error instanceof CodexAppServerTurnError) throw error
    throw new CodexAppServerTurnError(error instanceof Error ? error.message : String(error), !turnAccepted && !emittedActivity)
  } finally {
    // A terminal notification can overtake a background reconciliation RPC.
    if (codexCleanupRequests.get(options.sessionId) === cleanupRequest) codexCleanupRequests.delete(options.sessionId)
    channel.detach(new Error('Codex App Server 轮次已结束'))
  }
}

function handleAppServerItem(
  phase: 'inProgress' | 'completed',
  item: Record<string, unknown> | undefined,
  emit: (event: Record<string, unknown>) => void,
  commandActivities: Map<string, CommandActivityState>,
  mcpActivities: Map<string, McpActivityState>,
): void {
  if (!item) return
  const itemType = asString(item.type)
  const itemId = asString(item.id)
  const status = asString(item.status) || phase
  switch (itemType) {
    case 'commandExecution': {
      const previous = commandActivities.get(itemId)
      const state: CommandActivityState = {
        command: asString(item.command) || previous?.command || '',
        cwd: asString(item.cwd) || previous?.cwd || '',
        output: tail(asString(item.aggregatedOutput) || previous?.output || '', MAX_COMMAND_OUTPUT_CHARS),
        startedAt: previous?.startedAt ?? Date.now(),
      }
      if (phase === 'inProgress') {
        commandActivities.set(itemId, state)
        emit({ type: 'toolUse', toolCallId: itemId, toolName: 'shell', input: { command: item.command, cwd: item.cwd } })
        emitCommandActivity(emit, itemId, 'inProgress', state)
      } else {
        emit({ type: 'toolResult', toolCallId: itemId, toolName: 'shell', output: state.output, isError: status === 'failed' })
        emitCommandActivity(emit, itemId, status, state)
        commandActivities.delete(itemId)
      }
      break
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes : []
      emit({ type: 'codexActivity', activityType: 'file', itemId, status, title: phase === 'completed' ? '编辑了文件' : '正在编辑文件', data: changes })
      break
    }
    case 'mcpToolCall': {
      const label = `${asString(item.server)}/${asString(item.tool)}`
      const browserDiagnostic = browserToolDiagnostic(item)
      const browserError = browserDiagnostic?.nativeError
      const failed = status === 'failed' || asRecord(item.result)?.isError === true || Boolean(browserError)
      if (phase === 'inProgress') {
        if (!mcpActivities.has(itemId)) mcpActivities.set(itemId, { toolName: label, startedAt: Date.now() })
        emit({ type: 'toolUse', toolCallId: itemId, toolName: label, toolKind: 'mcp', input: item.arguments })
        emitToolActivity(emit, {
          toolCallId: itemId, toolName: label, status: 'inProgress', detail: summarizeToolInput(item.arguments),
        })
      } else {
        const output = safeJson(item.result ?? item.error)
        emit({ type: 'toolResult', toolCallId: itemId, toolName: label, toolKind: 'mcp', output, isError: failed })
        emitToolActivity(emit, {
          toolCallId: itemId, toolName: label, status: failed ? 'failed' : 'completed',
          title: failed ? computerUseFailureTitle(label, browserError ?? output, browserDiagnostic?.desktopInventoryAvailable === true) : undefined,
          elapsedMs: elapsedSince(mcpActivities.get(itemId)?.startedAt), outputTail: activityOutputTail(output),
          outcome: failed ? 'failure' : 'success',
        })
        mcpActivities.delete(itemId)
      }
      break
    }
    case 'dynamicToolCall': {
      const label = [asString(item.namespace), asString(item.tool)].filter(Boolean).join('/')
      const failed = item.success === false
      if (phase === 'inProgress') {
        emit({ type: 'toolUse', toolCallId: itemId, toolName: label, input: item.arguments })
        emitToolActivity(emit, {
          toolCallId: itemId, toolName: label, status: 'inProgress', detail: summarizeToolInput(item.arguments),
        })
      } else {
        const output = safeJson(item.contentItems)
        emit({ type: 'toolResult', toolCallId: itemId, toolName: label, output, isError: failed })
        emitToolActivity(emit, {
          toolCallId: itemId, toolName: label, status: failed ? 'failed' : 'completed', outputTail: activityOutputTail(output),
        })
      }
      break
    }
    case 'collabAgentToolCall':
      emit({
        type: 'codexActivity', activityType: 'agent', itemId, status,
        title: collabTitle(item), detail: asString(item.prompt),
        data: { receiverThreadIds: item.receiverThreadIds ?? [], agentsStates: item.agentsStates ?? {} },
      })
      break
    case 'subAgentActivity':
      emit({ type: 'codexActivity', activityType: 'agent', itemId, status, title: asString(item.kind) || '子智能体活动', detail: asString(item.agentPath), data: item })
      break
    case 'contextCompaction':
      emit({ type: 'codexActivity', activityType: 'context', itemId, status: 'completed', title: '上下文已自动压缩' })
      break
    case 'plan':
      emit({ type: 'codexActivity', activityType: 'plan', itemId, status, title: '执行计划', detail: asString(item.text) })
      break
    case 'reasoning': {
      const summary = Array.isArray(item.summary) ? item.summary.filter(v => typeof v === 'string').join('\n') : ''
      if (summary) emit({ type: 'codexActivity', activityType: 'reasoning', itemId, status, title: '推理摘要', detail: summary })
      break
    }
  }
}

function emitCommandActivity(
  emit: (event: Record<string, unknown>) => void,
  itemId: string,
  status: string,
  state: CommandActivityState,
): void {
  const normalizedStatus = status === 'failed' ? 'failed' : status === 'completed' ? 'completed' : 'inProgress'
  const result = normalizedStatus === 'inProgress'
    ? undefined
    : classifyCommandResult('shell', state.command, state.output, normalizedStatus === 'failed')
  emitToolActivity(emit, {
    toolCallId: itemId,
    toolName: 'shell',
    status: normalizedStatus,
    title: normalizedStatus === 'inProgress' ? '正在执行命令' : result?.title,
    detail: state.command,
    elapsedMs: elapsedSince(state.startedAt),
    outputTail: state.output || undefined,
    outcome: result?.outcome,
    severity: result?.severity,
  })
}

export function closeOpenCodexAppServerActivities(
  emit: (event: Record<string, unknown>) => void,
  commandActivities: Map<string, CommandActivityState>,
  mcpActivities: Map<string, McpActivityState>,
  reason: string,
): void {
  for (const [itemId, state] of commandActivities) {
    const output = tail([state.output, reason].filter(Boolean).join('\n'), MAX_COMMAND_OUTPUT_CHARS)
    emit({ type: 'toolResult', toolCallId: itemId, toolName: 'shell', output, isError: true })
    emitCommandActivity(emit, itemId, 'failed', { ...state, output })
    commandActivities.delete(itemId)
  }
  for (const [itemId, state] of mcpActivities) {
    emit({ type: 'toolResult', toolCallId: itemId, toolName: state.toolName, toolKind: 'mcp', output: reason, isError: true })
    emitToolActivity(emit, {
      toolCallId: itemId,
      toolName: state.toolName,
      status: 'failed',
      detail: reason,
      elapsedMs: elapsedSince(state.startedAt),
      outputTail: reason,
      outcome: 'processFailure',
      severity: 'warning',
    })
    mcpActivities.delete(itemId)
  }
}

function tail(value: string, limit: number): string {
  return value.length > limit ? `…${value.slice(-(limit - 1))}` : value
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function notificationMessage(params: Record<string, unknown>): string {
  return asString(params.message) || asString(params.reason) || safeJson(params)
}

function normalizeUsage(usage: Record<string, unknown>): Record<string, number> {
  return {
    input_tokens: asNumber(usage.inputTokens),
    cached_input_tokens: asNumber(usage.cachedInputTokens),
    cache_write_input_tokens: asNumber(usage.cacheWriteInputTokens),
    output_tokens: asNumber(usage.outputTokens),
    reasoning_output_tokens: asNumber(usage.reasoningOutputTokens),
  }
}

function collabTitle(item: Record<string, unknown>): string {
  const tool = asString(item.tool)
  const count = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.length : 0
  if (tool === 'spawnAgent') return count > 1 ? `已启动 ${count} 个子智能体` : '已启动子智能体'
  if (tool === 'wait') return '正在等待子智能体'
  return tool || '子智能体协作'
}

function safeJson(value: unknown): string {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? ''
    return text.length > 8000 ? `${text.slice(0, 8000)}…` : text
  } catch {
    return String(value ?? '')
  }
}
