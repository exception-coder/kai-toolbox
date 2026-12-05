import { ApiError, authFetch, http } from '@/lib/api'
import { localDocumentRequest } from './lib/localDocumentRequest'
import { reportVibeEntry } from '@/lib/vibeEntryDiagnostics'
import { ensureFreshToken, getToken } from '@/lib/auth'
import { listSystemModules, listSystemWorkspaces, saveSystemProjectAlias } from '@/lib/systemCatalog'
import type {
  CommitDiff,
  CommitsResponse,
  GitFileDiffResponse,
  GitRepoRef,
  GitBranchRef,
  GitBranchComparison,
  GitStatusResponse,
  GitPushPreview,
  GitPullPreview,
  GitWorkspaceStatus,
  GitBranchSwitchPreview,
} from '@/components/git/types'
import type { AutopilotChangeOption, AutopilotDashboard, ChatItem, ClaudeChatSessionView, CloneResult, EngineCatalogView, FileContent, FileEntry, HistorySessionView, KnowledgeEnsureResult, ModelInfo, ModuleResolve, ModuleSyncPreview, ModuleSyncResult, NotifyConfig, OnboardView, PluginStatus, ProjectDependency, ProjectDependencyInput, ServerMessage, SessionAutopilotRun, SessionRuntimeState, SessionSiteConfiguration, SidecarVersion, SuiteStatus, ProjectModules, SelfRepo, TaskspaceView, WorkspaceList } from './types'
import { normalizeUserMessageForDisplay } from './messageDisplay'
import { storedMessageAttachment } from './lib/attachmentAccess'
import type { MessageAuthor, MsgAttachment } from './types'
import type { AutopilotBindingCandidate, AutopilotTask } from './types'
import type { Engine } from './types'
import { engineName } from './components/chatStatus'
import { SESSION_HISTORY_PAGE_TIMEOUT_MS, type HistoryCursor } from './lib/sessionHistoryRequest'
import { applyPendingSessionTitles } from './lib/optimisticSessionRename'

export interface SessionCopyResult {
  requestId: string
  sourceSessionId: string
  targetSessionId: string
}

/** 配置落库回执独立于引擎 Ready；重发相同 requestId 只取回原副本。 */
export function requestSessionCopy(sourceId: string, requestId: string, signal: AbortSignal) {
  return http<SessionCopyResult>(`/claude-chat/sessions/${encodeURIComponent(sourceId)}/copy`, {
    method: 'POST', body: JSON.stringify({ requestId }), signal,
  })
}

/** 列会话目录下可查看提交的 git 仓库（cwd 自身是仓库→单个；否则其子目录里的仓库）。空数组=无仓库。 */
export function listSessionGitRepos(sessionId: string) {
  return http<GitRepoRef[]>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/repos`)
}

/** 列会话工作目录(git 仓库)的最近提交。后端按 sessionId 解析 cwd；repo 指定子仓库（父目录聚合场景）。 */
export function listSessionCommits(sessionId: string, limit?: number, repo?: string, branch?: string, offset?: number, expectedHead?: string) {
  const p = new URLSearchParams()
  if (limit) p.set('limit', String(limit))
  if (repo) p.set('repo', repo)
  if (branch) p.set('branch', branch)
  if (offset) p.set('offset', String(offset))
  if (expectedHead) p.set('expectedHead', expectedHead)
  const qs = p.toString() ? `?${p.toString()}` : ''
  return http<CommitsResponse>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/commits${qs}`)
}

export function listSessionGitBranches(sessionId: string, repo?: string) {
  const p = new URLSearchParams()
  if (repo) p.set('repo', repo)
  const qs = p.size ? `?${p.toString()}` : ''
  return http<GitBranchRef[]>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/branches${qs}`)
}

export function getSessionGitWorkspace(sessionId: string, repo?: string, refreshRemote = false) {
  const query = new URLSearchParams(repo ? { repo } : {})
  return http<GitWorkspaceStatus>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/${refreshRemote ? 'workspace-refresh' : 'workspace'}?${query}`,
    refreshRemote ? { method: 'POST' } : undefined)
}

export function compareSessionGitBranches(sessionId: string, baseRef: string, ref: string, repo?: string) {
  const query = new URLSearchParams({ baseRef, ref, ...(repo ? { repo } : {}) })
  return http<GitBranchComparison>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/branch-comparison?${query}`)
}

export function prepareSessionBranchSwitch(sessionId: string, ref: string, repo?: string) {
  const query = new URLSearchParams(repo ? { repo } : {})
  return http<GitBranchSwitchPreview>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/switch-preview?${query}`,
    { method: 'POST', body: JSON.stringify({ ref }) })
}

export function switchSessionBranch(sessionId: string, ref: string, token: string, repo?: string) {
  const query = new URLSearchParams(repo ? { repo } : {})
  return http<{ message: string }>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/switch?${query}`,
    { method: 'POST', body: JSON.stringify({ ref, token }) })
}

/** 取会话目录某提交的 diff。repo 指定子仓库。 */
export function getSessionCommitDiff(sessionId: string, hash: string, repo?: string) {
  const p = new URLSearchParams({ hash })
  if (repo) p.set('repo', repo)
  return http<CommitDiff>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/commit?${p.toString()}`)
}

// ── git status ───────────────────────────────────────────────────────────────

/** 获取单个文件相对于 HEAD 的 unified diff，用于侧边对比视图。 */
export function fetchSessionGitFileDiff(
  sessionId: string,
  filePath: string,
  x: string,
  repo?: string,
): Promise<GitFileDiffResponse> {
  const p = new URLSearchParams({ filePath, x })
  if (repo) p.set('repo', repo)
  return http<GitFileDiffResponse>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/diff?${p.toString()}`)
}

/** 获取会话工作目录的待提交/未跟踪文件列表（git status --porcelain）。 */
export function fetchSessionGitStatus(sessionId: string, repo?: string): Promise<GitStatusResponse> {
  const p = new URLSearchParams()
  if (repo) p.set('repo', repo)
  const qs = p.toString() ? `?${p.toString()}` : ''
  return http<GitStatusResponse>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/status${qs}`)
}

/**
 * 取后端最近日志（含透传进来的 sidecar 日志），用于排查时一键复制贴给 AI。
 * 返回纯文本（后端 text/plain）。mode：error=最近告警+上下文（默认）/ all=最近全量。
 */
export async function fetchRecentLogs(mode: 'error' | 'all' = 'error', limit = 200): Promise<string> {
  const qs = new URLSearchParams({ mode, limit: String(limit) })
  const res = await authFetch(`/system/logs?${qs.toString()}`)
  if (!res.ok) {
    throw new Error(res.status === 401 ? '未登录或登录已过期，无法读取日志' : `读取日志失败：HTTP ${res.status}`)
  }
  return res.text()
}

export interface SessionUsage {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheCreateTokens: number
  totalTokens: number
  turns: number
  steps?: number
  modelDurationMs?: number
  toolDurationMs?: number
  averageTtftMs?: number | null
  ttftSamples?: number
  outputTokensPerSecond?: number | null
}

/** 整会话累计用量：后端读 transcript 求和，按 sessionId 返回准确总和（不受前端分页影响）。 */
export function fetchSessionUsage(sessionId: string) {
  return http<SessionUsage>(`/claude-chat/history/${encodeURIComponent(sessionId)}/usage`)
}

/** 查 team-standards 在 Claude/Codex 两端的版本。 */
export function getPluginStatus() {
  return http<PluginStatus>('/claude-chat/plugins/status')
}

