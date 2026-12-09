import { claudeProjectPlugins, hasProjectTaskSkill } from './projectSkillPriority.js'
import { acknowledgeHandoff, HANDOFF_ENGINES } from './engineHandoff.js'
import { ClaudeMessageText } from './claudeMessageText.js'
import { applyClaudeSessionOptions, parseClaudeSessionOptions, type ClaudeSessionOptions } from './claudeSessionOptions.js'
import { PAGE_PREVIEW_STEER } from './pagePreviewTools.js'
import { requestCodexSdkCleanup } from './engine/codexSdkLifecycle.js'
import { assemblyAllowsTool, filterClaudeAssembly, parseConsultToolAssembly, type ConsultToolAssembly } from './consultToolAssembly.js'
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { CodexResponseWatchdog } from './codexResponseWatchdog.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { query, forkSession, type Options as ClaudeOptions } from '@anthropic-ai/claude-agent-sdk'
import { Permissions, type Decision } from './permissions.js'
import { createWelfareDbServer } from './welfareDb.js'
import { createForgePendingSqlServer, FORGE_PENDING_SQL_STEER } from './forgePendingSql.js'
import { codexMcpCapabilities, normalizeCodexHome, runCodexTurn, runEphemeralCodexTurn, steerCodexTurn, type CodexReasoningEffort, type CodexSpeed } from './codexEngine.js'
import { normalizeCodexSpeed } from './codexSpeedTiers.js'
import {
  configuredMcpServerNames,
  createClaudeConsultSourceServer,
} from './codexSecurity.js'
import {
  findDefaultCodexModel,
  forkCodexThread,
  inspectCodexSessionCapabilities,
  listCodexModels,
  requestCodexAppServerCleanup,
  type CodexModelInfo,
} from './codexAppServer.js'
import {
  configuredCapabilitySnapshot,
  managedSkillEvidence,
  type CapabilitySnapshot,
  type McpCapability,
  type SkillCapability,
} from './sessionCapabilities.js'
import { antigravityToolProgress, runAntigravityTurn } from './antigravityEngine.js'
import { listAntigravityModels } from './antigravityRuntime.js'
import { answerOpencodePermission, emitOpencodeModels, runOpencodeTurn, updateOpencodePermissionPolicy } from './opencodeEngine.js'
import { claudeGatewayEnvironment, verifiableResponseModel } from './claudeGatewayRouting.js'
import { claudeGatewayUserCapabilities, claudeUserPlugins, claudeSessionRoutingOptions } from './claudeGatewaySettings.js'
import { runQwenTurn } from './qwenEngine.js'
import { runPiTurn } from './piEngine.js'
import { runCopilotTurn } from './copilotEngine.js'
import { runZCodeTurn } from './zcodeEngine.js'
import { runHermesTurn } from './hermesEngine.js'
import { runZCodeReview } from './zcodeReview.js'
import { activityOutputTail, elapsedSince, emitToolActivity, summarizeToolInput } from './toolActivity.js'
import { classifyCommandResult } from './commandExecution.js'
import { appendWindowsExecutionInstructions, windowsExecutionInstructions } from './windowsExecution.js'
import { appendBuiltInHarnessPresets } from './harnessPresets.js'
import { TurnLifecycle, type InterruptSnapshot } from './turnLifecycle.js'
import {
  McpToolWatchdog,
  McpToolTimeoutAbort,
  configuredMcpToolHeartbeatMs,
  configuredMcpToolMaxDurationMs,
  configuredMcpToolTimeoutMs,
  type McpToolWatchdogEntry,
} from './mcpToolWatchdog.js'
import {
  ToolExecutionTimeoutAbort,
  ToolExecutionWatchdog,
  configuredToolExecutionHeartbeatMs,
  configuredToolExecutionIdleTimeoutMs,
  configuredToolExecutionMaxDurationMs,
  type ToolExecutionWatchdogEntry,
} from './toolExecutionWatchdog.js'
import { createBuiltinEngineRegistry } from './engine/builtinEngineAdapters.js'
import { isEngineId, publicAgentEvent, type EngineId, type EngineImageInput } from './engine/engineContract.js'
import type { EngineAdapterRegistry } from './engine/engineRegistry.js'
import { DeepSeekHarnessAdapter, HarnessEmptyResponseError, deepSeekHarnessConfigFromEnv } from './engine/deepSeekHarnessAdapter.js'
import { RUNTIME_PROBED_ENGINES, RUNTIME_PROBED_ENGINE_LABELS, type EngineCatalog } from './engine/engineCatalog.js'
import {
  claudeModelsByProvider,
  isCodexReasoningEffort,
  loadCodexModels,
  prewarmClaudeModels,
  providerKey,
} from './modelCatalogCache.js'

export { loadCodexModels }
import { SessionModelSync } from './sessionModelSync.js'
import { claudeSessionStatus, claudeTurnFailure, classifyTurnFailure, type NativeSessionStatus, type TurnFailure } from './engine/nativeSessionStatus.js'

export type Engine = EngineId
export const CONNECT_TEXT_ENGINES = new Set<EngineId>([
  'claude', 'codex', 'pi', 'copilot', 'deepseekHarness', 'zcode', 'hermes', 'qwen', 'opencode',
])
export const CONNECT_IMAGE_ENGINES = new Set<EngineId>(['claude', 'codex', 'deepseekHarness', 'hermes', 'pi', 'copilot', 'opencode'])

type Emit = (sessionId: string, event: Record<string, unknown>) => void

export interface InterruptAck {
  outcome: InterruptSnapshot['outcome'] | 'sessionNotFound'
  active: boolean
  pendingDecision: boolean
  activeTurnId?: string
}

export interface SessionRuntimeSnapshot {
  sessionPresent: boolean
  engine?: Engine
  active: boolean
  pendingDecision: boolean
  backgroundTaskCount: number
  activeTurnId?: string
  phase?: string
  agentState: 'idle' | 'running' | 'waiting' | 'finalizing' | 'failed' | 'unknown'
  lastHeartbeatAt: number
  nativeStatus?: NativeSessionStatus & { turnId: string }
}

/**
 * oneShot 场景下随文本一起发给多模态引擎的图片（base64）。Claude 使用 image content block，
 * Codex 会先写入临时文件再作为 local_image 输入；交互式评审和 oneShot 共用该结构化图片协议。
 * mediaType 只允许 image/jpeg|png|gif|webp，其余类型由 Java 侧过滤掉。
 */
export interface OneShotImage {
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'
  data: string
}

/**
 * 第三方网关会话的 system 提示 append 词。官方客户端会在底层静默优化 agent 工作流；经第三方 API 直跑时，
 * 非 Claude 模型常把“规划/计划模式”以工具调用形式暴露出来（EnterPlanMode/ExitPlanMode 反复往返、报错），
 * 既慢又易失败。这里追加引导：直接动手、少绕计划模式。append 到 claude_code 预设之后，不替换默认提示。
 */
const GATEWAY_STEER = [
  '你正通过第三方 API 网关运行（非官方 Claude Code 客户端）。请尽量直接完成任务：',
  '- 不要进入/退出“计划模式”，不要调用 ExitPlanMode；需要多步时直接执行并简要说明。',
  '- 避免冗长前言和反复规划，优先动手（读文件、改代码、跑命令），减少无谓的工具往返。',
].join('\n')

/** 福利签收演示会话的引导词：把 agent 锁定在「改演示页文案=改 welfare_sign_config 表」这条最直观、即时可见的路径上。 */
const DEMO_STEER = [
  '你正在「福利签收」受约束演示沙箱中（一次性副本，改动不影响真实环境）。',
  '演示页的文案/外观由数据库表 welfare_sign_config 驱动。要修改演示页内容时，',
  '请直接调用工具 mcp__welfare_db__exec 对 welfare_sign_config 表执行 UPDATE，例如：',
  "UPDATE welfare_sign_config SET detail_title = '中秋福利签收' WHERE id = 1。",
  '可改字段：detail_title（大标题）、detail_content（正文）、popup_title/popup_content（弹框）、',
  'signature_notice（签名提示）、login_mode（SMS/PASSWORD）等。',
  '要改配色/皮肤（如端午绿→国庆红金）时，UPDATE welfare_sign_theme 表（id=1），字段：',
  'accent（强调/图标）、button_bg/button_hover/button_text（按钮）、stage_bg/panel_bg（背景深底）、',
  "eyebrow（顶部小字）、cta_label（领取按钮文案）。例：UPDATE welfare_sign_theme SET accent='#ffd75e', button_bg='#c8102e' WHERE id=1。",
  '要换背景图与聊天框吉祥物，改 welfare_sign_theme 的 backdrop_image / concierge_image 列。两种取值：',
  "① 用现成资源 URL：国庆 '/assets/welfare-sign/national-bg.svg'、'/assets/welfare-sign/national-concierge.svg'；",
  "端午 '/assets/welfare-sign/duanwu-bg.svg'、'/assets/welfare-sign/duanwu-concierge.svg'。",
  '② 自己创作（灵活度更高，推荐用于新主题）：直接把你写的原始 SVG 标记（以 <svg 开头）存进该列，',
  '后端会自动包成 data URI 即时渲染，无需落文件。背景图按 viewBox 0 0 1600 1000、吉祥物按 0 0 200 200 设计。',
  '务必用参数化把 SVG 放进 params 数组（避免引号转义与校验误判），例：',
  "sql=\"UPDATE welfare_sign_theme SET backdrop_image = ? WHERE id = 1\"，params=[\"<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 1600 1000'>…</svg>\"]。",
  '创作 SVG 时遵循上面的美学北极星：高级暗色、克制配色、避免廉价渐变。',
  '',
  '【分区块精调】产品哲学是「分模块处理」：背景、文本框、字体分开调，不同文本块可有不同字号/字重/颜色。',
  '页面在展开对话框时会显示 A/B/C… 角标，对应可独立调样式的区块（登录前主画面）：',
  '- A = 顶部 eyebrow 小字；B = 主标题；C = 正文段落；',
  '- D = 右侧「确认身份」面板容器；E = 输入框区；F = 领取按钮。',
  '用户常会说「把 B 改大一点 / C 用更细的字 / A 换成金色」这类指向某区块的诉求。',
  '区块样式存在 welfare_sign_theme.blocks_json 列，是一个 JSON 对象：键为区块 ID，值为样式覆盖，',
  '支持字段：color、fontWeight（如 300/600/800）、fontSize（如 "5rem"/"120px"）、letterSpacing（如 "0.06em"）、fontFamily。',
  '只需写要改的区块与字段，其余沿用皮肤默认。务必整列覆盖式写回（先读旧值再合并），用参数化避免转义，例：',
  'sql="UPDATE welfare_sign_theme SET blocks_json = ? WHERE id = 1"，',
  'params=["{\\"B\\":{\\"fontSize\\":\\"8rem\\",\\"fontWeight\\":800},\\"C\\":{\\"color\\":\\"#cbb48a\\",\\"fontWeight\\":300}}"]。',
  '注意：blocks_json 是逐区块的精细字体/颜色覆盖，整体配色仍走 accent/button_*/stage_bg/panel_bg；两者配合用。',
  '',
  '【美学北极星】这是一个世界级奢侈品「礼遇」体验，不是后台/电商/表单。每次改文案与配色都向它靠拢：',
  '- 标杆：Linear 的视觉精度、爱马仕的奢侈感、Apple 级打磨；全屏沉浸、电影级开场感、超大字号、极简信息。',
  '- 情感优先：文案写「被赠予的心意与仪式感」，不写交易/操作步骤；detail_title 用大字短句，detail_content 一两句克制而动人。',
  '- 高级暗色：stage_bg/panel_bg 用深邃低饱和底色，accent 作克制点缀（金/单一品牌色），按钮沉稳；留白充足。',
  '- 禁忌：仪表盘/管理后台/电商风、廉价刺眼渐变、信息堆砌、多色乱用。配色宁少勿杂、宁雅勿艳。',
  '改完简要说明即可，页面会自动刷新。',
  '约束：只能操作 welfare_sign_* 表（含 welfare_sign_theme）与副本目录内的文件，不要尝试其它表、命令或网络。',
].join('\n')

function normalizeConsultEvidenceSystems(values: readonly string[] | undefined): string[] {
  const allowed = new Set(['erp', 'srm', 'scm'])
  return [...new Set((values ?? [])
    .map(value => value.trim().toLowerCase())
    .filter(value => allowed.has(value)))]
}

function normalizeSessionToolPolicy(value: string | undefined): string {
  return value === 'consult-readonly' || value === 'review-only' ? value : 'default'
}

/** 中断时留给「未决审批的 deny 响应」写回 CLI 的时间，之后才关传输层。见 Session.interrupt()。 */
const INTERRUPT_DENY_FLUSH_MS = 30
const TURN_ACTIVITY_HEARTBEAT_MS = 5_000

