// 与后端 tool-claude-chat 的 WS 协议对齐（见 api-current.md §2）

export type SessionStatus = 'RUNNING' | 'IDLE' | 'INTERRUPTED' | 'DONE'

/** 当前 Vibe Coding 会话专属的临时测试站点。 */
export interface SessionCustomSite {
  id: string
  title: string
  siteUrl: string
}

/** 会话测试站点聚合配置，兼容全局快捷入口关联和临时站点。 */
export interface SessionSiteConfiguration {
  quickSiteIds: string[]
  customSites: SessionCustomSite[]
}

export type ProviderKind = 'official' | 'thirdParty'

/** 实测原生记录大小；null 代表未知，partial 只表示已知部分。 */
export interface SessionStorageView {
  sessionId: string
  status: 'available' | 'partial' | 'pending' | 'missing' | 'unsupported' | 'unavailable'
  bytes: number | null
  fileCount: number
  checkedAt: number
  description: string
  engines: { engine: string; status: SessionStorageView['status']; bytes: number | null; fileCount: number; description: string }[]
}

export interface ClaudeChatSessionView {
  id: string
  cwd: string
  title: string | null
  sdkSessionId: string | null
  /** 会话引擎 claude/codex（旧会话可能无此字段，按 claude 处理） */
  engine?: Engine
  /** 本会话先后用过的引擎有序列（如 'claude,codex'），用于列表标记多 agent */
  engines?: string
  /** 是否以多引擎模式创建，可在同一会话中切换引擎。 */
  multiEngine?: boolean
  /** 在该会话中至少一次成功完成轮次的引擎。 */
  successfulEngines?: Engine[]
  /** Claude 服务商：official=Claude Code 官方登录；thirdParty=Anthropic 兼容第三方网关 */
  providerKind?: ProviderKind
  /** 第三方网关 baseURL（仅展示用；后端不会回传 authToken） */
  providerBaseUrl?: string | null
  /** 官方 Codex 会话绑定的授权目录；空值表示使用默认目录 */
  codexHome?: string | null
  /** 已核对的同步创建来源；未提供时不根据引擎或标题猜测。 */
  importSource?: 'codex' | null
  /** 手动分组名（后端持久化，跨端可见）；空/缺省时按主工作目录自动展示分组 */
  group?: string | null
  /** 二级需求分组；一级 group 通常表示系统/项目。 */
  subgroup?: string | null
  /** 用户重点收藏，收藏会话在所属需求分组内优先展示。 */
  favorite?: boolean
  /** 用户主动置顶时间；favorite 保留为兼容字段，不由选中或执行触发。 */
  pinnedAt?: number | null
  shared?: boolean
  /** 真实执行活动；旧服务使用 lastSeenAt 兼容。 */
  lastActivityAt?: number
  status: SessionStatus
  startedAt: number
  lastSeenAt: number
  /** true = 仍挂在活跃 sidecar 上，可 attach 接回进行中的一轮 */
  live: boolean
  /** 规划已过期时，所有输入入口必须保持锁定。 */
  planExpired?: boolean
  /** 最近一次标记规划过期的时间。 */
  planExpiredAt?: number | null
  /** 最近一次显式解锁的时间。 */
  planUnlockedAt?: number | null
}

/** 浏览器、Java、Sidecar与Agent聚合后的会话运行快照。 */
export interface NativeSessionStatus {
  source: 'codex' | 'claude'
  state: 'running' | 'idle' | 'awaitingApproval' | 'awaitingInput' | 'requiresAction' | 'retrying' | 'unavailable' | 'failed'
  turnId: string
  attempt?: number | null
  maxAttempts?: number | null
  retryDelayMs?: number | null
}

export interface TurnFailure {
  category: 'quota' | 'context' | 'authentication' | 'network' | 'request' | 'refusal' | 'limit' | 'incomplete' | 'empty_response' | 'unknown'
  code?: string | null
}

export interface SessionRuntimeState {
  sessionId: string
  effectiveStatus: 'IDLE' | 'RUNNING' | 'AWAITING_DECISION' | 'AWAITING_INPUT' | 'RETRYING' | 'ENGINE_UNAVAILABLE' | 'FINALIZING' | 'BACKGROUND_RUNNING' | 'RECONNECTING' | 'INTERRUPTED' | 'UNKNOWN'
  consistency: 'CONSISTENT' | 'GHOST_RUNNING' | 'BACKEND_STATE_LOST' | 'TURN_MISMATCH' | 'SIDECAR_UNREACHABLE' | 'SIDECAR_SESSION_MISSING' | 'JAVA_CONTEXT_MISSING' | 'PERSISTENCE_DRIFT' | 'STALE' | 'RECOVERABLE_INTERRUPTED' | 'RESTORABLE_SESSION_MISSING'
  persistedStatus: SessionStatus
  backendStatus: SessionStatus | null
  browserConnected: boolean
  javaSidecarConnected: boolean
  sidecarSessionPresent: boolean | null
  sidecarActive: boolean | null
  pendingDecision: boolean | null
  backgroundTaskCount: number | null
  activeTurnId: string | null
  phase: string | null
  agentState: string | null
  lastHeartbeatAt: number | null
  observedAt: number
  stale: boolean
  canSend: boolean
  canQueue: boolean
  canInterrupt: boolean
  reason: string
  recommendedAction: string
  nativeStatus?: NativeSessionStatus | null
}