/** 列团队套件状态；fetch=true 时从所选 Git 源刷新插件与 MCP 的远端版本。 */
export function listSuites(sessionId?: string, fetch = false, source: 'gitee' | 'github' = 'gitee') {
  const params = new URLSearchParams()
  if (sessionId) params.set('sessionId', sessionId)
  if (fetch) params.set('fetch', 'true')
  params.set('source', source)
  const query = params.toString()
  return http<SuiteStatus[]>(`/claude-chat/plugins/suites${query ? `?${query}` : ''}`)
}

/** 检查团队依赖安装所需的本机 CLI 环境。 */
export function getTeamDependencyEnvironment(sessionId?: string) {
  return http<import('./types').TeamDependencyEnvironment>(
    `/claude-chat/plugins/environment${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`,
  )
}

export function listTeamRepositories(source: 'gitee' | 'github', fetch = false) {
  const params = new URLSearchParams({ source, fetch: String(fetch) })
  return http<import('./types').TeamRepositoryStatus[]>(`/claude-chat/plugins/repositories?${params.toString()}`)
}

/** 查询 kai-toolbox 托管的 ERP、ERP 小程序、SRM、SCM 业务源码状态。 */
export function listBusinessSystemWorkspaces(fetch = false) {
  return http<import('./types').BusinessSystemWorkspace[]>(
    `/claude-chat/plugins/business-systems?fetch=${String(fetch)}`,
  )
}

/** 同步全部或指定业务系统源码的 SSE 端点。 */
export function businessWorkspaceSyncStreamPath(system: 'all' | import('./types').BusinessSystemWorkspace['id'] = 'all') {
  return `/claude-chat/plugins/business-systems/sync/stream?system=${encodeURIComponent(system)}`
}

/** 查看固定团队依赖仓库的未提交文件。 */
export function fetchTeamRepositoryGitStatus(repository: string): Promise<GitStatusResponse> {
  return http<GitStatusResponse>(
    `/claude-chat/plugins/repositories/${encodeURIComponent(repository)}/status`,
  )
}

/** 查看固定团队依赖仓库中单个文件相对 HEAD 的差异。 */
export function fetchTeamRepositoryGitFileDiff(
  repository: string,
  filePath: string,
  x: string,
): Promise<GitFileDiffResponse> {
  const params = new URLSearchParams({ filePath, x })
  return http<GitFileDiffResponse>(
    `/claude-chat/plugins/repositories/${encodeURIComponent(repository)}/diff?${params.toString()}`,
  )
}

/** 将团队源码中的 yoooni-erp-auto-dev 同步到 Claude/Codex 当前插件缓存。 */
export function syncYoooniErpAutoDev() {
  return http<import('./types').SkillSyncResult>('/claude-chat/plugins/skills/yoooni-erp-auto-dev/sync', {
    method: 'POST',
  })
}

/** 一键更新双端插件的 SSE 端点（用 authEventSource 连接，自动带 JWT；连上即触发）。 */
export function pluginUpdateStreamPath(sessionId?: string) {
  return `/claude-chat/plugins/update/stream${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`
}

/** 拉取五个团队依赖仓库，并安装到 Claude Code 与 Codex。 */
export function pluginInstallStreamPath(sessionId: string | undefined, source: 'gitee' | 'github') {
  const params = new URLSearchParams({ source })
  if (sessionId) params.set('sessionId', sessionId)
  return `/claude-chat/plugins/install/stream?${params.toString()}`
}

/** 查 sidecar 的 Claude Agent SDK 版本。check=true 时联网查 npm 最新版并判断是否落后（较慢）。 */
/** 运行版本：后端启动提交、当前源码与待加载提交。 */
export interface RuntimeVersion {
  startedCommit: string | null
  startedAt: number
  sourceHead: string | null
  pendingCommits: number | null
  pendingSubjects: string[]
  checkedAt: number
  error: string | null
}

export function getRuntimeVersion(refresh = false) {
  return http<RuntimeVersion>(`/claude-chat/runtime/version${refresh ? '?refresh=true' : ''}`)
}

export function getSidecarVersion(check = false) {
  return http<SidecarVersion>(`/claude-chat/sidecar/version${check ? '?check=true' : ''}`)
}

/** 用当前（草稿）配置触发后端发一条测试推送，返回实际尝试的渠道（bark / ntfy）。 */
export function testServerPush(config: NotifyConfig) {
  return http<{ channels: string[] }>('/claude-chat/notify/test', {
    method: 'POST',
    body: JSON.stringify(config),
  })
}

export async function listSessions() {
  return applyPendingSessionTitles(await http<ClaudeChatSessionView[]>('/claude-chat/sessions'))
}

/** 有界的只读批量文件大小查询，独立于会话名单和消息加载。 */
export function fetchSessionStorage(sessionIds: string[], signal?: AbortSignal) {
  return http<import('./types').SessionStorageView[]>('/claude-chat/sessions/storage', {
    method: 'POST', body: JSON.stringify({ sessionIds }), signal,
  })
}

export function getSessionPushPreview(sessionId: string, repo?: string) {
  const query = new URLSearchParams(repo ? { repo } : {})
  return http<GitPushPreview>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/push-preview?${query}`)
}

export function pushSessionCommits(sessionId: string, token: string, repo?: string) {
  const query = new URLSearchParams(repo ? { repo } : {})
  return http<{ message: string }>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/push?${query}`, {
    method: 'POST', body: JSON.stringify({ token }),
  })
}

/** 检查所选仓库的实际远端版本，不更新工作文件。 */
export function prepareSessionPull(sessionId: string, repo?: string) {
  const query = new URLSearchParams(repo ? { repo } : {})
  return http<GitPullPreview>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/pull-preview?${query}`, {
    method: 'POST',
  })
}

/** 确认固定上游版本后，仅以快进方式更新所选仓库。 */
export function pullSessionCommits(sessionId: string, token: string, repo?: string) {
  const query = new URLSearchParams(repo ? { repo } : {})
  return http<{ message: string }>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/git/pull?${query}`, {
    method: 'POST', body: JSON.stringify({ token }),
  })
}

/** Sidecar 权威引擎目录；refresh=true 会跳过短缓存并重新执行实验引擎握手。 */
export async function listEngineCatalog(refresh = false) {
  const path = '/claude-chat/sessions/engine-catalog'
  if (!refresh) return http<EngineCatalogView>(path)
  try {
    return await http<EngineCatalogView>(`${path}/refresh`, { method: 'POST' })
  } catch (error) {
    // Static frontend can publish before the matching backend is restarted.
    if (!(error instanceof ApiError) || (error.status !== 404 && error.status !== 405)) throw error
    return http<EngineCatalogView>(`${path}?refresh=true`)
  }
}

/** 实时核对浏览器、Java、Sidecar与Agent的全链路会话状态。 */
export function getSessionRuntimeState(sessionId: string, signal?: AbortSignal) {
  return http<SessionRuntimeState>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/runtime-state`, { signal })
}

export function listSessionOpenSpecChanges(sessionId: string, projectRoot?: string) {
  const params = projectRoot ? `?projectRoot=${encodeURIComponent(projectRoot)}` : ''
  return http<AutopilotChangeOption[]>(
    `/claude-chat/sessions/${encodeURIComponent(sessionId)}/openspec/changes${params}`,
  )
}

export function previewAutopilotBindings(sessionId: string, projectRoot?: string) {
  const params = projectRoot ? `?projectRoot=${encodeURIComponent(projectRoot)}` : ''
  return http<AutopilotBindingCandidate[]>(
    `/claude-chat/sessions/${encodeURIComponent(sessionId)}/autopilot/candidates${params}`,
  )
}

export function recommendAutopilotBindings(sessionId: string, projectRoot?: string) {
  const params = projectRoot ? `?projectRoot=${encodeURIComponent(projectRoot)}` : ''
  return http<string[]>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/autopilot/ai-recommendations${params}`)
}