/** 单会话：持有 SDK session_id、当前轮的 AbortController、权限交互。 */
export class Session {
  strictNativeResume = false
  codexHandoffConfirmation = false
  sdkSessionId?: string
  model?: string
  claudeOptions?: ClaudeSessionOptions
  codexReasoningEffort?: CodexReasoningEffort
  codexSpeed: CodexSpeed = 'default'
  /** 第三方网关 baseURL（Anthropic 兼容）。仅本会话生效——置则每轮 query 注入 env，不影响其它会话/官方登录。 */
  apiBaseUrl?: string
  /** 第三方网关鉴权 token（走 ANTHROPIC_API_KEY）。 */
  authToken?: string
  /** Codex 官方登录配置根目录；空值使用默认 ~/.codex。 */
  codexHome?: string
  consultSegmentId?: string
  /** 会话引擎，新建时定、resume 沿用；决定 runTurn 走 Claude 还是 Codex。 */
  engine: Engine = 'claude'
  /** 会话级权限模式，每轮 query 传入；运行中切换下一轮生效。 */
  permissionMode = 'default'
  connectTextOnly = false
  /** 一次性分析可设 disabled，移除 Claude 内置工具与设置源。 */
  toolPolicy = 'default'
  /** 后端会话快照授权的跨系统只读证据范围。 */
  consultToolAssembly?: ConsultToolAssembly
  consultEvidenceSystems: string[] = []
  /** 仅真实交互会话启用；one-shot 后台任务的 id 不是持久会话，不能写会话 SQL 台账。 */
  forgeSqlRegistration = true
  /** 会话级「弹窗自动允许」兜底开关，与 permissionMode 独立；见 Permissions.autoApprove 说明。 */
  autoApprove = false
  /** 福利签收演示会话：开启后注入受限 welfare_db MCP，权限走 perms 的 demo 沙箱硬裁决。 */
  demo = false
  /** demo 的 welfare_db 工具回灌后端的基址（如 http://127.0.0.1:18080）。 */
  demoApiBase?: string
  private abort?: AbortController
  private interruptRetry?: () => Promise<void>
  private interruptTimer?: NodeJS.Timeout
  private readonly turnLifecycle = new TurnLifecycle()
  private readonly engineRegistry: EngineAdapterRegistry
  private readonly mcpToolWatchdog: McpToolWatchdog
  private readonly toolExecutionWatchdog: ToolExecutionWatchdog
  private turnActivityStartedAt = 0
  private turnActivityPhase = 'starting'
  private turnActivityTitle = '正在启动代码引擎'
  private turnActivityDetail?: string
  private turnActivityTimer?: NodeJS.Timeout
  private readonly codexResponseWatchdog = new CodexResponseWatchdog()
  private modelsFetched = false
  private claudeMessageText = new ClaudeMessageText()
  /** 本轮 API 响应里实际返回的模型（来自 assistant message.model，权威）；用于调用诊断。 */
  private lastResponseModel?: string
  /** 本轮最后一条带文本的 Claude assistant message UUID，用作回答底部分叉锚点。 */
  private claudeSuggestion?: string
  private lastAssistantForkAnchor?: string
  /** 本轮已完成消息的累计输出 token（跨 tool-use 多段），配合当前消息的 output_tokens 得到实时总量。 */
  private turnBaseTokens = 0
  private curMsgTokens = 0
  /** 本轮是否已见过 SDK 的 result 消息；用于流异常收尾（未发 result）时补发，避免前端永久「思考中」。 */
  private turnHadResult = false
  private nativeStatus?: NativeSessionStatus & { turnId: string }
  private claudeFailure?: TurnFailure
  /** 当前 Claude 轮次由 Forge 显式注入的 MCP 名称；只用于能力来源证明。 */
  private claudeSessionMcpNames = new Set<string>()
  /** 最近一次主会话 SDK init 的能力快照；供用户主动刷新面板时无模型调用地重发。 */
  private capabilities: CapabilitySnapshot = {
    slashCommands: [],
    skills: [],
    skillDetails: [],
    plugins: [],
    agents: [],
    mcpServers: [],
    outputStyle: null,
    capabilitySource: 'unknown',
    capabilityRefreshedAt: Date.now(),
    capabilityErrors: [],
  }
  /**
   * 该会话当前存活的后台任务快照（Agent 工具后台化的子任务）。SDK 用 REPLACE 语义整体下发
   * （system/background_tasks_changed），收到即整体覆盖，不需要自己配对 start/end 事件——
   * 空数组即代表当前没有后台任务在跑。主回合的 result 事件只代表"这一轮可见回复结束了"，
   * 不代表会话触发的所有后台工作都结束；这份状态就是用来区分这两者的。
   */
  backgroundTasks: Array<{ taskId: string; taskType: string; description: string }> = []
  readonly perms: Permissions

  constructor(
    readonly id: string,
    public cwd: string,
    private readonly emitRaw: (e: Record<string, unknown>) => void,
  ) {
    this.perms = new Permissions(event => this.emitTurn(event))
    this.perms.setExecutionContext(cwd, id)
    this.engineRegistry = createBuiltinEngineRegistry({
      claude: request => this.runClaudeTurn(
        request.text,
        request.systemPrompt,
        request.images as OneShotImage[] | undefined,
        request.developerInstructions,
        [...request.additionalDirectories],
      ),
      codex: request => this.runCodexTurn(
        request.text,
        request.developerInstructions,
        request.images as OneShotImage[] | undefined,
        request.voiceCallId,
        [...request.additionalDirectories],
      ),
      qwen: request => this.runQwenTurn(request.text, request.developerInstructions, [...request.additionalDirectories]),
      pi: request => this.runEmbeddedTurn(runPiTurn, request, []),
      copilot: request => this.runEmbeddedTurn(runCopilotTurn, request, [...request.additionalDirectories]),
      zcode: request => {
        if (request.images?.length) throw new Error('ZCode 需要本轮已校验的附件路径；当前入口无法直接发送图片')
        return this.runZCodeTurn(request.text, request.developerInstructions)
      },
      hermes: request => this.runHermesTurn(request.text, request.developerInstructions, request.images),
      antigravity: request => this.runAntigravityTurn(
        request.text,
        request.developerInstructions,
        [...request.additionalDirectories],
      ),
      opencode: request => this.runOpencodeTurn(request.text, request.developerInstructions,
        this.connectTextOnly ? request.images : undefined),
    }, async () => {
      const repeated = this.abort?.signal.aborted === true
      this.abort?.abort()
      if (repeated) await this.interruptRetry?.()
    })
    const deepSeekConfig = { ...deepSeekHarnessConfigFromEnv(), cwd: this.cwd }
    if (deepSeekConfig.enabled) {
      this.engineRegistry.register(new DeepSeekHarnessAdapter(deepSeekConfig))
    }
    this.mcpToolWatchdog = new McpToolWatchdog({
      timeoutMs: configuredMcpToolTimeoutMs(),
      heartbeatMs: configuredMcpToolHeartbeatMs(),
      maxDurationMs: configuredMcpToolMaxDurationMs(),
      onHeartbeat: entry => this.emitMcpToolHeartbeat(entry),
      onTimeout: entry => this.failMcpToolTimeout(entry),
    })
    this.toolExecutionWatchdog = new ToolExecutionWatchdog({
      idleTimeoutMs: configuredToolExecutionIdleTimeoutMs(),
      heartbeatMs: configuredToolExecutionHeartbeatMs(),
      maxDurationMs: configuredToolExecutionMaxDurationMs(),
      onHeartbeat: entry => this.emitToolExecutionHeartbeat(entry),
      onTimeout: entry => this.handleToolExecutionTimeout(entry),
    })
  }

  private emitTurn(event: Record<string, unknown>): void {
    if (event.type === 'antigravityQuiet') {
      if (this.turnActivityTimer && !this.turnLifecycle.interrupted()) {
        this.setTurnActivityPhase('working', String(event.title))
      }
      return
    }
    if (event.type === 'codexWorkerWait') {
      if (this.turnActivityTimer && !this.turnLifecycle.interrupted()) {
        if (event.waiting) this.setTurnActivityPhase('waiting_engine', '等待 Codex 可用')
        else this.setTurnActivityPhase('starting', '正在启动代码引擎')
      }
      return
    }
    if (event.type === 'nativeStatus') {
      this.observeNativeStatus(event.status as NativeSessionStatus)
      return
    }
    if (this.nativeStatus?.state === 'retrying' && ['assistantDelta', 'toolUse', 'toolResult'].includes(String(event.type))) {
      this.observeNativeStatus({ source: this.nativeStatus.source, state: 'running' })
    }
    if (event.type === 'result' && !event.failure
      && !['success', 'end_turn', 'completed', 'stop', 'interrupted', 'cancelled', 'user_cancelled', 'user_paused', 'admission_rejected'].includes(String(event.stopReason))) {
      event = { ...event, failure: classifyTurnFailure(event.stopReason) }
    }
    if (this.engine === 'codex') this.codexResponseWatchdog.observe(event)
    const type = typeof event.type === 'string' ? event.type : ''
    // result 只是引擎流终态；整轮还要经过 finally 清理，不能在这里提前显示“已结束”。
    if (type !== 'result') this.updateTurnActivity(event)
    this.mcpToolWatchdog.observe(event)
    if (this.engine === 'codex') this.toolExecutionWatchdog.observe(event)
    const wasTerminal = this.turnLifecycle.terminal()
    const decorated = this.turnLifecycle.decorate(event)
    if (type === 'result' && !wasTerminal && this.turnLifecycle.terminal() && !this.turnLifecycle.interrupted()) {
      this.setTurnActivityPhase('finalizing', '正在收口当前轮次')
    }
    if (decorated) this.emitRaw(decorated)
  }

  private observeNativeStatus(status: NativeSessionStatus): void {
    const turnId = this.turnLifecycle.currentTurnId()
    if (!turnId || this.turnLifecycle.interrupted()) return
    const next = { ...status, turnId }
    if (JSON.stringify(next) === JSON.stringify(this.nativeStatus)) return
    this.nativeStatus = next
    this.emitEngineEvent({ protocolVersion: 1, eventId: randomUUID(), sessionId: this.id, turnId,
      engine: this.engine, type: 'engine.status', observedAt: Date.now(), payload: { ...next } })
  }

  private startTurnActivity(): void {
    this.clearTurnActivityTimer()
    this.codexResponseWatchdog.start()
    this.turnActivityStartedAt = Date.now()
    this.turnActivityPhase = 'starting'
    this.turnActivityTitle = '正在启动代码引擎'
    this.turnActivityDetail = undefined
    this.emitTurnActivity('inProgress')
    this.turnActivityTimer = setInterval(() => {
      if (this.engine === 'codex') {
        const idle = this.codexResponseWatchdog.check()
        if (idle) {
          // Only engine terminal/error, connection failure or explicit cancellation can end the turn.
          // A silent reasoning interval is not proof of failure, even in a multi-hour task.
          console.info(JSON.stringify({ event: 'codex_response_idle', sessionId: this.id,
            turnId: this.turnLifecycle.snapshot().activeTurnId, phase: this.turnActivityPhase,
            idleMs: idle.idleMs, action: 'observe' }))
        }
      }
      this.emitTurnActivity('inProgress')
    }, TURN_ACTIVITY_HEARTBEAT_MS)
    this.turnActivityTimer.unref?.()
  }

  private updateTurnActivity(event: Record<string, unknown>): void {
    if (!this.turnActivityTimer || event.type === 'turnActivity' || this.turnLifecycle.interrupted()) return
    const type = typeof event.type === 'string' ? event.type : ''
    if (type === 'voiceEvent' && (event.event === 'started' || event.event === 'transcript')) {
      this.setTurnActivityPhase('listening', '语音对话中')
    } else if (type === 'assistantDelta') {
      this.setTurnActivityPhase('generating', '正在生成回复')
    } else if (type === 'toolUse') {
      const toolName = typeof event.toolName === 'string' ? event.toolName : '工具'
      const title = this.engine === 'antigravity' ? antigravityToolProgress(toolName, false, false) : '正在执行工具'
      this.setTurnActivityPhase('tool', title, toolName)
    } else if (type === 'toolResult') {
      const title = this.engine === 'antigravity'
        ? antigravityToolProgress(event.toolName, true, event.isError === true) : '正在处理工具结果'
      this.setTurnActivityPhase('thinking', title)
    } else if (type === 'permissionRequest' || type === 'questionRequest') {
      this.setTurnActivityPhase('waiting', '正在等待你的确认')
    } else if (type === 'codexActivity' && event.status !== 'completed') {
      const title = typeof event.title === 'string' && event.title.trim() ? event.title : '正在处理任务'
      this.setTurnActivityPhase('working', title)
    }
  }

  private setTurnActivityPhase(phase: string, title: string, detail?: string): void {
    if (phase === this.turnActivityPhase && title === this.turnActivityTitle && detail === this.turnActivityDetail) return
    this.turnActivityPhase = phase
    this.turnActivityTitle = title
    this.turnActivityDetail = detail
    this.emitTurnActivity('inProgress')
  }

  private emitTurnActivity(status: 'inProgress' | 'completed'): void {
    if (!this.turnActivityStartedAt) return
    const decorated = this.turnLifecycle.decorate({
      type: 'turnActivity',
      status,
      phase: status === 'completed' ? 'completed' : this.turnActivityPhase,
      title: status === 'completed' ? '本轮已结束' : this.turnActivityTitle,
      detail: status === 'completed' ? undefined : this.turnActivityDetail,
      elapsedMs: Date.now() - this.turnActivityStartedAt,
    })
    if (decorated) this.emitRaw(decorated)
  }

  private stopTurnActivity(): void {
    if (!this.turnActivityStartedAt) return
    this.clearTurnActivityTimer()
    this.emitTurnActivity('completed')
    this.turnActivityStartedAt = 0
    this.turnActivityDetail = undefined
  }

  private clearTurnActivityTimer(): void {
    if (this.turnActivityTimer) clearInterval(this.turnActivityTimer)
    this.turnActivityTimer = undefined
  }

  private emitMcpToolHeartbeat(entry: McpToolWatchdogEntry): void {
    emitToolActivity(event => this.emitTurn({ ...event, watchdogGenerated: true }), {
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      status: 'inProgress',
      title: 'MCP 工具执行中',
      detail: [entry.lastTitle, entry.lastDetail,
        `无活动上限 ${Math.round(entry.timeoutMs / 1_000)} 秒`,
        `总时长上限 ${Math.round(entry.maxDurationMs / 1_000)} 秒`].filter(Boolean).join(' · '),
      elapsedMs: Date.now() - entry.startedAt,
      outcome: 'waiting',
      severity: 'info',
    })
  }