export type AutopilotState = 'ACTIVE' | 'PAUSED' | 'WAITING_USER' | 'FAILED' | 'COMPLETED' | 'STOPPED'
export type OpenSpecExecutionPhase = 'APPLY' | 'VERIFY' | 'QUALITY_GATE' | 'STRICT_VALIDATE' | 'ARCHIVE' | 'DONE'

export interface AutopilotChangeOption {
  id: string
  completedTasks: number
  totalTasks: number
  lastModified?: string | null
}

export interface AutopilotBindingCandidate {
  changeId: string
  completedTasks: number
  totalTasks: number
  revision: string
  relevance: number
  ready: boolean
  reason: string
}

export interface AutopilotTask {
  id: string
  applyOrdinal: number
  description: string
  done: boolean
}

export interface SessionAutopilotRun {
  id: string
  sessionId: string
  goal: string
  completionPolicy: 'OPEN_SPEC_STRICT' | 'REQUIREMENT_BEST_EFFORT'
  state: AutopilotState
  reason?: string | null
  phase: OpenSpecExecutionPhase
  projectRoot: string
  repositoryIdentity?: string | null
  branchAtStart?: string | null
  workspaceFingerprint?: string | null
  changeId: string
  changeRevision: string
  currentTaskId?: string | null
  currentTaskOrdinal?: number | null
  agentSessionRef?: string | null
  generation: number
  version: number
  turnCount: number
  maxTurns: number
  noProgressCount: number
  maxNoProgress: number
  autoArchive: boolean
  layers: {
    agentSkillProvisioned: boolean
    agentSkillActivated: boolean
    skillPath?: string | null
    skillVersion?: string | null
    skillFingerprint?: string | null
    forgeRuntimeActive: boolean
  }
  progress: { completedTasks: number; totalTasks: number }
  latestReport?: {
    disposition: string
    summary?: string | null
    nextAction?: string | null
    remainingWork: string[]
    evidence: string[]
    reportedAt: string
  } | null
  artifactPaths: Record<string, string[]>
  startedAt: string
  deadlineAt: string
  updatedAt: string
}

export interface AutopilotDashboardItem {
  run: SessionAutopilotRun
  sessionTitle: string
  projectName: string
  engine: string
  sessionStatus: string
  lastActivityAt: number
}

export interface AutopilotDashboard {
  items: AutopilotDashboardItem[]
  counts: { active: number; attention: number; paused: number; recent: number }
  nextCursor?: string | null
  snapshotAt: string
}

/** 磁盘上的 Claude Code 历史会话（~/.claude/projects/<编码cwd>/*.jsonl） */
export interface HistorySessionView {
  sdkSessionId: string
  cwd: string | null
  title: string
  lastModified: number
  messageCount: number
}

/** 一个工作区一级项目：displayName 展示，path 作为新建会话 cwd。 */
export interface WorkspaceDir {
  name: string
  path: string
  alias?: string | null
  displayName?: string
}

/** 工作目录扫描结果：每个配置根一条，含其一级子目录。 */
export interface WorkspaceList {
  roots: { root: string; exists: boolean; dirs: WorkspaceDir[] }[]
  scannedAt: string
}

export type ProjectDependencyRelation = 'REFACTORS' | 'MIGRATES_FROM' | 'DEPENDS_ON' | 'INTEGRATES_WITH'

export interface ProjectDependencyInput {
  projectPath: string
  projectKey?: string | null
  relation: ProjectDependencyRelation
}

/** 主项目长期引用的关联项目；projectKey 用于路由集中式业务知识。 */
export interface ProjectDependency {
  projectPath: string
  projectKey: string
  relation: ProjectDependencyRelation
  sourceAvailable: boolean
  knowledgeAvailable: boolean
}

/** 「自维护机器人」锁定的 kai-toolbox 自身仓库路径；exists=false 时前端隐藏机器人入口。 */
export interface SelfRepo {
  path: string
  exists: boolean
}

/** 拉取项目结果：name=克隆目录名，path=落地绝对路径（可直接当新建会话 cwd）。 */
export interface CloneResult {
  name: string
  path: string
}