export async function getAutopilotBatch(sessionId: string): Promise<{ changeIds: string[]; currentIndex: number; deferred: { changeId: string; reason: string }[] } | null> {
  const response = await authFetch(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/autopilot/batch`)
  if (response.status === 204) return null
  if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`)
  return response.json() as Promise<{ changeIds: string[]; currentIndex: number; deferred: { changeId: string; reason: string }[] }>
}

export function checkAutopilotBinding(sessionId: string, changeId: string, projectRoot?: string) {
  const params = projectRoot ? `?projectRoot=${encodeURIComponent(projectRoot)}` : ''
  return http<AutopilotBindingCandidate>(
    `/claude-chat/sessions/${encodeURIComponent(sessionId)}/autopilot/candidates/${encodeURIComponent(changeId)}${params}`,
  )
}

export async function getSessionAutopilot(sessionId: string): Promise<SessionAutopilotRun | null> {
  const response = await authFetch(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/autopilot`)
  if (response.status === 204) return null
  if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`)
  return response.json() as Promise<SessionAutopilotRun>
}

export function listAutopilotTasks(sessionId: string, changeId?: string) {
  const target = changeId ? `changes/${encodeURIComponent(changeId)}/tasks` : 'tasks'
  return http<AutopilotTask[]>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/autopilot/${target}`)
}

export function startSessionAutopilot(sessionId: string, input: {
  projectRoot: string
  changeId?: string
  goal: string
  autoArchive: boolean
  maxTurns?: number
  maxNoProgress?: number
  deadlineMinutes?: number
  expectedRevision?: string
  changeIds?: string[]
  expectedRevisions?: Record<string, string>
  completionPolicy?: SessionAutopilotRun['completionPolicy']
}) {
  return http<SessionAutopilotRun>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/autopilot`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

export function controlSessionAutopilot(sessionId: string, action: 'pause' | 'resume' | 'stop' | 'reset-budget', expectedVersion: number) {
  return http<SessionAutopilotRun>(
    `/claude-chat/sessions/${encodeURIComponent(sessionId)}/autopilot/actions/${action}`,
    { method: 'POST', body: JSON.stringify({ expectedVersion }) },
  )
}

export function listAutopilotRuns(input: { scope: string; search?: string; cursor?: string; limit?: number }, signal?: AbortSignal) {
  const params = new URLSearchParams({ scope: input.scope, search: input.search ?? '', limit: String(input.limit ?? 30) })
  if (input.cursor) params.set('cursor', input.cursor)
  return http<AutopilotDashboard>(`/claude-chat/autopilot/runs?${params.toString()}`, { signal })
}

/** Reads the Codex model catalog used by Vibe Coding for a selected authorization directory. */
export function fetchCodexModels(codexHome: string) {
  const params = new URLSearchParams({ codexHome })
  return http<ModelInfo[]>(`/claude-chat/codex/models?${params.toString()}`)
}

/** 拉第三方网关的可用模型目录（后端按服务商选择端点，避免浏览器 CORS）。error 非空=拉取失败原因。 */
export function fetchProviderModels(input: { profileId?: string; baseUrl?: string; key?: string }) {
  return http<{ models: ModelInfo[]; error?: string | null }>('/claude-chat/provider/models', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

/** 列出配置根目录下的一级子目录，供新建会话选 cwd。 */
export function listWorkspaces(): Promise<WorkspaceList> {
  return listSystemWorkspaces()
}

/** 保存或清除项目展示别名。 */
export function saveProjectAlias(projectPath: string, alias: string) {
  return saveSystemProjectAlias(projectPath, alias)
}

/** Lists the locally available Codex authorization directories. */
export function fetchCodexHomes() {
  return http<string[]>('/claude-chat/codex/homes')
}

/** 查询主项目长期依赖及其源码、集中式业务知识可用状态。 */
export function listProjectDependencies(primaryPath: string) {
  const params = new URLSearchParams({ primaryPath })
  return http<ProjectDependency[]>(`/claude-chat/project-dependencies?${params.toString()}`)
}

/** 完整替换主项目长期依赖。 */
export function replaceProjectDependencies(primaryPath: string, dependencies: ProjectDependencyInput[]): Promise<void> {
  const params = new URLSearchParams({ primaryPath })
  return http(`/claude-chat/project-dependencies?${params.toString()}`, {
    method: 'PUT',
    body: JSON.stringify({ dependencies }),
  })
}

/** 「自维护机器人」锁定的 kai-toolbox 自身仓库路径；exists=false 时前端隐藏机器人入口。 */
export function getSelfRepo() {
  return http<SelfRepo>('/claude-chat/workspaces/self')
}

/** 拉取（git clone）新项目到指定工作区根（须为配置的 workspace 根之一），返回落地路径可直接当 cwd。 */
export function cloneProject(url: string, root: string) {
  return http<CloneResult>('/claude-chat/workspaces/clone', {
    method: 'POST',
    body: JSON.stringify({ url, root }),
  })
}

/** 某项目下的模块（确定性扫描，按构建标志文件）。供「项目工作台」列模块、懒建会话。 */
export function fetchProjectModules(path: string): Promise<ProjectModules> {
  return listSystemModules(path)
}

/** Lists staged, unstaged and untracked files for a configured workspace project. */
export function fetchWorkspaceGitStatus(path: string): Promise<GitStatusResponse> {
  const params = new URLSearchParams({ path })
  return http<GitStatusResponse>(`/claude-chat/workspaces/git/status?${params.toString()}`)
}

/** Returns one changed file's unified diff for a configured workspace project. */
export function fetchWorkspaceGitFileDiff(
  path: string,
  filePath: string,
  x: string,
): Promise<GitFileDiffResponse> {
  const params = new URLSearchParams({ path, filePath, x })
  return http<GitFileDiffResponse>(`/claude-chat/workspaces/git/file-diff?${params.toString()}`)
}

/** 「更新项目模块」预览：按目录结构重新解析，与 modules.json 出 diff（只读）。 */
export function previewModuleSync(path: string) {
  return http<ModuleSyncPreview>(`/claude-chat/workspaces/modules/sync/preview?path=${encodeURIComponent(path)}`)
}

/** 「更新项目模块」应用：把勾选的新增候选追加进 modules.json（只新增、不删除）。 */
export function applyModuleSync(path: string, modules: { key: string; codePath: string }[]) {
  return http<ModuleSyncResult>('/claude-chat/workspaces/modules/sync/apply', {
    method: 'POST',
    body: JSON.stringify({ path, modules }),
  })
}

/** 检查团队初始化生成的固定知识库目录是否就绪。 */
export function ensureKnowledgeBase() {
  return http<KnowledgeEnsureResult>('/claude-chat/workspaces/knowledge/ensure', {
    method: 'POST',
    signal: AbortSignal.timeout(120_000),
  })
}

/** 模块路由：把一句自然语言确定性解析为候选 (项目, 模块)，供「说一句话拉起模块会话」。 */
export function resolveModule(q: string) {
  return http<ModuleResolve>(`/claude-chat/workspaces/resolve?q=${encodeURIComponent(q)}`)
}

/** 列出「项目初始化流水线」(yoooni-onboard-pipeline) 各系统的六阶段进度（镜像状态文件，后端只读）。 */
export function listOnboard() {
  return http<OnboardView[]>('/claude-chat/onboard')
}

/** 列会话工作目录下某子目录（相对 cwd，空=根）的一级内容，供文件树懒加载。 */
export function listSessionFiles(sessionId: string, path?: string) {
  const qs = path ? `?path=${encodeURIComponent(path)}` : ''
  return http<FileEntry[]>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/files${qs}`)
}

/** 读会话工作目录下某文本文件（相对 cwd）预览。 */
export function readSessionFile(sessionId: string, path: string) {
  return http<FileContent>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`)
}

/** 完整读取消息链接中的 draw.io 文件，沿用会话与已登记项目访问范围。 */
export function readSessionDiagram(sessionId: string, path: string, signal?: AbortSignal) {
  return localDocumentRequest(readSignal => http<FileContent>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/diagram?path=${encodeURIComponent(path)}`, { signal: readSignal }), signal)
}

/** 完整读取本地 Markdown；取消、会话权限和跨目录精确引用由同一文件链路处理。 */
export function readSessionMarkdown(sessionId: string, path: string, signal?: AbortSignal) {
  return localDocumentRequest(readSignal => http<FileContent>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/markdown?path=${encodeURIComponent(path)}`, { signal: readSignal }), signal)
}

/** 只读 SQL 文件原文；与数据库执行、待执行 SQL 登记无关。 */
export function readSessionSql(sessionId: string, path: string, signal?: AbortSignal) {
  return localDocumentRequest(readSignal => http<FileContent>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/sql?path=${encodeURIComponent(path)}`, { signal: readSignal }), signal)
}

/** 只读 HTML 原文，前端放入无同源权限的沙箱渲染。 */
export function readSessionHtml(sessionId: string, path: string, signal?: AbortSignal) {
  return localDocumentRequest(readSignal => http<FileContent>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/html?path=${encodeURIComponent(path)}`, { signal: readSignal }), signal)
}