  private emitToolExecutionHeartbeat(entry: ToolExecutionWatchdogEntry): void {
    emitToolActivity(event => this.emitTurn({ ...event, watchdogGenerated: true }), {
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      status: 'inProgress',
      title: '工具仍在执行',
      detail: [entry.lastDetail || entry.lastTitle,
        `无活动上限 ${Math.round(entry.idleTimeoutMs / 1_000)} 秒`,
        `总时长上限 ${Math.round(entry.maxDurationMs / 1_000)} 秒`].filter(Boolean).join(' · '),
      elapsedMs: Date.now() - entry.startedAt,
      outcome: 'waiting',
      severity: 'info',
    })
  }

  private handleToolExecutionTimeout(entry: ToolExecutionWatchdogEntry): void {
    const elapsedMs = Date.now() - entry.startedAt
    const hardLimit = entry.timeoutReason === 'maxDuration'
    const limitMs = hardLimit ? entry.maxDurationMs : entry.idleTimeoutMs
    const message = `工具 ${entry.toolName}${hardLimit ? '执行总时长' : '与本轮均无有效进度'}超过 ${Math.round(limitMs / 1_000)} 秒，已终止当前轮次`
    console.warn(`[sidecar] tool execution timeout session=${this.id} tool=${entry.toolName} call=${entry.toolCallId} reason=${entry.timeoutReason ?? 'idle'} elapsedMs=${elapsedMs}`)
    this.emitTurn({
      type: 'toolResult',
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      output: message,
      isError: true,
      watchdogGenerated: true,
    })
    emitToolActivity(event => this.emitTurn({ ...event, watchdogGenerated: true }), {
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      status: 'failed',
      title: '工具执行超时',
      detail: message,
      elapsedMs,
      outcome: 'timeout',
      severity: 'error',
    })
    this.emitTurn({ type: 'error', code: 'TOOL_EXECUTION_TIMEOUT', message })
    this.abort?.abort(new ToolExecutionTimeoutAbort(entry))

    const fallback = setTimeout(() => {
      if (!this.turnLifecycle.terminal()) {
        this.emitTurn({ type: 'result', usage: {}, stopReason: 'error' })
      }
    }, 2_000)
    fallback.unref?.()
  }

  private failMcpToolTimeout(entry: McpToolWatchdogEntry): void {
    const elapsedMs = Date.now() - entry.startedAt
    const hardLimit = entry.timeoutReason === 'maxDuration'
    const limitSeconds = Math.round((hardLimit ? entry.maxDurationMs : entry.timeoutMs) / 1_000)
    const phase = entry.lastDetail || entry.lastTitle
    const message = `MCP 工具 ${entry.toolName}${hardLimit ? '执行总时长' : '无有效进度'}超过 ${limitSeconds} 秒，已取消当前任务${phase ? `；最后阶段：${phase}` : ''}`
    console.warn(`[sidecar] MCP tool timeout session=${this.id} engine=${this.engine} tool=${entry.toolName} call=${entry.toolCallId} reason=${entry.timeoutReason ?? 'idle'} elapsedMs=${elapsedMs} lastPhase=${phase ?? '-'}`)
    this.emitTurn({
      type: 'toolResult',
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      output: message,
      isError: true,
      watchdogGenerated: true,
    })
    emitToolActivity(event => this.emitTurn({ ...event, watchdogGenerated: true }), {
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      status: 'failed',
      title: 'MCP 工具响应超时',
      detail: message,
      elapsedMs,
      outcome: 'timeout',
      severity: 'error',
    })
    this.emitTurn({ type: 'error', code: 'MCP_TOOL_TIMEOUT', message })
    this.abort?.abort(this.engine === 'codex' ? new McpToolTimeoutAbort(entry) : undefined)

    const fallback = setTimeout(() => {
      if (!this.turnLifecycle.terminal()) {
        this.emitTurn({ type: 'result', usage: {}, stopReason: 'error' })
      }
    }, 2_000)
    fallback.unref?.()
  }

  /**
   * 跑一轮：把用户消息交给 SDK，流式回吐事件。resume 续跑靠 sdkSessionId。
   *
   * 对「启动 native 二进制失败」做有限重试：该二进制有 200MB+，首次启动可能被
   * 杀软实时扫描短暂锁住而 spawn 失败。只在本轮尚未产出任何消息时重试，避免重复输出。
   */
  async runTurn(text: string, systemPrompt?: string, images?: OneShotImage[],
                developerInstructions?: string, requestedTurnId?: string,
                additionalDirectories: string[] = [], voiceCallId?: string,
                prepare?: () => Promise<void>): Promise<void> {
    const turn = this.turnLifecycle.begin(requestedTurnId)
    if (!turn.accepted) {
      this.emitRaw({
        type: 'error',
        code: 'TURN_BUSY',
        message: '上一轮仍在收口，请稍后重试',
        turnId: turn.turnId,
        activeTurnId: turn.blockingTurnId,
      })
      this.emitRaw({ type: 'result', usage: {}, stopReason: 'error', turnId: turn.turnId })
      return
    }
    this.nativeStatus = undefined
    this.claudeFailure = undefined
    this.claudeSuggestion = undefined
    this.mcpToolWatchdog.clear()
    this.toolExecutionWatchdog.clear()
    this.perms.setAvoidDocker(developerInstructions?.includes('FORGE_SUPERVISED_NO_DOCKER=1') === true)
    this.startTurnActivity()
    try {
      // Claim the turn before asynchronous preparation; queue reconciliation must see it as busy.
      if (prepare) await prepare()
      if (!this.turnLifecycle.interrupted()) {
        await this.executeTurn(text, systemPrompt, images, developerInstructions, additionalDirectories, voiceCallId)
      }
    } catch (error) {
      console.error(`[sidecar] turn failed session=${this.id} turn=${turn.turnId}:`, error)
      this.emitTurn({
        type: 'error',
        code: error instanceof HarnessEmptyResponseError ? 'DEEPSEEK_HARNESS_EMPTY_RESPONSE' : 'TURN_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.perms.setAvoidDocker(false)
      if (this.interruptTimer) clearTimeout(this.interruptTimer)
      this.interruptTimer = undefined
      this.mcpToolWatchdog.clear()
      this.toolExecutionWatchdog.clear()
      if (!this.turnLifecycle.terminal()) {
        this.emitTurn({
          type: 'result',
          usage: {},
          stopReason: this.turnLifecycle.fallbackStopReason(),
        })
      }
      this.stopTurnActivity()
      const settledResult = this.turnLifecycle.finish(turn.turnId)
      this.nativeStatus = undefined
      // result 的协议语义是“本轮已彻底结束且可以接收下一轮”，必须在 finish 之后发布。
      if (settledResult) this.emitRaw(settledResult)
      if (settledResult?.stopReason === 'success' && !settledResult.failure && this.claudeSuggestion
        && this.lastAssistantForkAnchor && this.sdkSessionId) {
        this.emitRaw({ type: 'claudePrediction', sessionId: this.id, sdkSessionId: this.sdkSessionId,
          sourceTurnId: this.lastAssistantForkAnchor, text: this.claudeSuggestion })
      }
    }
  }

  private executeTurn(text: string, systemPrompt?: string, images?: OneShotImage[],
                      developerInstructions?: string, additionalDirectories: string[] = [], voiceCallId?: string): Promise<void> {
    return this.engineRegistry.runTurn(this.engine, {
      sessionId: this.engine === 'deepseekHarness' ? this.sdkSessionId ?? this.id : this.id,
      turnId: this.turnLifecycle.snapshot().activeTurnId ?? 'unknown',
      voiceCallId,
      text,
      systemPrompt,
      images: images as EngineImageInput[] | undefined,
      developerInstructions: systemPrompt ? developerInstructions : appendBuiltInHarnessPresets(developerInstructions, {
        cwd: this.cwd, engine: this.engine, toolPolicy: this.toolPolicy, demo: this.demo,
      }),
      additionalDirectories,
      cwd: this.cwd,
      permissionMode: this.permissionMode,
      toolPolicy: this.toolPolicy,
      demo: this.demo,
      requestPermission: (tool, input, signal) => this.perms.canUseTool(tool, input, { signal }),
      signal: this.abort?.signal,
      emit: event => this.emitEngineEvent(event),
    })
  }

  private emitEngineEvent(event: import('./engine/engineContract.js').AgentEvent): void {
    if (event.type === 'assistant.delta' && typeof event.payload.text === 'string') {
      this.emitTurn({ type: 'assistantDelta', text: event.payload.text })
    }
    if (event.type === 'tool.started') {
      const toolCallId = typeof event.payload.toolCallId === 'string' ? event.payload.toolCallId : event.eventId
      const toolName = typeof event.payload.toolName === 'string' ? event.payload.toolName : 'tool'
      this.emitTurn({ type: 'toolUse', toolCallId, toolName, input: event.payload.input ?? {} })
      this.emitTurn({
        type: 'toolActivity', toolCallId, toolName, status: 'inProgress',
        title: `${toolName} 执行中`, detail: 'DeepSeek Harness 正在调用工具',
      })
    }
    if (event.type === 'tool.completed') {
      const toolCallId = typeof event.payload.toolCallId === 'string' ? event.payload.toolCallId : event.eventId
      const toolName = typeof event.payload.toolName === 'string' ? event.payload.toolName : 'tool'
      const output = typeof event.payload.output === 'string' ? event.payload.output : ''
      const isError = event.payload.isError === true
      this.emitTurn({ type: 'toolResult', toolCallId, toolName, output, isError })
      this.emitTurn({
        type: 'toolActivity', toolCallId, toolName, status: 'completed',
        title: isError ? `${toolName} 未通过` : `${toolName} 已完成`, outputTail: output,
        outcome: isError ? 'failed' : 'success', severity: isError ? 'warning' : 'neutral',
      })
    }
    this.emitTurn({ type: 'engineEvent', engineEvent: publicAgentEvent(event) })
  }

  private async runClaudeTurn(text: string, systemPrompt?: string, images?: OneShotImage[],
                              developerInstructions?: string, additionalDirectories: string[] = []): Promise<void> {
    const maxAttempts = 3
    // 轮次一经受理即固定模型与参数；启动阶段异步加载插件期间切换只影响下一轮。
    const turnModel = this.model
    const turnOptions = this.claudeOptions ? { ...this.claudeOptions } : undefined
    const turnBaseUrl = this.apiBaseUrl
    const promptSuggestions = !turnBaseUrl && !systemPrompt && !this.strictNativeResume && this.toolPolicy === 'default'
    const turnEnvironment = { ...this.providerEnv(), CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' }
    // spawn claude.exe 时若 working dir 不存在会直接「exists but failed to launch」；
    // cwd 失效（历史会话来自已删除/改名/异机路径）则回退到用户主目录，避免起不来。
    const safeCwd = existsSync(this.cwd) ? this.cwd : (process.env.USERPROFILE || process.env.HOME || process.cwd())
    if (safeCwd !== this.cwd) {
      console.warn(`[sidecar] 会话 cwd 不存在，回退到 ${safeCwd}（原 cwd: ${this.cwd}）`)
    }
    // 带图片时 prompt 不能是纯字符串，要构造成 SDKUserMessage（text block + image block 混排），
    // 才能让 Claude 真正"看到"图片内容而不只是收到一段文字。每次重试都要拿到全新的生成器实例——
    // 异步生成器只能消费一次，若在循环外只建一次、复用同一个实例，第二次重试会拿到已耗尽的迭代器。
    const buildPrompt = (optionsReady: Promise<void>): AsyncIterable<Record<string, unknown>> => {
      return (async function* () {
        // 确认原生参数已应用后才交出消息，首轮也使用用户选择的强度。
        await optionsReady
        yield {
          type: 'user' as const,
          message: {
            role: 'user' as const,
            content: [
              { type: 'text' as const, text },
              ...(images ?? []).map((img) => ({
                type: 'image' as const,
                source: { type: 'base64' as const, media_type: img.mediaType, data: img.data },
              })),
            ],
          },
          parent_tool_use_id: null,
        }
      })()
    }
    this.lastResponseModel = undefined
    this.lastAssistantForkAnchor = undefined
    this.turnBaseTokens = 0
    this.curMsgTokens = 0
    this.turnHadResult = false
    // 调用诊断日志：本轮发出去的模型 + 是否经第三方网关（排查“真走三方 / 回退官方”的关键）
    console.log(`[sidecar] turn start session=${this.id} model=${turnModel ?? '默认'} via=${turnBaseUrl ?? '官方登录'}`)
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      this.claudeMessageText = new ClaudeMessageText()
      const ac = new AbortController()
      this.abort = ac
      const toolNames = new Map<string, string>() // tool_use_id -> 工具名
      const toolStartedAt = new Map<string, number>()
      let emitted = false
      let nativeStderr = ''

      // MCP：演示会话注入 welfare_db（改数据唯一通道）；普通 Claude 会话若后端就绪(TOOLBOX_API_BASE)
      // 普通会话经Forge访问系统资源；咨询仅注入会话绑定的只读资源门面。
      const mcpServers: Record<string, ReturnType<typeof createWelfareDbServer>> = {}
      if (this.toolPolicy !== 'disabled' && this.toolPolicy !== 'review-only' && this.demo && this.demoApiBase) {
        mcpServers.welfare_db = createWelfareDbServer(this.id, this.demoApiBase)
      }
      const toolboxApiBase = process.env.TOOLBOX_API_BASE
      if (this.toolPolicy !== 'disabled' && this.toolPolicy !== 'review-only' && !this.demo && toolboxApiBase) {
        if (this.toolPolicy !== 'consult-readonly') {
          mcpServers.forge = createForgePendingSqlServer(
            this.id,
            toolboxApiBase,
            true,
          )
        }

      }
      if (this.toolPolicy === 'consult-readonly') {
        const sourceServer = createClaudeConsultSourceServer(this.cwd, this.consultEvidenceSystems)
        if (sourceServer) (mcpServers as Record<string, unknown>)['consult-readonly'] = sourceServer
      }

      if (this.toolPolicy === 'consult-readonly') filterClaudeAssembly(mcpServers, this.consultToolAssembly)
      const gatewayCapabilities = turnBaseUrl && this.toolPolicy !== 'disabled'
        && this.toolPolicy !== 'review-only' && this.toolPolicy !== 'consult-readonly'
        ? claudeGatewayUserCapabilities(undefined, this.cwd) : undefined
      for (const [name, server] of Object.entries(gatewayCapabilities?.mcpServers ?? {})) {
        if (!(name in mcpServers)) (mcpServers as NonNullable<ClaudeOptions['mcpServers']>)[name] = server
      }
      this.claudeSessionMcpNames = new Set(Object.keys(mcpServers))
      const projectPriority = this.toolPolicy !== 'disabled' && this.toolPolicy !== 'review-only'
        && this.toolPolicy !== 'consult-readonly' && hasProjectTaskSkill(this.cwd)
      const priorityPlugins = await claudeProjectPlugins(this.cwd, projectPriority
        ? gatewayCapabilities?.plugins ?? claudeUserPlugins(undefined, this.cwd, 'team-standards') : [])

      let releasePrompt!: () => void
      const optionsReady = new Promise<void>(resolve => { releasePrompt = resolve })
      let activeQuery: ReturnType<typeof query> | undefined
      try {
        const q = activeQuery = query({
          prompt: buildPrompt(optionsReady),
          options: {
            ...((priorityPlugins.plugins.length || gatewayCapabilities?.plugins?.length)
              ? { plugins: priorityPlugins.plugins.length ? priorityPlugins.plugins : gatewayCapabilities!.plugins } : {}),
            // 仅 oneShot 传：作为真正的 system 提示（字符串=替换 SDK 默认 system）。
            // 交互式聊天 runTurn：官方会话走 SDK 默认；第三方网关会话在默认提示后 append 引导词
            // （非 Claude 模型经 API 跑 Claude Code 时会乱用计划模式/ExitPlanMode，慢且易报错）。
            ...(systemPrompt
              ? { systemPrompt: appendWindowsExecutionInstructions([systemPrompt, priorityPlugins.instruction].filter(Boolean).join('\n\n')) }
              : this.demo
                ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: [DEMO_STEER, priorityPlugins.instruction].filter(Boolean).join('\n\n') } }
                : {
                    systemPrompt: {
                      type: 'preset',
                      preset: 'claude_code',
                      append: [windowsExecutionInstructions() ?? '', turnBaseUrl ? GATEWAY_STEER : '',
                        toolboxApiBase && this.forgeSqlRegistration
                          ? FORGE_PENDING_SQL_STEER : '',
                        toolboxApiBase && this.forgeSqlRegistration && this.toolPolicy !== 'consult-readonly'
                          ? PAGE_PREVIEW_STEER : '',
                        developerInstructions ?? '', priorityPlugins.instruction]
                        .filter(Boolean).join('\n\n'),
                    },
                  }),
            // 第三方网关 + 非 plan 模式：禁用 ExitPlanMode，杜绝“进/退计划模式”的无谓往返与校验报错。
            // plan 模式是用户主动选的，保留。官方会话不动。
            ...(turnBaseUrl && this.permissionMode !== 'plan'
              ? { disallowedTools: ['ExitPlanMode'] }
              : {}),
            ...(this.toolPolicy === 'disabled' || this.toolPolicy === 'review-only'
              ? { tools: [], settingSources: [] }
              : {}),
            ...(this.connectTextOnly ? { persistSession: false, maxTurns: 1, strictMcpConfig: true } : {}),
            ...(this.toolPolicy === 'consult-readonly'
              ? {
                  allowedTools: [
                    'Read', 'AskUserQuestion',
                    'mcp__consult-readonly__source_context',
                    'mcp__consult-readonly__consult_resources',
                    'mcp__consult-readonly__consult_resource_query',
                    'mcp__consult-readonly__generate_consult_document',
                    'mcp__consult-readonly__design_consult_document',
                    'mcp__consult-readonly__preview_consult_document',
                    'mcp__consult-readonly__read_consult_attachment',
                    'mcp__consult-readonly__read_consult_history',
                    'mcp__consult-readonly__knowledge_query',
                    'mcp__consult-readonly__source_search',
                    'mcp__consult-readonly__source_read',
                    'mcp__consult-readonly__erp_standby_schema_search',
                    'mcp__consult-readonly__erp_standby_validate_sql',
                    'mcp__forge__prepare_sql_context',
                  ].filter(name => name === 'AskUserQuestion' || assemblyAllowsTool(this.consultToolAssembly, name)),
                  settingSources: [],
                  ...(this.consultToolAssembly ? { tools: ['AskUserQuestion'] } : {}),
                }
              : {}),
            ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
            cwd: safeCwd,
            ...(additionalDirectories.length ? { additionalDirectories } : {}),
            // 网关会话逐轮传入 env/model/resume；官方会话清除继承的网关凭据。
            ...claudeSessionRoutingOptions(turnBaseUrl, turnModel, this.sdkSessionId || undefined, turnEnvironment),
            ...(this.strictNativeResume ? { settingSources: [], tools: [] } : {}),
            permissionMode: this.permissionMode,
            includePartialMessages: true,
            promptSuggestions,
            canUseTool: this.strictNativeResume || this.connectTextOnly
              ? async () => ({ behavior: 'deny', message: this.connectTextOnly ? '本轮禁止工具调用' : '接管确认期间禁止工具调用' })
              : this.perms.canUseTool,
            abortController: ac,
            // 把 native 二进制的 stderr 透到 sidecar 日志，失败时也并入错误信息
            stderr: (s: string) => {
              nativeStderr += s
              process.stderr.write('[claude-native] ' + s)
            },
          },
        } as never)

        if (turnOptions) await applyClaudeSessionOptions(q, turnOptions)
        releasePrompt()
        this.fetchModels(q)

        for await (const m of q as AsyncIterable<Record<string, unknown>>) {
          emitted = true
          if (m.type === 'prompt_suggestion' && !promptSuggestions) continue
          this.handle(m, toolNames, toolStartedAt)
        }
        console.log(`[sidecar] claude stream ended session=${this.id} turnResult=${this.turnHadResult} background=${this.backgroundTasks.length}`)
        // 流正常结束但未见 result（异常收尾/流提前结束）：补发一条，解除前端永久「思考中」。
        if (!this.turnHadResult) {
          console.warn(`[sidecar] 本轮流结束但未见 result，补发以解除前端「思考中」 session=${this.id}`)
          this.emitTurn({ type: 'result', usage: {}, stopReason: 'end_turn' })
        }
        return
      } catch (e: unknown) {
        if (ac.signal.aborted) {
          this.emitTurn({ type: 'result', usage: {}, stopReason: 'interrupted' })
          return
        }
        const message = e instanceof Error ? e.message : String(e)

        // SDK 会话丢失（sidecar 重启后内存清空，旧 sdkSessionId 不再有效）：
        // 清掉失效的 sdkSessionId，下次循环以 resume:undefined 起一个新会话，
        // 用户的消息照常发出去，整个恢复对前端完全透明（不报错、不需用户介入）。
        if (!this.strictNativeResume && message.includes('No conversation found') && this.sdkSessionId && !emitted && attempt < maxAttempts) {
          console.warn(`[sidecar] SDK 会话 ${this.sdkSessionId} 不存在，清除并以新会话重试 session=${this.id}`)
          this.sdkSessionId = undefined
          continue
        }

        const launchFailure = /failed to launch|spawn|ENOENT|EACCES|EPERM/i.test(message)
        if (launchFailure && !emitted && attempt < maxAttempts) {
          console.error(`[sidecar] 启动 Claude 失败(第 ${attempt}/${maxAttempts} 次)，1.5s 后重试：${message}`)
          await delay(1500)
          continue
        }
        const detail = nativeStderr.trim() ? `${message}（${nativeStderr.trim().slice(-300)}）` : message
        this.emitTurn({ type: 'error', code: 'QUERY_FAILED', message: detail })
        return
      } finally {
        // 参数失败时关闭仍等待输入的原生查询，避免遗留进程。
        if (activeQuery) await this.closeClaudeQuery(activeQuery)
        releasePrompt()
        this.abort = undefined
        priorityPlugins.cleanup()
      }
    }
  }