/** 项目内识别出的一个可工作模块。children 为知识库声明的嵌套子模块。 */
export interface ProjectModule {
  /** modules.json 稳定模块 key；自动识别时为相对项目路径。 */
  key?: string
  name: string
  relPath: string
  absPath: string
  type: string
  /** 业务说明（来自知识库；自动识别的模块为空） */
  summary?: string
  /** 嵌套子模块（如 crm 域下的子模块）；无则空数组或缺省 */
  children?: ProjectModule[]
  /** 后端代码目录绝对路径（知识库模块来自 modules.json；自动识别=模块目录）；无则空串 */
  codePath?: string
  /** 前端代码目录绝对路径（知识库模块来自 modules.json）；无则空串。用于新建会话时约束编码范围 */
  webPath?: string
  /** 前端代码目录绝对路径集合；兼容知识库中的 webPath 与 webPaths */
  webPaths?: string[]
}

/** 会话工作目录文件树里的一个条目。path 为相对 cwd（/ 分隔），回传给后端展开/读取/定位；abs 为绝对路径。 */
export interface FileEntry {
  name: string
  path: string
  /** 绝对路径，供「复制路径」「添加到聊天」。 */
  abs: string
  dir: boolean
  size: number
  mtime: number
}

/** 文本文件预览内容。binary=true 时 content 为空（二进制不预览）。 */
export interface FileContent {
  name: string
  path: string
  size: number
  binary: boolean
  truncated: boolean
  content: string
}

/** 「项目初始化流水线」(yoooni-onboard-pipeline) 里单仓的探测线索。 */
export interface OnboardRepo {
  path: string
  exists: boolean
  role: string
  stack: string[]
  encoding: string
}

/** 流水线一个阶段的进度。status：done/pending/skipped。 */
export interface OnboardStage {
  id: string
  name: string
  /** full=自动 / semi=AI起草+人确认 / human=人判定 */
  auto: string
  gate: string
  status: string
  /** 完成时间 ISO，可空 */
  at: string | null
}

/** 一次 onboard 的进度视图，镜像 ~/.kai-toolbox/onboard-<系统>.json（后端只读）。 */
export interface OnboardView {
  system: string
  separated: boolean
  createdAt: string | null
  repos: OnboardRepo[]
  stages: OnboardStage[]
}

/** 项目模块扫描结果，用于项目工作台按模块打开 Vibe Coding 会话。 */
export interface ProjectModules {
  project: string
  projectPath: string
  exists: boolean
  /** 项目类型代码（maven/gradle/node/go/rust/python/java-web/knowledge/unknown），供着色 */
  projectType?: string
  /** 项目类型中文标签，供项目工作台右上角展示「这是什么项目」 */
  projectTypeLabel?: string
  /** 本次模块是否来自知识库 modules.json（false=按构建文件自动识别兜底） */
  fromKnowledge?: boolean
  /** 当前配置的知识库根目录（project-domain-knowledge 的 knowledge/ 目录）；未配置为空串 */
  knowledgeBaseDir?: string
  /** 上述知识库根目录是否存在，供工作台提示用户配置 */
  knowledgeDirExists?: boolean
  modules: ProjectModule[]
}

/** 「更新项目模块」预览：按目录结构重新解析出的候选，与 modules.json 现清单的差异。 */
export interface ModuleSyncPreview {
  project: string
  projectPath: string
  exists: boolean
  /** 是否找到该项目的知识库 modules.json（否则无法在 UI 里更新，需走 CLI --code-base） */
  knowledgeConfigured: boolean
  /** 当前配置的知识库根目录（project-domain-knowledge 的 knowledge/ 目录）；未配置为空串 */
  knowledgeBaseDir: string
  /** 上述知识库根目录在磁盘上是否存在 */
  knowledgeDirExists: boolean
  currentCount: number
  added: { key: string; codePath: string; keyConflict: boolean }[]
  missing: { key: string; name: string; codePath: string }[]
}

/** 「更新项目模块」应用结果。 */
export interface ModuleSyncResult {
  appended: number
  skipped: number
  modulesFile: string
}

/** 团队初始化知识库目录的就绪检查结果。 */
export interface KnowledgeEnsureResult {
  /** ok=已就绪；disabled=尚未执行团队依赖初始化；其余值兼容旧版后端。 */
  status: 'ok' | 'bound' | 'cloned' | 'disabled' | 'error'
  kbDir: string
  target: string
  repoUrl: string
  message: string
}

/** 「模块路由」一条候选：把一句话定位到的 (项目, 模块)。 */
export interface ModuleCandidate {
  project: string
  projectPath: string
  module: ProjectModule
  /** 命中方式：exact / prefix / contains */
  match: string
}