/** 本地图片经会话鉴权读取；不把服务器磁盘路径作为浏览器 URL。 */
export async function readSessionImage(sessionId: string, path: string, signal?: AbortSignal): Promise<Blob> {
  const response = await authFetch(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/image?path=${encodeURIComponent(path)}`, { signal })
  if (!response.ok) {
    const body = await response.json().catch(() => null)
    throw new Error(body?.message || `图片读取失败（HTTP ${response.status}），请确认文件及会话访问权限。`)
  }
  if (!response.headers.get('content-type')?.startsWith('image/')) throw new Error('服务返回的不是图片，请检查登录状态后重试。')
  return response.blob()
}

/** 在系统资源管理器/Finder 里定位会话工作目录下的文件/目录（相对 cwd）。 */
export function revealSessionFile(sessionId: string, path: string) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/reveal`, {
    method: 'POST',
    body: JSON.stringify({ path }),
  })
}

// 项目库跨项目模块聚合复用的创建接口；VibeCoding 不再提供独立合并面板。

/** 在 base 下创建 name 工作区，为每个 member 目录建链接。 */
export function createTaskspace(base: string, name: string, members: string[]) {
  return http<TaskspaceView>('/claude-chat/taskspace/create', {
    method: 'POST',
    body: JSON.stringify({ base, name, members }),
  })
}

export function deleteSession(id: string) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  })
}

/** 重命名工具会话（改 SQLite title）。 */
export function renameSession(id: string, title: string) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}/title`, {
    method: 'PUT',
    body: JSON.stringify({ title }),
  })
}

/** 设置/清除会话分组（后端持久化，跨端可见）；group 传空串=移出分组。 */
export function setSessionGroupApi(id: string, group: string | null, subgroup?: string | null) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}/group`, {
    method: 'PUT',
    body: JSON.stringify({ group: group ?? '', subgroup: group ? subgroup ?? '' : '' }),
  })
}

/** 重命名会话项目；后端一次性迁移该项目下的全部会话。 */
export function renameSessionProject(oldName: string, newName: string) {
  return http<void>('/claude-chat/sessions/projects/name', {
    method: 'PUT',
    body: JSON.stringify({ oldName, newName }),
  })
}

/** 收藏或取消收藏工具会话。 */
export function setSessionFavorite(id: string, favorite: boolean) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}/favorite`, {
    method: favorite ? 'PUT' : 'DELETE',
  })
}

/** 读取会话关联的快捷站点 ID。 */
export function listSessionSiteIds(id: string) {
  return http<string[]>(`/claude-chat/sessions/${encodeURIComponent(id)}/sites`)
}

/** 用完整列表替换会话关联的快捷站点。 */
export function replaceSessionSiteIds(id: string, siteIds: string[]) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}/sites`, {
    method: 'PUT',
    body: JSON.stringify({ siteIds }),
  })
}

/** 读取会话除主 cwd 外的附加项目目录。 */
export function listSessionProjectDirectories(id: string) {
  return http<string[]>(`/claude-chat/sessions/${encodeURIComponent(id)}/project-directories`)
}

/** 原子替换会话附加项目目录；目录必须来自项目工作台。 */
export function replaceSessionProjectDirectories(id: string, paths: string[]) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}/project-directories`, {
    method: 'PUT',
    body: JSON.stringify({ paths }),
  })
}

export type ReviewShareMode = 'SAFE_SNAPSHOT' | 'FULL_FORK'
export interface ReviewShareView {
  id: string
  sourceSessionId: string
  reviewSessionId: string
  mode: ReviewShareMode
  status: string
  title: string
  expiresAt: number
  createdAt: number
}

export interface ReviewFeedbackView {
  id: string
  reviewSpaceId: string
  sourceSessionId: string
  reviewSessionId: string
  content: string
  sourceMessageId: string | null
  status: 'PENDING' | 'CONSUMED' | 'DISMISSED'
  createdAt: number
  handledAt: number | null
}

export interface ReviewRelationContext {
  role: 'SOURCE' | 'REVIEW'
  sourceSessionId: string
  sourceTitle: string | null
  reviews: Array<ReviewShareView & { sourceTitle: string; reviewTitle: string; sharePath: string | null }>
  pendingFeedback: ReviewFeedbackView[]
  lanIpv4: string
}

export interface PublicReviewRequirement {
  id: string
  sourceMessageId: string
  title: string
  content: string
  revision: number
  createdAt: number
  updatedAt: number
  confirmed?: boolean
  confirmedAt?: number | null
  sources: Array<{
    sourceMessageId: string
    sourceText: string
    analysisText: string
    operation: 'CREATE' | 'MERGE' | 'UPDATE' | 'REMOVE' | 'IGNORE'
    createdAt: number
  }>
}

export interface ReviewRequirementDraft {
  sourceMessageId: string
  title: string
  content: string
  sourceText: string
  analysisText: string
}

export interface PublicReviewEnvironmentCheck {
  status: 'READY' | 'DEGRADED'
  checkedAt: number
  checks: Array<{
    key: string
    label: string
    status: 'PASS' | 'WARN' | 'FAIL'
    message: string
  }>
}

export function createReviewShare(sessionId: string, input: {
  mode: ReviewShareMode
  title?: string
  contextSnapshot?: string
  expiresInDays: number
  lastTurnId?: string
  codexHome?: string
}) {
  return http<{ review: ReviewShareView; token: string; sharePath: string; lanIpv4: string }>(
    `/claude-chat/sessions/${encodeURIComponent(sessionId)}/reviews`,
    { method: 'POST', body: JSON.stringify(input) },
  )
}

export function reissueReviewShare(reviewId: string, expiresInDays = 7) {
  return http<{ review: ReviewShareView; token: string; sharePath: string; lanIpv4: string }>(
    `/claude-chat/reviews/${encodeURIComponent(reviewId)}/reissue`,
    { method: 'POST', body: JSON.stringify({ expiresInDays }) },
  )
}

export function deleteReviewShare(reviewId: string) {
  return http<void>(`/claude-chat/reviews/${encodeURIComponent(reviewId)}/record`, {
    method: 'DELETE',
  })
}

export function getPublicReview(token: string) {
  return fetch(`/api/claude-chat/reviews/public/${encodeURIComponent(token)}`).then(async response => {
    if (!response.ok) throw new Error(response.status === 404 ? '评审链接已失效、过期或被撤销' : '读取评审会话失败')
    return response.json() as Promise<{ reviewSessionId: string; title: string; sourceTitle: string; mode: ReviewShareMode; contextSnapshot: string; expiresAt: number; createdAt: number; coveredSourceMessageIds?: string[]; hasSubmittedSummary?: boolean; latestSubmittedSummarySourceId?: string | null }>
  })
}

export function getReviewRelations(sessionId: string) {
  return http<ReviewRelationContext>(
    `/claude-chat/sessions/${encodeURIComponent(sessionId)}/review-relations`,
  )
}

export function handleReviewFeedback(id: string, status: 'CONSUMED' | 'DISMISSED') {
  return http<void>(`/claude-chat/review-feedback/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ status }),
  })
}