  /** 关闭 Claude 查询后撤销该进程的后台任务快照。 */
  private async closeClaudeQuery(activeQuery: Pick<ReturnType<typeof query>, 'close' | 'return'>): Promise<void> {
    if (this.backgroundTasks.length > 0) {
      console.warn(`[sidecar] closing Claude query with ${this.backgroundTasks.length} background task(s) session=${this.id}`)
    }
    activeQuery.close()
    // 后台快照属于该 CLI 进程；等待 SDK 异步清理，不能在收到 result 或请求中断时提前清空。
    await activeQuery.return(undefined)
    if (this.backgroundTasks.length > 0) {
      this.backgroundTasks = []
      this.emitTurn({ type: 'backgroundTasks', tasks: [] })
    }
  }

  /** 跑一轮 Codex：委托 codexEngine 翻译事件流，AbortController 支持中断。 */
  private async runCodexTurn(text: string, developerInstructions?: string, images?: OneShotImage[], voiceCallId?: string,
                             additionalDirectories: string[] = []): Promise<void> {
    const ac = new AbortController()
    this.abort = ac
    this.interruptRetry = async () => {
      if (!await requestCodexAppServerCleanup(this.id)) await requestCodexSdkCleanup(this.id)
    }
    try {
      await runCodexTurn({
        interactiveVibe: !this.demo && !this.codexHandoffConfirmation,
        handoffConfirmation: this.codexHandoffConfirmation,
        sessionId: this.id,
        voiceCallId,
        text,
        cwd: this.cwd,
        model: this.model,
        reasoningEffort: this.codexReasoningEffort,
        speed: this.codexSpeed,
        permissionMode: this.permissionMode,
        toolPolicy: this.toolPolicy,
        forgeSqlRegistration: this.forgeSqlRegistration,
        developerInstructions,
        additionalDirectories,
        images,
        consultEvidenceSystems: this.consultEvidenceSystems,
        consultToolAssembly: this.consultToolAssembly,
        sdkSessionId: this.sdkSessionId,
        apiBaseUrl: this.apiBaseUrl,
        authToken: this.authToken,
        codexHome: this.codexHome,
        signal: ac.signal,
        emit: (e) => this.emitTurn(e),
        setSdkSessionId: (id) => { this.sdkSessionId = id },
        canUseTool: this.perms.canUseTool,
      })
    } finally {
      if (this.abort === ac) {
        this.abort = undefined
        this.interruptRetry = undefined
      }
    }
  }

  /** 跑一轮 Qwen Code：供应商协议由 qwenEngine 隔离，Session 只提供稳定上下文。 */
  private async runQwenTurn(text: string, developerInstructions?: string, additionalDirectories: string[] = []): Promise<void> {
    const ac = new AbortController()
    this.abort = ac
    try {
      await runQwenTurn({
        text,
        developerInstructions,
        additionalDirectories,
        cwd: this.cwd,
        model: this.model,
        sdkSessionId: this.sdkSessionId,
        permissionMode: this.permissionMode,
        toolPolicy: this.toolPolicy,
        signal: ac.signal,
        emit: event => this.emitTurn(event),
        setSdkSessionId: id => { this.sdkSessionId = id },
        canUseTool: this.perms.canUseTool,
      })
    } finally {
      this.abort = undefined
    }
  }

  private async runEmbeddedTurn(execute: typeof runPiTurn, request: Pick<import('./engine/engineContract.js').EngineTurnRequest,
      'text' | 'developerInstructions' | 'images'>, additionalDirectories: string[]): Promise<void> {
    const controller = new AbortController()
    this.abort = controller
    const timeout = setTimeout(() => controller.abort(new Error('引擎执行超时')), 15 * 60_000)
    try {
      await execute({ text: request.text, developerInstructions: request.developerInstructions,
        images: this.connectTextOnly ? request.images : undefined, additionalDirectories, cwd: this.cwd, model: this.model,
        apiBaseUrl: this.apiBaseUrl, authToken: this.authToken, sdkSessionId: this.sdkSessionId,
        toolsDisabled: this.connectTextOnly,
        signal: controller.signal, emit: event => this.emitTurn(event),
        setSdkSessionId: id => { this.sdkSessionId = id },
        canUseTool: (name, input, options) => {
          if (this.toolPolicy === 'disabled' || this.toolPolicy === 'review-only'
            || (this.permissionMode === 'plan' && !['Read', 'Grep', 'Glob'].includes(name))) {
            return Promise.resolve({ behavior: 'deny', message: '当前会话策略不允许此工具操作' })
          }
          return this.perms.canUseTool(name, input, options)
        } })
    } finally { clearTimeout(timeout); this.abort = undefined }
  }

  private async runZCodeTurn(text: string, developerInstructions?: string): Promise<void> {
    const ac = new AbortController()
    this.abort = ac
    try {
      const execute = (this.id.startsWith('plan-review:') || this.connectTextOnly) && this.toolPolicy === 'disabled'
        ? runZCodeReview : runZCodeTurn
      await execute({ text, developerInstructions, cwd: this.cwd, model: this.model,
        sdkSessionId: this.sdkSessionId, permissionMode: this.permissionMode, toolPolicy: this.toolPolicy,
        signal: ac.signal, emit: event => this.emitTurn(event),
        setSdkSessionId: id => { this.sdkSessionId = id } })
    } finally {
      this.abort = undefined
    }
  }

  private async runHermesTurn(text: string, developerInstructions?: string, images?: readonly { mediaType: string; data: string }[]): Promise<void> {
    const controller = new AbortController()
    this.abort = controller
    try {
      await runHermesTurn({ text, developerInstructions, images, cwd: this.cwd, model: this.model,
        sdkSessionId: this.sdkSessionId, permissionMode: this.permissionMode, toolPolicy: this.toolPolicy,
        signal: controller.signal, emit: event => this.emitTurn(event),
        setSdkSessionId: id => { this.sdkSessionId = id }, canUseTool: this.perms.canUseTool })
    } finally { this.abort = undefined }
  }