/** 「模块路由」解析结果：candidates 0=未匹配，1=可直接确认，多=需选项目。 */
export interface ModuleResolve {
  query: string
  moduleHint: string
  projectHint: string
  candidates: ModuleCandidate[]
}

// ── 合并工作区 taskspace ──────────────────────────────────────────

/** 工作区内一个成员链接：alive=链接当前是否仍存在。 */
export interface TaskspaceMember {
  link: string
  target: string
  alive: boolean
}

/** 一个合并工作区的视图：目录 + 清单 + 成员链接存活状态。 */
export interface TaskspaceView {
  dir: string
  name: string
  base: string
  members: TaskspaceMember[]
}

/** 随消息发送的附件引用：name 展示用，path 为上传响应里的服务端绝对路径。 */
export interface Attachment {
  name: string
  path: string
}

/** path 标识已上传附件；图片 url 可为当前页临时预览或受保护的历史文件端点。 */
export interface MsgAttachment {
  name: string
  path?: string
  mime?: string
  url?: string
}

/** 发送时携带的附件：WS 只用 name/path，url/mime 仅供本端气泡显示缩略图。 */
export type SendAttachment = Attachment & { mime?: string; url?: string }

/** 权限模式：与 sidecar Agent SDK 的 permissionMode 对齐。 */
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions'

/** 会话引擎。DeepSeek Harness 仅在 Sidecar 运行时握手通过后由引擎目录开放。 */
export type Engine = 'claude' | 'codex' | 'qwen' | 'trae' | 'zcode' | 'hermes' | 'antigravity' | 'opencode' | 'pi' | 'copilot' | 'deepseekHarness'
export type CodexReasoningEffort = string
/** default=标准，fast=Codex priority，其余为 Codex 目录声明的档位 id（如 ultrafast）。 */
export type CodexSpeed = 'default' | 'fast' | (string & {})
export interface CodexSpeedTier { value: CodexSpeed; label: string; description: string }

export type EngineProbeStatus = 'ready' | 'disabled' | 'dependencyMissing' | 'incompatible' | 'unavailable'

export interface EngineCatalogEntry {
  id: Engine
  displayName: string
  capabilities: string[]
  availability: 'stable' | 'experimental'
  selectable: boolean
  probe: {
    status: EngineProbeStatus
    channel?: string | null
    sdkVersion?: string | null
    runtimeName?: string | null
    runtimeVersion?: string | null
    detail?: string | null
  }
}

/** Sidecar 权威引擎目录。error 非空时前端只回退稳定内置引擎，不猜测实验引擎可用性。 */
export interface EngineCatalogView {
  protocolVersion: number
  engines: EngineCatalogEntry[]
  error?: string | null
}

/** team-standards 插件单端版本（installed/available 取不到为 null，error 为检测失败原因）。 */
export interface EnginePluginStatus {
  installed: string | null
  available: string | null
  error: string | null
}

/** 插件双端版本视图。 */
export interface PluginStatus {
  marketplace: string
  claude: EnginePluginStatus
  codex: EnginePluginStatus
}

/** 团队插件与 MCP 的本地安装状态及按需读取的远端版本快照。 */
export interface SuiteStatus {
  name: string
  kind: 'plugin' | 'mcp'
  marketplace: string | null
  /** 插件在 Claude / Codex 两端的已装版本（未装为 null）。 */
  claudeInstalled: string | null
  codexInstalled: string | null
  available: string | null
  /** 插件=任一端已安装；MCP=已在 ~/.claude.json 配置。 */
  present: boolean
  /** MCP 知识库本地短 commit（插件为 null）。 */
  repoCommit: string | null
  /** MCP 知识库本地提交日期 YYYY-MM-DD（插件为 null）。 */
  repoDate: string | null
  /** MCP 知识库落后远端的提交数：0=已最新；null=未知/无上游/未 fetch。 */
  behind: number | null
  /** 插件远端 manifest 版本；MCP 为 null。 */
  remoteVersion: string | null
  /** 所选 Git 源的远端短 commit。 */
  remoteRepoCommit: string | null
  /** 所选 Git 源的远端提交日期 YYYY-MM-DD。 */
  remoteRepoDate: string | null
  /** 是否已经发起本次远端检测。 */
  remoteChecked: boolean
  /** 单个团队依赖的远端检测失败原因。 */
  remoteError: string | null
}

export interface TeamDependencyEnvironment {
  os: 'windows' | 'macos' | 'other'
  ready: boolean
  tools: Array<{
    id: 'git' | 'node' | 'claude' | 'codex'
    name: string
    installed: boolean
    version: string | null
    installCommand: string
    officialUrl: string
  }>
}