export async function submitPublicReviewFeedback(token: string, content: string, sourceMessageId?: string,
                                                 coveredSourceMessageIds?: string[], requirements?: Array<{ id: string; version: number }>, fullSnapshot = false, targetProject?: string) {
  const response = await fetch(`/api/claude-chat/reviews/public/${encodeURIComponent(token)}/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, sourceMessageId, coveredSourceMessageIds, requirements, fullSnapshot, targetProject }),
  })
  if (!response.ok) throw new Error(response.status === 404 ? '评审链接已失效' : response.status === 409 ? '需求版本已变化或尚未确认，请刷新清单核对后重试' : '提交结果未确认，清单已保留，请核对交付记录后重试')
  return response.json() as Promise<{ id: string; status: string; createdAt: number }>
}

export type ReviewTodoStatus = 'WAITING' | 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'EXCEPTION' | 'SUPERSEDED' | 'PAUSED' | 'CANCELLED'
export interface PublicReviewTodo {
  id: string; title: string; content: string; status: ReviewTodoStatus; note: string | null; updatedAt: number
}
export interface ReviewTodo extends PublicReviewTodo {
  reviewSpaceId: string; sourceSessionId: string; requirementId: string; sourceRevision: number
  feedbackId: string; version: number; messageId: string | null; createdAt: number
}
export function listReviewTodos(source: string) {
  return http<ReviewTodo[]>(`/claude-chat/sessions/${encodeURIComponent(source)}/review-todos`)
}
export function confirmReviewTodos(source: string, items: Array<{ id: string; version: number }>, merge: boolean) {
  return http<ReviewTodo[]>(`/claude-chat/sessions/${encodeURIComponent(source)}/review-todos/confirm`, {
    method: 'POST', body: JSON.stringify({ items, merge }),
  })
}
export function editReviewTodo(source: string, task: ReviewTodo, title: string, content: string) {
  return http<ReviewTodo>(`/claude-chat/sessions/${encodeURIComponent(source)}/review-todos/${encodeURIComponent(task.id)}`, {
    method: 'PATCH', body: JSON.stringify({ version: task.version, title, content }),
  })
}
export function importReviewFeedback(source: string, feedbackIds: string[]) {
  return http<ReviewTodo[]>(`/claude-chat/sessions/${encodeURIComponent(source)}/review-todos/import`, {
    method: 'POST', body: JSON.stringify({ feedbackIds }),
  })
}
export interface PublicReviewTodoProgress {
  id: string; requirementId: string; sourceRevision: number; status: ReviewTodoStatus; updatedAt: number
}
export async function listPublicReviewTodos(token: string): Promise<PublicReviewTodoProgress[]> {
  const response = await fetch(`/api/claude-chat/reviews/public/${encodeURIComponent(token)}/tasks`)
  if (!response.ok) throw new Error('暂时无法读取交接进度，可稍后刷新重试')
  return response.json()
}

export async function checkPublicReviewEnvironment(token: string): Promise<PublicReviewEnvironmentCheck> {
  const response = await fetch(`/api/claude-chat/reviews/public/${encodeURIComponent(token)}/environment-check`)
  if (!response.ok) {
    throw new Error(response.status === 404 ? '评审链接已失效' : '环境检测暂时不可用')
  }
  return response.json()
}

export function listPublicReviewRequirements(token: string) {
  return http<PublicReviewRequirement[]>(
    `/claude-chat/reviews/public/${encodeURIComponent(token)}/requirements`,
  )
}
export function getPublicReviewBacklog(token: string) {
  return http<{ items: PublicReviewRequirement[]; processedSources: string[] }>(`/claude-chat/reviews/public/${encodeURIComponent(token)}/backlog`)
}
export interface PublicReviewDelivery {
  targetProject: string
  tasks: PublicReviewTodoProgress[]
  submissions: Array<{ id: string; submittedBy: string; targetProject: string; createdAt: number; content: string | null }>
}
export function getPublicReviewDelivery(token: string) {
  return http<PublicReviewDelivery>(`/claude-chat/reviews/public/${encodeURIComponent(token)}/delivery`)
}
export function getPublicReviewSubmission(token: string, id: string) {
  return http<PublicReviewDelivery['submissions'][number]>(`/claude-chat/reviews/public/${encodeURIComponent(token)}/delivery/${encodeURIComponent(id)}`)
}
export function confirmPublicReviewRequirement(token: string, item: PublicReviewRequirement, confirmed: boolean) {
  return http<PublicReviewRequirement>(`/claude-chat/reviews/public/${encodeURIComponent(token)}/requirements/${encodeURIComponent(item.id)}/confirmation`, {
    method: 'POST', body: JSON.stringify({ revision: item.revision, confirmed }),
  })
}
export function mergePublicReviewRequirements(token: string, target: PublicReviewRequirement, source: PublicReviewRequirement, title: string, content: string) {
  return http<PublicReviewRequirement[]>(`/claude-chat/reviews/public/${encodeURIComponent(token)}/requirements/${encodeURIComponent(target.id)}/merge`, {
    method: 'POST', body: JSON.stringify({ sourceId: source.id, sourceRevision: source.revision, targetRevision: target.revision, title, content }),
  })
}

export function synchronizePublicReviewRequirements(token: string, items: ReviewRequirementDraft[]) {
  return http<PublicReviewRequirement[]>(
    `/claude-chat/reviews/public/${encodeURIComponent(token)}/requirements/sync`,
    { method: 'PUT', body: JSON.stringify({ items, explicit: true }) },
  )
}

export function rebuildPublicReviewRequirements(token: string, items: ReviewRequirementDraft[]) {
  return http<PublicReviewRequirement[]>(
    `/claude-chat/reviews/public/${encodeURIComponent(token)}/requirements/rebuild`,
    { method: 'PUT', body: JSON.stringify({ items }) },
  )
}

export function updatePublicReviewRequirement(token: string, id: string, input: {
  title: string
  content: string
  expectedRevision: number
}) {
  return http<PublicReviewRequirement>(
    `/claude-chat/reviews/public/${encodeURIComponent(token)}/requirements/${encodeURIComponent(id)}`,
    { method: 'PUT', body: JSON.stringify(input) },
  )
}

export function deletePublicReviewRequirement(token: string, id: string) {
  return http<void>(
    `/claude-chat/reviews/public/${encodeURIComponent(token)}/requirements/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  )
}