  /** 跑一轮 OpenCode：委托 opencodeEngine（多 provider agent），AbortController 支持中断。 */
  private async runOpencodeTurn(text: string, developerInstructions?: string, images?: readonly EngineImageInput[]): Promise<void> {
    const ac = new AbortController()
    this.abort = ac
    try {
      await runOpencodeTurn({
        text,
        images,
        apiBaseUrl: this.apiBaseUrl,
        authToken: this.authToken,
        developerInstructions,
        cwd: this.cwd,
        model: this.model,
        sdkSessionId: this.sdkSessionId,
        signal: ac.signal,
        emit: (e) => this.emitTurn(e),
        setSdkSessionId: (id) => { this.sdkSessionId = id },
        permissionMode: this.permissionMode,
        autoApprove: this.autoApprove,
        toolPolicy: this.toolPolicy,
      })
    } finally {
      this.abort = undefined
    }
  }

  /** 首轮取一次可用模型清单（SDK 控制请求 supportedModels），按 provider 缓存避免重复；失败静默。 */
  private fetchModels(q: unknown): void {
    if (this.modelsFetched) return
    this.modelsFetched = true
    const fn = (q as { supportedModels?: () => Promise<unknown> }).supportedModels
    if (typeof fn !== 'function') return
    const key = providerKey(this.apiBaseUrl) // 存到当前 provider 的缓存槽，不污染其它 provider
    Promise.resolve(fn.call(q))
      .then((models) => {
        if (Array.isArray(models)) {
          claudeModelsByProvider.set(key, models)
          this.emitTurn({ type: 'models', models, current: this.model ?? null })
        }
      })
      .catch((e) => console.warn('[sidecar] supportedModels 失败:', e instanceof Error ? e.message : String(e)))
  }

  /** 切换 provider 后调用：使下一轮 runTurn 重新按新 provider 取一次模型清单。 */
  resetModelsFetched(): void { this.modelsFetched = false }

  /** 当前 Codex 会话由 Forge 构建的 MCP 配置清单，作为来源归约的确定性输入。 */
  codexCapabilityMcpServers(): Array<{ name: string; status: string }> {
    return codexMcpCapabilities(this.toolPolicy, this.id, this.forgeSqlRegistration, {
      codexHome: this.codexHome,
      sourceRoot: this.cwd,
      evidenceSystems: this.consultEvidenceSystems,
    })
  }

  /**
   * 主动重发会话能力。Codex 合并 App Server 运行时、Forge 会话配置和 Auth 全局配置；
   * Claude 则重发最近一次 SDK init 快照，下一轮 SDK init 会继续更新该快照。
   */
  refreshCapabilities(): void {
    if (this.engine === 'antigravity') {
      this.emitTurn({
        type: 'init', sdkSessionId: this.sdkSessionId ?? null, slashCommands: [], skills: [], agents: [], mcpServers: [], outputStyle: null,
      })
      void listAntigravityModels()
        .then(models => this.emitTurn({ type: 'models', models, current: this.model ?? null }))
        .catch(error => console.warn(`[sidecar] Antigravity 模型目录暂不可用，保留当前选择：${error instanceof Error ? error.message : String(error)}`))
      return
    }
    if (this.engine === 'deepseekHarness' || this.engine === 'zcode' || this.engine === 'hermes') {
      this.emitTurn({
        type: 'init', sdkSessionId: this.engine !== 'deepseekHarness' ? this.sdkSessionId ?? null : null,
        slashCommands: [], skills: [], agents: [], mcpServers: [], outputStyle: null,
      })
      return
    }
    if (this.engine === 'opencode') {
      const identity = [this.apiBaseUrl, this.authToken, this.model]
      if (!this.apiBaseUrl) void emitOpencodeModels(this.cwd, event => {
        if (this.engine === 'opencode' && identity.every((value, i) => value === [this.apiBaseUrl, this.authToken, this.model][i])) this.emitTurn(event)
      }, this.model)
      return
    }
    if (this.engine === 'codex') {
      if (!process.env.TOOLBOX_API_BASE) {
        this.emitTurn({
          type: 'error',
          code: 'CAPABILITIES_UNAVAILABLE',
          message: 'sidecar 缺少 TOOLBOX_API_BASE，请重启 kai-toolbox 后端以重新拉起 sidecar',
        })
      }
      const configured = this.codexCapabilityMcpServers()
      void inspectCodexSessionCapabilities({
        threadId: this.sdkSessionId,
        cwd: this.cwd,
        codexHome: this.codexHome,
        configuredMcpServers: configured,
        forceReload: true,
      }).then(snapshot => {
        this.capabilities = snapshot
        this.emitTurn({
          type: 'init',
          sdkSessionId: this.sdkSessionId ?? null,
          ...snapshot,
        })
      }).catch(error => {
        const message = error instanceof Error ? error.message : String(error)
        const snapshot = configuredCapabilitySnapshot(
          configured,
          [`会话能力刷新失败：${message}`],
          configuredMcpServerNames(this.codexHome),
        )
        this.capabilities = snapshot
        this.emitTurn({ type: 'init', sdkSessionId: this.sdkSessionId ?? null, ...snapshot })
      })
      return
    }
    this.emitTurn({ type: 'init', sdkSessionId: this.sdkSessionId ?? null, ...this.capabilities })
  }

  /** Run one Antigravity turn with explicit conversation-id resume. */
  private async runAntigravityTurn(text: string, developerInstructions?: string,
                                   additionalDirectories: string[] = []): Promise<void> {
    const ac = new AbortController()
    this.abort = ac
    try {
      await runAntigravityTurn({
        text,
        developerInstructions,
        additionalDirectories,
        cwd: this.cwd,
        model: this.model,
        permissionMode: this.permissionMode,
        sdkSessionId: this.sdkSessionId,
        signal: ac.signal,
        emit: event => this.emitTurn(event),
        setSdkSessionId: id => { this.sdkSessionId = id },
      })
    } finally {
      this.abort = undefined
    }
  }

  /** 当前 provider 的子进程环境：第三方走网关 env，否则官方 env（剔除网关变量）。供模型刷新按会话 provider 询问。 */
  providerEnv(): NodeJS.ProcessEnv { return this.apiBaseUrl ? this.gatewayEnv() : this.officialEnv() }

  // 把 SDK 消息翻译成与 Java 约定的事件
  private handle(
    m: Record<string, unknown>,
    toolNames: Map<string, string>,
    toolStartedAt: Map<string, number>,
  ): void {
    const text = this.claudeMessageText.accept(m)
    if (text) this.emitTurn({ type: 'assistantDelta', text })
    const type = m.type as string
    switch (type) {
      case 'system': {
        if (!m.parent_tool_use_id && (!this.sdkSessionId || !m.session_id || m.session_id === this.sdkSessionId)) {
          const status = claudeSessionStatus(m)
          if (status) this.observeNativeStatus(status)
          if (m.subtype === 'session_state_changed') {
            console.log(`[sidecar] claude session_state=${String(m.state)} session=${this.id} turnResult=${this.turnHadResult} background=${this.backgroundTasks.length}`)
          }
          if (m.subtype === 'model_refusal_no_fallback') this.claudeFailure = classifyTurnFailure(m.subtype)
        }
        if (m.subtype === 'init' && m.session_id) {
          // 只在新建会话（sdkSessionId 为空）时更新 session ID，避免 feature-dev 等 plugin
          // 的并行子 agent 也会发 init 事件，把主会话 sdkSessionId 覆盖成子 agent 的 ID，
          // 导致下次续跑时 "No conversation found"（子 agent 的 SDK 会话已结束）。
          const eventSessionId = String(m.session_id)
          const isMainSession = !this.sdkSessionId || this.sdkSessionId === eventSessionId
          if (!this.sdkSessionId) this.sdkSessionId = eventSessionId
          // 无论是主会话还是子 agent，init 事件的能力清单都只在主会话时透传前端
          if (isMainSession) {
            const slashCommands = Array.isArray(m.slash_commands) ? m.slash_commands : []
            const skills = Array.isArray(m.skills) ? m.skills.map(String) : []
            const agents = Array.isArray(m.agents) ? m.agents : []
            const mcpServers = Array.isArray(m.mcp_servers)
              ? (m.mcp_servers as Array<Record<string, unknown>>).map((s): McpCapability => ({
                  name: String(s.name ?? ''),
                  status: String(s.status ?? ''),
                  verified: true,
                  toolInventoryComplete: false,
                  tools: [],
                  provenance: this.claudeSessionMcpNames.has(String(s.name ?? ''))
                    ? [{ origin: 'forge-session', scope: 'session', sourceId: String(s.name ?? ''), effective: true, evidence: 'runtime' }]
                    : [{ origin: 'unknown', scope: 'unknown', effective: true, evidence: 'runtime' }],
                }))
              : []
            const outputStyle = typeof m.output_style === 'string' ? m.output_style : null
            const skillDetails: SkillCapability[] = skills.map(name => {
              const claudePath = join(this.cwd, '.claude', 'skills', name, 'SKILL.md')
              const codexPath = join(this.cwd, '.agents', 'skills', name, 'SKILL.md')
              const path = existsSync(claudePath) ? claudePath : existsSync(codexPath) ? codexPath : undefined
              return {
                name,
                description: '',
                enabled: true,
                scope: path ? 'repo' : 'unknown',
                ...(path ? { path, ...managedSkillEvidence(name, path) } : {}),
                toolDependencies: [],
                provenance: path
                  ? [{ origin: 'project-local', scope: 'project', effective: true, evidence: 'runtime' }]
                  : [{ origin: 'unknown', scope: 'unknown', effective: true, evidence: 'runtime' }],
              }
            })
            this.capabilities = {
              slashCommands,
              skills,
              skillDetails,
              plugins: [],
              agents,
              mcpServers,
              outputStyle,
              capabilitySource: 'claude-sdk',
              capabilityRefreshedAt: Date.now(),
              capabilityErrors: [],
            }
            this.emitTurn({ type: 'init', sdkSessionId: this.sdkSessionId, ...this.capabilities })
          }
        } else if (m.subtype === 'background_tasks_changed') {
          // SDK 的 REPLACE 语义：每次都是"当前存活的全量后台任务"，直接整体覆盖，不用配对
          // task_started/task_notification 这类边沿事件——漏掉一个边沿事件也不会导致状态卡死。
          // SDK 约定 ambient（监听器、skip_transcript 任务）不是活动，宿主应排除；否则会话会一直被判为有后台任务而只能排队。
          const tasks = (Array.isArray(m.tasks) ? (m.tasks as Array<Record<string, unknown>>) : []).filter(t => t.ambient !== true)
          this.backgroundTasks = tasks.map(t => ({
            taskId: String(t.task_id ?? ''),
            taskType: String(t.task_type ?? ''),
            description: String(t.description ?? ''),
          }))
          this.emitTurn({ type: 'backgroundTasks', tasks: this.backgroundTasks })
        }
        break
      }
      case 'stream_event': {
        const ev = m.event as Record<string, unknown> | undefined
        if (ev?.type === 'message_start') {
          // 新一段消息（tool-use 后续跑会开新消息）：把上一段的输出 token 计入基数
          this.turnBaseTokens += this.curMsgTokens
          this.curMsgTokens = 0
        } else if (ev?.type === 'message_delta') {
          // message_delta.usage.output_tokens 为该消息累计输出 token；配合基数得到本轮实时总量
          const ot = (ev.usage as Record<string, unknown> | undefined)?.output_tokens
          if (typeof ot === 'number') {
            this.curMsgTokens = ot
            this.emitTurn({ type: 'turnProgress', outputTokens: this.turnBaseTokens + ot })
          }
        }
        break
      }
      case 'tool_progress': {
        const toolCallId = String(m.tool_use_id ?? '')
        const toolName = String(m.tool_name ?? toolNames.get(toolCallId) ?? 'tool')
        const elapsedSeconds = typeof m.elapsed_time_seconds === 'number' ? m.elapsed_time_seconds : undefined
        emitToolActivity(event => this.emitTurn(event), {
          toolCallId,
          toolName,
          status: 'inProgress',
          elapsedMs: elapsedSeconds == null ? elapsedSince(toolStartedAt.get(toolCallId)) : elapsedSeconds * 1_000,
        })
        break
      }
      case 'assistant': {
        if (!m.parent_tool_use_id && (!this.sdkSessionId || !m.session_id || m.session_id === this.sdkSessionId)) {
          this.claudeFailure = m.error ? classifyTurnFailure(m.error) : undefined
        }
        const msg = m.message as Record<string, unknown> | undefined
        // API 响应里的真实模型（权威，非模型自述）——网关把请求路由到哪个上游，这里就是哪个
        const mdl = msg?.model
        const responseModel = verifiableResponseModel(mdl)
        if (responseModel) this.lastResponseModel = responseModel
        const content = msg?.content as Array<Record<string, unknown>> | undefined
        const assistantUuid = typeof m.uuid === 'string' ? m.uuid : undefined
        const hasText = content?.some(b => b.type === 'text' && typeof b.text === 'string' && b.text.length > 0)
        if (assistantUuid && hasText) this.lastAssistantForkAnchor = assistantUuid
        for (const b of content ?? []) {
          if (b.type === 'tool_use') {
            const toolCallId = String(b.id ?? '')
            const toolName = String(b.name ?? 'tool')
            toolNames.set(toolCallId, toolName)
            toolStartedAt.set(toolCallId, Date.now())
            this.emitTurn({ type: 'toolUse', toolCallId, toolName, input: b.input })
            emitToolActivity(event => this.emitTurn(event), {
              toolCallId,
              toolName,
              status: 'inProgress',
              detail: summarizeToolInput(b.input),
              elapsedMs: 0,
            })
          }
        }
        break
      }
      case 'user': {
        const content = (m.message as Record<string, unknown>)?.content as Array<Record<string, unknown>> | undefined
        // 真用户文本回合（带 uuid、非 tool_result、非合成）→ 上报 uuid，供异常清理回退定位
        const uuid = m.uuid as string | undefined
        const isToolResult = Array.isArray(content) && content.some(b => b?.type === 'tool_result')
        if (uuid && !isToolResult && !m.isSynthetic) {
          this.emitTurn({ type: 'userMessage', uuid })
        }
        for (const b of content ?? []) {
          if (b.type === 'tool_result') {
            const toolCallId = String(b.tool_use_id ?? '')
            const toolName = toolNames.get(toolCallId) ?? ''
            const output = stringifyContent(b.content)
            const isError = Boolean(b.is_error)
            const classification = classifyCommandResult(toolName, undefined, output, isError)
            this.emitTurn({
              type: 'toolResult',
              toolCallId,
              toolName,
              output,
              isError,
            })
            emitToolActivity(event => this.emitTurn(event), {
              toolCallId,
              toolName,
              status: isError ? 'failed' : 'completed',
              title: classification?.title,
              elapsedMs: elapsedSince(toolStartedAt.get(toolCallId)),
              outputTail: activityOutputTail(output),
              outcome: classification?.outcome,
              severity: classification?.severity,
            })
            toolStartedAt.delete(toolCallId)
          }
        }
        break
      }
      case 'prompt_suggestion': {
        if (this.turnHadResult && this.sdkSessionId && m.session_id === this.sdkSessionId && typeof m.suggestion === 'string') {
          const text = m.suggestion.trim()
          if (text && text.length <= 1000) this.claudeSuggestion = text
        }
        break
      }
      case 'result': {
        if (m.parent_tool_use_id || this.sdkSessionId && m.session_id && m.session_id !== this.sdkSessionId) break
        this.turnHadResult = true
        if (m.session_id) this.sdkSessionId = m.session_id as string
        if (this.lastAssistantForkAnchor) {
          this.emitTurn({ type: 'forkAnchor', anchor: this.lastAssistantForkAnchor })
        }
        // 调用诊断：请求模型 vs API 实际返回模型 + 是否经网关，先于 result 发，供前端区块展示
        console.log(`[sidecar] turn done session=${this.id} requested=${this.model ?? '默认'} responded=${this.lastResponseModel ?? '?'} via=${this.apiBaseUrl ?? '官方登录'}`)
        this.emitTurn({
          type: 'turnInfo',
          requestedModel: this.model ?? null,
          responseModel: this.lastResponseModel ?? null,
          viaGateway: !!this.apiBaseUrl,
          baseUrl: this.apiBaseUrl ?? null,
        })
        const failure = claudeTurnFailure(m, this.claudeFailure)
        this.emitTurn({ type: 'result', usage: m.usage ?? {},
          stopReason: failure && m.subtype === 'success' ? 'error' : m.subtype ?? 'end_turn',
          ...(failure ? { failure } : {}) })
        break
      }
    }
  }