export interface TeamRepositoryStatus {
  name: string
  cloned: boolean
  source: 'gitee' | 'github' | 'other' | null
  sourceMatches: boolean
  commit: string | null
  commitDate: string | null
  lastSyncedAt: number | null
  behind: number | null
  ahead: number | null
  dirty: boolean
  remoteChecked: boolean
}

export type BusinessRepositoryStatusCode =
  | 'READY'
  | 'BEHIND'
  | 'NOT_CLONED'
  | 'DIRTY'
  | 'AHEAD'
  | 'DIVERGED'
  | 'REMOTE_MISMATCH'
  | 'INVALID_DIRECTORY'
  | 'DETACHED_HEAD'
  | 'NO_UPSTREAM'
  | 'ERROR'

export interface BusinessRepositoryStatus {
  name: string
  path: string
  repositoryUrl: string
  cloned: boolean
  sourceMatches: boolean
  branch: string | null
  commit: string | null
  commitDate: string | null
  behind: number | null
  ahead: number | null
  dirty: boolean
  remoteChecked: boolean
  syncable: boolean
  status: BusinessRepositoryStatusCode
  message: string
}

export interface BusinessSystemWorkspace {
  id: 'erp' | 'erp-mini-program' | 'srm' | 'scm'
  name: string
  workspaceName: string
  workspacePath: string
  ready: boolean
  status: 'READY' | 'PARTIAL' | 'NOT_CLONED' | 'BLOCKED'
  message: string
  members: BusinessRepositoryStatus[]
}

export interface SkillSyncResult {
  skill: string
  sourcePath: string
  sourceSha256: string
  targets: Array<{
    agent: 'claude' | 'codex'
    version: string | null
    targetPath: string | null
    status: 'updated' | 'missing' | 'failed'
    message: string
  }>
}

/** sidecar 中单个对话引擎运行包的版本状态。 */
export interface SidecarEngineVersion {
  id: 'claude' | 'codex' | 'qwen' | 'antigravity' | 'opencode'
  name: string
  packageName: string
  declared: string | null
  installed: string | null
  cliVersion: string | null
  latest: string | null
  outdated: boolean
  error: string | null
}

/** 对话引擎运行时依赖的版本状态，顶层字段兼容旧 Claude 响应。 */
export interface SidecarVersion {
  /** package.json 里声明的范围 */
  declared: string | null
  /** node_modules 里实际装着的版本（运行期生效的那个） */
  installed: string | null
  /** 该 SDK 捆绑的 claude 二进制版本 */
  cliVersion: string | null
  /** npm 上最新版本；仅在点了「检查更新」后才有 */
  latest: string | null
  outdated: boolean
  upgradeCommand: string | null
  error: string | null
  engines?: SidecarEngineVersion[]
}

export type ClaudeEffort = 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export interface ClaudeSessionOptions { effort: ClaudeEffort; ultracode: boolean }
export interface ActiveModelConfiguration {
  engine: Engine
  model: string | null
  effort: string | null
  speed: CodexSpeed | null
  ultracode: boolean | null
}

/** 可选模型信息（来自 SDK supportedModels）。value 用于 setModel，displayName/description 供展示。 */
export interface ModelInfo {
  value: string
  displayName: string
  description: string
  reasoningEfforts?: CodexReasoningEffort[]
  defaultReasoningEffort?: CodexReasoningEffort | null
  fastSupported?: boolean | null
  /** Codex 目录声明的非标准速度档位；缺失表示目录未提供，按 fastSupported 兜底。 */
  speedTiers?: CodexSpeedTier[] | null
  /** Codex App Server 标记的当前授权目录默认模型。 */
  isDefault?: boolean
  supportsEffort?: boolean | null
  supportedEffortLevels?: Exclude<ClaudeEffort, 'auto'>[]
  resolvedModel?: string | null
}

// ── 客户端 → 服务端 ───────────────────────────────────────────────
export interface AssistantMessageEnvelope {
  protocolVersion: string
  mode: string
  contextSnapshot: Record<string, unknown>
}

export type CapabilitySnapshotSource = 'claude-sdk' | 'codex-app-server' | 'sidecar-config' | 'unknown'

export type CapabilityOrigin =
  | 'forge-session'
  | 'engine-auth-global'
  | 'plugin'
  | 'project-local'
  | 'engine-builtin'
  | 'unknown'

export type CapabilityScope = 'session' | 'project' | 'auth-directory' | 'engine' | 'plugin' | 'unknown'

export interface CapabilityProvenance {
  origin: CapabilityOrigin
  scope: CapabilityScope
  sourceId?: string | null
  effective: boolean
  evidence: 'runtime' | 'configuration'
}