export async function uploadReviewAttachment(token: string, file: File): Promise<UploadedAttachment> {
  const fd = new FormData()
  fd.append('file', file)
  let response: Response
  try {
    response = await fetch(`/api/claude-chat/reviews/public/${encodeURIComponent(token)}/attachments`, {
      method: 'POST', body: fd, signal: AbortSignal.timeout(60_000),
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') throw new Error('附件上传超时，请重试')
    throw new Error('附件上传失败，请检查网络后重试')
  }
  if (!response.ok) {
    if (response.status === 413) throw new Error('附件超过允许的单文件大小')
    if (response.status === 415) throw new Error('不支持该附件类型')
    if (response.status === 404) throw new Error('评审链接已失效')
    throw new Error(`附件上传失败（${response.status}）`)
  }
  return response.json()
}

/** 使用系统默认程序直接打开会话工作目录内的本地文件或目录。 */
export function openSessionLocalPath(sessionId: string, path: string) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/open-local-path`, {
    method: 'POST',
    body: JSON.stringify({ path }),
  })
}

/** 读取会话关联的快捷站点和临时站点。 */
export function getSessionSiteConfiguration(id: string) {
  return http<SessionSiteConfiguration>(
    `/claude-chat/sessions/${encodeURIComponent(id)}/sites/configuration`,
  )
}

/** 原子替换会话关联的快捷站点和临时站点。 */
export function replaceSessionSiteConfiguration(id: string, configuration: SessionSiteConfiguration) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}/sites/configuration`, {
    method: 'PUT',
    body: JSON.stringify(configuration),
  })
}

/** 将空闲会话标记为规划过期。 */
export function expireSessionPlan(id: string) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}/plan-expired`, {
    method: 'PUT',
  })
}

/** 显式解除会话规划过期锁定。 */
export function unlockSessionPlan(id: string) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(id)}/plan-expired`, {
    method: 'DELETE',
  })
}

/**
 * 跨会话答题：读取「非当前打开会话」的未决权限/提问请求详情（若有）。返回值与 WS 收到的
 * questionRequest/permissionRequest 同构（type 字段区分）。204 时 http() 返回 undefined。
 */
export function getPendingRequest(sessionId: string) {
  return http<ServerMessage | undefined>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/pending`)
}

/**
 * 跨会话答题：提交对某会话未决请求的决策，不需要先把该会话切成当前打开的会话——
 * 配合 getPendingRequest，让提问弹窗能在任意模块自动弹出并直接作答。
 */
export function submitPendingDecision(sessionId: string, decision: {
  reqId: string
  behavior: 'allow' | 'deny'
  updatedInput?: Record<string, unknown>
  answers?: Record<string, string | string[]>
}) {
  return http<{ ok: boolean }>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/pending/decision`, {
    method: 'POST',
    body: JSON.stringify(decision),
  })
}

/** 重命名本机历史会话（自定义别名；空串=清除，回落解析标题）。 */
export function renameHistory(sdkSessionId: string, alias: string) {
  return http<void>(`/claude-chat/history/${encodeURIComponent(sdkSessionId)}/alias`, {
    method: 'PUT',
    body: JSON.stringify({ alias }),
  })
}

/** 删除本机历史会话（移到回收目录，可恢复）。 */
export function deleteHistory(sdkSessionId: string, cwd: string) {
  const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
  return http<void>(`/claude-chat/history/${encodeURIComponent(sdkSessionId)}${qs}`, {
    method: 'DELETE',
  })
}

/** 列出某 cwd 在磁盘上的 Claude Code 历史会话 */
export function listHistory(cwd: string) {
  const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : ''
  return http<HistorySessionView[]>(`/claude-chat/history${qs}`)
}

// ── 语音 / 附件：二进制 / multipart 传输，http() 的 JSON 封装不适用，改走 authFetch（仍带 JWT）──
async function errMessage(res: Response): Promise<string> {
  let msg = `HTTP ${res.status}`
  try {
    const j = await res.json()
    msg = (j && (j.message || j.error)) || msg
  } catch { /* 非 JSON */ }
  return msg
}

// ── 引擎本地用量 ───────────────────────────────────────────────
export interface UsageWindow {
  input: number; output: number; cacheRead: number; cacheCreate: number
  total: number; turns: number; sessions: number; cacheHitRate: number | null
}
export interface UsageQuota {
  primaryUsedPercent: number | null; primaryWindowMinutes: number | null; primaryResetsAt: number | null
  secondaryUsedPercent: number | null; secondaryWindowMinutes: number | null; secondaryResetsAt: number | null
  planType: string | null
  /** 相较上一次读数的百分点增量（最近一次 token 增量对应的窗口涨幅），可空 */
  primaryDeltaPercent?: number | null
  secondaryDeltaPercent?: number | null
}
export interface EngineUsage {
  engine: string; available: boolean; hasTokens: boolean; note: string | null
  today: UsageWindow; d7: UsageWindow; d30: UsageWindow; quota: UsageQuota | null
}

/** 拉三引擎本地用量（今日/近7天/近30天 + Codex 官方额度）。 */
export function fetchUsage(): Promise<EngineUsage[]> {
  return http<EngineUsage[]>('/claude-chat/usage')
}

export interface SubscriptionQuota {
  available: boolean
  billing?: 'metered'
  message?: string
  fetchedAt: number | null
  planType?: string
  shared: boolean
  limitName?: string
  windows: Array<{ windowMinutes: number; remainingPercent: number; resetsAt: number | null }>
}

export function fetchSubscriptionQuota(sessionId: string): Promise<SubscriptionQuota> {
  return http<SubscriptionQuota>(`/claude-chat/usage/subscription?sessionId=${encodeURIComponent(sessionId)}`)
}

/** 探测 faster-whisper ASR 是否就绪，用于启用/禁用麦克风按钮。 */
export async function sttAvailable(scope: 'coding' | 'consultation' | 'work-assistants' = 'coding'): Promise<boolean> {
  try {
    const base = scope === 'work-assistants' ? '/work-assistants' : scope === 'consultation' ? '/fore-consult' : '/claude-chat'
    const res = await authFetch(`${base}/stt/available`)
    if (!res.ok) return false
    const j = await res.json()
    return !!j.available
  } catch {
    return false
  }
}

/** 上传录音音频，返回转写文本。 */
export async function transcribe(audio: Blob, language = 'auto', scope: 'coding' | 'consultation' | 'work-assistants' = 'coding'): Promise<string> {
  // 录音可能持续较久，上传前续期并确认身份，避免录音结束时才因登录过期丢失转写。
  await ensureFreshToken()
  if (!getToken()) throw new Error('未登录或登录已过期，请重新登录后再用语音')
  const base = scope === 'work-assistants' ? '/work-assistants' : scope === 'consultation' ? '/fore-consult' : '/claude-chat'
  const res = await authFetch(`${base}/stt?language=${encodeURIComponent(language)}`, {
    method: 'POST',
    headers: { 'Content-Type': audio.type || 'application/octet-stream' },
    body: audio,
  })
  if (!res.ok) throw new Error(await errMessage(res))
  const j = await res.json().catch(() => ({}))
  const text = (j?.text ?? '').trim()
  if (!text) {
    // 200 但空文本：要么登录态失效被软鉴权拦空，要么确实没识别到语音
    throw new Error(getToken() ? '没有识别到语音内容（请说话后再停止，或确认登录未过期）' : '登录已过期，请重新登录')
  }
  return text
}

