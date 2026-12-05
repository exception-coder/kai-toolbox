import { restoredTurnFailureMessage } from '../lib/turnFailure'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { normalizeCodexSpeed } from '../lib/codexSpeed'
import type { ActiveModelConfiguration, ClaudeSessionOptions } from '../types'
import { reportVibeEntry } from '@/lib/vibeEntryDiagnostics'
import { ApiError } from '@/lib/api'
import { submitChatMessage } from '../api'
import { emitSessionExpired, ensureFreshToken, getToken, logout, probeAuth, useAuth } from '@/lib/auth'
import type { AssistantMessageEnvelope, Attachment, BackgroundTaskInfo, CapabilitySnapshotSource, ChatItem, ClientMessage, CodexReasoningEffort, CodexSpeed, ConnState, Engine, McpCapability, ModelInfo, PendingRequest, PendingSessionRef, PermissionMode, PluginCapability, ProviderKind, SendAttachment, ServerMessage, SkillCapability, TurnDiag } from '../types'
import { useVoiceTransport } from './useVoiceTransport'
import { isVoiceTranscriptItem, upsertVoiceTranscript } from '../lib/voiceTranscript'
import { appendAssistantDelta, applyToolResult, upsertToolUse } from '../lib/chatItemReducers'
import { applyCodexActivity, applySubagentSnapshot, applyToolActivity, applyTurnActivity, engineConnectionItem, engineSubagentSummary, isRunningActivity } from '../lib/activityItems'
import type { VoiceTransport } from '../lib/nativeVoice'
import { clearQueuedMessages, confirmQueueAndContinue, deleteQueuedMessage, dispatchQueuedMessage, listQueuedMessages, loadMessages, loadPublicReviewMessages, saveQueuedMessage, editQueuedMessage, stopQueuedMessage, pauseQueuedMessage } from '../api'
import { notifyPrompt } from '../browserNotify'
import { pushDebug } from '../lib/debugLog'
import { playNotifySound } from '../sound'
import { normalizePermissionModeForEngine } from '../components/permissionModes'
import {
  isCurrentSessionHistoryRequest,
  isSessionHistoryPageExhausted,
  mergeResetHistoryItems,
  insertTurnCard,
  markRejectedSend,
  sessionHistoryLoadErrorMessage,
  type HistoryCursor,
} from '../lib/sessionHistoryRequest'
import {
  finalizeRunningActivities,
  reduceTurnRunningState,
  type TurnRunningSignal,
  type TurnRunningState,
} from '../lib/turnRunningState'
import { shouldReconnectSocket } from '../lib/socketReconnectPolicy'
import { applyAssistantSnapshot } from '../lib/assistantSnapshot'
import { RecentHistoryCache } from '../lib/recentHistoryCache'
import { currentFollowUpPrediction, restoreFollowUpPrediction, saveFollowUpPrediction, type FollowUpPrediction } from '../lib/followUpPrediction'
import { acknowledgeSessionCopy, copySessionConfiguration, isCopyRejected } from '../lib/sessionConfigurationCopy'
import { messageRecordScope, saveMessageSendRecord, updateMessageSendRecord, type SendRecordStatus } from '../lib/messageSendRecords'

/**
 * 「弹窗自动允许」：全局偏好（跨会话共用一个键，保持与旧版本一致）。
 * 这里只存「用户的意愿」并在会话 ready 时同步给服务端一次；真正的放行裁决在 sidecar 内同步完成。
 * 以前是前端收到弹窗再自动点「允许」，页面一旦切走/卸载就失效——该开关的语义本就与页面在不在无关。
 */