  decide(reqId: string, d: Decision): void {
    if (this.engine === 'opencode') {
      void answerOpencodePermission(this.sdkSessionId, reqId, d.behavior, this.cwd, event => this.emitTurn(event))
      return
    }
    this.perms.resolve(reqId, d)
  }

  /**
   * 中断当前轮。顺序很关键：必须先 rejectAll() 再 abort()。
   *
   * claude.exe 是 SDK 的子进程，工具审批走 stdio 控制流的同步请求——它发出 can_use_tool 后
   * 阻塞等 control_response。abort() 会让 SDK 关掉这条流（Windows 上「杀子进程」就是 stdin.end()），
   * 一旦先 abort，rejectAll() 产生的 deny 响应就再也写不进管道，CLI 只能报
   * 「tool permission stream closed before response received」并把该次调用判为失败。
   * 反过来先 rejectAll()，挂起的 canUseTool 立刻 resolve 成 deny，响应能正常回到 CLI；
   * 短暂延时让 SDK 把 control_response 写出去，最后才关流。
   */
  interrupt(expectedTurnId?: string): InterruptSnapshot {
    const hadPending = this.perms.rejectAll()
    const hadActiveTurn = this.abort != null
    const snapshot = this.turnLifecycle.requestInterrupt(expectedTurnId, hadPending)
    console.log(`[sidecar] interrupt requested session=${this.id} engine=${this.engine} active=${hadActiveTurn} pendingDecision=${hadPending} outcome=${snapshot.outcome} turn=${snapshot.activeTurnId ?? 'none'}`)
    if (snapshot.outcome !== 'accepted') return snapshot
    this.setTurnActivityPhase('interrupting', '正在终止代码引擎，等待执行清理')
    if (!hadPending) {
      void this.interruptEngine() // 无未决审批，没什么要等的，立刻关
    } else {
      // 有未决审批：让 canUseTool 的续体跑完、SDK 把 deny 的 control_response 写出去，再关传输层。
      // setTimeout(0) 排在整个微任务队列之后，足以覆盖 promise 链；这点延迟对「中断」体感无影响。
      setTimeout(() => { void this.interruptEngine() }, INTERRUPT_DENY_FLUSH_MS)
    }
    const interruptedTurnId = snapshot.activeTurnId
    if (this.interruptTimer) clearTimeout(this.interruptTimer)
    this.interruptTimer = setTimeout(() => {
      const state = this.turnLifecycle.snapshot(interruptedTurnId)
      if (state.outcome !== 'accepted') return
      console.warn(`[sidecar] interrupt cleanup pending session=${this.id} engine=${this.engine} turn=${interruptedTurnId}`)
      void this.interruptEngine()
      this.setTurnActivityPhase('interrupting', '中断仍待确认，可重试终止')
      this.emitTurn({ type: 'warning', code: 'INTERRUPT_CLEANUP_PENDING',
        message: '引擎中断尚未确认，可再次点击终止重试；运行与队列仍保持锁定。' })
    }, 30_000)
    this.interruptTimer.unref?.()
    return snapshot
  }

  private async interruptEngine(): Promise<void> {
    try {
      await this.engineRegistry.interrupt(this.engine)
    } catch (error) {
      console.error(`[sidecar] native interrupt failed session=${this.id} engine=${this.engine}:`, error)
      this.emitTurn({
        type: 'error',
        code: 'ENGINE_INTERRUPT_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  turnState(expectedTurnId?: string): InterruptSnapshot {
    return this.turnLifecycle.snapshot(expectedTurnId)
  }

  /** 返回指定会话在Sidecar与Agent适配层的实时状态，不触发任何状态迁移。 */
  runtimeState(expectedTurnId?: string): SessionRuntimeSnapshot {
    const turn = this.turnLifecycle.snapshot(expectedTurnId)
    const active = turn.active
    const pendingDecision = this.perms.hasPending()
    const phase = active ? this.turnActivityPhase : undefined
    const engineState = this.engineRegistry.runtimeState(this.engine, {
      active,
      pendingDecision,
      phase,
      hasActiveController: this.abort != null,
    })
    return {
      sessionPresent: true,
      engine: this.engine,
      active,
      pendingDecision,
      backgroundTaskCount: this.backgroundTasks.length,
      activeTurnId: turn.activeTurnId,
      phase,
      agentState: engineState.agentState,
      lastHeartbeatAt: Date.now(),
      ...(active && this.nativeStatus?.turnId === turn.activeTurnId ? { nativeStatus: this.nativeStatus } : {}),
    }
  }

  private gatewayEnv(): NodeJS.ProcessEnv {
    return claudeGatewayEnvironment(this.apiBaseUrl, this.authToken ?? '', this.model, process.env)
  }

  /**
   * 官方会话的子进程环境：从 sidecar 继承的 process.env 出发，显式删除 ANTHROPIC 网关相关变量，
   * 保证「切回官方」绝不走三方——即便运行后端的 shell 预设了这些变量。其余环境（PATH、官方登录态等）保留。
   */
  private officialEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env }
    delete env.ANTHROPIC_BASE_URL
    delete env.ANTHROPIC_AUTH_TOKEN
    delete env.ANTHROPIC_API_KEY
    return env
  }

  async dispose(): Promise<void> {
    await this.engineRegistry.dispose()
  }
}

export interface HandoffSource {
  cwd: string
  codexHome?: string
  apiBaseUrl?: string
  authToken?: string
}

export interface HandoffActivation {
  cwd: string
  codexHome?: string
  mode?: string
  autoApprove?: boolean
  reasoningEffort?: string
  speed?: string
}

/** 多会话路由：一个 sidecar 进程内按 sessionId 管理多个 Session。 */
export class SessionManager {
  private readonly handoffs = new Map<string, { requestId: string; result: Promise<void> }>()
  private readonly reviewConfiguration = new Map<string, Promise<void>>()
  private sessions = new Map<string, Session>()
  private oneShotControllers = new Map<string, AbortController>()
  private pendingCodexOptions = new Map<string, { reasoningEffort?: CodexReasoningEffort; speed: CodexSpeed }>()
  /** 模型目录同步：按引擎与 provider 拉取、缓存并下发模型清单。 */
  private readonly models: SessionModelSync

  constructor(private emit: Emit, private readonly engineCatalog?: EngineCatalog) {
    this.models = new SessionModelSync(() => this.sessions, (id, event) => this.emit(id, event),
      (id, session) => this.ensureReviewDefaults(id, session))
    // 启动即预热 Claude 模型清单（控制请求，不跑对话），消除重启后首次进会话的空窗
    void prewarmClaudeModels()
    // 定时同步：Claude Code 会自更新，二进制升级后支持的模型会变。每 6 小时重新询问一次并广播给所有
    // Claude 会话，长时间不重启也能拿到最新清单。unref 避免这个定时器拖住进程退出。
    const timer = setInterval(() => { void this.refreshModels(null) }, 6 * 60 * 60 * 1000)
    if (typeof timer.unref === 'function') timer.unref()
  }

  /** 同步模型清单，严格按 provider 隔离；规则见 SessionModelSync.refresh。 */
  async refreshModels(sessionId: string | null): Promise<void> {
    await this.models.refresh(sessionId)
  }

  /** 主动刷新当前会话能力清单，不触发模型调用。 */
  refreshCapabilities(id: string): void {
    const session = this.sessions.get(id)
    if (!session) {
      this.emit(id, { type: 'error', code: 'SESSION_NOT_FOUND', message: '会话不存在，无法刷新能力' })
      return
    }
    session.refreshCapabilities()
  }

  start(id: string, cwd: string, model?: string, mode?: string, engine?: string, apiBaseUrl?: string, authToken?: string, codexHome?: string,
        demo?: boolean, demoApiBase?: string, autoApprove?: boolean, codexReasoningEffort?: string, codexSpeed?: string,
        toolPolicy?: string, consultEvidenceSystems: string[] = [], selection?: { requestId: string; nativeId?: string }): void {
    if (!this.acceptEngine(id, engine)) return
    const s = new Session(id, cwd || process.env.HOME || process.cwd(), (e) => {
      if (this.sessions.get(id) !== s) return
      this.emit(id, s.consultSegmentId ? { ...e, consultSegmentId: s.consultSegmentId } : e)
    })
    if (model) s.model = model
    if (isEngineId(engine)) s.engine = engine
    if (selection?.nativeId) s.sdkSessionId = selection.nativeId
    if (apiBaseUrl) { s.apiBaseUrl = apiBaseUrl; s.authToken = authToken }
    if (codexHome) s.codexHome = codexHome
    if (mode) { s.permissionMode = mode; s.perms.setMode(mode) }
    if (autoApprove) { s.autoApprove = true; s.perms.setAutoApprove(true) }
    s.toolPolicy = normalizeSessionToolPolicy(toolPolicy)
    s.consultEvidenceSystems = normalizeConsultEvidenceSystems(consultEvidenceSystems)
    s.perms.setToolPolicy(s.toolPolicy)
    s.codexReasoningEffort = isCodexReasoningEffort(codexReasoningEffort)
      ? codexReasoningEffort
      : undefined
    s.codexSpeed = normalizeCodexSpeed(codexSpeed)
    this.applyCodexOptions(id, s)
    // 演示会话：cwd 即副本根，权限走 demo 沙箱硬裁决（忽略 mode），注入 welfare_db。
    if (demo) {
      s.demo = true
      s.demoApiBase = demoApiBase
      s.perms.setDemo(s.cwd)
    }
    const previous = this.sessions.get(id)
    this.sessions.set(id, s)
    if (selection && previous) void previous.dispose().catch(() => {})
    // 立即回一个 init（sdkSessionId 暂为 null），让前端拿到 Ready 启用输入；
    // 真正的 sdkSessionId 在首轮 system/init 时再次回传。
    this.emit(id, {
      type: 'init',
      sdkSessionId: s.sdkSessionId ?? null,
      ...(selection ? { selectionRequestId: selection.requestId, engine: s.engine } : {}),
      ...(s.engine === 'codex' ? { mcpServers: s.codexCapabilityMcpServers() } : {}),
    })
    this.models.emitCachedModels(id, s)
    if (s.engine === 'opencode') s.refreshCapabilities()
  }