type CodexDictationTarget = string | { consultationSessionId?: string }

function codexDictationPath(target: CodexDictationTarget, suffix = '') {
  if (typeof target === 'string') return `/claude-chat/sessions/${encodeURIComponent(target)}/dictation${suffix}`
  const query = target.consultationSessionId ? `?sessionId=${encodeURIComponent(target.consultationSessionId)}` : ''
  return `/fore-consult/dictation${suffix}${query}`
}

/** Native dictation uses a server-selected account; no credentials are returned to the browser. */
export async function codexDictationAvailable(target: CodexDictationTarget, signal?: AbortSignal): Promise<{ available: boolean; message?: string }> {
  const response = await authFetch(codexDictationPath(target, '/available'), { signal })
  if (response.status === 404) return { available: false, message: 'Codex 听写尚未加载，请更新后端服务后重试' }
  if (!response.ok) throw new Error(await errMessage(response))
  return response.json()
}

export async function transcribeCodexDictation(target: CodexDictationTarget, audio: Blob, signal: AbortSignal): Promise<string> {
  const { toDictationPcm } = await import('./lib/dictationPcm')
  const pcm = await toDictationPcm(audio)
  signal.throwIfAborted()
  await ensureFreshToken()
  if (!getToken()) throw new Error('登录已过期，请重新登录后使用听写')
  const response = await authFetch(codexDictationPath(target), {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: pcm,
    signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
  })
  if (!response.ok) throw new Error(await errMessage(response))
  const result = await response.json()
  if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('没有识别到语音，请重新录音')
  return result.text.trim()
}

export interface UploadedAttachment {
  id: string
  name: string
  mime: string
  size: number
  path: string
}

/** 上传单个附件，落盘到会话 cwd 专用目录，返回句柄。 */
export async function uploadAttachment(sessionId: string, file: File): Promise<UploadedAttachment> {
  const fd = new FormData()
  fd.append('file', file)
  try {
    const res = await authFetch(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/attachments`, {
      method: 'POST',
      body: fd,
      signal: AbortSignal.timeout(120_000),
    })
    if (!res.ok) throw new Error(await errMessage(res))
    return res.json()
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new Error('附件上传超时，请重新选择文件上传')
    }
    throw error
  }
}

export interface PersistedQueuedMessage {
  deliveryState?: string
  deliveryNote?: string
  id: string
  sessionId: string
  text: string
  displayText?: string
  developerInstructions?: string
  attachments?: Array<{ name: string; path: string; mime?: string; url?: string }>
  createdAt: number
}

/** 恢复会话待发送队列；图片预览由已落盘路径重建，不依赖刷新后失效的 blob URL。 */
export async function listQueuedMessages(sessionId: string, signal?: AbortSignal): Promise<PersistedQueuedMessage[]> {
  const messages = await http<PersistedQueuedMessage[]>(
    `/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue`,
    signal ? { signal } : undefined,
  )
  return messages.map(message => ({
    ...message,
    attachments: message.attachments?.map(attachment => ({
      ...attachment,
      path: attachment.path ?? '',
      url: attachment.path && attachment.mime?.startsWith('image/')
        ? `/api/claude-chat/attachments/file?path=${encodeURIComponent(attachment.path)}`
        : undefined,
    })),
  }))
}

/** 202 空响应仅表示确认请求已受理，实际续发由服务端队列状态核对。 */
export function confirmQueueAndContinue(sessionId: string, expectedMessageId: string) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue/confirm`, {
    method: 'POST', body: JSON.stringify({ expectedMessageId }),
  }, 'empty')
}

/** 不解析无正文的 202 回执，也不据此宣告消息已执行。 */
export function dispatchQueuedMessage(sessionId: string, messageId: string) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}/dispatch`, { method: 'POST' }, 'empty')
}

export function saveQueuedMessage(sessionId: string, message: Omit<PersistedQueuedMessage, 'sessionId'>) {
  return http<PersistedQueuedMessage>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue`, {
    method: 'POST',
    body: JSON.stringify({
      id: message.id,
      text: message.text,
      displayText: message.displayText,
      developerInstructions: message.developerInstructions,
      createdAt: message.createdAt,
      attachments: message.attachments?.map(({ name, mime, path }) => ({ name, mime, path })),
    }),
  })
}

export type OpenSpecProjectState = 'READY' | 'NOT_INITIALIZED' | 'TOOL_UNAVAILABLE' | 'ERROR'

export interface OpenSpecProjectRequest {
  path: string
  sessionId?: string
  tool: 'claude' | 'codex'
}

export interface OpenSpecProjectStatus {
  state: OpenSpecProjectState
  path: string
  message: string
  detail: string
}

/** 只读检测目标项目是否已解析到 OpenSpec root。 */
export function getOpenSpecProjectStatus(request: OpenSpecProjectRequest) {
  return http<OpenSpecProjectStatus>('/claude-chat/openspec/status', {
    method: 'POST',
    body: JSON.stringify(request),
  })
}

/** 用户确认后初始化目标项目；后端会再次校验目录边界并复核 root。 */
export function initializeOpenSpecProject(request: OpenSpecProjectRequest) {
  return http<OpenSpecProjectStatus>('/claude-chat/openspec/initialize', {
    method: 'POST',
    body: JSON.stringify(request),
  })
}

export function editQueuedMessage(sessionId: string, messageId: string, text: string) {
  return http<PersistedQueuedMessage>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}`, {
    method: 'PUT', body: JSON.stringify({ text }),
  })
}

export function deleteQueuedMessage(sessionId: string, messageId: string): Promise<void> {
  return http(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}`, {
    method: 'DELETE',
  })
}

export function stopQueuedMessage(sessionId: string, messageId: string): Promise<void> {
  return http(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}/stop`, { method: 'POST' }, 'empty')
}

export function pauseQueuedMessage(sessionId: string, messageId: string): Promise<void> {
  return http(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}/pause`, { method: 'POST' }, 'empty')
}