export interface CapabilityTool {
  name: string
  title?: string | null
  description?: string | null
  provenance?: CapabilityProvenance[]
}

export interface McpCapability {
  name: string
  status: string
  runtimeStatus?: string | null
  authStatus?: string | null
  pluginId?: string | null
  serverTitle?: string | null
  serverVersion?: string | null
  verified?: boolean
  toolInventoryComplete?: boolean
  tools?: CapabilityTool[]
  provenance?: CapabilityProvenance[]
}

export interface SkillCapability {
  name: string
  description: string
  enabled: boolean
  scope: string
  pluginId?: string | null
  path?: string | null
  version?: string | null
  contentFingerprint?: string | null
  toolDependencies: string[]
  provenance?: CapabilityProvenance[]
}

export interface PluginCapability {
  id: string
  name: string
  marketplace?: string | null
  installed: boolean
  enabled: boolean
  localVersion?: string | null
  remoteVersion?: string | null
  updateAvailable: boolean
  provenance?: CapabilityProvenance[]
}

export type ClientMessage =
  | { type: 'voiceControl'; sessionId: string; callId: string; action: 'stop' | 'heartbeat' }
  | {
      type: 'open'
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
  | { type: 'attach'; sessionId: string; lastEventSeq: number }
  | { type: 'switchSession'; sessionId: string }
  | { type: 'duplicateSession'; sourceSessionId: string; codexHome?: string; reuseAuthSession?: boolean }
  | { type: 'resumeHistory'; sdkSessionId: string; cwd: string }
  | { type: 'resumeCurrent'; sessionId?: string }
  | {
      type: 'send'
      voice?: import('./lib/nativeVoice').VoiceOffer
      text: string
      attachments?: Attachment[]
      developerInstructions?: string
      assistant?: AssistantMessageEnvelope
      messageId: string
    }
  | { type: 'steer'; text: string; messageId: string }
  | {
      type: 'decision'
      reqId: string
      behavior: 'allow' | 'deny'
      updatedInput?: Record<string, unknown>
      answers?: Record<string, string | string[]>
    }
  | { type: 'interrupt' }
  | { type: 'setMode'; mode: PermissionMode }
  /** 「弹窗自动允许」：交由服务端保管并回灌 sidecar，放行在 sidecar 内同步完成，与页面在不在线无关。 */
  | { type: 'setAutoApprove'; autoApprove: boolean }
  | { type: 'setModel'; model: string }
  | { type: 'refreshModels' }
  | { type: 'refreshCapabilities' }
  | { type: 'setCodexOptions'; reasoningEffort: CodexReasoningEffort; speed: CodexSpeed }
  | { type: 'setClaudeOptions'; effort: ClaudeEffort; ultracode: boolean }
  | { type: 'switchEngine'; engine: Engine }
  | { type: 'switchProvider'; apiBaseUrl?: string; authToken?: string; providerProfileId?: string }
  | { type: 'forkSession'; upToMessageId: string }

// ── AskUserQuestion 结构 ─────────────────────────────────────────
export interface Question {
  question: string
  header: string
  options: { label: string; description: string }[]
  multiSelect: boolean
}

/** 会话上挂着的后台任务（Agent 工具后台化的子任务，如"先在后台调查，稍后告诉你"这类）。
 *  主回合的 result 事件只代表"这一轮可见回复结束了"，不代表后台工作也结束——这个字段用来区分两者。 */
export interface BackgroundTaskInfo {
  taskId: string
  taskType: string
  description: string
}

export type AgentEventType =
  | 'turn.started' | 'assistant.delta' | 'reasoning.delta'
  | 'tool.started' | 'tool.progress' | 'tool.completed'
  | 'subagents.snapshot' | 'turn.finalizing' | 'turn.completed'
  | 'turn.failed' | 'turn.interrupted' | 'engine.connection' | 'engine.diagnostic' | 'engine.status'

// ── 服务端 → 客户端（均带 seq）────────────────────────────────────
export type ServerMessage =
  | { type: 'sendAccepted'; seq: number; messageId: string }
  | import('./lib/nativeVoice').VoiceEvent
  | { type: 'ready'; seq: number; sessionId: string; sdkSessionId: string | null; slashCommands?: string[]; status?: SessionStatus; activeTurnId?: string | null; epoch?: string; engine?: Engine; providerKind?: ProviderKind; providerBaseUrl?: string | null; skills?: string[]; skillDetails?: SkillCapability[]; plugins?: PluginCapability[]; agents?: string[]; mcpServers?: McpCapability[]; outputStyle?: string | null; capabilitySource?: CapabilitySnapshotSource; capabilityRefreshedAt?: number; capabilityErrors?: string[]; backgroundTasks?: BackgroundTaskInfo[]; selectedModel?: string | null; codexReasoningEffort?: CodexReasoningEffort | null; codexSpeed?: CodexSpeed | null; permissionMode?: PermissionMode; queueDispatchMode?: 'server'; authHandoffRequired?: boolean | null; executionPolicy?: string; multiEngine?: boolean; claudeOptions?: ClaudeSessionOptions | null; activeModelConfiguration?: ActiveModelConfiguration | null; queueCheck?: { turnId: string; attempt: number; maxAttempts: number } | null; lastTurnFailure?: { turnId: string; endedAt: number; failure: TurnFailure } | null }
  | { type: 'engineHandoff'; seq: number; requestId: string | null; target: Engine | null; status: 'IDLE' | 'PREPARING' | 'ACTIVATING' | 'COMPLETED' | 'FAILED'; message: string | null }
  | { type: 'modeChanged'; seq: number; mode: PermissionMode }
  | { type: 'modelConfiguration'; seq: number; activeModelConfiguration: ActiveModelConfiguration | null }
  | { type: 'assistantDelta'; seq: number; text: string; engine?: Engine | null }
  | { type: 'assistantSnapshot'; seq: number; text: string; engine?: Engine | null }
  | { type: 'claudePrediction'; seq: number; sessionId: string; sdkSessionId: string; sourceTurnId: string; text: string }
  | { type: 'codexPrediction'; seq: number; sessionId: string; sdkSessionId: string; sourceTurnId: string; text: string }
  | { type: 'toolUse'; seq: number; toolCallId?: string | null; toolName: string; input: unknown }
  | { type: 'toolResult'; seq: number; toolCallId?: string | null; toolName: string; output: string; isError: boolean }
  | { type: 'permissionRequest'; seq: number; reqId: string; toolName: string; input: unknown }
  | { type: 'questionRequest'; seq: number; reqId: string; questions: Question[] }
  | { type: 'decisionResolved'; seq: number; reqId: string }
  | { type: 'models'; seq: number; models: ModelInfo[]; current: string | null }
  | { type: 'userMessage'; seq: number; uuid: string }
  | { type: 'reviewIntent'; seq: number; messageId: string; turnId: string; intent: ReviewIntentType; classificationStatus: ReviewClassificationStatus; confidence: number; reason: string; signals: string[]; extractedTitle?: string | null; extractedContent?: string | null }
  | { type: 'forkAnchor'; seq: number; anchor: string }
  | { type: 'forked'; seq: number; sessionId: string }
  | { type: 'replayGap'; seq: number; missingFrom: number; missingTo: number }
  | { type: 'result'; sourceMessageId?: string | null; occurredAt?: number; replayed?: boolean; seq: number; usage?: Record<string, unknown>; stopReason: string; traceId?: string | null; turnId?: string | null; failure?: TurnFailure | null }
  | { type: 'autopilotState'; seq: number; state: SessionAutopilotRun }
  | { type: 'autopilotDashboardChanged'; seq: number; sessionId: string; revision: number }
  | { type: 'turnInfo'; seq: number; requestedModel: string | null; responseModel: string | null; viaGateway: boolean; baseUrl: string | null; transport?: CodexTransport | null }
  | { type: 'turnProgress'; seq: number; outputTokens: number }
  | { type: 'warning'; seq: number; code: string; message: string }
  | { type: 'toolActivity'; seq: number; toolCallId: string; toolName: string; status: string; title: string; detail?: string | null; elapsedMs?: number | null; outputTail?: string | null; outcome?: string | null; severity?: string | null }
  | { type: 'turnActivity'; seq: number; status: string; phase: string; title: string; detail?: string | null; elapsedMs?: number | null }
  | { type: 'codexActivity'; seq: number; activityType: string; itemId: string; status: string; title: string; detail?: string | null; data?: unknown }
  | { type: 'engineEvent'; seq: number; protocolVersion: number; eventId: string; sessionId: string; turnId: string; engine: Engine; eventType: AgentEventType; observedAt: number; payload: Record<string, unknown> }
  | { type: 'interruptState'; seq: number; outcome: string; active: boolean; pendingDecision: boolean }
  | { type: 'error'; turnId?: string | null; sourceMessageId?: string | null; occurredAt?: number; replayed?: boolean; seq: number; code: string; message: string; terminal?: boolean }
  /** 该会话后台任务的全量快照，收到即整体覆盖（REPLACE 语义）；空数组＝当前没有后台任务在跑。 */
  | { type: 'backgroundTasks'; seq: number; tasks: BackgroundTaskInfo[] }
  /** 系统发起的队列完成核对轮次：没有用户消息，界面应显示“正在核对上一轮是否完成”。 */
  | { type: 'queueCheck'; seq: number; turnId: string; attempt: number; maxAttempts: number }
  | { type: 'queueDispatched'; seq: number; messageId: string; text: string; displayText?: string | null; attachments?: Array<{ name: string; path?: string | null; mime?: string | null }>; createdAt: number; author?: MessageAuthor | null }
  | { type: 'sharedUserMessage'; seq: number; messageId: string; text: string | null; attachments: Array<{ name: string; mime?: string | null }>; createdAt: number; author: MessageAuthor }
  | { type: 'pendingSessions'; seq: number; sessions: PendingSessionRef[] }

/** 全局跨会话待答项：某会话有未决权限/提问请求。kind=permission/question。 */
export interface PendingSessionRef {
  sessionId: string
  cwd: string
  kind: 'permission' | 'question'
  toolName?: string | null
  /** 用户给该会话设置的别名；未设置为 null/undefined，展示时应退化为 cwd。 */
  title?: string | null
}

/** 一轮调用诊断条目：请求模型 vs API 实际返回模型 + 是否经网关。供第三方会话「调用诊断」区块展示。 */
export interface TurnDiag {
  id: string
  requestedModel: string | null
  responseModel: string | null
  viaGateway: boolean
  baseUrl: string | null
  transport?: CodexTransport | null
}

export type CodexTransport = 'appServer' | 'sdkFallback' | 'thirdPartySdk'

// ── 渲染用的消息项 ───────────────────────────────────────────────
// ts：该消息块的时间（Unix ms）。实时消息=客户端发送/接收时刻；历史消息暂无（可空，UI 不显示）。
export interface MessageAuthor { userId: number; displayName: string }

export type ChatItem =
  // displayText：可选的展示层覆盖——text 是实际发给 agent 的完整内容（含门控提示词等样板），
  // displayText 是用户真正想说的那句话；渲染只显示 displayText ?? text，text 仍原样发送/参与分叉续跑。
  // 目前只有实时会话里由 send() 发起时才可能带；历史回放（loadMessages）尚未持久化该覆盖，刷新/切回后会看到完整 text。
  | { kind: 'user'; id: string; text: string; displayText?: string; sdkUuid?: string; ts?: number; attachments?: MsgAttachment[]; turnId?: string; reviewIntent?: ReviewIntentMetadata; submissionRejection?: string; author?: MessageAuthor; sourceMessageId?: string; discussionId?: number }
  | { kind: 'assistant'; id: string; text: string; forkAnchor?: string; ts?: number; engine?: Engine }
  | { kind: 'tool'; id: string; toolCallId?: string; toolName: string; input: unknown; output?: string; isError?: boolean; ts?: number; elapsedMs?: number }
  | { kind: 'result'; sourceMessageId?: string | null; id: string; stopReason: string; traceId?: string | null; turnId?: string | null; ts?: number; usage?: Record<string, number>; latencyMs?: number; ttftMs?: number; failure?: TurnFailure | null }
  | { kind: 'warning'; id: string; code: string; message: string; ts?: number; sourceMessageId?: string }
  | { kind: 'activity'; id: string; activityType: string; status: string; title: string; detail?: string | null; outcome?: string | null; severity?: string | null; data?: unknown; ts?: number }
  | { kind: 'error'; turnId?: string | null; sourceMessageId?: string | null; id: string; code: string; message: string; ts?: number }

export type ReviewIntentType = 'REQUIREMENT' | 'CONSULTATION' | 'UNKNOWN'
export type ReviewClassificationStatus = 'CONFIRMED' | 'INFERRED' | 'MISSING' | 'CONFLICTED'

export interface ReviewIntentMetadata {
  sourceMessageId?: string
  intent: ReviewIntentType
  classificationStatus: ReviewClassificationStatus
  confidence: number
  reason: string
  signals: string[]
  extractedTitle?: string | null
  extractedContent?: string | null
}

// ── 待决策（权限 / 提问），驱动弹窗 ───────────────────────────────
export type PendingRequest =
  | { kind: 'permission'; reqId: string; toolName: string; input: unknown }
  | { kind: 'question'; reqId: string; questions: Question[] }

export type ConnState = 'idle' | 'connecting' | 'ready' | 'closed' | 'error'

// ── 通知配置（存 feature-config "claude-chat" 项下的 notify 子树）──
export interface NotifyConfig {
  notify: {
    bark: { enabled: boolean; baseUrl: string; deviceKey: string }
    ntfy: { enabled: boolean; baseUrl: string; topic: string }
  }
}

export const NOTIFY_DEFAULTS: NotifyConfig = {
  notify: {
    bark: { enabled: false, baseUrl: 'https://api.day.app', deviceKey: '' },
    ntfy: { enabled: false, baseUrl: 'https://ntfy.sh', topic: '' },
  },
}