  /**
   * 恢复会话。mode/autoApprove 必须由 Java 一并回灌：sidecar 重建后 Session 是全新对象，
   * 权限模式会退回 default。以前只靠前端收到 ready 后补发 setMode 纠正，可一旦当时没有浏览器在线
   * （用户切走了页面 / 后端自愈式 resume），模式就长期停在 default——本该「全自动」的会话又开始弹审批，
   * 而弹了也没人看，最终超时 deny 或中断成 stream closed。
   */
  resume(id: string, sdkSessionId: string, cwd: string, engine?: string, apiBaseUrl?: string, authToken?: string, codexHome?: string,
         mode?: string, autoApprove?: boolean, model?: string, codexReasoningEffort?: string, codexSpeed?: string,
         toolPolicy?: string, consultEvidenceSystems: string[] = []): void {
    if (!this.acceptEngine(id, engine)) return
    let s = this.sessions.get(id)
    if (!s) {
      const created = new Session(id, cwd, (e) => {
        if (this.sessions.get(id) !== created) return
        this.emit(id, created.consultSegmentId ? { ...e, consultSegmentId: created.consultSegmentId } : e)
      })
      s = created
      this.sessions.set(id, s)
    }
    if (sdkSessionId || (isEngineId(engine) && s.engine !== engine)) s.sdkSessionId = sdkSessionId || undefined
    if (cwd) {
      s.cwd = cwd
      s.perms.setExecutionContext(cwd, s.id)
    }
    if (isEngineId(engine)) s.engine = engine
    if (apiBaseUrl) { s.apiBaseUrl = apiBaseUrl; s.authToken = authToken }
    s.codexHome = codexHome || undefined
    if (mode) { s.permissionMode = mode; s.perms.setMode(mode) }
    if (autoApprove != null) { s.autoApprove = autoApprove; s.perms.setAutoApprove(autoApprove) }
    s.toolPolicy = normalizeSessionToolPolicy(toolPolicy)
    s.consultEvidenceSystems = normalizeConsultEvidenceSystems(consultEvidenceSystems)
    s.perms.setToolPolicy(s.toolPolicy)
    s.model = model || undefined
    this.setCodexOptions(id, codexReasoningEffort ?? '', codexSpeed ?? 'default')
    this.applyCodexOptions(id, s)
    this.emit(id, { type: 'init', engine: s.engine, sdkSessionId: s.sdkSessionId ?? null,
      ...(s.engine === 'codex' ? { mcpServers: s.codexCapabilityMcpServers() } : {}) })
    this.models.emitCachedModels(id, s)
    if (s.engine === 'opencode') s.refreshCapabilities()
  }

  /**
   * 评审会话只保留“使用官方默认”的语义：模型值永远为空，推理强度只接受
   * App Server 对 isDefault=true 模型声明的 defaultReasoningEffort。目录失败时不猜第一项，
   * 留空交给 App Server/SDK 自身默认，并通过非终态告警明确降级状态。
   */
  private ensureReviewDefaults(id: string, session: Session): Promise<void> {
    const existing = this.reviewConfiguration.get(id)
    if (existing) return existing
    const resolving = (async () => {
      session.model = undefined
      session.codexSpeed = 'default'
      session.codexReasoningEffort = undefined
      try {
        const models = await listCodexModels(session.codexHome)
        if (this.sessions.get(id) !== session || session.toolPolicy !== 'review-only') return
        const defaultModel = findDefaultCodexModel(models)
        if (!defaultModel) throw new Error('model/list 未返回 isDefault=true 的模型')
        session.codexReasoningEffort = isCodexReasoningEffort(defaultModel.defaultReasoningEffort)
          ? defaultModel.defaultReasoningEffort
          : undefined
        this.emit(id, { type: 'models', models, current: null })
      } catch (error) {
        if (this.sessions.get(id) !== session) return
        const message = error instanceof Error ? error.message : String(error)
        this.emit(id, {
          type: 'warning', code: 'REVIEW_MODEL_CATALOG_FALLBACK',
          message: `Codex 默认模型目录同步失败；未猜测模型，将由运行通道使用官方默认配置：${message}`,
        })
      }
    })()
    this.reviewConfiguration.set(id, resolving)
    return resolving
  }

  user(id: string, text: string, developerInstructions?: string, sessionContext?: string,
       additionalDirectories: string[] = [], turnId?: string, images?: OneShotImage[],
       turnToolPolicy?: string, consultToolAssembly?: unknown, voiceCallId?: string): void {
    if (this.handoffs.has(id)) {
      this.emit(id, { type: 'error', code: 'ENGINE_HANDOFF_BUSY', message: '引擎交接中，未执行本次输入', turnId })
      this.emit(id, { type: 'result', stopReason: 'error', usage: {}, turnId })
      return
    }
    const s = this.sessions.get(id)
    if (!s) {
      this.emit(id, { type: 'error', code: 'SESSION_NOT_FOUND', message: '会话不存在' })
      return
    }
    // fire-and-forget，但必须收敛异常：runTurn 的非 Claude 引擎分支没有内层 catch，
    // 一旦 reject 会变成 unhandledRejection 拖垮整个 sidecar。这里兜成该会话的 error+result，解除前端「思考中」。
    const restricted = s.toolPolicy === 'consult-readonly' || s.toolPolicy === 'review-only'
    const hiddenInstructions = restricted ? developerInstructions?.trim() || undefined : sessionContext?.trim() || undefined
    const safeAdditionalDirectories = restricted ? [] : additionalDirectories
    // Only an accepted turn may replace the active worker's scope and permission policy.
    const prepare = s.toolPolicy === 'consult-readonly' ? async () => {
      s.consultToolAssembly = parseConsultToolAssembly(consultToolAssembly)
      s.perms.consultToolAssembly = s.consultToolAssembly
    } : s.toolPolicy === 'review-only' ? () => this.ensureReviewDefaults(id, s) : undefined
    s.runTurn(text, undefined, images, hiddenInstructions, turnId, safeAdditionalDirectories, voiceCallId, prepare).catch((e) => {
      console.error('[sidecar] runTurn 异常（已兜住）session=' + id + ':', e)
      this.emit(id, { type: 'error', code: 'TURN_FAILED', message: e instanceof Error ? e.message : String(e), turnId })
      this.emit(id, { type: 'result', usage: {}, stopReason: 'error', turnId })
    })
  }

  decide(id: string, reqId: string, d: Decision): void {
    this.sessions.get(id)?.decide(reqId, d)
  }

  interrupt(id: string, turnId?: string): InterruptAck {
    const oneShot = this.oneShotControllers.get(id)
    if (oneShot) {
      oneShot.abort()
      return { outcome: 'accepted', active: true, pendingDecision: false, activeTurnId: turnId }
    }
    const session = this.sessions.get(id)
    if (!session) return { outcome: 'sessionNotFound', active: false, pendingDecision: false }
    return session.interrupt(turnId)
  }