export function clearQueuedMessages(sessionId: string, messageIds?: string[]): Promise<void> {
  return http(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/queue`, {
    method: 'DELETE', body: messageIds ? JSON.stringify({ messageIds }) : undefined,
  })
}

// ── 历史会话消息分页加载 ──────────────────────────────────────────
export interface RawHistoryMessage {
  author?: MessageAuthor | null
  sourceMessageId?: string | null
  attachments?: Array<{ name: string; path: string; mime?: string | null }> | null
  turnId?: string | null
  id: string
  kind: string
  text?: string
  engine?: Engine | null
  forkAnchor?: string
  toolName?: string
  input?: unknown
  output?: string
  isError?: boolean
  stopReason?: string
  traceId?: string | null
  ts?: number | null
  usage?: Record<string, number> | null
  latencyMs?: number | null
  ttftMs?: number | null
  elapsedMs?: number | null
}

/** 分页读取某会话历史消息，转成渲染用 ChatItem。before 空=最近一页；否则取更早一页。 */
export async function loadMessages(
  sdkSessionId: string | null,
  cwd: string,
  before?: HistoryCursor,
  limit = 30,
  sessionId?: string,
  compatibility = false,
): Promise<{ items: ChatItem[]; nextBefore: HistoryCursor }> {
  if (!sdkSessionId && !sessionId) throw new Error('读取历史需要会话 ID')
  const historyId = sdkSessionId ?? sessionId!
  const stage = before == null ? 'history_latest' : 'history_earlier'
  reportVibeEntry(stage, 'start', historyId)
  const qs = new URLSearchParams()
  if (cwd) qs.set('cwd', cwd)
  if (before != null) qs.set(typeof before === 'string' ? 'cursor' : 'before', String(before))
  if (!compatibility) qs.set('pagination', 'cursor')
  qs.set('limit', String(limit))
  if (sessionId) qs.set('sessionId', sessionId)
  try {
    const page = await http<{ items: RawHistoryMessage[]; nextBefore: number | null; nextCursor?: string | null; historyGap?: string | null }>(
      sdkSessionId
        ? `/claude-chat/history/${encodeURIComponent(sdkSessionId)}/messages?${qs.toString()}`
        : `/claude-chat/history/sessions/${encodeURIComponent(sessionId!)}/messages?${qs.toString()}`,
      { signal: AbortSignal.timeout(SESSION_HISTORY_PAGE_TIMEOUT_MS) },
    )
    reportVibeEntry(stage, 'ok', historyId)
    const items = page.items.map(toChatItem)
    if (before == null && page.historyGap) items.unshift({ kind: 'warning', id: 'consult-history-gap',
      code: 'CONSULT_HISTORY_GAP', message: page.historyGap, ts: Date.now() })
    return { items, nextBefore: page.nextCursor ?? page.nextBefore }
  } catch (error) {
    const name = error instanceof Error ? error.name : ''
    reportVibeEntry(stage, name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'error', historyId)
    throw error
  }
}

export async function loadPublicReviewMessages(token: string, before?: number | null, limit = 30) {
  const qs = new URLSearchParams({ limit: String(limit) })
  if (before != null) qs.set('before', String(before))
  const response = await fetch(`/api/claude-chat/reviews/public/${encodeURIComponent(token)}/messages?${qs}`, {
    signal: AbortSignal.timeout(SESSION_HISTORY_PAGE_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error('读取评审历史失败')
  const page = await response.json() as { items: RawHistoryMessage[]; nextBefore: number | null }
  const items = page.items.map(toChatItem).map(item => {
    if (item.kind !== 'user' || !item.attachments) return item
    return {
      ...item,
      attachments: item.attachments.map(attachment => {
        if (!attachment.url) return attachment
        const encodedPath = attachment.url.split('path=')[1]
        return encodedPath ? { ...attachment, url: `/api/claude-chat/reviews/public/${encodeURIComponent(token)}/files?path=${encodedPath}` } : attachment
      }),
    }
  })
  return { items, nextBefore: page.nextBefore }
}

/**
 * 从用户消息文本中提取附件信息。
 * 后端 ClaudeChatService.appendAttachmentHints() 会在消息末尾追加受控附件头：
 *   \n\n[附件] 用户上传了以下文件……
 *   \n- {name} → {path}
 *
 * 返回：去掉附件段的纯文本 + 附件列表（图片带后端 serve URL，文件只带 name/mime）。
 */
function parseAttachmentsFromText(raw: string): {
  displayText: string
  attachments: MsgAttachment[]
} {
  const MARKER_PREFIX = '\n\n[附件] 用户上传了以下文件'
  const idx = raw.indexOf(MARKER_PREFIX)
  if (idx === -1) return { displayText: raw, attachments: [] }

  const displayText = raw.slice(0, idx).trim()
  const headerEnd = raw.indexOf('\n', idx + MARKER_PREFIX.length)
  if (headerEnd === -1) return { displayText, attachments: [] }
  const attSection = raw.slice(headerEnd + 1)
  const attachments: MsgAttachment[] = []

  for (const line of attSection.split('\n')) {
    // 匹配 "- {name} → {path}"（→ 可能是全角也可能含空格）
    const match = line.match(/^-\s+(.+?)\s+(?:→|->)\s+(.+)$/)
    if (!match) continue
    const name = match[1].trim()
    const path = match[2].trim()
    if (!name || !path) continue
    attachments.push(storedMessageAttachment(name, path))
  }

  return { displayText, attachments }
}

function toChatItem(m: RawHistoryMessage): ChatItem {
  const ts = m.ts ?? undefined
  switch (m.kind) {
    case 'assistant':
      return { kind: 'assistant', id: m.id, text: m.text ?? '', forkAnchor: m.forkAnchor, ts, engine: m.engine ?? undefined }
    case 'warning':
      return { kind: 'warning', id: m.id, code: 'NATIVE_HISTORY_UNAVAILABLE',
        message: m.engine ? `${engineName(m.engine)} · ${m.text ?? ''}` : m.text ?? '', ts }
    case 'tool':
      return { kind: 'tool', id: m.id, toolName: m.toolName ?? '', input: m.input ?? null, output: m.output ?? undefined, isError: m.isError ?? undefined, ts, elapsedMs: m.elapsedMs ?? undefined }
    case 'result':
      return { kind: 'result', id: m.id, turnId: m.turnId, stopReason: m.stopReason ?? 'end_turn', traceId: m.traceId, ts, usage: m.usage ?? undefined, latencyMs: m.latencyMs ?? undefined, ttftMs: m.ttftMs ?? undefined }
    default: {
      // 用户消息：解析附件段，剥离出纯展示文本 + 附件列表
      const parsed = parseAttachmentsFromText(m.text ?? '')
      const attachments = m.attachments?.length
        ? m.attachments.map(a => storedMessageAttachment(a.name, a.path, a.mime))
        : parsed.attachments
      const displayText = normalizeUserMessageForDisplay(parsed.displayText)
      return {
        kind: 'user',
        id: m.id,
        turnId: m.turnId ?? undefined,
        text: displayText,
        author: m.author ?? undefined,
        sourceMessageId: m.sourceMessageId ?? undefined,
        ts,
        attachments: attachments.length > 0 ? attachments : undefined,
      }
    }
  }
}

/** 本机开源引擎的原生模型配置；Key 只返回末 4 位。 */
export interface EngineNativeConfig {
  engine: string
  label: string
  configured: boolean
  provider: string | null
  baseUrl: string | null
  model: string | null
  keyHint: string | null
  supportsCustom: boolean
  takesEffect: string
  configPath: string
  note: string | null
}

export interface EngineNativeConfigApplyInput {
  engines: string[]
  provider: 'deepseek' | 'openai-compatible'
  baseUrl?: string
  /** 留空表示沿用同一服务已有的 Key。 */
  apiKey?: string
  model: string
}

export function getEngineNativeConfig() {
  return http<EngineNativeConfig[]>('/claude-chat/engine-native-config')
}

export function applyEngineNativeConfig(input: EngineNativeConfigApplyInput) {
  return http<{ applied: string[]; failures: string[]; engines: EngineNativeConfig[] }>('/claude-chat/engine-native-config', {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}
export interface ChatSubmission {
  id: string
  sessionId: string
  text: string
  attachments: import('./types').SendAttachment[]
  status: 'RECEIVED' | 'QUEUED' | 'DISPATCHED' | 'COMPLETED' | 'FAILED' | 'UNKNOWN'
  note?: string
  createdAt: number
}
export function listChatSubmissions(sessionId: string) {
  return http<ChatSubmission[]>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/submissions`)
}
export function submitChatMessage(sessionId: string, message: Extract<import('./types').ClientMessage, { type: 'send' }>) {
  return http<void>(`/claude-chat/sessions/${encodeURIComponent(sessionId)}/submissions`,
    { method: 'POST', body: JSON.stringify(message) }, 'empty')
}