const AUTO_APPROVE_KEY = 'kai-toolbox:auto-approve-permission'
const INTERRUPT_WAIT_MS = 30_000
const INTERRUPT_PENDING_MESSAGE = '中断尚未确认，可再次点击终止重试；运行与队列仍保持锁定。若持续失败，请联系管理员检查引擎清理状态。'
function loadAutoApprove(): boolean {
  try { return localStorage.getItem(AUTO_APPROVE_KEY) === '1' } catch { return false }
}
const codexStorageKey = (sid: string) => `kai-toolbox:codex-options:${sid}`
interface CodexOptions {
  reasoningEffort: CodexReasoningEffort
  speed: CodexSpeed
}
const DEFAULT_CODEX_OPTIONS: CodexOptions = { reasoningEffort: 'low', speed: 'default' }
function loadCodexOptions(sid: string): CodexOptions {
  try {
    const parsed = JSON.parse(localStorage.getItem(codexStorageKey(sid)) ?? '{}') as Partial<CodexOptions>
    const reasoningEffort = /^[a-z][a-z0-9_-]{0,31}$/.test(parsed.reasoningEffort ?? '')
      ? parsed.reasoningEffort as CodexReasoningEffort
      : DEFAULT_CODEX_OPTIONS.reasoningEffort
    return { reasoningEffort, speed: normalizeCodexSpeed(parsed.speed) }
  } catch { return DEFAULT_CODEX_OPTIONS }
}
// 用全局唯一 id（非可重置计数器）：避免 Vite HMR 热更重置模块级计数器后，
// 新消息 id 与 state 中残留的旧消息 id 撞 key（开发期刷屏 React duplicate-key 警告）。
const nextId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `i${crypto.randomUUID()}`
    : `i${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

/** 把后端透传的 usage（Map，键值各引擎不一）归一成纯数值表；无有效字段返回 undefined。 */
function normalizeUsage(raw: Record<string, unknown> | undefined): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, number> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  }
  return Object.keys(out).length ? out : undefined
}

/** 只有正常完成的整轮终态才能释放一条待发送消息；失败和中断必须留给用户处理。 */
function isSuccessfulTurnCompletion(stopReason: string): boolean {
  return ['end_turn', 'success', 'completed', 'stop'].includes(stopReason.trim().toLowerCase())
}

/** 系统发起的队列完成核对轮次进度。 */
export interface QueueCheckInfo {
  turnId: string
  attempt: number
  maxAttempts: number
}

/** 待发送队列项：running 期间排队的用户消息。 */
export interface QueuedMessage {
  deliveryState?: string
  deliveryNote?: string
  id: string
  /** 队列项创建时所属会话；调度时必须与当前会话一致，防止切会话竞态串发。 */
  ownerSessionId: string
  text: string
  createdAt: number
  attachments?: SendAttachment[]
  /** 展示层覆盖，见 send() 同名参数。 */
  displayText?: string
  /** 平台生成、仅供模型使用的本轮约束，不进入用户消息历史。 */
  developerInstructions?: string
}

/** 连接后要发出的首个意图（区分新建 / 续跑 / 重连回放）。 */
type Intent =
  | {
      kind: 'open'
      cwd: string
      title?: string
      model?: string
      mode?: PermissionMode
      engine?: Engine
      apiBaseUrl?: string
      authToken?: string
      providerProfileId?: string
      multiEngine?: boolean
      codexHome?: string
      codexReasoningEffort?: CodexReasoningEffort
      codexSpeed?: CodexSpeed
      consultEvidenceSystems?: string[]
    }
  | { kind: 'switch'; sessionId: string }
  | { kind: 'duplicate'; sourceSessionId: string; codexHome?: string; contextSeed?: string; reuseAuthSession: boolean }
  | { kind: 'resumeHistory'; sdkSessionId: string; cwd: string }
  | { kind: 'resumeCurrent'; sessionId: string }
  | { kind: 'attach'; sessionId: string; lastEventSeq: number }

export interface SessionDuplicationOperation {
  sourceSessionId: string
  authSwitch: boolean
  phase: 'pending' | 'success' | 'error' | 'unknown'
  targetSessionId?: string
  message?: string
}

export interface UseClaudeChatSocket {
  /** Ready 声明的实际评审执行策略。 */
  reviewOnly?: boolean
  /** 当前已完成轮次的原生续问建议；不属于草稿或消息历史。 */
  followUpPrediction: FollowUpPrediction | null
  dismissFollowUpPrediction: () => void
  voiceTransport: VoiceTransport
  state: ConnState
  sessionId: string | null
  items: ChatItem[]
  pending: PendingRequest | null
  /** 全局跨会话待答快照（含当前会话；UI 通常过滤掉当前会话只提示"其它会话"）。 */
  pendingSessions: PendingSessionRef[]
  running: boolean
  /** 已发出中断请求，正在等待 Sidecar 回执或后端终态校正。 */
  interrupting: boolean
  /** 当前运行的是系统发起的队列完成核对轮次（第几次 / 最多几次）；非核对轮次为 null。 */
  queueCheck: QueueCheckInfo | null
  /** 状态边界递增代次，隔离结束前发起但晚返回的 HTTP 快照。 */
  runtimeRevision: number
  errorMessage: string | null
  collaborationAccessLost: boolean
  /** 重连回放出现空洞（部分消息已被服务端缓冲淘汰）时的提示文案；null 表示无 */
  syncWarning: string | null
  /** 关闭同步空洞提示 */
  dismissSyncWarning: () => void
  /** 当前权限模式 */
  mode: PermissionMode
  /** 当前会话可用的 slash 命令清单（来自 SDK init），用于输入框补全 */
  slashCommands: string[]
  /** 当前会话激活的能力（来自 SDK init）：技能 / 子代理 / MCP 服务 / 输出风格 */
  skills: string[]
  skillDetails: SkillCapability[]
  plugins: PluginCapability[]
  agents: string[]
  mcpServers: McpCapability[]
  outputStyle: string | null
  capabilitySource: CapabilitySnapshotSource
  capabilityRefreshedAt: number | null
  capabilityErrors: string[]
  /** 正在向 sidecar 重新请求当前会话能力快照。 */
  capabilitiesRefreshing: boolean
  /** 当前会话可用模型清单（来自 SDK supportedModels） */
  models: ModelInfo[]
  /** 正在主动同步模型清单（重新询问 claude 二进制）；用于按钮转圈/禁用 */
  modelsRefreshing: boolean
  /** 当前模型 value */
  currentModel: string | null
  codexReasoningEffort: CodexReasoningEffort
  codexSpeed: CodexSpeed
  claudeOptions: ClaudeSessionOptions
  activeModelConfiguration: ActiveModelConfiguration | null
  /** 当前会话引擎（来自 Ready），用于「思考中」文案 / 命令菜单按引擎区分 */
  currentEngine: Engine
  multiEngine: boolean
  /** 当前 Claude 服务商来源：official=Claude Code 官方；thirdParty=第三方 Anthropic 兼容网关 */
  currentProviderKind: ProviderKind
  /** 当前第三方网关 baseURL（仅展示；官方为空） */
  currentProviderBaseUrl: string | null
  /** 调用诊断：每轮「请求模型 vs API 实际返回模型 + 是否经网关」，供第三方会话排查（最新在前）。 */
  providerDiag: TurnDiag[]
  /** 本轮进行中的实时输出 token 数（0=尚无）。 */
  turnTokens: number
  /** 该会话当前存活的后台任务（Agent 工具后台化的子任务）。running=false 时非空，说明可见回合已
   *  结束但后台还有工作没完事——区分"真的没事干了"和"后台还在查、还没回来"。 */
  backgroundTasks: BackgroundTaskInfo[]
  /** 新建会话（可带初始权限模式、引擎、第三方网关 provider；provider 仅 Claude 引擎生效） */
  open: (
    cwd: string,
    model?: string,
    mode?: PermissionMode,
    engine?: Engine,
    provider?: {
      apiBaseUrl?: string
      authToken?: string
      providerProfileId?: string
      multiEngine?: boolean
      codexHome?: string
      codexReasoningEffort?: CodexReasoningEffort
      codexSpeed?: CodexSpeed
      consultEvidenceSystems?: string[]
    },
    title?: string,
  ) => void
  /** 切换权限模式（下一轮生效） */
  setMode: (mode: PermissionMode) => void
  autoApprove: boolean
  setAutoApprove: (on: boolean) => void
  /** 切换模型（下一轮生效） */
  setModel: (model: string) => void
  /** 主动同步模型清单：让 sidecar 重新询问 claude 二进制拉最新型号（Claude Code 自更新后用） */
  refreshModels: () => void
  /** 主动刷新技能、子代理与 MCP 能力清单。 */
  refreshCapabilities: () => void
  setCodexOptions: (reasoningEffort: CodexReasoningEffort, speed: CodexSpeed) => void
  setClaudeOptions: (options: ClaudeSessionOptions) => void
  /** 服务端交接期间锁定发送；确认完成后恢复原会话工作。 */
  engineSwitching: boolean
  switchEngine: (engine: Engine) => void
  /** 会话内切服务商（官方 ↔ 第三方网关），同一会话与 sdkSessionId 不变，保留上下文；空入参＝切回官方 */
  switchProvider: (provider?: { providerProfileId?: string; apiBaseUrl?: string; authToken?: string }) => void
  /** 从某条用户消息分叉出新会话（旧会话保留），完成后自动切到新会话 */
  forkSession: (upToMessageId: string) => void
  /** 清理异常并继续：分叉到出错前最后一条正常用户消息，丢掉中毒回合，切到新会话并自动补发续上 */
  cleanRetry: () => void
  /** 切到工具内会话（resume 续跑） */
  switchTo: (sessionId: string, hintRunning?: boolean) => void
  duplicateSession: (sourceSessionId: string, codexHome?: string, contextSeed?: string) => void
  duplicatingSessionId: string | null
  duplicationOperation: SessionDuplicationOperation | null
  dismissDuplication: () => void
  /** 续跑磁盘上的历史会话 */
  resumeHistory: (sdkSessionId: string, cwd: string) => void
  resumeCurrent: () => void
  /**
   * 下发一条用户消息（可带附件）。displayText：可选的展示层覆盖——text 仍是实际发给 agent 的完整内容
   * text 是会持久化的真实用户消息；displayText 仅用于普通展示别名。
   * 平台调度协议必须走 developerInstructions，不能再借 displayText 隐藏后混入用户历史。
   */
  send: (text: string, attachments?: SendAttachment[], displayText?: string, developerInstructions?: string,
         assistant?: AssistantMessageEnvelope) => boolean | void
  /** 将纯文本追加到官方 Codex 当前活跃轮次。 */
  steer: (text: string) => boolean | void
  /** 待发送队列：running 时入队的消息，本轮结束后按序自动发出 */
  queued: QueuedMessage[]
  /** 上一轮未正常完成时的暂停原因；队列保留但不会自动发出。 */
  queuePausedReason: string | null
  /** 入队一条待发送消息（running 时排队；空闲时也可入队，会立即触发发送）。displayText 同 send()。 */
  enqueue: (text: string, attachments?: SendAttachment[], displayText?: string, developerInstructions?: string) => boolean | void
  /** 移除队列中某条 */
  editQueued: (id: string, text: string) => Promise<void>
  removeQueued: (id: string) => void
  pauseQueued: (id: string) => void
  stopQueued: (id: string) => void
  /** 会话确认空闲后，人工发送队首；用于恢复历史遗留的未释放消息。 */
  sendQueuedNow: (id: string) => void
  /** 清空待发送队列 */
  clearQueued: () => void
  /** 回灌权限/提问决策 */
  decide: (msg: Extract<ClientMessage, { type: 'decision' }>) => void
  interrupt: () => void
  /** 当前是否在加载历史 */
  historyLoading: boolean
  /** 是否已无更早历史 */
  historyExhausted: boolean
  /** 最近一次历史分页失败；原位展示并允许重试。 */
  historyError: string | null
  /** reset=true 取最近页，否则取更早页；false 为失败/失效，null 为尚未建立原生历史。 */
  loadHistory: (reset: boolean) => Promise<boolean | null>
}

export type ClaudeChatChannel = 'admin' | 'consult' | 'prd-dev' | 'review' | 'collaboration'

export function useClaudeChatSocket(opts?: { demo?: boolean; channel?: ClaudeChatChannel; prdSessionId?: string | null; reviewToken?: string | null; collaborationSessionId?: string | null; autoConnect?: boolean; onForked?: (sessionId: string) => void }): UseClaudeChatSocket {
  // demo（受约束免登录演示）：连 /api/claude-chat/demo/ws，不带 token、不自动 attach 重连。
  const demo = opts?.demo ?? false
  const channel = opts?.channel ?? 'admin'
  const autoConnect = opts?.autoConnect ?? true
  const reviewToken = opts?.reviewToken?.trim() || null
  const publicWithoutLogin = demo || channel === 'review'
  const prdSessionId = opts?.prdSessionId?.trim() || null
  const collaborationSessionId = opts?.collaborationSessionId?.trim() || null
  const [state, setState] = useState<ConnState>('idle')
  const [reviewOnly, setReviewOnly] = useState(channel === 'review')
  const reviewOnlyRef = useRef(channel === 'review')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [items, setItems] = useState<ChatItem[]>([])
  const onForkedRef = useRef(opts?.onForked)
  onForkedRef.current = opts?.onForked
  const [followUpPrediction, setFollowUpPrediction] = useState<FollowUpPrediction | null>(null)
  const predictionAnchorRef = useRef<string | null>(null)
  const [pending, setPending] = useState<PendingRequest | null>(null)
  // 全局跨会话待答（连接级快照，非本会话）：任意界面据此标红点并可一键跳去作答。
  const [pendingSessions, setPendingSessions] = useState<PendingSessionRef[]>([])
  const [running, setRunning] = useState(false)
  const turnRunningStateRef = useRef<TurnRunningState>({ running: false, terminal: false })
  const [interrupting, setInterrupting] = useState(false)
  const [queueCheck, setQueueCheck] = useState<QueueCheckInfo | null>(null)
  const [runtimeRevision, setRuntimeRevision] = useState(0)
  const activeTurnIdRef = useRef<string | null>(null)
  const optimisticSendIdRef = useRef<string | null>(null)
  const settledTurnIdsRef = useRef(new Set<string>())
  const [queued, setQueuedState] = useState<QueuedMessage[]>([])
  const removedQueueIds = useRef(new Set<string>())
  const setQueued = useCallback((value: QueuedMessage[] | ((previous: QueuedMessage[]) => QueuedMessage[])) => {
    setQueuedState(previous => (typeof value === 'function' ? value(previous) : value)
      .filter(message => !removedQueueIds.current.has(`${message.ownerSessionId}:${message.id}`)))
  }, [])
  const [queueReleaseVersion, setQueueReleaseVersion] = useState(0)
  const [queuePausedReason, setQueuePausedReason] = useState<string | null>(null)
  const sessionReadyRef = useRef(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [collaborationAccessLost, setCollaborationAccessLost] = useState(false)
  const [syncWarning, setSyncWarning] = useState<string | null>(null)
  useEffect(() => {
    if (!interrupting) return
    // 超时只恢复终止重试入口，不伪造终态，也不释放下一条队列消息。
    const timer = setTimeout(() => {
      setInterrupting(false)
      setSyncWarning(INTERRUPT_PENDING_MESSAGE)
    }, INTERRUPT_WAIT_MS)
    return () => clearTimeout(timer)
  }, [interrupting, sessionId])
  const [mode, setModeState] = useState<PermissionMode>('default')
  const [autoApprove, setAutoApproveState] = useState<boolean>(loadAutoApprove)
  // 供回调内读取最新值而不把 mode/autoApprove 卷进依赖环
  const modeRef = useRef<PermissionMode>('default')
  const autoApproveRef = useRef<boolean>(autoApprove)
  const [slashCommands, setSlashCommands] = useState<string[]>([])
  const [skills, setSkills] = useState<string[]>([])
  const [skillDetails, setSkillDetails] = useState<SkillCapability[]>([])
  const [plugins, setPlugins] = useState<PluginCapability[]>([])
  const [agents, setAgents] = useState<string[]>([])
  const [mcpServers, setMcpServers] = useState<McpCapability[]>([])
  const [capabilitySource, setCapabilitySource] = useState<CapabilitySnapshotSource>('unknown')
  const [capabilityRefreshedAt, setCapabilityRefreshedAt] = useState<number | null>(null)
  const [capabilityErrors, setCapabilityErrors] = useState<string[]>([])
  const [capabilitiesRefreshing, setCapabilitiesRefreshing] = useState(false)
  // 会话上挂着的后台任务（Agent 工具后台化的子任务）：result 事件只代表"这一轮可见回复结束了"，
  // 不代表后台工作也结束——这份状态单独跟踪，用来在切会话/发送区展示"后台还有任务在跑"。
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTaskInfo[]>([])
  const [outputStyle, setOutputStyle] = useState<string | null>(null)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [modelsRefreshing, setModelsRefreshing] = useState(false)
  const [currentModel, setCurrentModel] = useState<string | null>(null)
  const [codexReasoningEffort, setCodexReasoningEffort] = useState<CodexReasoningEffort>('low')
  const [claudeOptions, setClaudeOptionsState] = useState<ClaudeSessionOptions>({ effort: 'auto', ultracode: false })
  const confirmedClaudeOptionsRef = useRef<ClaudeSessionOptions>({ effort: 'auto', ultracode: false })
  const [activeModelConfiguration, setActiveModelConfiguration] = useState<ActiveModelConfiguration | null>(null)
  const [codexSpeed, setCodexSpeed] = useState<CodexSpeed>('default')
  const [currentEngine, setCurrentEngine] = useState<Engine>('claude')
  const [multiEngine, setMultiEngine] = useState(false)
  const multiEngineRef = useRef(false)
  const [engineSwitching, setEngineSwitching] = useState(false)
  const engineSwitchingRef = useRef(false)
  const currentEngineRef = useRef<Engine>(currentEngine)
  currentEngineRef.current = currentEngine
  const [currentProviderKind, setCurrentProviderKind] = useState<ProviderKind>('official')
  const [currentProviderBaseUrl, setCurrentProviderBaseUrl] = useState<string | null>(null)
  const [providerDiag, setProviderDiag] = useState<TurnDiag[]>([])
  // 本轮进行中的实时输出 token 数（SDK 流式 message_delta 累计），供「进行时」指示器展示。
  const [turnTokens, setTurnTokens] = useState(0)

  const wsRef = useRef<WebSocket | null>(null)
  // 本轮响应延迟测量：发送时刻 + 首 token 时刻（客户端墙钟，TTFT/总耗时）
  const turnStartRef = useRef<number | null>(null)
  const ttftRef = useRef<number | null>(null)
  const intentRef = useRef<Intent | null>(null)
  const openTimeoutRef = useRef<number | null>(null)
  const openSentRef = useRef(false)
  const duplicateSourceRef = useRef<string | null>(null)
  const duplicateContextSeedRef = useRef<string | null>(null)
  const duplicateTimeoutRef = useRef<number | null>(null)
  const duplicateSentRef = useRef(false)
  const configurationCopyRef = useRef<object | null>(null)
  const [duplicatingSessionId, setDuplicatingSessionId] = useState<string | null>(null)
  const [duplicationOperation, setDuplicationOperation] = useState<SessionDuplicationOperation | null>(null)
  const sessionIdRef = useRef<string | null>(null)
  /** 当前会话最近一次正常终态授予的一次性出队凭证；普通空闲状态不能创建凭证。 */
  const queueReleaseSessionRef = useRef<string | null>(null)
  const serverQueueDispatchRef = useRef(false)
  const manualQueueDispatchIdRef = useRef<string | null>(null)
  const lastSeqRef = useRef<number>(0)
  // 服务端会话纪元（来自 Ready.epoch）；变化即后端重启/会话重建 → seq 已复位，需重置去重高水位
  const lastEpochRef = useRef<string | null>(null)
  const manualCloseRef = useRef(false)
  // WS 重连退避计数（onopen 清零）+ 建连中守卫（覆盖「await 续期」异步窗口，防并发叠多条 WS）
  const reconnectAttemptsRef = useRef(0)
  const connectingRef = useRef(false)
  const connectionGenerationRef = useRef(0)
  // 鉴权失效检测：openedRef=本次 socket 是否曾成功 OPEN；authFailRef=连续「未 OPEN 就被关」次数。
  // 注意 authFailRef 到阈值**只是触发一次探针的信号，不是判据**——握手被后端 403 拒绝和网线拔了，
  // 浏览器给的都是 close code 1006（握手的 HTTP 状态不暴露给 JS），单凭它无法区分，只能去问后端。
  // gaveUpRef=已确认 access/refresh 均失效、停重连（等登录成功后再恢复）。
  const openedRef = useRef(false)
  const authFailRef = useRef(0)
  const gaveUpRef = useRef(false)
  /** 探针在途标记：多次 close 只跑一个探针，避免断网时并发刷请求。 */
  const probingRef = useRef(false)
  /** 待触发的退避重连定时器：网络恢复时要能提前取消它，避免与立即重连叠成两条退避链。 */
  const reconnectTimerRef = useRef<number | null>(null)
  const clearOpenTimeout = useCallback(() => {
    if (openTimeoutRef.current === null) return
    window.clearTimeout(openTimeoutRef.current)
    openTimeoutRef.current = null
  }, [])
  const failOpen = useCallback((message: string) => {
    clearOpenTimeout()
    openSentRef.current = false
    intentRef.current = null
    const socket = wsRef.current
    wsRef.current = null
    connectionGenerationRef.current += 1
    connectingRef.current = false
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    setErrorMessage(message)
    setState('error')
    socket?.close()
  }, [clearOpenTimeout])
  // 订阅登录态：登录成功后 token 变化 → 若之前因失效停连，则自动恢复重连。
  const { token: sessionToken, user: sessionUser } = useAuth()
  const predictionScopeRef = useRef<string | null>(null)
  const verifiedPredictionHistoryRef = useRef<{ account: string | null; sessionId: string | null } | null>(null)
  predictionScopeRef.current = !demo && sessionUser && (channel === 'admin' || channel === 'collaboration')
    ? channel === 'collaboration' ? `collaboration:${sessionUser.userId}` : String(sessionUser.userId)
    : null
  const dismissFollowUpPrediction = useCallback(() => {
    saveFollowUpPrediction(predictionScopeRef.current, sessionIdRef.current, null)
    setFollowUpPrediction(null)
    predictionAnchorRef.current = null
  }, [])
  const recordScopeRef = useRef(messageRecordScope(sessionUser?.userId))
  recordScopeRef.current = messageRecordScope(sessionUser?.userId)
  const outgoingRecordsRef = useRef(new Map<string, { sessionId: string; scope: string; kind: 'send' | 'steer' | 'queue'; accepted: boolean }>())
  const rememberOutgoing = (id: string, text: string, attachments?: SendAttachment[], kind: 'send' | 'steer' | 'queue' = 'send') => {
    const owner = sessionIdRef.current
    if (!owner) return false
    try {
      saveMessageSendRecord(recordScopeRef.current, owner, { id, text, attachments, status: 'waiting', createdAt: Date.now() })
      if (kind === 'send') {
        for (const [previousId, previous] of outgoingRecordsRef.current) {
          if (previous.sessionId === owner && previous.kind !== 'queue') outgoingRecordsRef.current.delete(previousId)
        }
      }
      outgoingRecordsRef.current.set(id, { sessionId: owner, scope: recordScopeRef.current, kind, accepted: false })
      return true
    } catch {
      setSyncWarning('原文未能保存到本机发送记录，本次未发送。请检查浏览器存储空间，输入内容已保留。')
      return false
    }
  }
  const updateOutgoing = (id: string, status: SendRecordStatus, note?: string) => {
    const record = outgoingRecordsRef.current.get(id)
    const owner = record?.sessionId ?? sessionIdRef.current
    if (!owner) return
    if (status === 'accepted' && record) record.accepted = true
    // 刷新后的回执仍可更新原记录，无需恢复自动发送或旧轮次的内存跟踪。
    try { updateMessageSendRecord(record?.scope ?? recordScopeRef.current, owner, id, status, note) }
    catch { setSyncWarning('发送状态未能保存，请先核对会话实际进度；原文保留在本机发送记录。') }
  }
  useEffect(() => {
    setFollowUpPrediction(null)
    predictionAnchorRef.current = null
  }, [currentEngine, currentModel, currentProviderBaseUrl, sessionUser?.userId])
  const recentHistoryRef = useRef(new RecentHistoryCache())
  const historyNeedsRefreshRef = useRef(false)
  const sdkSessionIdRef = useRef<string | null>(null)
  useEffect(() => {
    const verified = verifiedPredictionHistoryRef.current
    const account = predictionScopeRef.current
    if (!sessionReadyRef.current || reviewOnlyRef.current
      || !verified || verified.account !== account || verified.sessionId !== sessionId) return
    const saved = restoreFollowUpPrediction(account, sessionId, sdkSessionIdRef.current, items, running, currentEngine)
    if (saved && (!predictionAnchorRef.current || predictionAnchorRef.current === saved.sourceTurnId)) {
      setFollowUpPrediction(current => current ?? saved)
    }
  }, [items, running, currentEngine, sessionId, state, runtimeRevision, sessionUser?.userId])
  const cwdRef = useRef<string>('')
  const shouldLoadHistoryRef = useRef(false)
  const historyBeforeRef = useRef<HistoryCursor>(null)
  const historyCompatibilityRef = useRef<string | null>(null)
  const historyExhaustedRef = useRef(false)
  const historyRequestIdRef = useRef(0)
  const historyRequestRef = useRef<{ reset: boolean; promise: Promise<boolean | null>; latestPromise?: Promise<boolean | null> } | null>(null)
  const loadHistoryRef = useRef<(reset: boolean) => void>(() => {})
  // applyEvent('forked') 需要切会话，但 switchTo 在其后定义 → 用 ref 解依赖环
  const switchToRef = useRef<(sid: string) => void>(() => {})
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyExhausted, setHistoryExhausted] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)

  const sendRaw = useCallback((msg: ClientMessage) => {
    if (reviewOnlyRef.current && !['attach', 'switchSession', 'send', 'interrupt'].includes(msg.type)) return false
    const ws = wsRef.current
    if (ws && ws.readyState === WebSocket.OPEN) {
      const text = JSON.stringify(msg)
      try { ws.send(text) } catch {
        pushDebug('conn', 'send-failed', `连接写入失败 type=${msg.type}`)
        return false
      }
      if (msg.type !== 'voiceControl' && !(msg.type === 'send' && msg.voice)) pushDebug('send', msg.type, text)
      return true
    }
    pushDebug('conn', 'send-skipped', `未连接，未发送 type=${msg.type}`)
    return false
  }, [])

  /**
   * 所有“会话正在运行”证据统一经过终态门闩。result/error 到达后，迟到的流式、工具或
   * 子 Agent 事件只能补全已有内容，不能把同一轮重新点亮；只有明确的新轮信号才能解锁。
   */
  const applyTurnRunningSignal = (signal: TurnRunningSignal, terminalReason?: string): boolean => {
    optimisticSendIdRef.current = null
    if (signal === 'localStart' || signal === 'turnStarted' || signal === 'serverRunning') {
      dismissFollowUpPrediction()
    }
    if (signal === 'localStart') activeTurnIdRef.current = null
    const previous = turnRunningStateRef.current
    const next = reduceTurnRunningState(previous, signal)
    if (signal !== 'runtimeEvidence' || previous.running !== next.running) {
      setRuntimeRevision(revision => revision + 1)
    }
    turnRunningStateRef.current = next
    setRunning(next.running)
    if (signal === 'terminal' || signal === 'localStart') setQueueCheck(null)
    if (signal === 'terminal') {
      setActiveModelConfiguration(null)
      setItems(previous => finalizeRunningActivities(previous, terminalReason ?? '本轮已结束'))
    }
    return next.running
  }

  const voiceChannel = useVoiceTransport(sendRaw, () => {
    if (turnRunningStateRef.current.running) return
    queueReleaseSessionRef.current = null
    setQueuePausedReason(null)
    turnStartRef.current = Date.now()
    setTurnTokens(0)
    applyTurnRunningSignal('localStart')
  }, item => setItems(previous => upsertVoiceTranscript(previous, item)))

  const resetTurnRunningState = () => {
    optimisticSendIdRef.current = null
    turnRunningStateRef.current = { running: false, terminal: false }
    setRunning(false)
    setActiveModelConfiguration(null)
    setQueueCheck(null)
    activeTurnIdRef.current = null
    settledTurnIdsRef.current.clear()
    setRuntimeRevision(revision => revision + 1)
  }

  const endCollaborationAccess = useCallback(() => {
    const socket = wsRef.current
    wsRef.current = null
    socket?.close()
    sessionReadyRef.current = false
    dismissFollowUpPrediction()
    sessionIdRef.current = null
    setCollaborationAccessLost(true)
    verifiedPredictionHistoryRef.current = null
    intentRef.current = null
    pendingSendsRef.current = []
    historyRequestIdRef.current++
    setHistoryLoading(false)
    setItems([])
    setPending(null)
    setPendingSessions([])
    setQueuedState([])
    setRunning(false)
    setErrorMessage('共享已撤回、到期或登录已失效。请返回共享链接重新核对。')
    setState('error')
  }, [dismissFollowUpPrediction])

  const applyEvent = useCallback((msg: ServerMessage, channel: ClaudeChatChannel, publicWithoutLogin: boolean) => {
    // 诊断开关：F12 里 localStorage.setItem('cc-debug','1') 后，打印每条到达的 WS 事件，
    // 用于区分「事件到了没渲染(seq/render)」还是「事件压根没到(后端未投递)」。默认关，零噪音。
    if (typeof localStorage !== 'undefined' && localStorage.getItem('cc-debug')) {
      // eslint-disable-next-line no-console
      console.log('[cc-ev]', msg.type, 'seq=', (msg as { seq?: number }).seq, 'lastSeq=', lastSeqRef.current, 'epoch=', lastEpochRef.current)
    }
    // 新纪元检测：后端重启/会话重建会让服务端 seq 从头计数。若仍按幂等丢弃，会把重启后的所有消息
    // （含 ready 本身）全部吞掉 → 永远「连接中」、收不到消息。Ready.epoch 标识会话实例，变化即复位去重高水位；
    // 无 epoch 字段（旧后端）时兜底按 ready 的 seq 回退判定。
    if (msg.type === 'ready') {
      const ep = msg.epoch
      if (ep != null && ep !== lastEpochRef.current) { lastSeqRef.current = 0; lastEpochRef.current = ep }
      // 关键兜底：ready 的 seq ≤ 当前去重高水位 = 后端会话实例/seq 已重建回退（后端重启、ctx 从 DB 重新创建等）。
      // 同一会话的 re-ready 其 seq 恒 > 高水位（AtomicLong 单调递增），故此判定只在真回退时成立、不会误触发。
      // 不复位的话，本次连接后续所有 live 事件(低 seq)会被整段误丢 → 表现为「留在会话里一直 XX中、不出内容，
      // 切走再切回(会 reset+重载 transcript)才显示」。这正是该 bug 的根因。
      if (typeof msg.seq === 'number' && msg.seq <= lastSeqRef.current) { lastSeqRef.current = 0 }
    }
    // seq 幂等：已处理过的 seq 直接丢弃，杜绝任何重复投递（HMR 残留 socket、半开连接、
    // 回放与实时重叠、一页多连接）导致的消息重复——尤其 assistantDelta 是累加的，重复必翻倍。
    // seq=0 为连接级提示（error/replayGap 等），不参与去重，始终处理。
    if (typeof msg.seq === 'number' && msg.seq > 0) {
      if (msg.seq <= lastSeqRef.current) {
        // 诊断：正常只应丢弃「回放重叠」的重复事件。若这里频繁丢弃 assistantDelta/result/turnProgress，
        // 说明后端 ctx/seq 复位而 epoch 未同步（live 事件低 seq 被误判为已处理）——这正是「不刷新看不到流式内容」的根因线索。
        console.warn('[claude-chat][seq-drop] 丢弃事件', { type: msg.type, seq: msg.seq, lastSeq: lastSeqRef.current, epoch: lastEpochRef.current })
        return
      }
      lastSeqRef.current = msg.seq
    }
    switch (msg.type) {
      case 'engineHandoff':
        engineSwitchingRef.current = msg.status === 'PREPARING' || msg.status === 'ACTIVATING'
        setEngineSwitching(engineSwitchingRef.current)
        setSyncWarning(engineSwitchingRef.current || msg.status === 'FAILED' ? msg.message : null)
        break
      case 'ready':
        if (intentRef.current?.kind === 'open') {
          clearOpenTimeout()
          openSentRef.current = false
          intentRef.current = { kind: 'attach', sessionId: msg.sessionId, lastEventSeq: lastSeqRef.current }
        }
        reportVibeEntry('session_ready', 'ok', msg.sessionId)
        let duplicateContextSeed: string | null = null
        if (duplicateSourceRef.current && !configurationCopyRef.current && msg.sessionId !== duplicateSourceRef.current) {
          intentRef.current = { kind: 'attach', sessionId: msg.sessionId, lastEventSeq: lastSeqRef.current }
          setDuplicationOperation(previous => previous ? { ...previous, phase: 'success', targetSessionId: msg.sessionId } : null)
          duplicateContextSeed = duplicateContextSeedRef.current
          if (msg.authHandoffRequired === false) duplicateContextSeed = null
          duplicateSourceRef.current = null
          duplicateContextSeedRef.current = null
          duplicateSentRef.current = false
          if (duplicateTimeoutRef.current != null) {
            window.clearTimeout(duplicateTimeoutRef.current)
            duplicateTimeoutRef.current = null
          }
          setDuplicatingSessionId(null)
          setItems([])
          setPending(null)
          resetTurnRunningState()
          setInterrupting(false)
          setTurnTokens(0)
          setSyncWarning(null)
          setProviderDiag([])
          sdkSessionIdRef.current = null
          historyBeforeRef.current = null
          historyExhaustedRef.current = false
          setHistoryExhausted(false)
          shouldLoadHistoryRef.current = false
        }
        setCapabilitiesRefreshing(false)
        // 队列严格按会话隔离：登录通道随后从服务端恢复；公开通道没有持久队列接口，
        // 重连同一评审会话时需保住本页已排队消息，只剔除不属于 Ready 会话的旧项。
        setQueued(previous => (publicWithoutLogin || msg.executionPolicy === 'review-only')
          ? previous.filter(message => message.ownerSessionId === msg.sessionId)
          : [])
        sessionIdRef.current = msg.sessionId
        sessionReadyRef.current = true
        // 公开评审/演示通道没有登录态，也不会把队列写进服务端持久队列表；即使 Ready
        // 声明了 server 调度，这两类通道仍必须由浏览器在本轮结束后释放本地队列。
        reviewOnlyRef.current = channel === 'review' || msg.executionPolicy === 'review-only'
        multiEngineRef.current = msg.multiEngine === true
        setMultiEngine(multiEngineRef.current)
        setReviewOnly(reviewOnlyRef.current)
        serverQueueDispatchRef.current = !publicWithoutLogin && !reviewOnlyRef.current && msg.queueDispatchMode === 'server'
        setSessionId(msg.sessionId)
        const readySocket = wsRef.current
        if (!publicWithoutLogin && channel !== 'consult' && !reviewOnlyRef.current) void listQueuedMessages(msg.sessionId)
          .then(messages => {
            if (wsRef.current !== readySocket || sessionIdRef.current !== msg.sessionId) return
            setQueued(messages.map(message => ({
              deliveryState: message.deliveryState,
              deliveryNote: message.deliveryNote,
              id: message.id,
              ownerSessionId: message.sessionId,
              text: message.text,
              createdAt: message.createdAt,
              attachments: message.attachments,
              displayText: message.displayText,
              developerInstructions: message.developerInstructions,
            })))
          })
          .catch(error => {
            if (wsRef.current === readySocket && sessionIdRef.current === msg.sessionId) {
              if (channel === 'collaboration' && error instanceof ApiError && [401, 403, 404].includes(error.status)) {
                endCollaborationAccess()
                return
              }
              setSyncWarning(`待发送队列恢复失败：${error instanceof Error ? error.message : String(error)}`)
            }
          })
        setState('ready')
        setCollaborationAccessLost(false)
        setErrorMessage(restoredTurnFailureMessage(msg.status, msg.lastTurnFailure?.failure)) // 重连恢复失败摘要，运行状态另行同步
        // 后端数据库是会话权限模式的权威来源；刷新和跨设备切换均以 Ready 为准。
        {
          const restricted = channel === 'consult' || reviewOnlyRef.current
          if (restricted) {
            setModeState('plan')
            modeRef.current = 'plan'
          } else {
            const restoredMode = normalizePermissionModeForEngine(msg.engine ?? 'claude', msg.permissionMode ?? 'default')
            setModeState(restoredMode)
            modeRef.current = restoredMode
          }
          // 「弹窗自动允许」同步给服务端一次：服务端此后自己保管并随每次 resume 回灌 sidecar，
          // 用户切走页面/关掉浏览器也不影响放行，不再需要前端盯着弹窗自动点。
          const savedAutoApprove = restricted || channel === 'collaboration' ? false : loadAutoApprove()
          setAutoApproveState(savedAutoApprove)
          autoApproveRef.current = savedAutoApprove
          if (!restricted && channel !== 'collaboration') {
            sendRaw({
              type: 'setAutoApprove',
              autoApprove: savedAutoApprove && modeRef.current === 'bypassPermissions',
            })
          }
        }
        {
          const fallback = loadCodexOptions(msg.sessionId)
          const options = {
            reasoningEffort: msg.codexReasoningEffort ?? fallback.reasoningEffort,
            speed: msg.codexSpeed ?? fallback.speed,
          }
          setCodexReasoningEffort(options.reasoningEffort)
          setCodexSpeed(options.speed)
          const confirmedClaudeOptions: ClaudeSessionOptions = msg.claudeOptions ?? { effort: 'auto', ultracode: false }
          confirmedClaudeOptionsRef.current = confirmedClaudeOptions
          setClaudeOptionsState(confirmedClaudeOptions)
          setActiveModelConfiguration(msg.activeModelConfiguration ?? null)
          // Ready 也会从历史缓冲回放；恢复显示不能回写参数，否则旧快照会覆盖已保存的选择。
          // 服务端负责恢复引擎参数，只有用户主动 setCodexOptions 才修改会话配置。
        }
        setSlashCommands(msg.slashCommands ?? [])
        setSkills(msg.skills ?? [])
        setSkillDetails(msg.skillDetails ?? [])
        setPlugins(msg.plugins ?? [])
        setAgents(msg.agents ?? [])
        setMcpServers(msg.mcpServers ?? [])
        setCapabilitySource(msg.capabilitySource ?? 'unknown')
        setCapabilityRefreshedAt(msg.capabilityRefreshedAt ?? null)
        setCapabilityErrors(msg.capabilityErrors ?? [])
        setCapabilitiesRefreshing(false)
        // 后台任务快照：切会话/重连那一刻就能查到当时是否还有后台任务在跑，不用等下一次变化事件。
        setBackgroundTasks(msg.backgroundTasks ?? [])
        setOutputStyle(msg.outputStyle ?? null)
        if (msg.engine) setCurrentEngine(msg.engine)
        setCurrentProviderKind(msg.providerKind ?? 'official')
        setCurrentProviderBaseUrl(msg.providerBaseUrl ?? null)
        // 非 Claude CLI 会话无 Claude 模型/slash 清单：进入时清掉上一个 Claude 会话残留的选项，避免误显示。
        // 模型清单在切换/open 时已经清空；ready 不能再清一次。Antigravity 的 models 探测是异步的，
        // 事件可能先于 ready 到达，若在这里清空就会稳定退回“默认模型”。
        if (msg.engine === 'codex' || msg.engine === 'antigravity' || msg.engine === 'trae' || msg.engine === 'zcode' || msg.engine === 'hermes') {
          setSlashCommands([])
          // 新后端由 ready 返回会话持久化模型；旧后端没有该字段时保留当前值，
          // 等随后 models 事件校正，避免每轮 ready 再次清成“默认”。
          if (msg.selectedModel !== undefined) setCurrentModel(msg.selectedModel)
          setAgents([])
          if (msg.engine === 'antigravity' || msg.engine === 'zcode' || msg.engine === 'hermes') {
            setSkills([])
            setSkillDetails([])
            setPlugins([])
            setMcpServers([])
          }
        }
        // RUNNING 必须同时携带服务端当前活动轮次，避免迟到的状态快照把已结束会话重新点亮。
        if (msg.status === 'RUNNING' && msg.activeTurnId) {
          activeTurnIdRef.current = msg.activeTurnId
          applyTurnRunningSignal('serverRunning')
          setQueueCheck(msg.queueCheck?.turnId === msg.activeTurnId ? msg.queueCheck : null)
          if (msg.queueCheck?.turnId === msg.activeTurnId) setQueuePausedReason(null)
        } else if (msg.status && msg.status !== 'RUNNING') {
          applyTurnRunningSignal('terminal', '服务端确认本轮已结束')
          setInterrupting(false)
        }
        if (msg.sdkSessionId || msg.multiEngine) sdkSessionIdRef.current = msg.sdkSessionId
        // 仅 switch / resume 进会话时拉一次历史；新建会话(open，sdkSessionId 为空)不拉
        if (shouldLoadHistoryRef.current && (msg.sdkSessionId || msg.multiEngine || channel === 'review')) {
          shouldLoadHistoryRef.current = false
          loadHistoryRef.current(true)
        } else if (shouldLoadHistoryRef.current) {
          shouldLoadHistoryRef.current = false
          historyNeedsRefreshRef.current = false
          setHistoryLoading(false)
          setHistoryExhausted(true)
          historyExhaustedRef.current = true
        }
        // 自动恢复后重发未处理的用户消息：
        // expectingReadyRef 由 auto-resume 效果置位，表示"下一个 ready 是恢复成功信号"。
        // hasAutoResentRef 置位后，若重发的消息也失败（再次触发 QUERY_FAILED），立即中止，不再循环。
        if (expectingReadyRef.current) {
          expectingReadyRef.current = false
          const pending = pendingResendRef.current
          if (pending && pending.forSessionId === msg.sessionId) {
            pendingResendRef.current = null
            setTimeout(() => { sendRef.current?.(pending.text) }, 300)
          }
        }
        if (duplicateContextSeed) {
          setTimeout(() => {
            sendRef.current?.(duplicateContextSeed!, undefined, '已注入上一 Auth 会话的结构化交接包')
          }, 300)
        }
        break
      case 'assistantDelta':
        if (channel === 'consult') setSyncWarning(previous => previous === '正在核对咨询账号与历史上下文……' ? null : previous)
        // 实打实收到流式内容 = 该会话确凿无疑正在跑，不管此刻 running 之前是什么值都直接点亮——
        // 比 switchTo 的 hintRunning 更可靠：hint 是切会话那一刻的乐观猜测（可能因缓存过期猜错），
        // 这里是"正在发生的事实"，用来自愈任何猜错的场景（包括从没猜过、hint 传了 false 的老路径）。
        if (!applyTurnRunningSignal('runtimeEvidence')) break
        if (turnStartRef.current != null && ttftRef.current == null) {
          ttftRef.current = Date.now() - turnStartRef.current
        }
        setItems(prev => appendAssistantDelta(prev, msg.text, nextId, undefined, msg.engine ?? undefined))
        break
      case 'assistantSnapshot':
        if (!applyTurnRunningSignal('runtimeEvidence')) break
        setItems(prev => applyAssistantSnapshot(prev, msg.text, undefined, msg.engine ?? undefined))
        break
      case 'toolUse':
        if (channel === 'consult') setSyncWarning(previous => previous === '正在核对咨询账号与历史上下文……' ? null : previous)
        if (!applyTurnRunningSignal('runtimeEvidence')) break
        setItems(prev => upsertToolUse(prev, msg, nextId))
        break
      case 'toolResult':
        // 新协议按稳定调用 ID 精确回填；旧 sidecar 没有 ID 时再按名称向后兼容。
        setItems(prev => applyToolResult(prev, msg, nextId))
        break
      case 'permissionRequest':
        setRuntimeRevision(revision => revision + 1)
        setPending({ kind: 'permission', reqId: msg.reqId, toolName: msg.toolName, input: msg.input })
        notifyPrompt('Claude 需要确认权限', `工具 ${msg.toolName} 正在等待你授权`)
        playNotifySound() // 需要操作,无论前后台都响一声
        break
      case 'questionRequest':
        setRuntimeRevision(revision => revision + 1)
        setPending({ kind: 'question', reqId: msg.reqId, questions: msg.questions })
        notifyPrompt('Claude 有问题等你回答', '请回到对话作答')
        playNotifySound()
        break
      case 'decisionResolved':
        setRuntimeRevision(revision => revision + 1)
        // 另一端已处理同一请求（多端同看）→ 关掉本端弹窗
        setPending(prev => (prev && prev.reqId === msg.reqId ? null : prev))
        break
      case 'modeChanged': {
        if (channel === 'consult' || channel === 'review') break
        const next = normalizePermissionModeForEngine(currentEngineRef.current, msg.mode)
        modeRef.current = next
        setModeState(next)
        break
      }
      case 'models':
        setModels(msg.models)
        setCurrentModel(msg.current)
        if (channel === 'review') {
          const defaultModel = msg.models.find(model => model.isDefault)
          if (defaultModel?.defaultReasoningEffort) setCodexReasoningEffort(defaultModel.defaultReasoningEffort)
          setCodexSpeed('default')
        }
        setModelsRefreshing(false) // 收到最新清单：结束「同步中」态
        break
      case 'userMessage':
        // 把本轮用户消息的 SDK transcript uuid 挂到最近一条 user 项上，供异常清理回退
        setItems(prev => {
          for (let i = prev.length - 1; i >= 0; i--) {
            const it = prev[i]
            if (it.kind === 'user' && !it.sdkUuid && !isVoiceTranscriptItem(it)) {
              const copy = prev.slice()
              copy[i] = { ...it, sdkUuid: msg.uuid }
              return copy
            }
          }
          return prev
        })
        break
      case 'sendAccepted':
        updateOutgoing(msg.messageId, 'accepted')
        break
      case 'sharedUserMessage': {
        setItems(prev => {
          if (prev.some(item => item.kind === 'user' && item.sourceMessageId === msg.messageId)) return prev
          if (prev.some(item => item.kind === 'user' && item.id === msg.messageId)) {
            return prev.map(item => item.kind === 'user' && item.id === msg.messageId ? { ...item, author: msg.author } : item)
          }
          return [...prev, { kind: 'user', id: msg.messageId, text: msg.text ?? '', ts: msg.createdAt, author: msg.author,
            attachments: msg.attachments.map(file => ({ name: file.name, path: '', mime: file.mime ?? undefined })) }]
        })
        break
      }
      case 'reviewIntent':
        setItems(prev => prev.map(item => item.kind === 'user' && item.id === msg.messageId
          ? {
              ...item,
              turnId: msg.turnId,
              reviewIntent: {
                sourceMessageId: msg.messageId,
                intent: msg.intent,
                classificationStatus: msg.classificationStatus,
                confidence: msg.confidence,
                reason: msg.reason,
                signals: msg.signals,
                extractedTitle: msg.extractedTitle,
                extractedContent: msg.extractedContent,
              },
            }
          : item))
        break
      case 'forkAnchor':
        predictionAnchorRef.current = msg.anchor
        // 挂到本轮最后一条回答：Claude 是 message UUID，Codex 是 turn ID。
        setItems(prev => {
          for (let i = prev.length - 1; i >= 0; i--) {
            const it = prev[i]
            if (channel === 'consult' && it.kind === 'user') break
            if (it.kind === 'assistant' && !it.forkAnchor) {
              const copy = prev.slice()
              copy[i] = { ...it, forkAnchor: msg.anchor }
              return copy
            }
          }
          return prev
        })
        break
      case 'forked':
        if (onForkedRef.current) {
          onForkedRef.current(msg.sessionId)
          break
        }
        // 分叉完成：切到新会话续跑（旧会话保留）
        switchToRef.current(msg.sessionId)
        // 「清理异常并继续」：分叉后待新会话 ready 时自动补发出错前的用户文本（复用 pendingResend 机制）。
        // 在 switchTo 之后设置；resetForNewSession 保留分叉重发所需的 ref。
        if (forkResendRef.current != null) {
          if (forkResendRef.current.trim()) {
            pendingResendRef.current = { forSessionId: msg.sessionId, text: forkResendRef.current }
            expectingReadyRef.current = true
          }
          forkResendRef.current = null
        }
        break
      case 'replayGap':
        setFollowUpPrediction(null)
        // 重连回放有空洞：中间事件已被服务端缓冲淘汰，本端显示可能不全
        setSyncWarning('部分消息可能未同步（断线较久）。下拉到顶可加载历史，或重进该会话查看完整记录。')
        break
      case 'modelConfiguration':
        setActiveModelConfiguration(msg.activeModelConfiguration)
        break
      case 'turnInfo':
        // 调用诊断：记到列表（最新在前，capped），供第三方会话「调用诊断」区块展示
        setProviderDiag(prev => [{
          id: nextId(),
          requestedModel: msg.requestedModel,
          responseModel: msg.responseModel,
          viaGateway: msg.viaGateway,
          baseUrl: msg.baseUrl,
          transport: msg.transport,
        }, ...prev].slice(0, 30))
        break
      case 'turnProgress':
        setTurnTokens(msg.outputTokens)
        break
      case 'claudePrediction':
      case 'codexPrediction': {
        const prediction = currentFollowUpPrediction(msg.type === 'claudePrediction' ? { ...msg, engine: 'claude' } : msg, {
          sessionId: sessionIdRef.current, sdkSessionId: sdkSessionIdRef.current,
          sourceTurnId: predictionAnchorRef.current, running: turnRunningStateRef.current.running,
          engine: currentEngineRef.current,
        })
        if (prediction) {
          if (!reviewOnlyRef.current) saveFollowUpPrediction(predictionScopeRef.current, prediction.sessionId, prediction)
          setFollowUpPrediction(prediction)
        }
        break
      }
      case 'warning':
        if (msg.code === 'CONSULT_CONTEXT_CONNECTING') {
          setSyncWarning(msg.message)
          break
        }
        if (msg.code === 'INTERRUPT_CLEANUP_PENDING') {
          setInterrupting(false)
          setSyncWarning(INTERRUPT_PENDING_MESSAGE)
          break
        }
        if (msg.code === 'QWEN_MODELS_UNAVAILABLE') setModelsRefreshing(false)
        setItems(prev => [...prev, { kind: 'warning', id: nextId(), code: msg.code, message: msg.message, ts: Date.now() }])
        break
      case 'toolActivity': {
        if (isRunningActivity(msg.status) && !applyTurnRunningSignal('runtimeEvidence')) break
        setItems(prev => applyToolActivity(prev, msg))
        break
      }
      case 'turnActivity': {
        if (isRunningActivity(msg.status) && !applyTurnRunningSignal('runtimeEvidence')) break
        setItems(prev => applyTurnActivity(prev, msg))
        break
      }
      case 'codexActivity': {
        if (isRunningActivity(msg.status) && !applyTurnRunningSignal('runtimeEvidence')) break
        setItems(prev => applyCodexActivity(prev, msg))
        break
      }
      case 'engineEvent': {
        if (msg.eventType === 'engine.status') {
          if (!msg.turnId || settledTurnIdsRef.current.has(msg.turnId)
            || activeTurnIdRef.current && msg.turnId !== activeTurnIdRef.current) break
          // Native idle never closes the turn: only the cleaned-up result can do that.
          setRuntimeRevision(revision => revision + 1)
          break
        }
        // assistant/tool 事件仍由兼容事件渲染，避免迁移期重复展示；这里消费新增的统一状态语义。
        if (msg.eventType === 'subagents.snapshot') {
          const summary = engineSubagentSummary(msg.payload)
          if (summary.running > 0 && !applyTurnRunningSignal('runtimeEvidence')) break
          setItems(prev => applySubagentSnapshot(prev, msg, summary))
        } else if (msg.eventType === 'engine.connection') {
          setItems(prev => [...prev, engineConnectionItem(msg)])
        }
        break
      }
      case 'queueCheck':
        if (settledTurnIdsRef.current.has(msg.turnId)) break
        queueReleaseSessionRef.current = null
        setQueuePausedReason(null)
        setPending(null)
        activeTurnIdRef.current = msg.turnId
        applyTurnRunningSignal('turnStarted')
        setQueueCheck({ turnId: msg.turnId, attempt: msg.attempt, maxAttempts: msg.maxAttempts })
        setInterrupting(false)
        break
      case 'result': {
        const card = { kind: 'result' as const, id: nextId(), stopReason: msg.stopReason, traceId: msg.traceId,
          turnId: msg.turnId, sourceMessageId: msg.sourceMessageId, failure: msg.failure, ts: msg.occurredAt ?? Date.now(), usage: normalizeUsage(msg.usage) }
        if (msg.replayed && msg.turnId && activeTurnIdRef.current !== msg.turnId) {
          // 咨询可能只收到发送回执就断线，此时仍可用服务端回传的原问题 ID 核对本轮终态。
          const sent = msg.sourceMessageId ? outgoingRecordsRef.current.get(msg.sourceMessageId) : undefined
          const currentConsultSend = channel === 'consult' && !activeTurnIdRef.current
            && sent?.kind === 'send' && sent.accepted && sent.sessionId === sessionIdRef.current
            && sent.scope === recordScopeRef.current
          if (!currentConsultSend) {
            setItems(prev => insertTurnCard(prev, card))
            break
          }
        }
        if (msg.turnId && (settledTurnIdsRef.current.has(msg.turnId)
          || activeTurnIdRef.current && activeTurnIdRef.current !== msg.turnId)) break
        if (msg.turnId) {
          settledTurnIdsRef.current.add(msg.turnId)
          if (settledTurnIdsRef.current.size > 128) {
            settledTurnIdsRef.current.delete(settledTurnIdsRef.current.values().next().value!)
          }
        }
        activeTurnIdRef.current = null
        setSyncWarning(previous => previous === INTERRUPT_PENDING_MESSAGE || previous === '正在核对咨询账号与历史上下文……' ? null : previous)
        applyTurnRunningSignal('terminal', '本轮已返回最终结果')
        setInterrupting(false)
        setPending(null)
        const completedSuccessfully = isSuccessfulTurnCompletion(msg.stopReason)
        for (const [id, record] of outgoingRecordsRef.current) {
          if (record.sessionId === sessionIdRef.current && record.scope === recordScopeRef.current && record.kind !== 'queue'
            && (!completedSuccessfully || record.accepted)) {
            updateOutgoing(id, completedSuccessfully ? 'settled' : 'failed', completedSuccessfully ? undefined : `本轮未正常完成（${msg.stopReason}），重发前请先核对实际执行结果。`)
            outgoingRecordsRef.current.delete(id)
          }
        }
        queueReleaseSessionRef.current = !serverQueueDispatchRef.current && completedSuccessfully
          ? sessionIdRef.current : null
        setQueuePausedReason(completedSuccessfully ? null
          : msg.stopReason === 'task_confirmation_required' ? '原任务等待你确认方案或授权，待发送消息已暂停。'
            : msg.stopReason === 'task_incomplete' ? '原任务未完成，待发送消息已暂停。请核对剩余事项。'
              : msg.stopReason === 'user_paused' ? '你已暂停自动发送；核对后可手动继续。'
                : '上一轮结果待核对，待发送消息已暂停。')
        setQueueReleaseVersion(version => version + 1)
        const latencyMs = turnStartRef.current != null ? Date.now() - turnStartRef.current : undefined
        const ttftMs = ttftRef.current ?? undefined
        turnStartRef.current = null
        ttftRef.current = null
        setItems(prev => insertTurnCard(prev, { ...card, latencyMs, ttftMs }))
        // Claude 回复完成:仅当页面不在前台时响一声,避免你正盯着看时反复叮咚
        if (typeof document !== 'undefined' && document.hidden) playNotifySound()
        break
      }
      case 'autopilotState':
        window.dispatchEvent(new CustomEvent('claude-chat:autopilot-state', { detail: msg.state }))
        break
      case 'autopilotDashboardChanged':
        window.dispatchEvent(new CustomEvent('claude-chat:autopilot-changed', { detail: msg }))
        break
      case 'queueDispatched': {
        const queuedRecord = outgoingRecordsRef.current.get(msg.messageId)
        if (queuedRecord) { queuedRecord.kind = 'send'; updateOutgoing(msg.messageId, 'accepted') }
        activeTurnIdRef.current = null
        setQueueCheck(null)
        queueReleaseSessionRef.current = null
        setQueuePausedReason(null)
        setQueued(prev => prev.filter(message => message.id !== msg.messageId))
        const attachments = msg.attachments?.map(attachment => ({
          name: attachment.name,
          path: attachment.path ?? '',
          mime: attachment.mime ?? undefined,
          url: attachment.path && attachment.mime?.startsWith('image/')
            ? `/api/claude-chat/attachments/file?path=${encodeURIComponent(attachment.path)}`
            : undefined,
        }))
        setItems(prev => {
          const id = `queued-user-${msg.messageId}`
          if (prev.some(item => item.kind === 'user' && item.sourceMessageId === msg.messageId)) return prev
          if (prev.some(item => item.id === id || item.id === msg.messageId)) {
            return msg.author ? prev.map(item => item.kind === 'user' && (item.id === id || item.id === msg.messageId)
              ? { ...item, author: msg.author ?? undefined } : item) : prev
          }
          const displayText = msg.displayText?.trim()
          return [...prev, { kind: 'user', id, text: msg.text,
            displayText: displayText && displayText !== msg.text ? displayText : undefined,
            ts: msg.createdAt, attachments: attachments?.length ? attachments : undefined, author: msg.author ?? undefined }]
        })
        turnStartRef.current = Date.now()
        ttftRef.current = null
        setTurnTokens(0)
        applyTurnRunningSignal('turnStarted')
        setInterrupting(false)
        break
      }
      case 'interruptState':
        setRuntimeRevision(revision => revision + 1)
        setInterrupting(msg.active && (msg.outcome === 'requested'
          || msg.outcome === 'accepted' || msg.outcome === 'correcting'))
        break
      case 'error':
        if (msg.code === 'SESSION_STATE_UNCONFIRMED' && msg.sourceMessageId && !msg.turnId) {
          const id = msg.sourceMessageId
          const reason = channel === 'collaboration' ? '这条消息尚未发送，请稍后重试。' : msg.message
          updateOutgoing(id, 'failed', reason)
          outgoingRecordsRef.current.delete(id)
          const ts = msg.occurredAt ?? Date.now()
          setItems(prev => markRejectedSend(prev, id, reason, ts))
          if (optimisticSendIdRef.current === id) {
            optimisticSendIdRef.current = null
            turnRunningStateRef.current = { running: false, terminal: false }
            setRunning(false)
            setRuntimeRevision(revision => revision + 1)
          }
          break
        }
        if (msg.turnId && channel !== 'collaboration') {
          const card = { kind: 'error' as const, id: nextId(), turnId: msg.turnId, sourceMessageId: msg.sourceMessageId,
            code: msg.code, message: msg.message, ts: msg.occurredAt ?? Date.now() }
          setItems(prev => insertTurnCard(prev, card))
          if (msg.replayed && activeTurnIdRef.current !== msg.turnId) break
        }
        for (const [id, record] of outgoingRecordsRef.current) {
          if (record.sessionId === sessionIdRef.current && record.scope === recordScopeRef.current && record.kind !== 'queue'
            && (msg.terminal !== false || ['TURN_BUSY', 'SYSTEM_UPDATING', 'SEND_STATUS_UNCONFIRMED', 'SIDECAR_DOWN', 'STEER_UNAVAILABLE'].includes(msg.code))) {
            updateOutgoing(id, 'failed', `本次发送或引擎调用出现异常（${msg.code}），请核对执行结果后再发送。`)
            outgoingRecordsRef.current.delete(id)
          }
        }
        if (intentRef.current?.kind === 'open' && !sessionIdRef.current) {
          failOpen(msg.message || '会话创建失败，请重试。')
        }
        if (engineSwitchingRef.current && ['ENGINE_HANDOFF_FAILED', 'ENGINE_HANDOFF_UNAVAILABLE', 'ENGINE_HANDOFF_BUSY',
          'ENGINE_UNAVAILABLE', 'PROVIDER_UNSUPPORTED', 'ENGINE_UNSUPPORTED', 'MULTI_ENGINE_UNSUPPORTED', 'COMMAND_FAILED', 'SESSION_NOT_FOUND'].includes(msg.code)) {
          engineSwitchingRef.current = false
          setEngineSwitching(false)
          setSyncWarning(null)
        }
        setSyncWarning(previous => previous === '正在核对咨询账号与历史上下文……' ? null : previous)
        if (msg.code === 'CLAUDE_OPTIONS_INVALID' || msg.code === 'CLAUDE_OPTIONS_UNSUPPORTED' || msg.code === 'COMMAND_FAILED') {
          setClaudeOptionsState(confirmedClaudeOptionsRef.current)
        }
        if (msg.terminal !== false && msg.code !== 'CLAUDE_OPTIONS_UNSUPPORTED') {
          setSyncWarning(previous => previous === INTERRUPT_PENDING_MESSAGE ? null : previous)
          applyTurnRunningSignal('terminal', '本轮因终态错误结束')
          setInterrupting(false)
          queueReleaseSessionRef.current = null
          setQueuePausedReason('上一轮发生终态错误，待发送消息已暂停；请确认后手动继续。')
        }
        if (duplicateSourceRef.current && !configurationCopyRef.current) {
          setDuplicationOperation(previous => previous ? { ...previous, phase: 'error', message: msg.message } : null)
          duplicateSourceRef.current = null
          duplicateContextSeedRef.current = null
          duplicateSentRef.current = false
          if (duplicateTimeoutRef.current != null) {
            window.clearTimeout(duplicateTimeoutRef.current)
            duplicateTimeoutRef.current = null
          }
          setDuplicatingSessionId(null)
          intentRef.current = sessionIdRef.current
            ? { kind: 'attach', sessionId: sessionIdRef.current, lastEventSeq: lastSeqRef.current }
            : null
          setErrorMessage(`复制会话失败：${msg.message}`)
        }
        if (msg.code === 'CAPABILITIES_UNAVAILABLE') setCapabilitiesRefreshing(false)
        if (channel === 'collaboration') {
          setErrorMessage(msg.code === 'SESSION_FORBIDDEN'
            ? '此操作不在共享权限内。你可以继续阅读，或联系分享人核对授权。'
            : '这次操作未能完成。请先查看消息是否已送达，再决定是否重试。')
          break
        }
        // 同一条错误连续重复时不再追加：像前后端版本不一致导致的 BAD_MESSAGE，会随每次
        // 开关切换/重连反复触发，逐条堆进消息流会把真正的对话内容顶没。保留第一条即可。
        if (!msg.turnId) setItems(prev => {
          const last = prev[prev.length - 1]
          if (last && last.kind === 'error' && last.code === msg.code && last.message === msg.message) {
            return prev
          }
          return [...prev, { kind: 'error', id: nextId(), code: msg.code, message: msg.message, ts: Date.now() }]
        })
        if (msg.code === 'SIDECAR_DOWN') {
          setErrorMessage(msg.message)
        }
        break
      case 'backgroundTasks':
        setRuntimeRevision(revision => revision + 1)
        // 全量快照，REPLACE 语义：直接覆盖，不用配对开始/结束事件。
        setBackgroundTasks(msg.tasks)
        break
      case 'pendingSessions':
        // 全局跨会话待答快照（REPLACE 语义）：连接级 seq=0，始终覆盖。
        setPendingSessions(msg.sessions)
        break
    }
  }, [clearOpenTimeout, endCollaborationAccess, failOpen])

  const flushIntent = useCallback(() => {
    const intent = intentRef.current
    if (!intent) return
    if (intent.kind === 'open') {
      if (openSentRef.current) return
      openSentRef.current = sendRaw({
        type: 'open',
        cwd: intent.cwd,
        title: intent.title,
        model: intent.model,
        mode: intent.mode,
        engine: intent.engine,
        apiBaseUrl: intent.apiBaseUrl,
        authToken: intent.authToken,
        providerProfileId: intent.providerProfileId,
        multiEngine: intent.multiEngine,
        codexHome: intent.codexHome,
        codexReasoningEffort: intent.codexReasoningEffort,
        codexSpeed: intent.codexSpeed,
        consultEvidenceSystems: intent.consultEvidenceSystems,
      })
    } else if (intent.kind === 'switch') sendRaw({ type: 'switchSession', sessionId: intent.sessionId })
    else if (intent.kind === 'duplicate') {
      // 复制是写操作；请求已经发送时，断线重连不能再次创建副本。
      if (!duplicateSentRef.current) duplicateSentRef.current = sendRaw({
        type: 'duplicateSession',
        sourceSessionId: intent.sourceSessionId,
        codexHome: intent.codexHome,
        reuseAuthSession: intent.reuseAuthSession,
      })
    }
    else if (intent.kind === 'resumeHistory') sendRaw({ type: 'resumeHistory', sdkSessionId: intent.sdkSessionId, cwd: intent.cwd })
    else if (intent.kind === 'resumeCurrent') sendRaw({ type: 'resumeCurrent', sessionId: intent.sessionId })
    else sendRaw({ type: 'attach', sessionId: intent.sessionId, lastEventSeq: intent.lastEventSeq })
  }, [sendRaw])

  // 断线期间发出的用户消息排这里，重连 attach 后自动补发，避免静默丢失 + “思考中”卡死
  const pendingSendsRef = useRef<{
    messageId: string
    text: string
    attachments?: Attachment[]
    developerInstructions?: string
    assistant?: AssistantMessageEnvelope
  }[]>([])

  const flushPendingSends = useCallback(() => {
    if (pendingSendsRef.current.length === 0) return
    const queue = pendingSendsRef.current
    pendingSendsRef.current = [] // 先清空再发，防多连接竞态下重复补发
    for (const m of queue) {
      sendRaw({
        type: 'send',
        text: m.text,
        attachments: m.attachments,
        developerInstructions: m.developerInstructions,
        assistant: m.assistant,
        messageId: m.messageId,
      })
    }
  }, [sendRaw])

  /**
   * 反复握手前即断时，问后端一次「凭证还认不认」，据实处置：
   * - expired：确实失效 → 停重连、清 token、弹登录框（这才是唯一该打扰用户的场景）
   * - unreachable：断网 / 后端没起 → 什么都不做，保留 token，继续按退避重连，网络回来自然接上
   * - valid：凭证没问题，握手失败另有原因（后端重启中等）→ 同样继续重连
   *
   * 计数器清零是关键：不清的话下一次 close 又会立刻满足阈值，断网期间会反复打探针。
   */
  const confirmAuthOrKeepRetrying = useCallback(() => {
    if (probingRef.current) return
    probingRef.current = true
    authFailRef.current = 0
    const rejectedToken = getToken()
    void (async () => {
      const result = await probeAuth(rejectedToken)
      if (result !== 'expired') {
        pushDebug('conn', 'auth-probe', `握手反复失败，但凭证探针返回 ${result}：判为网络问题，保留登录态继续重连`)
        return
      }
      if (getToken() !== rejectedToken) {
        pushDebug('conn', 'auth-probe-stale', '鉴权探针返回时凭证已更新，忽略旧探针结果')
        return
      }

      // 后端明确拒绝 access token 后只恢复一次。跨窗口锁内会复查 rejectedToken；若别的窗口已刷新则直接复用。
      await ensureFreshToken(true, rejectedToken)
      if (!getToken()) {
        gaveUpRef.current = true
        const message = '登录已过期或凭证失效，请重新登录后重试。'
        if (intentRef.current?.kind === 'open') failOpen(message)
        else { setState('error'); setErrorMessage(message) }
        return
      }

      const recoveredToken = getToken()
      if (recoveredToken === rejectedToken) {
        // 锁等待超时、网络失败或服务端 5xx 都可能让刷新延后；旧 access 仍在时只能继续退避，不能据此清空共享登录态。
        pushDebug('conn', 'auth-recovery-deferred', '本轮未取得新凭证，保留登录态继续退避重连')
        return
      }
      const recovered = await probeAuth(recoveredToken)
      if (recovered !== 'expired') {
        pushDebug('conn', 'auth-recovered', `鉴权恢复结果 ${recovered}：保留登录态继续重连`)
        return
      }
      if (getToken() !== recoveredToken) {
        pushDebug('conn', 'auth-recovery-stale', '恢复探针返回时凭证已更新，忽略旧探针结果')
        return
      }
      gaveUpRef.current = true
      const message = '登录已过期或凭证失效，请重新登录后重试。'
      if (intentRef.current?.kind === 'open') failOpen(message)
      else { setState('error'); setErrorMessage(message) }
      logout()
      emitSessionExpired()
    })().finally(() => {
      probingRef.current = false
    })
  }, [failOpen])

  // 用新鲜 token 真正建 WS（已确保 token 续期、并发守卫已置位）。
  const openSocket = useCallback(() => {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    // WS 握手无法带 Authorization 头，通过 access_token 查询参数鉴权：
    // Vibe Coding 走 admin 通道校验 ADMIN；业务咨询走 consult 通道，只要求有效登录用户。
    // demo 通道公开免鉴权（路由不挂拦截器），不带 token。
    const token = publicWithoutLogin ? null : getToken()
    const query = new URLSearchParams()
    if (token) query.set('access_token', token)
    if (channel === 'prd-dev' && prdSessionId) query.set('prd_session_id', prdSessionId)
    if (channel === 'review' && reviewToken) query.set('review_token', reviewToken)
    if (channel === 'collaboration' && collaborationSessionId) query.set('session_id', collaborationSessionId)
    const qs = query.size ? `?${query.toString()}` : ''
    const path = demo
      ? '/api/claude-chat/demo/ws'
      : channel === 'collaboration' ? '/api/claude-chat/collaboration/ws'
      : channel === 'review'
        ? '/api/claude-chat/review/ws'
        : channel === 'consult'
        ? '/api/claude-chat/consult/ws'
        : channel === 'prd-dev'
          ? '/api/claude-chat/prd-dev/ws'
          : '/api/claude-chat/ws'
    const url = `${proto}//${window.location.host}${path}${qs}`
    setState('connecting')
    openedRef.current = false // 新一次尝试：先假定未连上，onopen 置真
    const ws = new WebSocket(url)
    wsRef.current = ws

    ws.onopen = () => {
      if (wsRef.current !== ws) return
      reconnectAttemptsRef.current = 0 // 连上即清零退避，下次断线从最短间隔重来
      openedRef.current = true
      authFailRef.current = 0 // 成功握手即清鉴权失败计数
      pushDebug('conn', 'open', `WS 已连接 ${path}`)
      flushIntent()
      flushPendingSends()
    }
    ws.onmessage = ev => {
      if (wsRef.current !== ws) return
      let msg: ServerMessage
      try {
        msg = JSON.parse(ev.data)
      } catch {
        return
      }
      // 调试模式：捕获每条到达的原始报文（node sidecar 事件经后端转发），供「调试模式」弹框查看
      if (voiceChannel.handle(msg)) return
      pushDebug('recv', msg.type, typeof ev.data === 'string' ? ev.data : String(ev.data), (msg as { seq?: number }).seq)
      applyEvent(msg, channel, publicWithoutLogin)
    }
    ws.onerror = () => {
      if (wsRef.current !== ws) return
      if (intentRef.current?.kind === 'open') return // 等待 close 或创建超时判定本次结果
      setState('error')
      setErrorMessage(channel === 'collaboration' ? '连接中断，正在尝试恢复。请保留草稿。' : 'WebSocket 连接出错')
      pushDebug('conn', 'error', 'WebSocket 连接出错')
    }
    ws.onclose = event => {
      // 切换 ADMIN / PRD 开发通道时，旧 socket 的 close 可能晚于新 socket 建立；
      // 旧回调不能清掉新连接或按旧会话再次发起重连。
      if (wsRef.current !== ws) return
      wsRef.current = null
      pushDebug('conn', 'close', `WS 关闭（openedThisAttempt=${openedRef.current}）`)
      if (manualCloseRef.current) return
      if (intentRef.current?.kind === 'open' && openSentRef.current) {
        failOpen('连接已断开，尚未确认创建结果。请先查看会话列表，再决定是否重试。')
        return
      }
      if (channel === 'collaboration' && event?.code === 4003) {
        endCollaborationAccess()
        return
      }
      const openedThisAttempt = openedRef.current
      // 「握手前就被关」+ 本地有 token：只当作「可能是鉴权被拒」的线索去核实，不当判据。
      // 曾经的假设是「同源下网络抖动通常能完成握手，反复未 OPEN 即关几乎只可能是鉴权被拒」——
      // 断网场景下这不成立：手机切网/断流时每次都连不上，攒够 3 次就把有效 token 清了、弹登录框。
      // 浏览器已知处于离线状态：连不上是必然的，与凭证无关，不计入鉴权失败。
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false
      if (!publicWithoutLogin && !offline && !openedThisAttempt && getToken()) {
        const f = (authFailRef.current += 1)
        if (f >= 3) {
          // 到阈值只说明「反复握手前就断」，**不足以判定登录失效**：握手被 403 拒和网线拔了，
          // onclose 拿到的都是 code 1006，浏览器不暴露握手的 HTTP 状态。所以这里不再直接 logout，
          // 而是发一个带鉴权的探针请求让后端裁决，拿到真 401/403 才停重连并弹登录框。
          confirmAuthOrKeepRetrying()
        }
      }
      // 非主动关闭且仍有会话上下文：自动重连并回放 intent，按指数退避避免死循环刷屏。
      // 首次 open 在 Ready 前还没有 sessionId，必须依赖待执行 intent 重连，否则一次握手失败就永久关闭。
      // demo 会话随 WS 断开即被服务端销毁，重连 attach 已无意义；只置 closed。
      const reconnectSessionId = sessionIdRef.current
      const shouldReconnect = shouldReconnectSocket({
        demo,
        hasSessionId: reconnectSessionId != null,
        hasPendingIntent: intentRef.current != null,
      })
      if (shouldReconnect) {
        if (reconnectSessionId) {
          intentRef.current = { kind: 'attach', sessionId: reconnectSessionId, lastEventSeq: lastSeqRef.current }
        }
        setState('closed')
        const n = (reconnectAttemptsRef.current += 1)
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(n, 5)) + Math.floor(Math.random() * 500)
        if (reconnectTimerRef.current != null) window.clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = window.setTimeout(() => {
          reconnectTimerRef.current = null
          connect()
        }, delay)
      } else {
        setState(previous => previous === 'error' && !sessionIdRef.current ? 'error' : 'closed')
      }
    }
  }, [applyEvent, failOpen, flushIntent, flushPendingSends, demo, channel, prdSessionId, reviewToken, collaborationSessionId, publicWithoutLogin, confirmAuthOrKeepRetrying, endCollaborationAccess])

  const connect = useCallback(() => {
    // 幂等：已有在连/已连的 socket，或正处于「续期+建连」异步窗口时，不再叠一条。
    // 否则 mount 的 connect() 与 auto-open 的 switchTo()→connect() 会并发各建一条 WS，
    // 两条都被加为服务端 viewer 且共用同一 hook，每条事件被 applyEvent 投递两次 → 消息/结束标记翻倍。
    const existing = wsRef.current
    if (existing && (existing.readyState === WebSocket.CONNECTING || existing.readyState === WebSocket.OPEN)) {
      return
    }
    if (connectingRef.current) return
    // 登录失效只影响需要登录的通道；demo / 公开评审使用各自 capability，不能被本机登录态拦住。
    if (!publicWithoutLogin && gaveUpRef.current) {
      if (intentRef.current?.kind === 'open') failOpen('登录已失效，请重新登录后重试。')
      else setState('error')
      return
    }
    connectingRef.current = true
    const connectionGeneration = connectionGenerationRef.current
    setState('connecting')
    // demo 与公开评审都免登录：前者由沙箱约束，后者由 review_token capability 约束。
    // 这里必须跳过 access token 续期，否则从未登录过的新浏览器打不开本应公开的评审链接。
    if (publicWithoutLogin) {
      connectingRef.current = false
      if (manualCloseRef.current) return
      const cur = wsRef.current
      if (cur && (cur.readyState === WebSocket.CONNECTING || cur.readyState === WebSocket.OPEN)) return
      openSocket()
      return
    }
    // 常规建连只按过期时间刷新；握手失败不能区分鉴权拒绝和网络故障，禁止在这里强制轮换 token。
    // 服务端明确返回 401/403 后的恢复性刷新由 confirmAuthOrKeepRetrying 单独协调。
    ensureFreshToken().finally(() => {
      if (connectionGenerationRef.current !== connectionGeneration) return
      connectingRef.current = false
      if (manualCloseRef.current) return
      const cur = wsRef.current
      if (cur && (cur.readyState === WebSocket.CONNECTING || cur.readyState === WebSocket.OPEN)) return
      // 无 token：停止重连（防僵尸循环）。注意此处不主动弹登录——未登录用户（从没有 token）不该被打扰；
      // 真正的「登录失效」弹框由 ensureFreshToken 的 refresh 失败、onclose 反复握手被拒、HTTP 401 触发。
      // 登录后由 sessionToken 变化的 effect 自动恢复重连。
      if (!getToken()) {
        gaveUpRef.current = true
        if (intentRef.current?.kind === 'open') failOpen('未登录或登录已过期，请登录后重试。')
        else {
          setState('error')
          setErrorMessage('未登录或登录已过期，请登录后重试。')
        }
        return
      }
      openSocket()
    })
  }, [failOpen, openSocket, publicWithoutLogin])

  // 通道切换必须在页面的普通 effect（例如“开始开发”handoff）之前完成清理。
  // 否则 handoff 会把 open/send 发给上一条仍处于 OPEN 的 ADMIN socket，形成已创建但未绑定 PRD 的孤儿会话。
  useLayoutEffect(() => {
    manualCloseRef.current = false
    if (autoConnect) connect()
    return () => {
      manualCloseRef.current = true
      connectionGenerationRef.current += 1
      connectingRef.current = false
      if (reconnectTimerRef.current != null) {
        window.clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      wsRef.current?.close()
      wsRef.current = null
      clearOpenTimeout()
      if (intentRef.current?.kind === 'open') intentRef.current = null
      configurationCopyRef.current = null
      if (duplicateTimeoutRef.current != null) {
        window.clearTimeout(duplicateTimeoutRef.current)
        duplicateTimeoutRef.current = null
      }
    }
  }, [autoConnect, clearOpenTimeout, connect])

  /**
   * 网络恢复即刻重连，不等退避到点。
   *
   * 退避上限 30s，断网久了恢复后最坏要干等半分钟——而 online 事件本身就是「可以连了」的确定信号，
   * 没有理由不用。同时清零退避计数（这一轮失败是断网造成的，不该让下一次重连继承长延迟）
   * 与鉴权失败计数（那几次 close 全是网络原因，不能算在凭证头上）。
   */
  useEffect(() => {
    if (publicWithoutLogin) return
    const onOnline = () => {
      if (manualCloseRef.current || gaveUpRef.current) return // 已卸载 / 已确认登录失效，不掺和
      if (reconnectTimerRef.current != null) {
        window.clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      reconnectAttemptsRef.current = 0
      authFailRef.current = 0
      pushDebug('conn', 'online', '网络恢复，立即重连（跳过退避等待）')
      connect() // 自身幂等：已有 CONNECTING/OPEN 的 socket 时直接返回
    }
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [connect, publicWithoutLogin])

  // 登录恢复：之前因登录失效放弃重连后，一旦重新拿到 token（用户在全局登录框登录成功），
  // 清掉放弃标记与失败计数，重新建连。demo 通道无鉴权，不参与。
  useEffect(() => {
    if (publicWithoutLogin) return
    if (gaveUpRef.current && sessionToken) {
      gaveUpRef.current = false
      authFailRef.current = 0
      reconnectAttemptsRef.current = 0
      setErrorMessage(null)
      connect()
    }
  }, [sessionToken, connect, publicWithoutLogin])

  const resetForNewSession = () => {
    clearOpenTimeout()
    openSentRef.current = false
    engineSwitchingRef.current = false
    setEngineSwitching(false)
    setFollowUpPrediction(null)
    predictionAnchorRef.current = null
    verifiedPredictionHistoryRef.current = null
    // 旧协议的文本/工具事件没有会话 ID；连接本身必须属于唯一的会话选择。
    // 先使旧回调失效，再关闭观察连接，不停止服务端正在运行的任务。
    const previousSocket = wsRef.current
    wsRef.current = null
    connectionGenerationRef.current += 1
    connectingRef.current = false
    if (reconnectTimerRef.current != null) {
      window.clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    previousSocket?.close()
    sessionReadyRef.current = false
    pendingSendsRef.current = []
    outgoingRecordsRef.current.clear()
    duplicateSourceRef.current = null
    configurationCopyRef.current = null
    duplicateContextSeedRef.current = null
    duplicateSentRef.current = false
    if (duplicateTimeoutRef.current != null) {
      window.clearTimeout(duplicateTimeoutRef.current)
      duplicateTimeoutRef.current = null
    }
    setDuplicatingSessionId(null)
    setDuplicationOperation(null)
    setItems([])
    setPending(null)
    setQueued([])
    setBackgroundTasks([])
    queueReleaseSessionRef.current = null
    serverQueueDispatchRef.current = false
    setQueuePausedReason(null)
    confirmedClaudeOptionsRef.current = { effort: 'auto', ultracode: false }
    setClaudeOptionsState(confirmedClaudeOptionsRef.current)
    resetTurnRunningState()
    setInterrupting(false)
    setTurnTokens(0)
    setErrorMessage(null)
    setSyncWarning(null)
    setProviderDiag([])
    // 注意：不要在此无条件清 models/slashCommands。Claude 的 supportedModels 在 sidecar 端
    // 是 modelsFetched 缓存的（仅首轮取一次），清了 resume 不会再发 → Claude 模型组永久消失。
    // 改为在 Ready 处理里「仅当引擎为 Codex 时」清空（Codex 无模型/命令清单），见 applyEvent。
    lastSeqRef.current = 0
    sdkSessionIdRef.current = null
    historyBeforeRef.current = null
    historyRequestIdRef.current += 1
    historyRequestRef.current = null
    setHistoryLoading(false)
    setHistoryError(null)
    historyNeedsRefreshRef.current = false
    historyExhaustedRef.current = false
    setHistoryExhausted(false)
    setCurrentProviderKind('official')
    setCurrentProviderBaseUrl(null)
  }

  const open = useCallback((cwd: string, model?: string, m?: PermissionMode, engine?: Engine, provider?: {
    apiBaseUrl?: string
    authToken?: string
    providerProfileId?: string
    multiEngine?: boolean
    codexHome?: string
    codexReasoningEffort?: CodexReasoningEffort
    codexSpeed?: CodexSpeed
    consultEvidenceSystems?: string[]
  }, title?: string) => {
    resetForNewSession()
    shouldLoadHistoryRef.current = false
    cwdRef.current = cwd
    sessionIdRef.current = null
    setSessionId(null)
    if (m) setModeState(m)
    setCurrentEngine(engine ?? 'claude') // 乐观：新建即按所选引擎，Ready 回来再确认
    // 原生目录各自加载，新建先清除旧引擎模型/命令，避免空窗期串用。
    if (engine !== 'claude') { setModels([]); setSlashCommands([]); setCurrentModel(null) }
    const apiBaseUrl = provider?.apiBaseUrl
    const authToken = provider?.authToken
    const providerProfileId = provider?.providerProfileId
    setCurrentProviderKind(apiBaseUrl ? 'thirdParty' : 'official')
    setCurrentProviderBaseUrl(apiBaseUrl ?? null)
    const codexHome = provider?.codexHome
    const codexReasoningEffort = provider?.codexReasoningEffort
    const codexSpeed = provider?.codexSpeed
    const consultEvidenceSystems = provider?.consultEvidenceSystems
    intentRef.current = {
      kind: 'open',
      cwd,
      title,
      model,
      mode: m,
      engine,
      apiBaseUrl,
      authToken,
      providerProfileId,
      multiEngine: provider?.multiEngine,
      codexHome,
      codexReasoningEffort,
      codexSpeed,
      consultEvidenceSystems,
    }
    openTimeoutRef.current = window.setTimeout(() => {
      const sent = openSentRef.current
      failOpen(sent ? '等待会话创建确认超时。请先查看会话列表，再决定是否重试。'
        : '连接超时，会话创建请求尚未发送。请检查连接后重试。')
    }, engine === 'deepseekHarness' ? 120_000 : 50_000) // 覆盖 Sidecar 建连与 DeepSeek 冷启动目录回传。
    connect()
  }, [connect, failOpen])

  const switchTo = useCallback((sid: string, hintRunning = false) => {
    if (channel === 'collaboration' && sid !== collaborationSessionId) return
    reportVibeEntry('session_switch', 'start', sid)
    resetForNewSession()
    if (channel === 'consult') setState('connecting')
    shouldLoadHistoryRef.current = true
    cwdRef.current = '' // 无 cwd，后端按 sdkSessionId 跨目录定位 transcript
    sessionIdRef.current = sid
    setSessionId(sid)
    const cached = channel !== 'review' && channel !== 'collaboration' && !demo
      ? recentHistoryRef.current.get(sessionToken, sid) : undefined
    if (cached) {
      setItems(cached.items)
      historyBeforeRef.current = cached.nextBefore
      setSyncWarning('正在更新最近消息，当前显示本页缓存')
    }
    historyNeedsRefreshRef.current = true
    setHistoryLoading(true)
    // 普通已登记会话按服务端身份读取，不再串行等待引擎 ready。
    // 公开评审、咨询和原生历史导入仍沿用各自的连接及授权流程。
    if (channel === 'admin' && !demo) {
      shouldLoadHistoryRef.current = false
      loadHistoryRef.current(true)
    }
    // 刷新/切回时若已知该会话仍在回答（会话列表 status=RUNNING），乐观置位 running，
    // 让输入区立刻显示「中断」而非「发送」；随后 Ready 的 status 会校正（本轮已结束则回落发送）。
    if (hintRunning) applyTurnRunningSignal('serverRunning')
    intentRef.current = { kind: 'switch', sessionId: sid }
    if (!sendRaw({ type: 'switchSession', sessionId: sid })) connect()
  }, [channel, collaborationSessionId, demo, sessionToken, sendRaw, connect])

  const duplicateSession = useCallback((sourceSessionId: string, codexHome?: string, contextSeed?: string) => {
    if (duplicateSourceRef.current) return
    const reuseAuthSession = !!contextSeed?.trim()
    duplicateSourceRef.current = sourceSessionId
    duplicateContextSeedRef.current = contextSeed?.trim() || null
    setDuplicatingSessionId(sourceSessionId)
    setDuplicationOperation({ sourceSessionId, authSwitch: reuseAuthSession, phase: 'pending' })
    setErrorMessage(null)
    if (!reuseAuthSession) {
      const operation = {}
      configurationCopyRef.current = operation
      void copySessionConfiguration(sourceSessionId).then(result => {
        if (configurationCopyRef.current !== operation) return
        // 配置已提交即可确认成功；引擎连接失败不改写复制结果。
        switchToRef.current?.(result.targetSessionId)
        setDuplicationOperation({ sourceSessionId, authSwitch: false, phase: 'success', targetSessionId: result.targetSessionId })
        acknowledgeSessionCopy(result)
      }).catch(error => {
        if (configurationCopyRef.current !== operation) return
        const rejected = isCopyRejected(error)
        const message = rejected ? (error instanceof Error ? error.message : '复制请求被拒绝')
          : '暂时无法确认复制结果，已保留请求编号。点击“继续核对”会查询同一请求，不会重复创建副本。'
        setDuplicationOperation({ sourceSessionId, authSwitch: false, phase: rejected ? 'error' : 'unknown', message })
        duplicateSourceRef.current = null
        configurationCopyRef.current = null
        setDuplicatingSessionId(null)
      })
      return
    }
    intentRef.current = { kind: 'duplicate', sourceSessionId, codexHome, contextSeed, reuseAuthSession }
    duplicateSentRef.current = sendRaw({ type: 'duplicateSession', sourceSessionId, codexHome, reuseAuthSession })
    if (!duplicateSentRef.current) connect()
    duplicateTimeoutRef.current = window.setTimeout(() => {
      if (duplicateSourceRef.current !== sourceSessionId) return
      duplicateTimeoutRef.current = null
      const message = '尚未收到完成确认，副本可能已经创建。请先查看会话列表，避免重复复制。'
      setDuplicationOperation(previous => previous ? { ...previous, phase: 'unknown', message } : null)
      intentRef.current = sessionIdRef.current
        ? { kind: 'attach', sessionId: sessionIdRef.current, lastEventSeq: lastSeqRef.current }
        : null
      setErrorMessage(message)
    }, 15_000)
  }, [sendRaw, connect])

  const dismissDuplication = useCallback(() => {
    if (configurationCopyRef.current || (duplicateSourceRef.current && duplicateTimeoutRef.current != null)) return
    duplicateSourceRef.current = null
    duplicateContextSeedRef.current = null
    duplicateSentRef.current = false
    setDuplicatingSessionId(null)
    setDuplicationOperation(null)
  }, [])

  const resumeHistory = useCallback((sdkSessionId: string, cwd: string) => {
    resetForNewSession()
    shouldLoadHistoryRef.current = true
    cwdRef.current = cwd
    sdkSessionIdRef.current = sdkSessionId
    // 服务端会为该历史会话建一条新元数据行，sessionId 由 ready 事件回填
    sessionIdRef.current = null
    setSessionId(null)
    intentRef.current = { kind: 'resumeHistory', sdkSessionId, cwd }
    if (!sendRaw({ type: 'resumeHistory', sdkSessionId, cwd })) connect()
  }, [sendRaw, connect])

  const resumeCurrent = useCallback(() => {
    const sid = sessionIdRef.current
    if (!sid) return
    setErrorMessage(null)
    setItems(prev => {
      const last = prev[prev.length - 1]
      return last?.kind === 'error' ? prev.slice(0, -1) : prev
    })
    if (!sendRaw({ type: 'resumeCurrent', sessionId: sid })) {
      intentRef.current = { kind: 'resumeCurrent', sessionId: sid }
      connect()
    }
  }, [sendRaw, connect])

  const send = useCallback((text: string, attachments?: SendAttachment[], displayText?: string,
                            developerInstructions?: string, assistant?: AssistantMessageEnvelope) => {
    if (engineSwitchingRef.current) return false
    const t = text.trim()
    const hasAtt = !!attachments && attachments.length > 0
    if (!t && !hasAtt) return false
    const messageId = nextId()
    if (!rememberOutgoing(messageId, text, attachments)) return false
    // 任意新轮一旦开始就撤销旧轮凭证；下一条队列消息必须等待本轮自己的成功终态。
    queueReleaseSessionRef.current = null
    setQueuePausedReason(null)
    // 服务端用 mime 选择结构化图片输入；url 仍只留本端气泡显示。
    const atts = hasAtt ? attachments!.map(a => ({ name: a.name, path: a.path, mime: a.mime })) : undefined
    // 全部附件都进气泡显示（图片带 url 缩略图，非图片文件显示文件卡片）
    const disp = hasAtt ? attachments : undefined
    // displayText 只影响本地这条气泡的展示；真正发给 agent 的仍是完整的 t（下面 sendRaw 不变）
    const dt = displayText?.trim()
    setItems(prev => [...prev, { kind: 'user', id: messageId, text: t, displayText: dt && dt !== t ? dt : undefined, ts: Date.now(), attachments: disp && disp.length ? disp : undefined }])
    turnStartRef.current = Date.now()
    ttftRef.current = null
    setTurnTokens(0) // 新一轮：清零实时 token 计数
    applyTurnRunningSignal('localStart')
    setInterrupting(false)
    const hiddenInstructions = developerInstructions?.trim() || undefined
    optimisticSendIdRef.current = messageId
    // HTTP 接单固定归属，不依赖当前 WS 的 attach 意图，也不会被切换会话清空。
    const owner = sessionIdRef.current
    if (owner && !demo && !publicWithoutLogin && !reviewOnlyRef.current && channel !== 'consult' && !assistant) {
      const scope = recordScopeRef.current
      void submitChatMessage(owner, { type: 'send', text, attachments: atts,
        developerInstructions: hiddenInstructions, messageId }).then(() => {
        try { updateMessageSendRecord(scope, owner, messageId, 'accepted', '原文已保存到服务端，执行状态请查看发送记录。') } catch { /* 服务端记录仍可查询 */ }
      }).catch(error => {
        try { updateMessageSendRecord(scope, owner, messageId, 'failed', '接单结果未确认，请先查看服务端发送记录，避免重复执行。') } catch { /* 保留原文 */ }
        if (sessionIdRef.current === owner) {
          setSyncWarning(`服务端接单未确认：${error instanceof Error ? error.message : String(error)}。原文可从发送记录恢复。`)
        }
      })
      return true
    }
    if (sendRaw({ type: 'send', text: t, attachments: atts, developerInstructions: hiddenInstructions, assistant, messageId })) return true
    // WS 未连上：排队并触发重连（带 attach 意图），onopen 时先 attach 再补发，避免消息丢失/卡“思考中”
    pendingSendsRef.current.push({ messageId, text: t, attachments: atts, developerInstructions: hiddenInstructions, assistant })
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.CONNECTING) {
      if (sessionIdRef.current) {
        intentRef.current = { kind: 'attach', sessionId: sessionIdRef.current, lastEventSeq: lastSeqRef.current }
      }
      connect()
    }
    return true
  }, [sendRaw, connect, demo, publicWithoutLogin, channel])

  const steer = useCallback((text: string) => {
    const t = text.trim()
    if (!t) return false
    const messageId = nextId()
    if (!rememberOutgoing(messageId, text, undefined, 'steer')) return false
    if (!sendRaw({ type: 'steer', text: t, messageId })) {
      setSyncWarning('连接暂不可用，补充内容未发送；请重连后重试')
      updateOutgoing(messageId, 'failed', '连接暂不可用，补充内容未发送。')
      return false
    }
    setItems(previous => [...previous, { kind: 'user', id: messageId, text: t, ts: Date.now() }])
    return true
  }, [sendRaw])

  /**
   * 回灌权限/提问决策。发送失败时**不清 pending**——原先是先乐观 setPending(null) 再发，
   * WS 恰好断开的那一瞬点「允许」，弹窗关了、消息压根没发出去，用户以为已批准，实则一路等到
   * 5 分钟超时 deny。保留弹窗才能让用户看到并重试（重连后后端也会 redeliverPending 补投）。
   */
  const decide = useCallback((msg: Extract<ClientMessage, { type: 'decision' }>) => {
    if (!sendRaw(msg)) return
    setPending(null)
  }, [sendRaw])

  // ── 待发送队列：running 时入队，本轮结束(running→false 且无待确认弹窗)后按序自动发 ──
  const enqueue = useCallback((text: string, attachments?: SendAttachment[], displayText?: string,
                               developerInstructions?: string) => {
    if (channel === 'consult') {
      setSyncWarning('业务咨询不支持排队发送，请等待当前回答完成后再追问')
      return false
    }
    const t = text.trim()
    if (!t && !(attachments && attachments.length > 0)) return false
    const sessionId = sessionIdRef.current
    if (!sessionId) return false
    const message = { id: nextId(), ownerSessionId: sessionId, text: t, attachments, displayText, developerInstructions, createdAt: Date.now() }
    if (!rememberOutgoing(message.id, text, attachments, 'queue')) return false
    if (publicWithoutLogin || reviewOnlyRef.current) {
      setQueued(prev => [...prev, message])
      return true
    }
    // 先落盘再进入可调度内存队列，避免当前轮恰好结束时 DELETE 抢在 POST 前面导致幽灵队列项。
    void saveQueuedMessage(sessionId, message)
      .then(async () => {
        updateOutgoing(message.id, 'queued')
        try {
          const messages = await listQueuedMessages(sessionId)
          if (sessionIdRef.current === sessionId) setQueued(messages.map(item => ({ ...item, ownerSessionId: item.sessionId })))
        } catch {
          if (sessionIdRef.current === sessionId) setSyncWarning('消息已保存到服务端队列，列表刷新失败。请重新查看队列，避免重复发送。')
        }
      })
      .catch(error => {
        updateOutgoing(message.id, 'failed', '队列保存未确认，请先检查服务端队列，再决定是否重新发送。')
        if (sessionIdRef.current === sessionId) {
          setSyncWarning(`消息加入队列失败：${error instanceof Error ? error.message : String(error)}`)
        }
      })
    return true
  }, [channel, publicWithoutLogin])
  const pauseQueued = useCallback((id: string) => {
    const sessionId = sessionIdRef.current
    if (!sessionId || publicWithoutLogin || reviewOnlyRef.current) return
    return pauseQueuedMessage(sessionId, id).then(() => listQueuedMessages(sessionId)).then(messages => {
      if (sessionIdRef.current === sessionId) {
        setQueuePausedReason('你已暂停自动执行与完成核对；原生执行未终止。')
        setQueued(messages.map(item => ({ ...item, ownerSessionId: item.sessionId })))
      }
    }).catch(error => {
      if (sessionIdRef.current === sessionId) setSyncWarning(`暂停队列失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }, [publicWithoutLogin, setQueued])
  const stopQueued = useCallback((id: string) => {
    const sessionId = sessionIdRef.current
    if (!sessionId || publicWithoutLogin || reviewOnlyRef.current) return
    return stopQueuedMessage(sessionId, id)
      .then(() => listQueuedMessages(sessionId))
      .then(messages => {
        if (sessionIdRef.current === sessionId) setQueued(messages.map(item => ({ ...item, ownerSessionId: item.sessionId })))
      })
      .catch(error => {
        if (sessionIdRef.current === sessionId) setSyncWarning(`终止队列询问失败：${error instanceof Error ? error.message : String(error)}`)
      })
  }, [publicWithoutLogin])
  const editQueued = useCallback(async (id: string, text: string) => {
    const owner = sessionIdRef.current
    if (!owner) throw new Error('请重新进入会话后编辑')
    if (publicWithoutLogin || reviewOnlyRef.current) {
      setQueued(prev => prev.map(item => item.id === id ? { ...item, text, displayText: undefined } : item))
      return
    }
    const updated = await editQueuedMessage(owner, id, text)
    if (sessionIdRef.current === owner) setQueued(prev => prev.map(item => item.id === id
      ? { ...item, ...updated, ownerSessionId: owner } : item))
  }, [publicWithoutLogin])
  const removeQueued = useCallback((id: string) => {
    if (publicWithoutLogin || reviewOnlyRef.current) {
      setQueued(prev => prev.filter(q => q.id !== id))
      return
    }
    const sessionId = sessionIdRef.current
    if (!sessionId) return
    return deleteQueuedMessage(sessionId, id)
      .then(() => {
        removedQueueIds.current.add(`${sessionId}:${id}`)
        setQueued(previous => previous.filter(item => item.id !== id || item.ownerSessionId !== sessionId))
        return listQueuedMessages(sessionId)
      })
      .then(messages => {
        if (sessionIdRef.current === sessionId) setQueued(messages.map(item => ({ ...item, ownerSessionId: item.sessionId })))
      })
      .catch(error => {
        if (sessionIdRef.current === sessionId) setSyncWarning(`删除队列消息失败：${error instanceof Error ? error.message : String(error)}`)
      })
  }, [publicWithoutLogin])
  const clearQueued = useCallback(() => {
    if (publicWithoutLogin || reviewOnlyRef.current) {
      setQueued([])
      return
    }
    const sessionId = sessionIdRef.current
    if (!sessionId) return
    const deletingIds = queued.map(item => item.id)
    return clearQueuedMessages(sessionId, deletingIds)
      .then(() => {
        deletingIds.forEach(id => removedQueueIds.current.add(`${sessionId}:${id}`))
        setQueued(previous => previous.filter(item => item.ownerSessionId !== sessionId || !deletingIds.includes(item.id)))
        return listQueuedMessages(sessionId)
      })
      .then(messages => {
        if (sessionIdRef.current === sessionId) setQueued(messages.map(item => ({ ...item, ownerSessionId: item.sessionId })))
      })
      .catch(error => {
        if (sessionIdRef.current === sessionId) setSyncWarning(`清空待发送队列失败：${error instanceof Error ? error.message : String(error)}`)
      })
  }, [publicWithoutLogin, queued])

  const sendQueuedNow = useCallback((id: string) => {
    const message = queued[0]
    const resolving = message && ['BLOCKED', 'UNKNOWN', 'FAILED', 'PAUSED'].includes(message.deliveryState ?? '')
    if ((running && !resolving) || pending || backgroundTasks.length > 0 || manualQueueDispatchIdRef.current) return
    const sessionId = sessionIdRef.current
    if (!message || message.id !== id || !sessionId || message.ownerSessionId !== sessionId
        || !sessionReadyRef.current) return
    if (publicWithoutLogin || reviewOnlyRef.current) {
      setQueued(prev => prev.filter(item => item.id !== id))
      send(message.text, message.attachments, message.displayText, message.developerInstructions)
      return
    }
    manualQueueDispatchIdRef.current = id
    const request = message.deliveryState === 'BLOCKED' || message.deliveryState === 'UNKNOWN' || message.deliveryState === 'FAILED' || message.deliveryState === 'PAUSED'
      ? confirmQueueAndContinue(sessionId, id) : dispatchQueuedMessage(sessionId, id)
    return request
      .catch(error => {
        if (sessionIdRef.current === sessionId) setSyncWarning(`队列消息发送失败：${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(() => { manualQueueDispatchIdRef.current = null })
  }, [backgroundTasks.length, pending, publicWithoutLogin, queued, running, send])

  // 浏览器仅展示持久队列，不承担续发；回执状态通过轻量轮询恢复，避免依赖一次性通知。
  useEffect(() => {
    if (publicWithoutLogin || channel === 'consult' || !sessionId || state !== 'ready') return
    const controller = new AbortController()
    const socket = wsRef.current
    let inFlight = false
    const refresh = async () => {
      if (inFlight || !serverQueueDispatchRef.current) return
      inFlight = true
      try {
        const messages = await listQueuedMessages(sessionId, controller.signal)
        if (!controller.signal.aborted && wsRef.current === socket && sessionIdRef.current === sessionId) {
          setQueued(messages.map(message => ({ ...message, ownerSessionId: message.sessionId })))
        }
      } catch (error) {
        if (!controller.signal.aborted && wsRef.current === socket && sessionIdRef.current === sessionId
            && channel === 'collaboration' && error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          endCollaborationAccess()
        }
      }
      finally { inFlight = false }
    }
    const timer = window.setInterval(() => { void refresh() }, 5000)
    return () => { window.clearInterval(timer); controller.abort() }
  }, [channel, endCollaborationAccess, publicWithoutLogin, sessionId, state])

  // 只有当前会话收到明确的成功终态，且无待确认、无后台作业时，才取队首发出。
  const sendRef = useRef(send)
  const dispatchingQueueIdRef = useRef<string | null>(null)
  sendRef.current = send
  useEffect(() => {
    if (channel === 'consult') return
    if ((!publicWithoutLogin && !reviewOnlyRef.current) || serverQueueDispatchRef.current) return
    if (!sessionReadyRef.current || running || pending || backgroundTasks.length > 0 || queued.length === 0) return
    const head = queued[0]
    const sessionId = sessionIdRef.current
    // Effect 可能已由旧会话 render 排队、却在 switchTo 更新 ref 后才执行。
    // 队列项归属不匹配时必须原地停止，不能用新会话 ID 删除并发送旧会话消息。
    if (!sessionId || queueReleaseSessionRef.current !== sessionId
        || head.ownerSessionId !== sessionId || dispatchingQueueIdRef.current === head.id) return
    if (publicWithoutLogin || reviewOnlyRef.current) {
      queueReleaseSessionRef.current = null
      setQueued(prev => prev.slice(1))
      sendRef.current(head.text, head.attachments, head.displayText, head.developerInstructions)
      return
    }
    dispatchingQueueIdRef.current = head.id
    // 先确认持久记录删除，再在同一微任务中发送；避免刷新后恢复出已经发送过的消息。
    void deleteQueuedMessage(sessionId, head.id)
      .then(() => {
        if (sessionIdRef.current !== sessionId || !sessionReadyRef.current) {
          // 删除请求发出后才切换会话：把消息恢复到原会话持久队列，避免“不串发但丢消息”。
          void saveQueuedMessage(head.ownerSessionId, head)
          return
        }
        queueReleaseSessionRef.current = null
        setQueued(prev => prev.filter(item => item.id !== head.id))
        sendRef.current(head.text, head.attachments, head.displayText, head.developerInstructions)
      })
      .catch(error => setSyncWarning(`队列消息出队失败：${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { dispatchingQueueIdRef.current = null })
  }, [channel, publicWithoutLogin, running, pending, backgroundTasks.length, queued, queueReleaseVersion])

  const interrupt = useCallback(() => {
    // 不在点击时乐观结束运行态：消息可能因 WS 断开根本没有发出。
    // 只有后端收到 sidecar 的 result(interrupted) 后，applyEvent 才会把 running 置回 false。
    if (interrupting) return
    if (sendRaw({ type: 'interrupt' })) {
      setSyncWarning(previous => previous === INTERRUPT_PENDING_MESSAGE ? null : previous)
      setInterrupting(true)
    }
  }, [interrupting, sendRaw])

  /**
   * 切换「弹窗自动允许」：落本地偏好 + 告知服务端，之后由 sidecar 内同步裁决。
   *
   * 下发给服务端的值要 && 上「当前是全自动模式」——sidecar 侧的 autoApprove 刻意不看它自己的 mode
   * （它的 mode 正是会 desync 成 default 的那个东西，看了就等于没兜底），所以「该不该放行」这个
   * 意图判断只能由前端这边做完再下发。模式切走时必须把它降为 false，否则 default/plan 模式下
   * 会继续静默放行，那是用户明确想逐条把关的场景。
   */
  const syncAutoApprove = useCallback((on: boolean, m: PermissionMode) => {
    if (channel === 'consult') return
    sendRaw({ type: 'setAutoApprove', autoApprove: on && m === 'bypassPermissions' })
  }, [channel, sendRaw])

  const setAutoApprove = useCallback((on: boolean) => {
    if (channel === 'consult') {
      setAutoApproveState(false)
      autoApproveRef.current = false
      return
    }
    setAutoApproveState(on)
    try { localStorage.setItem(AUTO_APPROVE_KEY, on ? '1' : '0') } catch { /* 隐私模式忽略 */ }
    syncAutoApprove(on, modeRef.current)
  }, [channel, syncAutoApprove])

  const setMode = useCallback((m: PermissionMode) => {
    if (channel === 'consult') {
      setModeState('plan')
      modeRef.current = 'plan'
      return
    }
    setModeState(m) // 乐观更新；下一轮 query 生效
    sendRaw({ type: 'setMode', mode: m })
    // 模式变了要重算自动放行：切出全自动就必须收回，否则 sidecar 会继续静默放行
    syncAutoApprove(autoApproveRef.current, m)
  }, [channel, sendRaw, syncAutoApprove])

  /**
   * 「弹窗自动允许」的前端兜底：主路径是 sidecar 内同步放行（见 permissions.ts 的 autoApprove），
   * 那条路生效时权限框根本到不了前端。所以框既然弹到了这里，就说明 sidecar 那层没生效——
   * 典型是后端版本旧（不认 setAutoApprove）、或该开关还没同步上。此时在这里补一次 allow。
   *
   * 两条路天然幂等，不是二选一：sidecar 放行了就没有弹窗，有弹窗才轮到这里。放在 hook 里而不是
   * 某个页面组件里，才能保证全屏页/浮窗/分屏任一形态下都在跑（以前三处各抄一份，页面一切走就全失效）。
   */
  const autoApprovedRef = useRef<string | null>(null)
  useEffect(() => {
    // 只在「全自动」下兜底：该开关的语义就是全自动模式的补充，其它模式下用户是想逐条把关的。
    if (!autoApprove || mode !== 'bypassPermissions') return
    if (pending?.kind !== 'permission') return
    if (autoApprovedRef.current === pending.reqId) return // 同一请求只自动放行一次
    autoApprovedRef.current = pending.reqId
    decide({ type: 'decision', reqId: pending.reqId, behavior: 'allow' })
  }, [pending, autoApprove, mode, decide])

  const setModel = useCallback((model: string) => {
    setCurrentModel(model) // 乐观更新；下一轮 query 生效
    sendRaw({ type: 'setModel', model })
  }, [sendRaw])

  // 主动同步模型清单：让 sidecar 重新询问 claude 二进制（Claude Code 自更新后可拿到最新，如新增 Sonnet 5）。
  // 最新清单经 models 事件回来时清「同步中」；Antigravity 冷启动需要恢复 keyring 并访问模型服务，
  // 使用与 sidecar 相同的 60s 预算，避免 CLI 仍在工作时前端先误报结束。
  const refreshModels = useCallback(() => {
    setModelsRefreshing(true)
    sendRaw({ type: 'refreshModels' })
    window.setTimeout(() => setModelsRefreshing(false), currentEngine === 'antigravity' ? 65_000 : 15_000)
  }, [sendRaw, currentEngine])

  // 能力刷新不触发模型调用：Codex 重新计算平台注入的 MCP；Claude 重发最近一次 SDK init 快照。
  const refreshCapabilities = useCallback(() => {
    setCapabilitiesRefreshing(true)
    sendRaw({ type: 'refreshCapabilities' })
    window.setTimeout(() => setCapabilitiesRefreshing(false), 10_000)
  }, [sendRaw])

  const setClaudeOptions = useCallback((options: ClaudeSessionOptions) => {
    if (sendRaw({ type: 'setClaudeOptions', ...options })) setClaudeOptionsState(options)
  }, [sendRaw])

  const setCodexOptions = useCallback((reasoningEffort: CodexReasoningEffort, speed: CodexSpeed) => {
    setCodexReasoningEffort(reasoningEffort)
    setCodexSpeed(speed)
    const sid = sessionIdRef.current
    if (sid) {
      try { localStorage.setItem(codexStorageKey(sid), JSON.stringify({ reasoningEffort, speed })) } catch { /* ignore */ }
    }
    sendRaw({ type: 'setCodexOptions', reasoningEffort, speed })
  }, [sendRaw])

  // 只请求切换；服务端负责原生恢复和增量交接，ready 确认当前引擎。
  const switchEngine = useCallback((engine: Engine) => {
    if (engineSwitchingRef.current) return
    engineSwitchingRef.current = true
    setEngineSwitching(true)
    setSyncWarning('正在恢复目标引擎并交接工作进展……')
    if (!sendRaw({ type: 'switchEngine', engine })) {
      engineSwitchingRef.current = false
      setEngineSwitching(false)
      setSyncWarning('连接尚未就绪，未发出切换请求；请连接恢复后重试。')
    }
  }, [sendRaw])

  // 会话内切服务商（官方 ↔ 第三方网关，或两网关互切）：同一会话与 sdkSessionId 不变，保留上下文，下一轮生效。
  // 乐观更新 provider 标识与模型列表；权威值随后端重发的 ready/models 校正。空 baseUrl＝切回官方。
  const switchProvider = useCallback((provider?: { providerProfileId?: string; apiBaseUrl?: string; authToken?: string }) => {
    const baseUrl = provider?.apiBaseUrl?.trim() || undefined
    const token = baseUrl ? provider?.authToken : undefined
    const providerProfileId = provider?.providerProfileId
    setCurrentProviderKind(baseUrl ? 'thirdParty' : 'official')
    setCurrentProviderBaseUrl(baseUrl ?? null)
    // 切换 provider 一律先清模型列表：官方↔第三方各自清单不同，残留会串（官方 5 个显示到第三方等）。
    // 随后 sidecar 按新 provider 重发缓存 / 首轮 supportedModels 补上正确清单。
    setModels([]); setCurrentModel(null)
    // 关键：同步更新重连意图快照。新建会话的 intent 是带初始 provider 的 'open'，若不更新，一旦重连
    // flushIntent 会重放旧 open（带原 baseUrl）→ 把刚切好的 provider 又覆盖回去（切回官方却被弹回三方的根因）。
    const it = intentRef.current
    if (it && it.kind === 'open') {
      intentRef.current = { ...it, apiBaseUrl: baseUrl, authToken: token, providerProfileId }
    }
    sendRaw({ type: 'switchProvider', apiBaseUrl: baseUrl, authToken: token, providerProfileId })
  }, [sendRaw])

  // 保留到指定回答为止并分叉新会话（旧会话保留）。
  const forkSession = useCallback((upToMessageId: string) => {
    sendRaw({ type: 'forkSession', upToMessageId })
  }, [sendRaw, syncAutoApprove])

  const dismissSyncWarning = useCallback(() => setSyncWarning(null), [])

  useEffect(() => { modeRef.current = mode }, [mode])
  useEffect(() => { autoApproveRef.current = autoApprove }, [autoApprove])

  // 保持 switchToRef 指向最新 switchTo，供 applyEvent('forked') 调用而不进依赖环
  useEffect(() => {
    switchToRef.current = switchTo
  }, [switchTo])

  const loadHistory = useCallback(async function loadHistoryPage(reset: boolean): Promise<boolean | null> {
    reset = reset || historyNeedsRefreshRef.current
    const sid = multiEngineRef.current ? null : sdkSessionIdRef.current
    const logicalHistory = (multiEngineRef.current || channel === 'admin') && !demo && !!sessionIdRef.current
    if (!sid && channel !== 'review' && !logicalHistory) return null
    const inFlight = historyRequestRef.current
    if (inFlight) {
      if (!reset || inFlight.reset) return inFlight.promise
      if (!inFlight.latestPromise) {
        const token = { requestId: historyRequestIdRef.current, sessionId: sessionIdRef.current }
        inFlight.latestPromise = inFlight.promise.then(() => {
          if (!isCurrentSessionHistoryRequest(token, historyRequestIdRef.current, sessionIdRef.current)) return false
          return loadHistoryPage(true)
        })
      }
      return inFlight.latestPromise
    }
    if (!reset && historyExhaustedRef.current) return true
    setHistoryLoading(true)
    setHistoryError(null)
    const token = {
      requestId: ++historyRequestIdRef.current,
      sessionId: sessionIdRef.current,
    }
    const predictionScope = predictionScopeRef.current
    const promise = (async () => {
      try {
        const before = reset ? null : historyBeforeRef.current
        const { items: hist, nextBefore } = channel === 'review' && reviewToken
          ? await loadPublicReviewMessages(reviewToken, typeof before === 'number' ? before : null)
          : historyCompatibilityRef.current === token.sessionId && token.sessionId != null
            ? await loadMessages(sid, cwdRef.current, before, 30, token.sessionId, true)
            : await loadMessages(sid, cwdRef.current, before, 30, token.sessionId ?? undefined)
        // 用权威最近页替换旧缓存，保留加载期间比它更新的实时消息与乐观用户输入。
        if (!isCurrentSessionHistoryRequest(token, historyRequestIdRef.current, sessionIdRef.current)) return false
        if (reset && token.sessionId && channel !== 'review' && channel !== 'collaboration' && !demo) {
          recentHistoryRef.current.put(sessionToken, token.sessionId, { items: hist, nextBefore })
        }
        if (reset && predictionScope === predictionScopeRef.current) {
          verifiedPredictionHistoryRef.current = { account: predictionScope, sessionId: token.sessionId }
        }
        setItems(prev => reset ? mergeResetHistoryItems(hist, prev) : [...hist, ...prev])
        if (reset) {
          historyNeedsRefreshRef.current = false
          setSyncWarning(previous => previous === '正在更新最近消息，当前显示本页缓存'
            || previous === '最近消息更新失败，保留本页缓存；请点击重试' ? null : previous)
        }
        historyBeforeRef.current = nextBefore
        const done = isSessionHistoryPageExhausted(hist.length, before, nextBefore)
        historyExhaustedRef.current = done
        setHistoryExhausted(done)
        return true
      } catch (caught) {
        if (isCurrentSessionHistoryRequest(token, historyRequestIdRef.current, sessionIdRef.current)) {
          const staleCursor = caught instanceof ApiError && caught.status === 409
          const oversizedTurn = caught instanceof ApiError && caught.status === 413
          if (staleCursor) historyNeedsRefreshRef.current = true
          if (oversizedTurn) {
            historyCompatibilityRef.current = token.sessionId
            historyNeedsRefreshRef.current = true
          }
          setHistoryError(staleCursor ? '历史文件已变化，请点击重新加载最近消息'
            : oversizedTurn ? '本轮历史较大，点击使用完整历史读取（可能较慢）' : sessionHistoryLoadErrorMessage(caught, reset))
          if (reset) setSyncWarning(previous => previous === '正在更新最近消息，当前显示本页缓存'
            ? '最近消息更新失败，保留本页缓存；请点击重试' : previous)
        }
        return false
      } finally {
        if (isCurrentSessionHistoryRequest(token, historyRequestIdRef.current, sessionIdRef.current)) {
          historyRequestRef.current = null
          setHistoryLoading(false)
        }
      }
    })()
    historyRequestRef.current = { reset, promise }
    return promise
  }, [channel, demo, reviewToken, sessionToken])

  // 子视图首次 effect 就可能发起 switch；不能等父级 passive effect 才安装读取器。
  loadHistoryRef.current = loadHistory

  // ── QUERY_FAILED 自动恢复说明 ────────────────────────────────────────────
  // "No conversation found" 的根本修复在 sidecar（sessionManager.ts）：
  //   runTurn() catch 住该错误 → 清空 sdkSessionId → continue 重试（无 resume）
  //   → Claude Agent SDK 以新会话执行同一条用户消息 → 前端感知不到任何错误
  //
  // 因此前端不再需要自动 resumeCurrent / switchTo 的重试逻辑（那套逻辑反而会：
  //   1. 先把错误条目移除（700ms 后）让用户看不到「新建同目录会话」按钮
  //   2. 引发自动重发导致的死循环）。
  //
  // 若 sidecar 三次重试后仍失败（极少数情况），错误条目留在界面，
  // MessageList 的 isPermanentlyLost 分支会显示「新建会话（同目录）」按钮供用户点击。
  //
  // applyEvent 'ready' 分支里 expectingReadyRef / pendingResendRef 相关代码已保留，
  // 但在正常流程下不会被触发（expectingReadyRef 始终为 false）。
  const expectingReadyRef = useRef(false)
  const pendingResendRef = useRef<{ text: string; forSessionId: string } | null>(null)
  // 「清理异常并继续」：分叉到出错前最后一条正常用户消息后，待新会话 ready 时自动补发其文本。
  const forkResendRef = useRef<string | null>(null)
  // items 的最新快照（供 cleanRetry 在回调里读取当前列表，避免闭包旧值）。
  const itemsRef = useRef<ChatItem[]>(items)
  useEffect(() => { itemsRef.current = items }, [items])

  /**
   * 清理异常并继续：会话被坏 thinking 块等毒化后每轮都报错时，分叉到出错前最后一条带 sdkUuid 的
   * 用户消息（丢掉中毒的助手回合），切到干净新会话并自动补发该用户文本，续上上下文。
   */
  const cleanRetry = useCallback(() => {
    const its = itemsRef.current
    let targetUuid: string | undefined
    let targetText = ''
    for (let i = its.length - 1; i >= 0; i--) {
      const it = its[i]
      if (it.kind === 'user' && it.sdkUuid) { targetUuid = it.sdkUuid; targetText = it.text ?? ''; break }
    }
    if (!targetUuid) return
    forkResendRef.current = targetText
    setErrorMessage(null)
    if (!sendRaw({ type: 'forkSession', upToMessageId: targetUuid })) {
      // WS 未连上：分叉依赖存活会话，先重连；连上后用户可再次触发
      forkResendRef.current = null
      connect()
    }
  }, [sendRaw, connect])

  return { reviewOnly, followUpPrediction, dismissFollowUpPrediction, voiceTransport: voiceChannel.transport, state, sessionId, items, pending, pendingSessions, running, interrupting, queueCheck: running ? queueCheck : null, runtimeRevision, errorMessage, collaborationAccessLost, syncWarning, dismissSyncWarning, mode, autoApprove, slashCommands, skills, skillDetails, plugins, agents, mcpServers, outputStyle, capabilitySource, capabilityRefreshedAt, capabilityErrors, capabilitiesRefreshing, models, modelsRefreshing, currentModel, codexReasoningEffort, codexSpeed, claudeOptions, activeModelConfiguration, currentEngine, multiEngine, engineSwitching, currentProviderKind, currentProviderBaseUrl, providerDiag, turnTokens, backgroundTasks, open, switchTo, duplicateSession, duplicatingSessionId, duplicationOperation, dismissDuplication, resumeHistory, resumeCurrent, send, steer, queued, queuePausedReason, enqueue, editQueued, removeQueued, pauseQueued, stopQueued, sendQueuedNow, clearQueued, decide, interrupt, setMode, setAutoApprove, setModel, refreshModels, refreshCapabilities, setCodexOptions, setClaudeOptions, switchEngine, switchProvider, forkSession, cleanRetry, historyLoading, historyExhausted, historyError, loadHistory }
}