  /** 追加输入到官方 Codex 当前活跃轮次，不创建新 turn。 */
  async steer(id: string, text: string): Promise<void> {
    const session = this.sessions.get(id)
    if (!session) {
      this.emit(id, { type: 'warning', code: 'SESSION_NOT_FOUND', message: '追加消息失败：会话不存在' })
      return
    }
    if (session.engine !== 'codex' || session.apiBaseUrl?.trim()) {
      this.emit(id, { type: 'warning', code: 'STEER_UNSUPPORTED', message: '当前引擎不支持追加到运行中轮次' })
      return
    }
    try {
      const accepted = await steerCodexTurn(id, text)
      if (!accepted) {
        this.emit(id, { type: 'warning', code: 'NO_ACTIVE_CODEX_TURN', message: 'Codex 当前轮已结束，请作为下一条消息发送' })
      }
    } catch (error) {
      this.emit(id, {
        type: 'warning',
        code: 'CODEX_STEER_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  turnState(id: string, turnId?: string): InterruptAck {
    const oneShot = this.oneShotControllers.get(id)
    if (oneShot) {
      return {
        outcome: oneShot.signal.aborted ? 'alreadyStopped' : 'accepted',
        active: !oneShot.signal.aborted,
        pendingDecision: false,
        activeTurnId: turnId,
      }
    }
    const session = this.sessions.get(id)
    if (!session) return { outcome: 'sessionNotFound', active: false, pendingDecision: false }
    return session.turnState(turnId)
  }

  /** 查询持久会话的Sidecar与Agent运行快照。 */
  runtimeState(id: string, turnId?: string): SessionRuntimeSnapshot {
    const oneShot = this.oneShotControllers.get(id)
    if (oneShot) {
      const active = !oneShot.signal.aborted
      return {
        sessionPresent: true,
        active,
        pendingDecision: false,
        backgroundTaskCount: 0,
        activeTurnId: turnId,
        agentState: active ? 'running' : 'idle',
        lastHeartbeatAt: Date.now(),
      }
    }
    const session = this.sessions.get(id)
    if (session) return session.runtimeState(turnId)
    return {
      sessionPresent: false,
      active: false,
      pendingDecision: false,
      backgroundTaskCount: 0,
      agentState: 'unknown',
      lastHeartbeatAt: Date.now(),
    }
  }

  /** 切换会话权限模式，下一轮 runTurn 生效。 */
  configureConsultAccount(id: string, value: unknown): void {
    const config = value as { codexHome?: unknown; model?: unknown; segmentId?: unknown; resetThread?: unknown; reasoningEffort?: unknown; speed?: unknown }
    const original = this.sessions.get(id)
    if (!original || original.toolPolicy !== 'consult-readonly') {
      throw new Error('统一账号只适用于原业务咨询会话')
    }
    const state = original.runtimeState()
    if (state.active || state.pendingDecision || state.backgroundTaskCount > 0) throw new Error('咨询仍有活动任务，不能切换账号')
    if (typeof config.codexHome !== 'string' || !config.codexHome || typeof config.model !== 'string'
      || !config.model || typeof config.segmentId !== 'string' || !config.segmentId) throw new Error('咨询账号快照无效')
    if (!config.resetThread && (original.codexHome !== config.codexHome || original.engine !== 'codex')) throw new Error('账号变化必须建立新原生线程')
    if (config.resetThread === true) {
      this.pendingCodexOptions.delete(id)
      this.start(id, original.cwd, config.model, 'plan', 'codex', undefined, undefined, config.codexHome,
        false, undefined, false, undefined, 'default', 'consult-readonly', original.consultEvidenceSystems)
    }
    const selected = this.sessions.get(id)!
    selected.model = config.model
    this.setCodexOptions(id, typeof config.reasoningEffort === 'string' ? config.reasoningEffort : '',
      typeof config.speed === 'string' ? config.speed : 'default')
    selected.consultSegmentId = config.segmentId
  }

  setMode(id: string, mode: string): void {
    const s = this.sessions.get(id)
    if (s) {
      s.permissionMode = mode
      s.perms.setMode(mode)
      if (s.engine === 'opencode') updateOpencodePermissionPolicy(s.sdkSessionId, s.permissionMode, s.autoApprove, s.toolPolicy)
    }
  }

  /** 切换「弹窗自动允许」兜底开关，下一次工具调用即生效。 */
  setAutoApprove(id: string, on: boolean): void {
    const s = this.sessions.get(id)
    if (s) {
      s.autoApprove = on
      s.perms.setAutoApprove(on)
      if (s.engine === 'opencode') updateOpencodePermissionPolicy(s.sdkSessionId, s.permissionMode, s.autoApprove, s.toolPolicy)
    }
  }

  /** 切换会话模型，下一轮 runTurn 生效。 */
  setModel(id: string, model: string): void {
    const s = this.sessions.get(id)
    if (s) s.model = model
  }

  setClaudeOptions(id: string, value: unknown): void {
    const session = this.sessions.get(id)
    if (session?.engine === 'claude') session.claudeOptions = parseClaudeSessionOptions(value)
  }

  setCodexOptions(id: string, reasoningEffort: string, speed: string): void {
    const options = {
      reasoningEffort: isCodexReasoningEffort(reasoningEffort)
      ? reasoningEffort
      : undefined,
      speed: normalizeCodexSpeed(speed),
    }
    this.pendingCodexOptions.set(id, options)
    const session = this.sessions.get(id)
    if (session) this.applyCodexOptions(id, session)
  }

  private applyCodexOptions(id: string, session: Session): void {
    const options = this.pendingCodexOptions.get(id)
    if (!options) return
    session.codexReasoningEffort = options.reasoningEffort
    session.codexSpeed = options.speed
  }

  /**
   * 会话内切服务商（官方登录 ↔ 第三方网关，或两网关互切）：仅改 apiBaseUrl/authToken，
   * 下一轮 runTurn 即生效（runTurn 每轮动态读这俩字段决定注入 env 与引导词）。sdkSessionId
   * 保持不变 → 沿用同一原生会话续跑（保留上下文）。空 baseUrl＝切回官方登录。
   */
  switchProvider(id: string, apiBaseUrl?: string, authToken?: string): void {
    const s = this.sessions.get(id)
    if (!s) return
    const nextBaseUrl = apiBaseUrl?.trim()
    s.apiBaseUrl = nextBaseUrl || undefined
    s.authToken = nextBaseUrl ? authToken : undefined
    s.resetModelsFetched()        // 换 provider：下一轮重新取新 provider 的模型清单
    this.models.emitCachedModels(id, s)  // 若新 provider 已有缓存，立刻切显示；否则待首轮补
  }

  /**
   * 应用 Java 保存的目标引擎和原生句柄。原运行对象缺失时，仅已确认的交接可恢复目标运行对象。
   */
  switchEngine(id: string, engine: string, sdkSessionId?: string, apiBaseUrl?: string, authToken?: string,
               handoffConfirmed = false, activation?: HandoffActivation): void {
    const s = this.sessions.get(id)
    if (!s) {
      if (handoffConfirmed && HANDOFF_ENGINES.has(engine) && sdkSessionId && activation?.cwd) {
        this.resume(id, sdkSessionId, activation.cwd, engine, apiBaseUrl, authToken, activation.codexHome,
          activation.mode, activation.autoApprove, undefined, activation.reasoningEffort, activation.speed)
      }
      return
    }
    if (!isEngineId(engine) || !(handoffConfirmed && HANDOFF_ENGINES.has(engine)) && !this.acceptEngine(id, engine)) return
    s.engine = engine
    s.sdkSessionId = sdkSessionId && sdkSessionId.length > 0 ? sdkSessionId : undefined
    s.model = undefined
    const nextBaseUrl = apiBaseUrl?.trim()
    s.apiBaseUrl = nextBaseUrl || undefined
    s.authToken = nextBaseUrl ? authToken : undefined
    s.resetModelsFetched() // 换引擎/provider：下一轮重新取模型清单
    this.emit(id, { type: 'init', engine: s.engine, sdkSessionId: s.sdkSessionId ?? null,
      ...(s.engine === 'codex' ? { mcpServers: s.codexCapabilityMcpServers() } : {}) })
    this.models.emitCachedModels(id, s)
    if (s.engine === 'opencode') s.refreshCapabilities()
  }

  selectMultiEngine(id: string, requestId: string, engine: string, nativeId: string | undefined,
                    activation: HandoffActivation): void {
    const source = this.sessions.get(id)
    const state = this.runtimeState(id)
    if (!source || source.toolPolicy !== 'default' || source.demo || state.active || state.pendingDecision
        || state.backgroundTaskCount > 0 || this.handoffs.has(id)
        || !['codex', 'claude', 'antigravity', 'deepseekHarness', 'hermes', 'zcode', 'pi', 'qwen', 'copilot', 'opencode'].includes(engine)
        || (engine === 'deepseekHarness' && activation?.mode !== 'default')
        || (engine === 'codex' && activation?.mode === 'plan')
        || !activation?.cwd || !this.acceptEngine(id, engine)) {
      this.emit(id, { type: 'multiEngineSelectionFailed', requestId, message: '引擎暂不可切换，请检查引擎状态后重试。' })
      return
    }
    this.start(id, activation.cwd, undefined, activation.mode, engine, undefined, undefined, activation.codexHome,
      false, undefined, activation.autoApprove, activation.reasoningEffort, activation.speed,
      'default', [], { requestId, nativeId })
  }

  /** Prepare in an isolated, tool-disabled native turn; the source session remains authoritative. */
  prepareEngineHandoff(id: string, requestId: string, engine: string, nativeId: string | undefined, prompt: string, persisted?: HandoffSource): Promise<void> {
    const previous = this.handoffs.get(id)
    if (previous?.requestId === requestId) return previous.result
    if (previous) {
      this.emit(id, { type: 'engineHandoffFailed', requestId, message: '已有交接正在执行，请稍后重试。' })
      return Promise.resolve()
    }
    const run = async () => {
      try {
        const live = this.sessions.get(id)
        const state = this.runtimeState(id)
        if (state.active || state.pendingDecision || state.backgroundTaskCount > 0) {
          throw new Error('原会话仍有活动任务或待确认操作，不能切换。')
        }
        const source = live ?? persisted
        if (!source?.cwd) throw new Error('无法读取原会话的工作目录，请重新打开会话后再切换。')
        if (!isEngineId(engine) || !HANDOFF_ENGINES.has(engine)) throw new Error('目标引擎尚不支持无业务工具的接管确认，原会话保持不变。')
        if (live && (live.toolPolicy !== 'default' || live.demo)) throw new Error('当前受限会话不能使用开发引擎交接。')
        const sdkSessionId = await acknowledgeHandoff(requestId, nativeId, prompt, emit => {
          const candidate = new Session(id, source.cwd, emit)
          candidate.engine = engine
          candidate.sdkSessionId = nativeId || undefined
          candidate.codexHome = source.codexHome
          // Codex is activated with its own official account, never the source engine’s provider.
          candidate.codexHandoffConfirmation = engine === 'codex'
          if (!candidate.codexHandoffConfirmation) {
            candidate.apiBaseUrl = source.apiBaseUrl
            candidate.authToken = source.authToken
          }
          candidate.toolPolicy = engine === 'codex' ? 'review-only' : 'disabled'
          candidate.strictNativeResume = true
          candidate.forgeSqlRegistration = false
          return candidate
        })
        this.emit(id, { type: 'engineHandoffPrepared', requestId, engine, sdkSessionId })
      } catch (error) {
        this.emit(id, { type: 'engineHandoffFailed', requestId,
          message: error instanceof Error ? error.message : '目标引擎交接失败，原会话保持不变。' })
      } finally { this.handoffs.delete(id) }
    }
    // Defer execution until the in-flight identity has been registered.
    const result = Promise.resolve().then(run)
    this.handoffs.set(id, { requestId, result })
    return result
  }

  /**
   * 分叉原生会话。Claude 可按消息 UUID 截断；Codex 使用 App Server thread/fork，
   * 当前 UI 先支持完整 thread 分叉。其它引擎必须显式报不支持，不能误走 Claude SDK。
   */
  async forkSession(id: string, upToMessageId?: string): Promise<void> {
    const s = this.sessions.get(id)
    if (!s || !s.sdkSessionId) {
      this.emit(id, { type: 'error', code: 'FORK_FAILED', message: '会话未就绪，无法分叉' })
      return
    }
    try {
      let forkedSessionId: string
      if (s.engine === 'claude') {
        const res = await forkSession(s.sdkSessionId, {
          ...(upToMessageId ? { upToMessageId } : {}),
          dir: s.cwd,
        })
        forkedSessionId = res.sessionId
      } else if (s.engine === 'codex') {
        if (!upToMessageId) {
          this.emit(id, { type: 'error', code: 'FORK_ANCHOR_REQUIRED', message: '缺少 Codex 分叉回合标识' })
          return
        }
        forkedSessionId = await forkCodexThread(s.sdkSessionId, {
          lastTurnId: upToMessageId,
          codexHome: s.codexHome,
        })
      } else {
        this.emit(id, {
          type: 'error',
          code: 'FORK_UNSUPPORTED',
          message: `当前 ${s.engine} 引擎暂不支持原生会话分叉`,
        })
        return
      }
      this.emit(id, { type: 'forked', sdkSessionId: forkedSessionId, forkAnchor: upToMessageId, cwd: s.cwd, engine: s.engine })
    } catch (e) {
      this.emit(id, { type: 'error', code: 'FORK_FAILED', message: e instanceof Error ? e.message : String(e) })
    }
  }

  async forkReviewThread(sourceThreadId: string, lastTurnId?: string, codexHome?: string): Promise<string> {
    return forkCodexThread(sourceThreadId, { lastTurnId, codexHome })
  }

  drop(id: string): void {
    const session = this.sessions.get(id)
    session?.interrupt()
    void session?.dispose()
    this.sessions.delete(id)
    this.pendingCodexOptions.delete(id)
    this.reviewConfiguration.delete(id)
  }

  private acceptEngine(id: string, engine: unknown): boolean {
    if (engine === 'trae') {
      this.emit(id, { type: 'error', code: 'ENGINE_UNAVAILABLE', message: 'TraeCode 已停止接入，请选择其他引擎。' })
      return false
    }
    if (!isEngineId(engine)) return true
    if (!RUNTIME_PROBED_ENGINES.has(engine) || this.engineCatalog?.selectableNow(engine) === true) return true
    this.emit(id, {
      type: 'error',
      code: 'ENGINE_UNAVAILABLE',
      message: `${RUNTIME_PROBED_ENGINE_LABELS[engine]} 尚未通过当前 Sidecar 的 Runtime 检测，不能创建或切换会话`,
    })
    return false
  }

  /**
   * 一次性无状态生成：建临时 Session（不入 sessions Map），bypassPermissions，
   * 把 system+user 拼成一个 prompt 跑一轮，复用 Session.handle 逐片 emit assistantDelta + result/error。
   * 用于 PRD 澄清、简历优化等一次性 Agent 任务；可按 toolPolicy 禁用工具，不持久化原生会话。
   */
  async oneShot(
    id: string,
    systemPrompt: string,
    userPrompt: string,
    model?: string,
    engine?: string,
    images?: OneShotImage[],
    options?: {
      cwd?: string
      reasoningEffort?: string
      speed?: string
      apiBaseUrl?: string
      authToken?: string
      codexHome?: string
      toolPolicy?: string
      consultSource?: unknown
      outputSchema?: unknown
      conversation?: { id: string; threadId?: string; title: string }
    },
  ): Promise<void> {
    const cwd = options?.cwd || process.env.USERPROFILE || process.env.HOME || process.cwd()
    if (!this.acceptEngine(id, engine)) return
    const connectText = options?.toolPolicy === 'connect-text'
    if (connectText && (!options?.cwd || !existsSync(options.cwd) || options.apiBaseUrl || options.authToken
      || options.codexHome || options.conversation || options.consultSource || !isEngineId(engine)
      || !CONNECT_TEXT_ENGINES.has(engine) || (images?.length && !CONNECT_IMAGE_ENGINES.has(engine)))) {
      this.emit(id, { type: 'error', code: 'CONNECT_SCOPE_INVALID', message: '直连文本工作区或运行配置不可用' })
      this.emit(id, { type: 'result', usage: {}, stopReason: 'error' })
      return
    }
    if (engine === 'codex') {
      const controller = new AbortController()
      this.oneShotControllers.set(id, controller)
      try {
        const conversation = options?.conversation
        const source = options?.consultSource as { runtimeId?: string; token?: string } | undefined
        const sourceTools = ['source_projects', 'source_context', 'source_search', 'source_read', 'source_git_history', 'knowledge_query',
          'consult_resources', 'consult_resource_query', 'consult_web', 'consult_erp_logs']
        const assembly = source && options?.toolPolicy === 'consult-readonly'
          && typeof source.runtimeId === 'string' && /^external-[0-9a-f-]{36}$/.test(source.runtimeId)
          && typeof source.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(source.token)
          ? parseConsultToolAssembly({ tools: sourceTools, mcpServers: ['consult-readonly'],
            runtimeSessionId: source.runtimeId, runtimeToken: source.token })
          : undefined
        if (source != null && !assembly) {
          this.emit(id, { type: 'error', message: '咨询分析缺少有效源码范围' })
          this.emit(id, { type: 'result', usage: {}, stopReason: 'error' })
          return
        }
        if (conversation && ((!assembly && options?.toolPolicy !== 'disabled') || !conversation.id || !conversation.title.endsWith('-实施答疑'))) {
          throw new Error('无效的实施答疑会话配置')
        }
        await (conversation ? runCodexTurn : runEphemeralCodexTurn)({
          text: conversation || assembly || connectText ? userPrompt : options?.toolPolicy === 'disabled'
            ? `${systemPrompt}\n\n禁止调用任何工具、命令、网络或文件操作，只能根据消息中提供的证据输出答案。\n\n${userPrompt}`
            : `${systemPrompt}\n\n${userPrompt}`,
          cwd,
          model,
          reasoningEffort: isCodexReasoningEffort(options?.reasoningEffort)
            ? options?.reasoningEffort
            : undefined,
          speed: normalizeCodexSpeed(options?.speed),
          apiBaseUrl: options?.apiBaseUrl,
          authToken: options?.authToken,
          codexHome: options?.codexHome,
          images,
          permissionMode: 'bypassPermissions',
          toolPolicy: options?.toolPolicy,
          developerInstructions: conversation || assembly || connectText ? systemPrompt : undefined,
          consultToolAssembly: assembly,
          externalSourceScope: Boolean(assembly),
          finalAnswerOnly: connectText || id.startsWith('oneshot:consult-backend:'),
          outputSchema: options?.outputSchema,
          strictThreadContinuity: Boolean(conversation),
          threadTitle: conversation?.title,
          sdkSessionId: conversation?.threadId || undefined,
          signal: controller.signal,
          emit: (e) => this.emit(id, e),
          setSdkSessionId: threadId => {
            if (conversation && threadId) this.emit(id, { type: 'init', sdkSessionId: threadId })
          },
        })
      } finally {
        this.oneShotControllers.delete(id)
      }
      return
    }
    let terminal: Record<string, unknown> | undefined
    const s = new Session(id, cwd, event => {
      if (connectText && event.type === 'result') terminal = event
      else this.emit(id, event)
    })
    if (isEngineId(engine)) s.engine = engine
    s.forgeSqlRegistration = false
    if (model) s.model = model
    s.apiBaseUrl = options?.apiBaseUrl
    s.authToken = options?.authToken
    s.codexHome = options?.codexHome
    s.codexReasoningEffort = isCodexReasoningEffort(options?.reasoningEffort)
      ? options?.reasoningEffort
      : undefined
    s.codexSpeed = normalizeCodexSpeed(options?.speed)
    s.connectTextOnly = connectText
    s.toolPolicy = connectText ? 'disabled' : options?.toolPolicy || 'default'
    s.permissionMode = connectText ? (engine === 'claude' ? 'dontAsk' : 'default') : 'bypassPermissions'
    s.perms.setMode(s.permissionMode)
    // 注册到 sessions map，使 interrupt(id) 能通过标准路径找到并中断 AbortController。
    // finally 保证不论成功/失败/中断都清理，不留僵尸 Session。
    this.sessions.set(id, s)
    try {
      // 角色说明走 SDK 独立 systemPrompt 通道，user 只放任务+原文；仅影响这次一次性 query。
      // images 非空时 Claude 真正"看到"图片内容（base64 image content block），而不只是
      // 收到一段引用文字——供 PRD 澄清工具"直接粘贴图片"场景使用。
      if (connectText && engine !== 'claude') {
        // Fixed instructions and serialized request data travel together for native text-only RPC engines.
        await s.runTurn(`${systemPrompt}\n\n${userPrompt}`, systemPrompt, images)
      } else {
        await s.runTurn(userPrompt, systemPrompt, images)
      }
    } finally {
      this.sessions.delete(id)
      if (connectText) {
        try {
          await s.dispose()
          if (terminal) this.emit(id, terminal)
        } catch {
          this.emit(id, { type: 'error', code: 'CONNECT_CLEANUP_FAILED', message: '直连引擎未完成收尾' })
          this.emit(id, { type: 'result', usage: {}, stopReason: 'error' })
        }
      }
    }
  }
}

function stringifyContent(content: unknown): string {
  if (content == null) return ''
  if (typeof content === 'string') return truncate(content)
  if (Array.isArray(content)) {
    return truncate(
      content
        .map((b) => (typeof b === 'string' ? b : ((b as Record<string, unknown>)?.text as string) ?? JSON.stringify(b)))
        .join('\n'),
    )
  }
  return truncate(JSON.stringify(content))
}

function truncate(s: string, max = 4000): string {
  return s.length > max ? s.slice(0, max) + '…(truncated)' : s
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
