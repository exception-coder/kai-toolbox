import { SessionCommunicationDock } from '../components/communications/SessionCommunicationDock'
import { importReviewFeedback, listReviewTodos } from '../api'
import { RouteLoading } from '@/shell/RouteLoading'
import '../focus-mode.css'
import '../styles/mobile-composer.css'
import { FocusReadingHeader } from '../components/FocusReadingHeader'
import { useChatFocusMode } from '../hooks/useChatFocusMode'
import { useSessionViewRoute } from '../hooks/useSessionViewRoute'
import { WorkspacePreferences } from '../components/WorkspacePreferences'
import { NewSessionPanel } from '../components/NewSessionPanel'
import { NewSessionEngineSettings } from '../components/NewSessionEngineSettings'
import { registerWorkspaceRoot } from '@/features/project-workspace/public-api'
import { VibeCodingGuide } from '../components/guide/VibeCodingGuide'
import type { GuideTarget } from '../components/guide/guideContent'
import { AtSign, Cpu, Download, Globe2, Phone, SlidersHorizontal } from 'lucide-react'
import { useGuideRoute } from '../hooks/useGuideRoute'
import '../components/guide/guide.css'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type ComponentType, type Ref, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate } from 'react-router-dom'
import { reportVibeEntry, reportVibeResourceSummary } from '@/lib/vibeEntryDiagnostics'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowUpToLine, Bell, KeyRound, Bug, Check, ChevronDown, EyeOff, FileDown, FileText, FolderGit2, FolderOpen, FolderTree, Gauge, GitBranch, GitCommit, Hand, LayoutGrid, Link2, List, ListChecks, ListFilter, Loader2, Maximize2, Menu, MessageSquare, Package, Palette, PanelLeftClose, PanelLeftOpen, PictureInPicture2, Plus, RefreshCw, RotateCw, Send, Server, Settings, Share2, Slash, Sparkles, Square, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PagePreviewDialog } from '@/features/browser-request/public-api/page-preview'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { TurnChangesDialog } from '../components/changes/TurnChangesDialog'
import { StatusBadge } from '@/components/ui/status-badge'
import { useChatRuntime } from '../runtime/ChatRuntimeContext'
import { MessageList, type MessageListHandle } from '../components/MessageList'
import { MessageNavPanel } from '../components/MessageNavPanel'
import { SessionTotalBadge } from '../components/SessionTotalBadge'
import { EngineIcon } from '../components/EngineIcon'
import { CodexTransportBadge } from '../components/CodexTransportBadge'
import { PermissionDialog } from '../components/PermissionDialog'
import { QuestionDialog } from '../components/QuestionDialog'
import { SessionList } from '../components/SessionList'
import { RecentSessions } from '../components/RecentSessions'
import { SessionDuplicationDialog } from '../components/SessionDuplicationDialog'
import { VoiceInputButton } from '../components/VoiceInputButton'
import { CodexQuickPicker } from '../components/model-selection/CodexQuickPicker'
import { QUICK_EFFORT_LABELS } from '../lib/codexQuickPresets'
import { NativeVoiceControl } from '../components/NativeVoiceControl'
import { voiceAvailability } from '../lib/nativeVoice'
import { MobileRunningSend } from '../components/MobileRunningSend'
import { chatControlMode } from '../lib/controlMode'
import { AttachmentChips } from '../components/AttachmentChips'
import { ComposerTextarea } from '../components/ComposerTextarea'
import { ComposerFileDropZone } from '../components/ComposerFileDropZone'
import { useComposerFileUpload } from '../hooks/useComposerFileUpload'
import { PendingSessionsBanner } from '../components/PendingSessionsBanner'
import { SessionCapsPanel } from '../components/SessionCapsPanel'
import { PENDING_DRAFT_KEY, useDraft } from '../lib/draftPref'
import { useDraftAttachments, useDraftAttachmentUploads, type DraftAttachment } from '../lib/attachmentDraftPref'
import type { CommunicationReference } from '../api/communicationJournal'
import { loadCodexHomePreference, saveCodexHomePreference } from '../lib/codexHomePref'
import { useNewSessionPreferences } from '../hooks/useNewSessionPreferences'
import { useNewSessionWorkspaces } from '../hooks/useNewSessionWorkspaces'
import { useMessageJump } from '../hooks/useMessageJump'
import { useSessionLinks } from '../hooks/useSessionLinks'
import { useSessionTitleEdit } from '../hooks/useSessionTitleEdit'
import { useProviderModels } from '../hooks/useProviderModels'
import { newSessionSelectionIssue, resolveNewSessionWorkspace, type NewSessionPreferences } from '../lib/newSessionPreferences'
import { newSessionEngines, resolveNewSessionDirectory, validRecentSession, workspacePathKey } from '../lib/newSessionWorkspace'
import { buildCodexAuthHandoff } from '../lib/codexAuthHandoff'
import { cn } from '@/lib/utils'
import { useWorkbenchTheme, useWorkbenchPageTheme } from '../lib/workbenchTheme'
import '../styles/workbench-chrome.css'
import '../styles/workbench-theme.css'
import { setHideToolCalls, useHideToolCalls } from '../lib/toolVisibilityPref'
import { ModeSwitch } from '../components/ModeSwitch'
import { ProviderSwitch } from '../components/ProviderSwitch'
import { ProviderProfilesPanel } from '../components/ProviderProfilesPanel'
import { ModelConfigurationPicker } from '../components/ModelConfigurationPicker'
import { ClaudeUltracodeOption } from '../components/ClaudeSessionOptions'
import { CodexAuthDirectory } from '../components/CodexAuthDirectory'
import { codexSpeedLabel, codexSpeedSupported } from '../lib/codexSpeed'
import { modelConfigurationCapabilities, REASONING_LABELS } from '../lib/modelConfigurationCapabilities'
import { AssistantRestoreMenuItem } from '@/assistant-sdk/AssistantBridge'
import { SlashCommandMenu } from '../components/SlashCommandMenu'
import { CommandMenu } from '../components/CommandMenu'
import { ProjectMentionButton, ProjectMentionMenu, useProjectMention } from '../components/ProjectMention'
import { loadProfiles, type ProviderProfile } from '../providerProfiles'
import { engineDisplayName, engineName, providerHost, stateLabel, stateTone } from '../components/chatStatus'
import { deriveSessionExecutionStatus } from '../lib/sessionExecutionStatus'
import { useSessionRuntimeState } from '../hooks/useSessionRuntimeState'
import { fetchCodexHomes, fetchSessionGitFileDiff, fetchSessionGitStatus, fetchSessionUsage, getOpenSpecProjectStatus, getReviewRelations, handleReviewFeedback, initializeOpenSpecProject, listEngineCatalog, listSessionGitRepos, listSessions, type OpenSpecProjectRequest, type ReviewFeedbackView, type SessionUsage } from '../api'
import { canSteerRunningMessage } from '../components/RunningMessageActions'
import type { ChatItem, ClaudeEffort, CodexReasoningEffort } from '../types'
import type { Engine } from '../types'
import { ensureNotifyPermission } from '../browserNotify'
import type { PrdSessionView } from '@/features/prd-clarify/public-api'
import { countPrdReferenceDocuments, uploadPrdReference } from '../lib/prdReference'
import { SessionPlanLockNotice } from '../components/SessionPlanLockNotice'
import {
  acknowledgeLaunchIntent,
  failLaunchIntent,
  loadLaunchIntent,
} from '@/shell/launch-intent/api'
import { resolveSiteIcon } from '@/lib/siteIcons'
import { isChatLaunchTargetReady, planChatLaunch } from '../lib/chatLaunchIntent'
import { useUnifiedTitleBarSlot } from '@/shell/UnifiedTitleBar'
import { useMobileNavigation } from '@/shell/MobileNavigationContext'
import { useMockMode } from '@/shell/useMockMode'
import { useAuth } from '@/lib/auth'
import { SharedPresence } from '../components/SharedPresence'
import { FeishuDocumentLibraryDialog, useFeishuDocumentLibrary } from '../components/FeishuDocumentLibraryDialog'
import { isVibeCodingSession } from '../lib/sessionScope'
import { SessionRuntimeHealth } from '../components/SessionRuntimeHealth'
import { SessionSummaryBar } from '../components/SessionSummaryBar'
import { CurrentSessionStorage } from '../components/CurrentSessionStorage'
import { selectableEngineIds, supportsSessionProvider } from '../lib/engineCatalog'
import { MobileAgentDock } from '../components/MobileAgentDock'
import '../styles/workspace-composer.css'
import { useMobileViewport } from '../hooks/useMobileViewport'
import { compactSessionModelLabel, SessionConfigSheet } from '../components/SessionConfigSheet'
import { SessionToolsMenu, SessionToolSection as MenuSection } from '../components/SessionToolsMenu'
import { SESSION_TOOL_GROUPS, type SessionToolGroupId } from '../lib/sessionToolGroups'
import { MobileWorkspaceSwitcher } from '../components/MobileWorkspaceSwitcher'
import { SessionAutopilotStatus } from '../components/SessionAutopilotStatus'
import { SessionWorkViews, SessionViewTabs, type SessionView } from '../components/SessionViewTabs'

const MULTI_ENGINE_CHOICES: readonly Engine[] = [
  'codex', 'claude', 'antigravity', 'deepseekHarness',
  'hermes', 'zcode', 'pi', 'qwen', 'copilot', 'opencode',
]

const TrajectoryView = lazy(() => import('../components/TrajectoryView').then(m => ({ default: m.TrajectoryView })))
const UsageWorkspace = lazy(() => import('../components/UsagePanel').then(m => ({ default: m.UsageWorkspace })))
const SessionBoard = lazy(() => import('../components/SessionBoard').then(m => ({ default: m.SessionBoard })))
const UsagePanel = lazy(() => import('../components/UsagePanel').then(m => ({ default: m.UsagePanel })))
const SessionCommitsPanel = lazy(() => import('../components/SessionCommitsPanel').then(m => ({ default: m.SessionCommitsPanel })))
const ProjectExplorer = lazy(() => import('@/components/git/explorer/ProjectExplorer'))
const GitStatusPanel = lazy(() => import('@/components/git/GitStatusPanel').then(m => ({ default: m.GitStatusPanel })))
const SessionDocumentsWorkspace = lazy(() => import('../components/SessionDocumentsWorkspace').then(m => ({ default: m.SessionDocumentsWorkspace })))
const SessionCommunicationWorkspace = lazy(() => import('../components/communications/SessionCommunicationWorkspace'))
const AutopilotDashboard = lazy(() => import('../components/AutopilotDashboard').then(m => ({ default: m.AutopilotDashboard })))
const AutopilotProgressWorkspace = lazy(() => import('../components/AutopilotProgressWorkspace').then(m => ({ default: m.AutopilotProgressWorkspace })))

function deferredPanel<C extends ComponentType<any>>(loader: () => Promise<{ default: C }>, fallback: ReactNode = null) {
  const Component = lazy(loader)
  return (props: ComponentProps<C>) => <Suspense fallback={fallback}><Component {...props} /></Suspense>
}

const workspaceLoading = <div className="p-4 text-sm text-[var(--color-muted-foreground)]" role="status">正在打开视图…</div>

const HistoryList = deferredPanel(() => import('../components/HistoryList').then(m => ({ default: m.HistoryList })))
const CodexDesktopSyncDialog = deferredPanel(() => import('../components/CodexDesktopSyncDialog').then(m => ({ default: m.CodexDesktopSyncDialog })))
const NotifySettings = deferredPanel(() => import('../components/NotifySettings').then(m => ({ default: m.NotifySettings })))
const PluginPanel = deferredPanel(() => import('../components/PluginPanel').then(m => ({ default: m.PluginPanel })))
const EngineUpdatePanel = deferredPanel(() => import('../components/EngineUpdatePanel').then(m => ({ default: m.EngineUpdatePanel })))
const EngineNativeConfigPanel = deferredPanel(() => import('../components/EngineNativeConfigPanel').then(m => ({ default: m.EngineNativeConfigPanel })))
const LogsPanel = deferredPanel(() => import('../components/LogsPanel').then(m => ({ default: m.LogsPanel })))
const GestureDebugPanel = deferredPanel(() => import('../components/GestureDebugPanel').then(m => ({ default: m.GestureDebugPanel })))
const ExportSessionDialog = deferredPanel(() => import('../components/ExportSessionDialog').then(m => ({ default: m.ExportSessionDialog })))
const ProviderDiagPanel = deferredPanel(() => import('../components/ProviderDiagPanel').then(m => ({ default: m.ProviderDiagPanel })))
const CloneProjectPanel = deferredPanel(() => import('../components/CloneProjectPanel').then(m => ({ default: m.CloneProjectPanel })))
const OnboardPipelinePanel = deferredPanel(() => import('../components/OnboardPipelinePanel').then(m => ({ default: m.OnboardPipelinePanel })))
const FileTreePanel = deferredPanel(() => import('../components/FileTreePanel').then(m => ({ default: m.FileTreePanel })))
const DebugPanel = deferredPanel(() => import('../components/DebugPanel').then(m => ({ default: m.DebugPanel })))
const RestartDialog = deferredPanel(() => import('../components/RestartDialog').then(m => ({ default: m.RestartDialog })))
const MultiSessionView = deferredPanel(() => import('../components/MultiSessionView').then(m => ({ default: m.MultiSessionView })), workspaceLoading)
const PrdLinkPanel = deferredPanel(() => import('../components/PrdLinkPanel').then(m => ({ default: m.PrdLinkPanel })))
const PrdAttachPanel = deferredPanel(() => import('../components/PrdAttachPanel').then(m => ({ default: m.PrdAttachPanel })))
const SessionSitesDialog = deferredPanel(() => import('../components/SessionSitesDialog').then(m => ({ default: m.SessionSitesDialog })))
const SessionSitesWorkspace = deferredPanel(() => import('../components/SessionSitesDialog').then(m => ({ default: m.SessionSitesWorkspace })), workspaceLoading)
const SessionProjectDirectoriesDialog = deferredPanel(() => import('../components/SessionProjectDirectoriesDialog').then(m => ({ default: m.SessionProjectDirectoriesDialog })))
const ReviewShareDialog = deferredPanel(() => import('../components/ReviewShareDialog').then(m => ({ default: m.ReviewShareDialog })))
const SessionSharingPanel = deferredPanel(() => import('../components/SessionSharingPanel').then(m => ({ default: m.SessionSharingPanel })))
const PlanReviewDialog = deferredPanel(() => import('../components/PlanReviewDialog').then(m => ({ default: m.PlanReviewDialog })))
const ReviewWorkspace = deferredPanel(() => import('../components/ReviewWorkspace').then(m => ({ default: m.ReviewWorkspace })), workspaceLoading)
const OpenSpecInitializationDialog = deferredPanel(() => import('../components/OpenSpecInitializationDialog').then(m => ({ default: m.OpenSpecInitializationDialog })))

type Panel = 'none' | 'sessions' | 'settings' | 'new' | 'plugins' | 'engines' | 'engine-config' | 'providers' | 'clone' | 'onboard' | 'caps' | 'filetree'

interface PendingOpenSpecInitialization {
  request: OpenSpecProjectRequest
  phase: 'checking' | 'confirming' | 'initializing' | 'error'
  message: string
  detail: string
  resume: () => void | Promise<void>
  cancel?: () => void | Promise<void>
}

/** 单条消息最多附件数，与后端约定一致。 */
const MAX_ATTACHMENTS = 10
const EMPTY_PROVIDER_PROFILES: ProviderProfile[] = []

/** cwd 末段目录名，作为无别名会话的显示名（与会话列表 shortCwd 一致）。 */
function headerCwdName(cwd: string): string {
  if (!cwd) return ''
  const i = Math.max(cwd.lastIndexOf('/'), cwd.lastIndexOf('\\'))
  return i >= 0 && i < cwd.length - 1 ? cwd.slice(i + 1) : cwd
}

/** 分屏视图形态持久化：刷新后恢复「上次是单/多视图 + 分屏中的会话」。 */
const SPLIT_STATE_KEY = 'kai-toolbox:claude-chat:split-state'
function loadSplitState(): { viewMode: 'single' | 'multi'; multiIds: string[] } {
  try {
    const o = JSON.parse(localStorage.getItem(SPLIT_STATE_KEY) || 'null')
    const ids: string[] = Array.isArray(o?.multiIds) ? o.multiIds.filter((x: unknown) => typeof x === 'string') : []
    // 仅当确有分屏会话时才恢复多视图，避免空分屏
    return { viewMode: o?.viewMode === 'multi' && ids.length > 0 ? 'multi' : 'single', multiIds: ids }
  } catch {
    return { viewMode: 'single', multiIds: [] }
  }
}

/** 附件 + 本地 blob 预览地址（图片粘贴后点击放大核对，无需后端回读端点）。 */
type ChatAttachment = DraftAttachment

/** 顶栏「更多」菜单的一项：图标 + 中文标签（+ 可选副提示）。nested=分组内子项，左侧缩进以示层级。 */
function HeaderMenuItem({ icon, label, hint, onClick }: {
  icon: ReactNode
  label: string
  hint?: string
  onClick: () => void
  nested?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={hint}
      className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-ring)] hover:bg-[var(--color-muted)]"
    >
      <span className="shrink-0 text-[var(--color-muted-foreground)]">{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm">{label}</span>
        {hint && <span className="block truncate text-[11px] text-[var(--color-muted-foreground)]">{hint}</span>}
      </span>
    </button>
  )
}

function WorkspaceHeaderMount({ target, children }: { target: HTMLElement | null; children: ReactNode }) {
  return target ? createPortal(children, target) : children
}

export function ChatPage({ renderControl, controlRef }: { renderControl?: (onChoose?: () => void) => ReactNode; controlRef?: Ref<HTMLButtonElement> } = {}) {
  const mobileLayout = useMobileViewport()
  useEffect(() => {
    reportVibeEntry('page_mount', 'ok', null, true)
    reportVibeResourceSummary()
  }, [])
  const { chat, activate, setFloating, setMinimized, getReturnRoute, gestureOn, toggleGesture, gestureStatus, gestureError: gestureErr } = useChatRuntime()
  const unifiedTitleBarSlot = useUnifiedTitleBarSlot()
  const openMobileNavigation = useMobileNavigation()
  const { enabled: mockMode } = useMockMode()
  const navigate = useNavigate()
  const location = useLocation()
  const scopedPrdSessionId = useMemo(
    () => new URLSearchParams(location.search).get('prdSessionId')?.trim() || null,
    [location.search],
  )
  const qc = useQueryClient()
  const pending = chat?.pending ?? null
  const engineCatalogQuery = useQuery({
    queryKey: ['claude-chat-engine-catalog'],
    queryFn: () => listEngineCatalog(false),
    staleTime: 30_000,
    // Sidecar 侧已缓存并后台重探，这里定时拉取快照，打开新建面板时无需等待。
    refetchInterval: 5 * 60_000,
    retry: 1,
  })
  const selectableEngines = useMemo(
    () => selectableEngineIds(engineCatalogQuery.data),
    [engineCatalogQuery.data],
  )
  const [engineCatalogRefreshing, setEngineCatalogRefreshing] = useState(false)
  const refreshEngineCatalog = () => {
    if (engineCatalogRefreshing) return
    setEngineCatalogRefreshing(true)
    void listEngineCatalog(true).then(catalog => qc.setQueryData(['claude-chat-engine-catalog'], catalog))
      .catch(() => qc.invalidateQueries({ queryKey: ['claude-chat-engine-catalog'] }))
      .finally(() => setEngineCatalogRefreshing(false))
  }

  // 新建/续接会话后，sessionId 变化即刷新会话列表缓存，让左侧常驻导航与「会话」面板立刻出现该会话。
  // 否则新会话只在缓存过期(staleTime)、窗口重新聚焦或手动开一次「会话」面板(重挂 SessionList 触发拉取)后才显示
  // ——表现为「新建后列表不更新，要刷新或点一次会话」。
  useEffect(() => {
    if (chat?.sessionId) qc.invalidateQueries({ queryKey: ['claude-chat-sessions'] })
  }, [chat?.sessionId, qc])

  // 一键重启后端：依次试两条通道，任一成功即可（带超时，绝不无限等待——之前 fetch 无超时，
  // 通道不可达时一直卡在“正在请求重启…”）。
  //   1) POST /api/system/restart —— 后端自重启端点。走 /api 通道(dev 经 Vite 代理、生产直连后端都可达)，
  //      进程优雅退出后由 Forge Runtime 的 PM2 守护重新拉起。token=toolbox.system.restart-token。
  //   2) POST /supervisor/restart —— 守护进程独立控制口(:18081)，仅 dev 经 Vite /supervisor 代理可达；
  //      生产无此代理、或 :18081 HttpListener 因 urlacl 未起时不可达。token=TOOLBOX_SUPERVISOR_RESTART_TOKEN。
  // 两端 token 可能不同；用同一输入框值分别试，任一匹配并触发即算成功。重启后 WS 断、前端自动重连续上。
  // token 用应用内输入框收，不用 window.prompt：移动端浏览器/WebView 普遍禁用 prompt（静默返回 null）。
  const [showCommits, setShowCommits] = useState(false)
  const [explorerView, setExplorerView] = useState<'history' | 'workspace' | null>(null)
  const [showGitStatus, setShowGitStatus] = useState(false)
  const [showExport, setShowExport] = useState(false)
  const [showReviewShare, setShowReviewShare] = useState(false)
  const [sharingPanel, setSharingPanel] = useState<'inbox' | { id: string; title: string; trigger: HTMLButtonElement | null } | null>(null)
  const [showPrdLink, setShowPrdLink] = useState(false)
  const [pendingOpenSpecInitialization, setPendingOpenSpecInitialization] = useState<PendingOpenSpecInitialization | null>(null)
  const [showSessionSites, setShowSessionSites] = useState(false)
  const [showSessionProjects, setShowSessionProjects] = useState(false)
  // 「+ 更多功能」里的「PRD 文档」：搜索 PRD 澄清助手里的记录，一键把 PRD/开发文档内容附加进当前对话。
  const [showPrdAttach, setShowPrdAttach] = useState(false)
  const { linkedPrd, setLinkedPrd, linkedSites, setLinkedSites, linkedProjectPaths, setLinkedProjectPaths, pendingAutoPrdLinkRef }
    = useSessionLinks(chat?.sessionId, navigate)

  const [showMsgNav, setShowMsgNav] = useState(false)
  const [inspectedAutopilot, setInspectedAutopilot] = useState<{ sessionId: string; changeId?: string } | null>(null)
  const [sessionView, setSessionView] = useState<SessionView>(() =>
    new URLSearchParams(location.search).get('view') === 'supervision' ? 'supervision'
      : new URLSearchParams(location.search).get('view') === 'board' ? 'board'
      : new URLSearchParams(location.search).get('view') === 'autopilot_detail' ? 'autopilot_detail'
      : new URLSearchParams(location.search).get('view') === 'communications' ? 'communications' : 'conversation')
  const openSupervision = useCallback(() => { setSessionView('autopilot') }, [])
  const leaveSupervision = useCallback(() => {
    setSessionView('conversation')
    const params = new URLSearchParams(location.search)
    params.delete('view'); params.delete('changeId')
    navigate({ pathname: location.pathname, search: params.toString() }, { replace: true })
    requestAnimationFrame(() => taRef.current?.focus({ preventScroll: true }))
  }, [location.pathname, location.search, navigate])
  useSessionViewRoute({ pathname: location.pathname, search: location.search, view: sessionView, setView: setSessionView, navigate })
  useEffect(() => {
    setSessionView(current => {
      if (current === 'documents' && !linkedPrd) return 'conversation'
      return current
    })
  }, [chat?.sessionId, linkedPrd])
  const messageListRef = useRef<MessageListHandle>(null)
  const [planReviewEntry, setPlanReviewEntry] = useState<{ sessionId: string; initial?: { id: string; text: string }; mode?: 'REVIEW' | 'PROPOSAL' } | null>(null)
  const planReviewTrigger = useRef<HTMLElement | null>(null)
  useEffect(() => { setPlanReviewEntry(null) }, [chat?.sessionId])
  const [focusWide, setFocusWide] = useState(false)
  const { setPendingScroll, setJumpingToStart } = useMessageJump(chat, messageListRef)
  const [showLogs, setShowLogs] = useState(false)
  const [showGestureDebug, setShowGestureDebug] = useState(false)
  const [showDebug, setShowDebug] = useState(false)
  const [headerMenu, setHeaderMenu] = useState(false)
  const [guideOpen, setGuideOpen] = useState(false)
  const [changesOpen, setChangesOpen] = useState(false)
  const [guideLocation, setGuideLocation] = useState<GuideTarget | null>(null)
  const sessionToolsTriggerRef = useRef<HTMLButtonElement>(null)
  const guideReturnFocus = useRef<HTMLButtonElement>(null)
  const openGuideFromAccount = useCallback(() => {
    guideReturnFocus.current = (!mobileLayout && Array.from(document.querySelectorAll<HTMLButtonElement>('[data-account-menu-trigger]'))
      .find(button => button.getClientRects().length > 0)) || sessionToolsTriggerRef.current
    setGuideOpen(true)
  }, [mobileLayout])
  useGuideRoute(location, navigate, openGuideFromAccount)
  const commitsReturnFocus = useRef<HTMLElement | null>(null)
  const sessionsReturnFocus = useRef<HTMLElement | null>(null)
  // 工具分类在同一浮层内进入 / 返回；普通打开回到常用入口，导览可直接定位分类。
  const [menuGroup, setMenuGroup] = useState<SessionToolGroupId | null>(null)
  const [restartOpen, setRestartOpen] = useState(false)
  const openRestart = () => setRestartOpen(true)

  // 弹出悬浮窗：开启浮窗并离开会话页（浮窗与全屏页互斥渲染）。回到进入会话页前最后访问的页面，而非每次回首页。
  const popOutFloating = () => {
    setFloating(true)
    setMinimized(false)
    navigate(getReturnRoute())
  }

  // 手势弹窗：开关/状态由 ChatRuntime 统一持有（监控上提到常驻运行时，才能在悬浮态用「展开」手势返回）。
  const [panel, setPanel] = useState<Panel>('none')
  const [showUsage, setShowUsage] = useState(false)
  const workbenchTheme = useWorkbenchTheme()
  useWorkbenchPageTheme(workbenchTheme)
  const hideToolCalls = useHideToolCalls()
  // 整会话累计用量：后端按 sessionId 统计 transcript（不受前端分页影响）。换会话或一轮跑完后刷新。
  const [sessionUsage, setSessionUsage] = useState<SessionUsage | null>(null)
  const usageSid = chat?.sessionId ?? null
  const usageRunning = chat?.running ?? false
  useEffect(() => { setSessionUsage(null) }, [usageSid])
  useEffect(() => {
    if (!usageSid) { setSessionUsage(null); return }
    if (usageRunning) return
    let alive = true
    fetchSessionUsage(usageSid).then((u) => { if (alive) setSessionUsage(u) }).catch(() => {})
    return () => { alive = false }
  }, [usageSid, usageRunning])
  // 多会话并行分屏：viewMode 切换单/多视图；selecting 控制会话面板的多选态；selected 为勾选集合；multiIds 为已进入分屏的会话
  // 刷新后恢复上次的分屏形态（视图 + 会话集合）
  const splitInit = useMemo(loadSplitState, [])
  const [viewMode, setViewMode] = useState<'single' | 'multi'>(splitInit.viewMode)
  const [multiIds, setMultiIds] = useState<string[]>(splitInit.multiIds)
  useEffect(() => {
    if (['autopilot_detail', 'board'].includes(new URLSearchParams(location.search).get('view') ?? '')) {
      setViewMode('single'); setPanel('none')
    }
  }, [location.search])
  const guideCurrent = useRef({ panel, viewMode, sessionView, headerMenu, menuGroup })
  guideCurrent.current = { panel, viewMode, sessionView, headerMenu, menuGroup }
  const guidePrevious = useRef<typeof guideCurrent.current | null>(null)
  const restoreGuide = useCallback(() => {
    const previous = guidePrevious.current
    guidePrevious.current = null
    setGuideLocation(null)
    if (!previous) return
    setPanel(previous.panel); setViewMode(previous.viewMode); setSessionView(previous.sessionView)
    setHeaderMenu(previous.headerMenu); setMenuGroup(previous.menuGroup)
  }, [])
  const locateGuide = useCallback((target: GuideTarget) => {
    if (!guidePrevious.current) guidePrevious.current = { ...guideCurrent.current }
    setGuideLocation(target)
    setHeaderMenu(false)
    setViewMode('single')
    if (target === 'start') setPanel('new')
    else if (target === 'sessions') setPanel('sessions')
    else if (target === 'execution') {
      setPanel('none'); setSessionView('conversation')
    } else {
      setPanel('none'); setHeaderMenu(true)
      setMenuGroup(target === 'workspace' ? 'workspace' : target === 'delivery' ? 'session' : 'view')
    }
  }, [])
  // 形态变化即写回本地
  useEffect(() => {
    try { localStorage.setItem(SPLIT_STATE_KEY, JSON.stringify({ viewMode, multiIds })) } catch { /* 忽略隐私模式/配额 */ }
  }, [viewMode, multiIds])
  // 单会话模式的常驻左侧会话导航（md+ 显示）是否展开
  const [railOpen, setRailOpen] = useState(true)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const toggleSelect = (id: string) => setSelected(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })
  const enterMulti = () => {
    if (selected.size === 0) return
    setMultiIds([...selected])
    setViewMode('multi')
    setPanel('none')
    setSelecting(false)
  }
  const [sessTab, setSessTab] = useState<'tool' | 'history'>('tool')
  // 输入框草稿按会话绑定 + 本地持久化：切到任意会话只显示该会话自己的草稿，互不串扰、刷新保留。
  // 用共享 store（模块级），与悬浮窗/分屏读同一份 → 主页打字后弹悬浮窗草稿不丢、即时同步。
  const draftKey = chat?.sessionId ?? PENDING_DRAFT_KEY
  const [draft, setDraft] = useDraft(draftKey)
  const launchIntentId = useMemo(
    () => new URLSearchParams(location.search).get('launchIntent'),
    [location.search],
  )
  const handledLaunchIntentRef = useRef<string | null>(null)
  const pendingDraftIntentRef = useRef<{
    intentId: string
    previousSessionId: string | null
    seed: string
  } | null>(null)
  const pendingSendIntentRef = useRef<{
    intentId?: string
    previousSessionId: string | null
    seed: string
    prdSessionId?: string
  } | null>(null)
  const [launchIntentError, setLaunchIntentError] = useState<string | null>(null)
  const [launchIntentRetry, setLaunchIntentRetry] = useState(0)

  async function ensureOpenSpecReady(
    request: OpenSpecProjectRequest,
    resume: PendingOpenSpecInitialization['resume'],
    cancel?: PendingOpenSpecInitialization['cancel'],
  ): Promise<boolean> {
    if (!request.path.trim()) {
      await resume()
      return true
    }
    let status
    try {
      status = await getOpenSpecProjectStatus(request)
    } catch (error) {
      setPendingOpenSpecInitialization({
        request,
        phase: 'error',
        message: error instanceof Error ? error.message : 'OpenSpec 状态检测失败',
        detail: '',
        resume,
        cancel,
      })
      return false
    }
    if (status.state === 'READY') {
      setPendingOpenSpecInitialization(null)
      await resume()
      return true
    }
    setPendingOpenSpecInitialization({
      request: { ...request, path: status.path || request.path },
      phase: status.state === 'NOT_INITIALIZED' ? 'confirming' : 'error',
      message: status.message,
      detail: status.detail,
      resume,
      cancel,
    })
    return false
  }

  async function initializePendingOpenSpec(): Promise<void> {
    const pendingInitialization = pendingOpenSpecInitialization
    if (!pendingInitialization || pendingInitialization.phase === 'initializing') return
    setPendingOpenSpecInitialization({ ...pendingInitialization, phase: 'initializing', message: '' })
    try {
      const status = await initializeOpenSpecProject(pendingInitialization.request)
      if (status.state !== 'READY') {
        setPendingOpenSpecInitialization({
          ...pendingInitialization,
          request: { ...pendingInitialization.request, path: status.path || pendingInitialization.request.path },
          phase: 'error',
          message: status.message,
          detail: status.detail,
        })
        return
      }
      setPendingOpenSpecInitialization(null)
      await pendingInitialization.resume()
    } catch (error) {
      setPendingOpenSpecInitialization({
        ...pendingInitialization,
        phase: 'error',
        message: error instanceof Error ? error.message : 'OpenSpec 初始化失败',
        detail: '',
      })
    }
  }

  function retryPendingOpenSpecCheck(): void {
    const pendingInitialization = pendingOpenSpecInitialization
    if (!pendingInitialization) return
    setPendingOpenSpecInitialization({ ...pendingInitialization, phase: 'checking', message: '', detail: '' })
    void ensureOpenSpecReady(
      pendingInitialization.request,
      pendingInitialization.resume,
      pendingInitialization.cancel,
    )
  }

  function cancelPendingOpenSpec(): void {
    const pendingInitialization = pendingOpenSpecInitialization
    if (!pendingInitialization || pendingInitialization.phase === 'initializing') return
    setPendingOpenSpecInitialization(null)
    void pendingInitialization.cancel?.()
  }

  useEffect(() => {
    if (!chat || !launchIntentId || handledLaunchIntentRef.current === launchIntentId) return
    handledLaunchIntentRef.current = launchIntentId
    setLaunchIntentError(null)
    void loadLaunchIntent(launchIntentId)
      .then(async intent => {
        const command = planChatLaunch(intent.payload, chat.sessionId)
        if (command.kind === 'OPEN_DRAFT') {
          pendingDraftIntentRef.current = {
            intentId: intent.id,
            previousSessionId: command.previousSessionId,
            seed: command.seed,
          }
          chat.open(command.cwd)
          return
        }
        if (command.kind === 'OPEN_PANEL') {
          setPanel(command.panel)
          await acknowledgeLaunchIntent(intent.id)
        } else {
          const launch = async () => {
            if (command.prdSessionId) {
              pendingAutoPrdLinkRef.current = {
                prdSessionId: command.prdSessionId,
                previousDevSessionId: command.previousSessionId,
              }
            }
            pendingSendIntentRef.current = {
              intentId: intent.id,
              previousSessionId: command.previousSessionId,
              seed: command.seed,
              prdSessionId: command.prdSessionId,
            }
            chat.open(
              command.cwd,
              undefined,
              undefined,
              command.engine,
              command.engine === 'codex'
                ? { codexHome: command.codexHome }
                : undefined,
            )
          }
          if (command.prdSessionId) {
            await ensureOpenSpecReady({
              path: command.cwd,
              tool: command.engine === 'codex' ? 'codex' : 'claude',
            }, launch, async () => {
              const message = '已取消 OpenSpec 初始化，开发会话未启动'
              setLaunchIntentError(message)
              await failLaunchIntent(intent.id, message)
            })
          } else {
            await launch()
          }
        }
      })
      .catch(async error => {
        const message = error instanceof Error ? error.message : String(error)
        setLaunchIntentError(message)
        try { await failLaunchIntent(launchIntentId, message) } catch { /* 原错误优先展示 */ }
      })
  }, [chat, launchIntentId, launchIntentRetry])

  useEffect(() => {
    const pendingIntent = pendingSendIntentRef.current
    const targetSessionId = chat?.sessionId ?? null
    if (!pendingIntent || !chat || !isChatLaunchTargetReady(pendingIntent.previousSessionId, targetSessionId)) return

    pendingSendIntentRef.current = null
    const accepted = chat.send(pendingIntent.seed)
    if (accepted === false) setDraft(current => current.trim() ? `${current}\n\n${pendingIntent.seed}` : pendingIntent.seed)

    const search = new URLSearchParams({ sessionId: targetSessionId })
    if (pendingIntent.prdSessionId) search.set('prdSessionId', pendingIntent.prdSessionId)
    navigate(`/tools/claude-chat?${search.toString()}`, { replace: true })

    if (accepted !== false && pendingIntent.intentId) {
      void acknowledgeLaunchIntent(pendingIntent.intentId).catch(error => {
        setLaunchIntentError(error instanceof Error ? error.message : String(error))
      })
    }
  }, [chat?.sessionId, chat?.send, navigate, setDraft])

  useEffect(() => {
    const pendingIntent = pendingDraftIntentRef.current
    if (!pendingIntent || !chat?.sessionId || chat.sessionId === pendingIntent.previousSessionId) return
    pendingDraftIntentRef.current = null
    setDraft(pendingIntent.seed)
    void acknowledgeLaunchIntent(pendingIntent.intentId).catch(error => {
      setLaunchIntentError(error instanceof Error ? error.message : String(error))
    })
  }, [chat?.sessionId, setDraft])
  const codexSyncAuth = useAuth()
  const feishuUserId = mockMode ? undefined : codexSyncAuth.user?.userId
  const hasFeishuLibrary = useFeishuDocumentLibrary(feishuUserId)
  const [feishuLibraryOpen, setFeishuLibraryOpen] = useState(false)
  const feishuLibraryTrigger = useRef<HTMLButtonElement>(null)
  const feishuLibraryReturnFocus = useRef<HTMLButtonElement | null>(null)
  const openFeishuLibrary = (trigger: HTMLButtonElement | null) => {
    feishuLibraryReturnFocus.current = trigger
    setHeaderMenu(false)
    setFeishuLibraryOpen(true)
  }
  const shareFromRow = codexSyncAuth.user && !mockMode
    ? (id: string, title: string, trigger: HTMLButtonElement | null) => setSharingPanel({ id, title, trigger })
    : undefined
  const [newSessionCreating, setNewSessionCreating] = useState(false)
  const [newMultiEngine, setNewMultiEngine] = useState(false)
  const newSessionCreateLock = useRef(false)
  const newSessionPreviousId = useRef<string | null>(null)
  const [newSessionCreateError, setNewSessionCreateError] = useState<string | null>(null)
  const [newEngineNotice, setNewEngineNotice] = useState<string | undefined>()
  const newSessionReturnFocus = useRef<HTMLElement | null>(null)
  const [newCodexHome, setNewCodexHome] = useState(loadCodexHomePreference)
  // 第三方网关「服务商」：newProviderId 空=官方默认；newModel 为走网关时手填的模型名
  const { data: providerProfiles, isPending: providersLoading, error: providersError, refetch: refreshProviders } = useQuery({
    queryKey: ['gateway-provider-profiles', codexSyncAuth.user?.userId ?? 'local'], queryFn: loadProfiles,
  })
  const providers = providerProfiles ?? EMPTY_PROVIDER_PROFILES
  const newSessionPreferences = useNewSessionPreferences(codexSyncAuth.user?.userId, providers)
  const { cwd: newCwd, engine: newEngine, providerId: newProviderId, model: newModel } = newSessionPreferences.choice
  const { setCwd: setNewCwd, setEngine: setNewEngine, setProviderId: setNewProviderId, setModel: setNewModel } = newSessionPreferences
  const availableNewEngines = useMemo(() => newSessionEngines(engineCatalogQuery.data)
    .filter(engine => !newMultiEngine || MULTI_ENGINE_CHOICES.includes(engine)), [engineCatalogQuery.data, newMultiEngine])
  // 选中网关后从其 /v1/models 拉的可选模型目录（供下拉选择，仍可手填）
  const { providerModels, providerModelsLoading, providerModelsError, setProviderModelsError } = useProviderModels({
    enabled: panel === 'new' && !newMultiEngine, engine: newEngine, providerId: newProviderId, providers,
  })
  // 附件按会话绑定 + 共享 store：与悬浮窗/分屏同一份 → 主界面选了附件再弹悬浮窗不丢、即时同步。
  const [attachments, setAttachments] = useDraftAttachments(chat?.sessionId ?? PENDING_DRAFT_KEY)
  const [uploading, setUploading] = useDraftAttachmentUploads(chat?.sessionId ?? PENDING_DRAFT_KEY)
  const [slashIdx, setSlashIdx] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [cmdMenuOpen, setCmdMenuOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [sitePreviewSession, setSitePreviewSession] = useState<string | null>(null)
  useEffect(() => { setSitePreviewSession(null) }, [chat?.sessionId])
  const [engineMenuOpen, setEngineMenuOpen] = useState(false)
  const focusRoot = useRef<HTMLDivElement>(null)
  const [preferencesOpen, setPreferencesOpen] = useState(false)
  const [codexSyncOpen, setCodexSyncOpen] = useState(false)
  const focusPrevious = useRef<{ view: typeof sessionView; mode: typeof viewMode; panel: typeof panel } | null>(null)
  const focus = useChatFocusMode(focusRoot, () => {
    const previous = focusPrevious.current
    if (previous) { setSessionView(previous.view); setViewMode(previous.mode); setPanel(previous.panel) }
    requestAnimationFrame(() => sessionToolsTriggerRef.current?.focus({ preventScroll: true }))
  }, () => messageListRef.current?.captureReadingPosition())
  const enterFocus = () => {
    focusPrevious.current = { view: sessionView, mode: viewMode, panel }
    setHeaderMenu(false)
    setPanel('none')
    setSessionView('conversation')
    setViewMode('single')
    focus.enter()
  }

  const taRef = useRef<HTMLTextAreaElement>(null)
  const [composerExpanded, setComposerExpanded] = useState(false)
  const [composerVoiceActive, setComposerVoiceActive] = useState(false)
  const [nativeCallActive, setNativeCallActive] = useState(false)
  useEffect(() => setComposerExpanded(false), [chat?.sessionId])
  const nativeVoiceControlRef = useRef<{ start: () => void }>(null)
  const [sessionConfigTarget, setSessionConfigTarget] = useState<HTMLElement | null>(null)
  const [sessionConfigOpen, setSessionConfigOpen] = useState(false)
  const composerMoreTrigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!moreOpen) return
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setMoreOpen(false)
      composerMoreTrigger.current?.focus()
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [moreOpen])
  const handlePrdMention = useCallback(async (prdSession: PrdSessionView) => {
    if (!chat?.sessionId) throw new Error('请先创建或打开会话')
    const required = countPrdReferenceDocuments(prdSession)
    const available = MAX_ATTACHMENTS - attachments.length - uploading
    if (required > available) throw new Error(`引用该规格需要 ${required} 个附件名额，当前仅剩 ${Math.max(available, 0)} 个`)
    setUploading(count => count + required)
    try {
      const added = await uploadPrdReference(chat.sessionId, prdSession)
      setAttachments(current => [...current, ...added])
    } finally {
      setUploading(count => count - required)
    }
  }, [attachments.length, chat?.sessionId, setAttachments, uploading])
  const projectMention = useProjectMention(draft, setDraft, taRef, { onPickPrd: handlePrdMention })

  // 输入框随内容自动升高（参考微信）：到 max-h 后内部滚动
  useLayoutEffect(() => {
    const el = taRef.current
    if (!el) return
    el.style.height = 'auto'
    if (el.value) el.style.height = `${el.scrollHeight}px`
  }, [draft, chat?.followUpPrediction?.text, attachments.length, uploading, mobileLayout, composerExpanded, composerVoiceActive])

  // 自动续接最近会话已上提到 ChatRuntime 引擎（跨路由常驻），此处不再处理。

  const {
    workspacesQuery, selectNewSessionPreference, visibleNewRoots, visibleNewRoot, newSessionDirectory, newSessionEvidence,
    newSessionWorkspacesLoading, newSessionIssue, recentNewSession, recentNewSessionIssue,
  } = useNewSessionWorkspaces({
    userId: codexSyncAuth.user?.userId, preferences: newSessionPreferences, cwd: newCwd,
    engines: availableNewEngines, enginesLoading: engineCatalogQuery.isPending,
    providers, providersLoading, providersFailed: !!providersError, nativeOnly: newMultiEngine,
  })
  const newSessionLoading = newSessionWorkspacesLoading || engineCatalogQuery.isPending
  useEffect(() => {
    if (panel !== 'new' || !availableNewEngines.length || availableNewEngines.includes(newEngine)) return
    const next = availableNewEngines.includes('codex') ? 'codex' : availableNewEngines[0]
    setNewEngineNotice(`上次引擎不可用，已选用 ${engineName(next)}。`)
    newSessionPreferences.select({ engine: next })
  }, [panel, availableNewEngines, newEngine, newSessionPreferences.select])
  useLayoutEffect(() => {
    if (panel === 'new') newSessionReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
  }, [panel])
  useEffect(() => {
    if (!newSessionCreating) return
    const created = chat?.sessionId && chat.sessionId !== newSessionPreviousId.current && chat.state === 'ready'
    if (!created && chat?.state !== 'error') return
    newSessionCreateLock.current = false
    setNewSessionCreating(false)
    if (created) {
      setPanel(previous => previous === 'new' ? 'none' : previous)
      setNewMultiEngine(false)
    }
    else setNewSessionCreateError(chat?.errorMessage || '尚未确认创建结果，请先查看会话列表。')
  }, [chat?.sessionId, chat?.state, chat?.errorMessage, newSessionCreating])
  const adoptNewWorkspace = async (path: string) => {
    try {
      const existing = visibleNewRoots.find(root => workspacePathKey(root.root) === workspacePathKey(path)
        || root.dirs.some(project => workspacePathKey(project.path) === workspacePathKey(path)))
      if (!existing) {
        await registerWorkspaceRoot(path)
        await qc.invalidateQueries({ queryKey: ['claude-chat-workspaces'] }, { throwOnError: true })
      }
      selectNewSessionPreference({ workspaceRoot: existing?.root ?? path, cwd: path })
      setNewSessionCreateError(null)
    } catch (error) { setNewSessionCreateError(error instanceof Error ? error.message : '工作区登记失败，请在设置中重试。') }
    setPanel('new')
  }

  // 顶栏标题显示当前会话名（与会话列表一致：别名优先，无别名回退 cwd 目录名）；无会话时才回退 Vibe Coding
  const { data: sessions = [], isSuccess: sessionsLoaded } = useQuery({
    queryKey: ['claude-chat-sessions'],
    queryFn: listSessions,
    staleTime: 5000,
  })
  useEffect(() => {
    if (!sessionsLoaded) return
    const allowedIds = new Set(sessions.filter(isVibeCodingSession).map(session => session.id))
    const next = multiIds.filter(id => allowedIds.has(id))
    if (next.length === multiIds.length) return
    setMultiIds(next)
    if (next.length === 0) setViewMode('single')
  }, [multiIds, sessions, sessionsLoaded])
  const currentSession = sessions.find(s => s.id === chat?.sessionId && isVibeCodingSession(s))
  const codexHomesQuery = useQuery({
    queryKey: ['claude-chat-codex-homes'],
    queryFn: fetchCodexHomes,
    enabled: currentSession?.engine === 'codex' && currentSession.providerKind !== 'thirdParty',
    staleTime: 30_000,
    retry: 1,
  })
  // 历史绑定和浏览器偏好不代表目录仍存在，不能作为可切换账号的来源。
  const availableCodexHomes = codexHomesQuery.isSuccess ? codexHomesQuery.data : []
  const reviewOnlySession = chat?.reviewOnly === true || currentSession?.group === '评审会话'
  const { data: reviewRelations, refetch: refetchReviewRelations } = useQuery({
    queryKey: ['claude-chat-review-relations', chat?.sessionId],
    queryFn: () => getReviewRelations(chat!.sessionId!),
    enabled: !!chat?.sessionId,
    staleTime: 5_000,
    refetchInterval: 10_000,
  })
  const planLocked = currentSession?.planExpired === true
  const nativeCallEligible = chatControlMode(location.search) === 'CODE_AGENT'
    && chat?.currentEngine === 'codex' && chat.currentProviderKind !== 'thirdParty'
    && !chat.currentProviderBaseUrl && !reviewOnlySession
  const nativeCallDisabled = planLocked || chat?.state !== 'ready' || !chat.sessionId
    || chat.engineSwitching || composerVoiceActive
  const nativeCallReason = nativeCallEligible ? voiceAvailability()
    ?? (nativeCallDisabled ? '当前会话暂不可通话' : null) : null
  const openLatestPlanReview = useCallback((trigger?: HTMLElement | null) => {
    if (!chat?.sessionId || reviewOnlySession || mockMode) return
    planReviewTrigger.current = trigger ?? composerMoreTrigger.current
    const latestAssistant = [...(chat.items ?? [])].reverse().find(
      (item): item is Extract<typeof item, { kind: 'assistant' }> => item.kind === 'assistant' && !!item.text.trim(),
    )
    setPlanReviewEntry({
      sessionId: chat.sessionId,
      mode: 'REVIEW',
      initial: latestAssistant ? { id: latestAssistant.id, text: latestAssistant.text } : undefined,
    })
  }, [chat?.sessionId, chat?.items, reviewOnlySession, mockMode])
  const openProposalSynthesis = useCallback((trigger?: HTMLElement | null) => {
    if (!chat?.sessionId || reviewOnlySession || mockMode) return
    planReviewTrigger.current = trigger ?? composerMoreTrigger.current
    const seed = draft.trim()
    setPlanReviewEntry({
      sessionId: chat.sessionId,
      mode: 'PROPOSAL',
      initial: seed ? { id: '', text: seed } : undefined,
    })
  }, [chat?.sessionId, draft, reviewOnlySession, mockMode])
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey) return
      const key = event.key.toLowerCase()
      if (key !== 'r' && key !== 'p') return
      if (!chat?.sessionId || reviewOnlySession || mockMode || planLocked) return
      event.preventDefault()
      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (key === 'p') openProposalSynthesis(activeEl)
      else openLatestPlanReview(activeEl)
    }
    window.addEventListener('keydown', onShortcut)
    return () => window.removeEventListener('keydown', onShortcut)
  }, [chat?.sessionId, reviewOnlySession, mockMode, planLocked, openLatestPlanReview, openProposalSynthesis])
  const { uploadFiles: handleFiles, error: attachmentUploadError, clearError: clearAttachmentUploadError }
    = useComposerFileUpload({ sessionId: chat?.sessionId, disabled: planLocked, limit: MAX_ATTACHMENTS })
  const communicationUser = codexSyncAuth.user?.userId ?? 'local'
  const communicationContext = useRef({ sessionId: chat?.sessionId, planLocked, user: communicationUser })
  communicationContext.current = { sessionId: chat?.sessionId, planLocked, user: communicationUser }
  const handleCommunicationReference = useCallback(async (sid: string, material: CommunicationReference) => {
    const contextMatches = () => communicationContext.current.sessionId === sid && !communicationContext.current.planLocked
      && communicationContext.current.user === communicationUser
    if (!contextMatches() || material.records.some(record => record.sessionId !== sid)) throw new Error('会话已切换或锁定，请在原会话重新引用。')
    const existing = new Set(attachments.map(image => image.id))
    const wanted = material.attachments.filter(image => !existing.has(image.id))
    if (attachments.length + uploading + wanted.length > MAX_ATTACHMENTS) throw new Error('当前草稿的附件名额不足，请移除部分附件或分批引用。')
    if (attachments.filter(image => image.mime.startsWith('image/')).reduce((sum, image) => sum + image.size, 0)
      + wanted.reduce((sum, image) => sum + image.size, 0) > 25 * 1024 * 1024) throw new Error('当前草稿的图片合计超过 25 MiB，请分批引用。')
    setUploading(count => count + wanted.length)
    let added: DraftAttachment[] = []
    try {
      const { loadCommunicationImage, communicationReferenceText } = await import('../api/communicationJournal')
      const blobs = await Promise.all(wanted.map(image => loadCommunicationImage(sid, image.recordId, image.id, AbortSignal.timeout(30000))))
      if (!contextMatches()) throw new Error('会话已切换或锁定，引用未写入草稿。请回原会话重试。')
      added = wanted.map((image, index) => ({ ...image, previewUrl: URL.createObjectURL(blobs[index]) }))
      let acceptedIds = new Set<string>()
      setAttachments(current => {
        const currentIds = new Set(current.map(image => image.id))
        const fresh = added.filter(image => !currentIds.has(image.id))
        if (current.length + fresh.length > MAX_ATTACHMENTS) throw new Error('草稿附件已变化，请核对名额后重试。')
        if (current.filter(image => image.mime.startsWith('image/')).reduce((sum, image) => sum + image.size, 0)
          + fresh.reduce((sum, image) => sum + image.size, 0) > 25 * 1024 * 1024) throw new Error('草稿图片已变化，请核对大小后重试。')
        acceptedIds = new Set(fresh.map(image => image.id))
        return [...current, ...fresh]
      })
      added.forEach(image => { if (!acceptedIds.has(image.id) && image.previewUrl) URL.revokeObjectURL(image.previewUrl) })
      added = []
      const text = communicationReferenceText(material)
      setDraft(current => current.trim() ? `${current}\n\n${text}` : text)
      // 引用仅追加草稿；保留待办面板、筛选和当前阅读位置。
    } finally {
      added.forEach(image => { if (image.previewUrl) URL.revokeObjectURL(image.previewUrl) })
      setUploading(count => count - wanted.length)
    }
  }, [attachments, uploading, setAttachments, setDraft, setUploading, communicationUser])
  const currentTitle = currentSession
    ? (currentSession.title?.trim() || headerCwdName(currentSession.cwd))
    : undefined
  const [reviewFeedbackBusy, setReviewFeedbackBusy] = useState(false)
  const [reviewFeedbackError, setReviewFeedbackError] = useState<string | null>(null)
  const reviewTodosQuery = useQuery({
    queryKey: ['claude-chat-review-todos', chat?.sessionId],
    queryFn: () => listReviewTodos(chat!.sessionId!),
    enabled: !!chat?.sessionId && reviewRelations?.role === 'SOURCE' && reviewRelations.reviews.length > 0,
    refetchInterval: 10_000,
  })
  const pendingReviewTodoCount = (reviewTodosQuery.data ?? []).filter(task => task.status === 'WAITING').length
  const applyReviewFeedbacks = async (feedbacks: ReviewFeedbackView[]) => {
    const source = chat?.sessionId
    if (reviewFeedbackBusy || !source || feedbacks.length === 0) return
    setReviewFeedbackBusy(true); setReviewFeedbackError(null)
    try {
      await importReviewFeedback(source, feedbacks.map(item => item.id))
      await Promise.all([refetchReviewRelations(), reviewTodosQuery.refetch()])
    } catch (error) {
      setReviewFeedbackError(error instanceof Error ? error.message : '登记待办失败，原意见保留')
    } finally { setReviewFeedbackBusy(false) }
  }
  const dismissReviewFeedback = async (id: string) => {
    if (reviewFeedbackBusy) return
    setReviewFeedbackBusy(true)
    setReviewFeedbackError(null)
    try {
      await handleReviewFeedback(id, 'DISMISSED')
      await refetchReviewRelations()
    } catch (error) {
      setReviewFeedbackError(error instanceof Error ? error.message : String(error))
    } finally {
      setReviewFeedbackBusy(false)
    }
  }
  const handleLoadEarlier = useCallback(() => chat?.loadHistory(false), [chat?.loadHistory])
  const handleLoadLatest = useCallback(() => chat?.loadHistory(true) ?? Promise.resolve(false), [chat?.loadHistory])
  const handleNewSession = useCallback(() => {
    if (chat && currentSession) chat.open(currentSession.cwd)
  }, [chat?.open, currentSession?.cwd])

  const {
    editingTitle, titleDraft, setTitleDraft, titleRenameError, titleTriggerRef, attachTitleTrigger,
    startEditTitle, cancelEditTitle, commitEditTitle,
  } = useSessionTitleEdit({ currentSessionId: currentSession?.id, currentTitle, controlRef })

  const currentProviderHost = providerHost(chat?.currentProviderBaseUrl ?? null)
  const currentEngineLabel = engineDisplayName(chat?.currentEngine ?? 'claude', chat?.currentProviderKind)
  const sessionRuntime = useSessionRuntimeState(chat?.sessionId ?? null, chat?.running ?? false, chat?.runtimeRevision)
  const executionStatus = deriveSessionExecutionStatus({
    running: chat?.running ?? false, engineLabel: currentEngineLabel, connState: chat?.state ?? 'idle',
    queueCheck: chat?.queueCheck, pending: chat?.pending, interrupting: chat?.interrupting,
    backgroundTasks: chat?.backgroundTasks ?? [], runtimeState: sessionRuntime.data,
    runtimePending: sessionRuntime.isPending, runtimeError: sessionRuntime.isError,
  })
  const currentEngineCatalogEntry = engineCatalogQuery.data?.engines.find(entry => entry.id === chat?.currentEngine)
  const currentEngineTitle = chat?.currentProviderKind === 'thirdParty'
    ? `切换 agent（当前 Claude 使用第三方网关：${currentProviderHost ?? chat.currentProviderBaseUrl ?? '未知'}）`
    : '切换 agent（会话内切换，自动带上下文）'

  // 引擎激活前一帧 chat 可能为空（懒启动）：占位，下一帧即就绪
  if (!chat) {
    return (
      <RouteLoading title="Vibe Coding" integratedHeader />
    )
  }

  const selectedSessionModel = chat.models.find(model => model.value === chat.currentModel || (chat.currentModel && model.resolvedModel === chat.currentModel))
    ?? (!chat.currentModel ? chat.models.find(model => model.isDefault) : undefined)
  const sessionModelLabel = selectedSessionModel?.displayName
    || chat.currentModel
    || currentEngineLabel
  const sessionEffortLabel = QUICK_EFFORT_LABELS[chat.codexReasoningEffort] || chat.codexReasoningEffort
  const sessionSpeedLabel = codexSpeedLabel(chat.codexSpeed, selectedSessionModel)
  const claudeOptions = chat.claudeOptions ?? { effort: 'auto' as const, ultracode: false }
  const claudeSummary = ` · ${REASONING_LABELS[claudeOptions.effort]}${claudeOptions.ultracode ? ' · Ultracode' : ''}`
  const modelCapabilities = modelConfigurationCapabilities(chat.currentEngine, chat.models, chat.currentModel)
  const supportsModelCatalog = currentEngineCatalogEntry
    ? currentEngineCatalogEntry.capabilities.includes('modelCatalog')
    : chat.models.length > 0
  const modelSelection = {
    effort: chat.currentEngine === 'claude' ? claudeOptions.effort
      : chat.currentEngine === 'antigravity' ? modelCapabilities.reasoning?.options[0] ?? '' : chat.codexReasoningEffort,
    speed: chat.codexSpeed,
    ultracode: chat.currentEngine === 'claude' && claudeOptions.ultracode,
  }
  const activeModel = chat.activeModelConfiguration
  const activeModelLabel = activeModel && [
    chat.models.find(item => activeModel.model && (item.value === activeModel.model || item.resolvedModel === activeModel.model))?.displayName
      || activeModel.model || '引擎默认模型',
    activeModel.effort ? (REASONING_LABELS[activeModel.effort] ?? activeModel.effort) : null,
    activeModel.speed ? codexSpeedLabel(activeModel.speed, selectedSessionModel) : null,
    activeModel.ultracode ? 'Ultracode' : null,
  ].filter(Boolean).join(' · ')
  const sessionConfigSummary = sessionModelLabel + (chat.currentEngine === 'codex'
    ? ` · 推理强度 ${sessionEffortLabel}${modelCapabilities.speed || chat.codexSpeed !== 'default' ? ` · 速度模式 ${sessionSpeedLabel}` : ''}`
    : chat.currentEngine === 'claude' ? claudeSummary : modelCapabilities.reasoning ? ` · ${REASONING_LABELS[modelSelection.effort] ?? modelSelection.effort}` : '')
  const sessionConfigCompactSummary = compactSessionModelLabel(sessionModelLabel) + (chat.currentEngine === 'codex'
    ? ` · ${sessionEffortLabel}${modelCapabilities.speed || chat.codexSpeed !== 'default' ? ` · ${sessionSpeedLabel}` : ''}`
    : chat.currentEngine === 'claude' ? claudeSummary : modelCapabilities.reasoning ? ` · ${REASONING_LABELS[modelSelection.effort] ?? modelSelection.effort}` : '')

  const startNew = (selected?: NewSessionPreferences) => {
    if (newSessionCreateLock.current || newSessionLoading) return
    const preference = selected ?? newSessionPreferences.choice
    const choice = newMultiEngine ? { ...preference, providerId: '', model: '' } : preference
    if (newMultiEngine && !availableNewEngines.includes(choice.engine)) {
      setNewSessionCreateError('请先选择一个可用的起始引擎')
      return
    }
    const root = resolveNewSessionWorkspace(visibleNewRoots, choice.workspaceRoot)
    const directory = resolveNewSessionDirectory(root, choice.cwd)
    const issue = directory.issue ?? newSessionSelectionIssue(choice, newSessionEvidence)
    if (issue || workspacesQuery.isError) { setNewSessionCreateError(issue || '工作区读取失败'); return }
    // 支持会话级网关的引擎复用档案，各自适配原生协议。
    const usesGateway = !newMultiEngine && supportsSessionProvider(choice.engine)
    const profile = usesGateway ? providers.find(p => p.id === choice.providerId) : undefined
    if (usesGateway && choice.providerId && !profile) {
      setProviderModelsError('服务商档案已不存在，请刷新列表后重试')
      void refreshProviders()
      return
    }
    const provider = profile
      ? { providerProfileId: profile.id, apiBaseUrl: profile.baseUrl }
      : choice.engine === 'codex'
        ? { codexHome: newCodexHome.trim() || undefined }
        : undefined
    // 网关用档案或手填；OpenCode/Pi/Copilot 原生模式允许明确模型，留空由引擎选择。
    const model = selected ? (profile?.model || undefined) : ['opencode', 'pi', 'copilot'].includes(choice.engine) && !profile
      ? (newModel.trim() || undefined)
      : profile ? (newModel.trim() || profile.model || undefined) : undefined
    if (choice.engine === 'codex' && !profile) saveCodexHomePreference(newCodexHome)
    newSessionCreateLock.current = true
    newSessionPreviousId.current = chat.sessionId
    setNewSessionCreating(true)
    try {
      chat.open(directory.cwd, model, undefined, choice.engine, { ...provider, multiEngine: newMultiEngine }, undefined)
      if (!newMultiEngine) newSessionPreferences.remember(root!.root, { ...choice, cwd: directory.cwd })
      setNewSessionCreateError(null)
    } catch (error) {
      newSessionCreateLock.current = false
      setNewSessionCreating(false)
      setNewSessionCreateError(error instanceof Error ? error.message : '尚未确认创建结果，请先查看会话列表。')
    }
  }

  // 「PRD 文档」快捷附加：PrdAttachPanel 里选好 PRD/开发文档后回调这里，把文本内容包成
  // File 走跟本地上传完全一样的路径——不用用户自己去 PRD 澄清助手里找文件、复制粘贴。
  const handlePrdAttach = (file: File) => {
    if (!chat.sessionId) return
    if (attachments.length + uploading >= MAX_ATTACHMENTS) return
    void handleFiles([file])
  }

  // 粘贴：剪贴板含文件（如截图）则当附件上传，纯文本照常粘贴
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = e.clipboardData?.files
    if (files && files.length > 0) {
      e.preventDefault()
      void handleFiles(files)
    }
  }

  const shouldQueueMessage = chat.running || chat.backgroundTasks.length > 0 || sessionRuntime.data?.effectiveStatus === 'BACKGROUND_RUNNING'
  const canInsertRunningMessage = chat.running && chat.state === 'ready' && !chat.pending && !chat.interrupting
    && !reviewOnlySession && canSteerRunningMessage(chat.currentEngine, chat.currentProviderBaseUrl, attachments.length)
  const submit = (runningAction: 'queue' | 'steer' = 'steer') => {
    if (!chat.sessionId) return
    if (planLocked || chat.engineSwitching) return
    if (uploading > 0) return
    if (!draft.trim() && attachments.length === 0) return
    if (attachments.length === 0 && draft.trim().length <= 80
      && /^(?:请)?(?:按(?:当前|这个|已选)?(?:规划|规格|openspec).*(?:推进|执行|实现到底)|自动推进(?:当前)?(?:规划|规格)?|按规格一路执行)[。！!\s]*$/i.test(draft.trim())) {
      window.dispatchEvent(new CustomEvent('claude-chat:autopilot-bind-request', { detail: chat.sessionId }))
      setDraft('')
      return
    }
    ensureNotifyPermission() // 借发送这个手势兜底申请一次通知权限

    const atts = attachments.map(a => ({ name: a.name, path: a.path, mime: a.mime, url: a.previewUrl }))
    if (shouldQueueMessage) {
      if (runningAction === 'steer' && canInsertRunningMessage) {
        if (chat.steer(draft) === false) return
      } else {
        if (chat.enqueue(draft, atts) === false) return
      }
    } else {
      // 图片把本地 previewUrl 一并带上 → 气泡里显示缩略图（object URL 不在此 revoke，已被消息引用）
      if (chat.send(draft, atts) === false) return
    }
    setDraft('')
    setComposerExpanded(false)
    setAttachments([])
    // 发送后收回输入框高度：等 DOM 清空（下一帧）再按内容重算，避免停留在变高后的高度
    requestAnimationFrame(() => {
      const el = taRef.current
      if (!el) return
      el.style.height = 'auto'
      if (el.value) el.style.height = `${el.scrollHeight}px`
    })
  }

  // 交接由服务端持久编排；页面不再拼接历史或乐观切换引擎。
  const pickEngine = (eng: Engine) => {
    setEngineMenuOpen(false)
    if (eng === chat.currentEngine || chat.running || chat.engineSwitching || !chat.sessionId) return
    chat.switchEngine(eng)
  }

  // slash 命令补全：输入框行首为 "/<前缀>"（无空格）时按前缀过滤可用命令
  const slashMatch = /^\/(\S*)$/.exec(draft)
  const slashFiltered = slashMatch
    ? chat.slashCommands.filter(c => c.toLowerCase().startsWith(slashMatch[1].toLowerCase()))
    : []
  const showSlash = !slashDismissed && slashMatch != null && slashFiltered.length > 0
  const slashActive = showSlash ? Math.min(slashIdx, slashFiltered.length - 1) : 0
  const pickSlash = (cmd: string) => {
    setDraft('/' + cmd + ' ') // 带空格便于接参数；含空格后正则不再匹配，浮层自动收起
    setSlashDismissed(true)
    setSlashIdx(0)
  }

  const composerSuggestion = !chat.running && chat.currentEngine === (chat.followUpPrediction?.engine ?? 'codex') && !reviewOnlySession
    && chat.currentProviderKind !== 'thirdParty' && attachments.length === 0 && uploading === 0
    && chat.followUpPrediction?.sessionId === chat.sessionId ? chat.followUpPrediction.text : null
  const engineOptions = chat.multiEngine && (
    <div
      role="radiogroup"
      aria-label="下一条消息使用的引擎"
      className={`flex min-w-0 items-center overflow-x-auto p-0.5 ${mobileLayout ? 'flex-1 gap-1' : 'shrink gap-0.5'}`}
      onFocus={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) void engineCatalogQuery.refetch()
      }}
      onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        const choices = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'))
        const current = choices.indexOf(event.target as HTMLButtonElement)
        if (current < 0) return
        event.preventDefault()
        const step = event.key === 'ArrowLeft' ? -1 : 1
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? choices.length - 1
          : (current + step + choices.length) % choices.length
        choices[next].focus()
      }}
    >
      {MULTI_ENGINE_CHOICES.map(engine => {
        const selected = engine === chat.currentEngine
        const unavailable = !selected && !selectableEngines.includes(engine)
        const disabled = planLocked || chat.state !== 'ready' || shouldQueueMessage || chat.engineSwitching || chat.queued.length > 0 || unavailable
        const label = unavailable ? `${engineName(engine)}（暂不可用）` : engineName(engine)
        return (
          <button
            key={engine}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={label}
            title={label}
            disabled={disabled}
            onClick={() => { if (!selected) pickEngine(engine) }}
            className={`inline-flex ${mobileLayout ? 'size-11 rounded-xl' : 'size-8 rounded-md'} shrink-0 items-center justify-center border transition-colors focus-visible:outline-2 focus-visible:outline-[var(--color-ring)] disabled:opacity-40 ${
              selected
                ? 'border-[var(--color-primary)]/45 bg-[var(--color-primary)]/10 ring-1 ring-[var(--color-primary)]/20'
                : 'border-transparent hover:bg-[var(--color-accent)]'
            }`}
          >
            <EngineIcon engine={engine} className={mobileLayout ? 'size-5' : 'size-4'} muted={unavailable} />
          </button>
        )
      })}
    </div>
  )
  const composerTextarea = (
<ComposerTextarea
              ref={taRef}
              compact={mobileLayout}
              draftScope={draftKey}
              suggestion={composerSuggestion}
              onAcceptSuggestion={text => {
                if (draft || !chat.followUpPrediction || chat.followUpPrediction.sessionId !== chat.sessionId) return
                setDraft(text)
                chat.dismissFollowUpPrediction()
                taRef.current?.focus()
              }}
              onDismissSuggestion={() => chat.dismissFollowUpPrediction()}
              aria-label="消息输入"
              className="col-span-3 row-start-1 max-h-32 min-h-8 min-w-0 w-full resize-none overflow-y-auto border-0 bg-transparent px-1 py-1 text-base outline-none placeholder:text-[var(--color-muted-foreground)] md:min-h-10 md:px-2 md:py-1.5"
              placeholder={mobileLayout || focus.focused ? '输入消息…' : '输入消息…（可直接拖入文件）'}
              rows={1}
              disabled={planLocked}
              value={draft}
              onValueChange={(value, caret) => {
                projectMention.handleChange(value, caret)
                setSlashDismissed(false)
                setSlashIdx(0)
              }}
              onPaste={handlePaste}
              onKeyDown={e => {
                if (projectMention.handleKeyDown(e)) return
                // slash 菜单打开时：方向键导航、Enter/Tab 选中、Esc 关闭
                if (showSlash) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIdx(i => (i + 1) % slashFiltered.length); return }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIdx(i => (i - 1 + slashFiltered.length) % slashFiltered.length); return }
                  if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickSlash(slashFiltered[slashActive]); return }
                  if (e.key === 'Escape') { e.preventDefault(); setSlashDismissed(true); return }
                }
                // 触屏回车换行；桌面 Enter 优先插入当前轮，Ctrl/Cmd+Enter 明确排队。
                if (e.key === 'Enter' && !e.shiftKey) {
                  if (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches) return
                  e.preventDefault()
                  submit(e.ctrlKey || e.metaKey ? 'queue' : 'steer')
                }
              }}
            />
  )

  return (
    <div ref={focusRoot} data-vibe-guide={guideLocation ?? undefined} className={cn(
      'cc-mobile-coding-workspace',
      focus.focused
        // 全屏是覆盖整个视口的浮层，背景必须不透明——否则底层（折叠侧栏等）会从半透明背景透出，左侧留残影
        ? 'cc-workspace-fullscreen fixed inset-0 z-50 flex h-[100dvh] min-w-0 flex-col overflow-x-hidden'
        : 'relative flex h-full min-h-0 min-w-0 flex-col overflow-x-hidden',
      focus.focused ? 'bg-[var(--color-background)]' : 'bg-[var(--color-muted)]/40',
      focus.focused && 'cc-focus-mode',
      focus.focused && focusWide && 'cc-focus-wide',
    )}>
      <VibeCodingGuide open={guideOpen} onOpenChange={setGuideOpen} onLocate={locateGuide} onRestore={restoreGuide} hasSession={Boolean(chat.sessionId)} returnFocus={guideReturnFocus.current ? guideReturnFocus : sessionToolsTriggerRef} />
      {feishuLibraryOpen && hasFeishuLibrary && feishuUserId != null && <FeishuDocumentLibraryDialog
        key={feishuUserId} userId={feishuUserId} close={() => setFeishuLibraryOpen(false)}
        returnFocus={() => feishuLibraryReturnFocus.current?.focus({ preventScroll: true })}
        addToDraft={chat.sessionId && !reviewOnlySession ? path => {
          setDraft(draft => draft.trim() ? `${draft}\n${path}` : path)
          setFeishuLibraryOpen(false)
        } : undefined}
      />}
      <SessionDuplicationDialog operation={chat.duplicationOperation} onClose={chat.dismissDuplication} onRetry={chat.duplicateSession} onReturnFocus={() => taRef.current?.focus()} />
      {chat.sessionId && changesOpen && <TurnChangesDialog key={chat.sessionId} sessionId={chat.sessionId} open onOpenChange={setChangesOpen} returnFocus={sessionToolsTriggerRef} />}
      {focus.focused && <FocusReadingHeader title={currentTitle || 'Vibe Coding'}
        status={executionStatus?.label ?? '正在核对会话状态…'} running={executionStatus?.kind === 'running'}
        wide={focusWide} onToggleWidth={() => setFocusWide(value => !value)} onExit={focus.exit}
        onOpenDetails={() => { focus.exit(); setPanel('none'); setSessionView('trajectory') }} />}
      <WorkspacePreferences open={preferencesOpen} onOpenChange={setPreferencesOpen} gestureEnabled={gestureOn}
        onToggleGesture={() => { setPreferencesOpen(false); toggleGesture() }} />
      {codexSyncOpen && <CodexDesktopSyncDialog key={codexSyncAuth.user?.userId ?? 'local'} open onOpenChange={setCodexSyncOpen}
        defaultHome={currentSession?.codexHome || newCodexHome}
        returnFocus={() => sessionToolsTriggerRef.current?.focus()}
        onOpenSession={id => { chat.switchTo(id, false); setPanel('none') }}
        onCreateProject={(cwd, home) => { setNewCodexHome(home); setNewEngine('codex'); setNewProviderId(''); void adoptNewWorkspace(cwd) }} />}
      <WorkspaceHeaderMount target={focus.focused ? null : unifiedTitleBarSlot}>
      <header data-focus-chrome className={cn(
        'cc-workspace-header workspace-unified-chrome relative z-30 flex min-w-0 items-center gap-3 px-4 max-md:h-11 max-md:gap-1 max-md:px-1',
        unifiedTitleBarSlot && 'cc-workspace-header-integrated',
      )}>
        {!unifiedTitleBarSlot && openMobileNavigation && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={openMobileNavigation}
            className="size-11 shrink-0 md:hidden"
            aria-label="打开导航"
            title="打开导航"
          >
            <Menu className="size-4" />
          </Button>
        )}
        {!mobileLayout && renderControl?.()}
        {viewMode === 'multi' ? (
          /* 分屏下顶部不挂某一个会话的标题/引擎/状态/用量（各 pane 自带），只给中性标识 */
          <span className="font-semibold">分屏 · {multiIds.length} 个会话</span>
        ) : (
          <>
            <div className="cc-session-identity flex min-w-0 flex-1 items-center gap-1.5 md:block">
              <div className="min-w-0 flex-1">
                {editingTitle ? (
                  <input
                    autoFocus
                    aria-label="会话标题"
                    onFocus={event => event.currentTarget.select()}
                    value={titleDraft}
                    onChange={e => setTitleDraft(e.target.value)}
                    onBlur={() => void commitEditTitle()}
                    onKeyDown={e => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return
                      if (e.key === 'Enter') { e.preventDefault(); void commitEditTitle() }
                      else if (e.key === 'Escape') { e.preventDefault(); cancelEditTitle() }
                    }}
                    className="w-full min-w-0 rounded border border-[var(--color-primary)] bg-[var(--color-background)] px-1.5 py-0.5 font-semibold outline-none"
                  />
                ) : mobileLayout ? (
                  <MobileWorkspaceSwitcher title={currentTitle || 'Vibe Coding'} status={executionStatus?.label ?? '正在核对会话状态…'}
                    control={renderControl ? close => renderControl(close) : undefined} triggerRef={attachTitleTrigger}
                    onOpen={() => setHeaderMenu(false)} onRename={startEditTitle} />
                ) : (
                  <button type="button" ref={titleTriggerRef} disabled={!currentSession} aria-label={`重命名会话，${currentTitle || 'Vibe Coding'}`}
                    className="block min-h-11 min-w-0 max-w-full truncate rounded-md text-left text-sm font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)] md:text-[15px]"
                    title={`${currentTitle || 'Vibe Coding'}${currentSession ? '\n点击重命名' : ''}`}
                    onClick={startEditTitle}
                  >
                    {currentTitle || 'Vibe Coding'}
                  </button>
                )}
                {titleRenameError && <span role="alert" className="block truncate text-[10px] text-[var(--color-destructive)]" title={titleRenameError}>{titleRenameError}</span>}
              </div>
              {chat.state !== 'ready' && <div role="status" className="flex shrink-0 items-center gap-1 text-[var(--color-muted-foreground)] md:hidden" title={`${currentEngineLabel} · ${stateLabel(chat.state)}`} aria-label={`${currentEngineLabel} · ${stateLabel(chat.state)}`}>
                <StatusBadge tone={stateTone(chat.state)} pulse={chat.state === 'connecting'} className="ml-0.5 size-2 shrink-0 rounded-full border-0 px-0 shadow-none" />
              </div>}
            </div>
            <div className="cc-session-runtime-cluster hidden shrink-0 md:flex">
              {!chat.multiEngine && <div className="relative hidden shrink-0 md:block">
                <button
                  type="button"
                  onClick={() => {
                    if (!engineMenuOpen) void engineCatalogQuery.refetch()
                    setEngineMenuOpen(o => !o)
                  }}
                  title={currentEngineTitle}
                  aria-label={currentEngineTitle}
                  className="cc-session-runtime-item flex items-center gap-1 px-1.5 text-[10px] text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
                >
                  <EngineIcon
                    engine={chat.currentEngine}
                    thirdParty={chat.currentProviderKind === 'thirdParty'}
                    className="size-3.5"
                  />
                  <span className="hidden sm:inline">{currentEngineLabel}</span>
                  <ChevronDown className="size-3 opacity-50" />
                </button>
                {engineMenuOpen && (
                  <>
                    <div className="fixed inset-0 z-10" onClick={() => setEngineMenuOpen(false)} />
                    <div className="absolute left-0 top-full z-20 mt-1 w-44 rounded-lg border bg-[var(--color-card)] p-1 shadow-lg">
                      <div className="px-2 py-1 text-[10px] text-[var(--color-muted-foreground)]">切 agent（带上下文）</div>
                      {selectableEngines.map(eng => (
                        <button
                          key={eng}
                          type="button"
                          onClick={() => pickEngine(eng)}
                          disabled={chat.running || chat.engineSwitching}
                          className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs hover:bg-[var(--color-accent)] disabled:opacity-40 ${eng === chat.currentEngine ? 'font-semibold text-[var(--color-primary)]' : ''}`}
                        >
                          <EngineIcon engine={eng} className="size-3.5" />
                          <span className="min-w-0 flex-1 truncate text-left">{engineName(eng)}</span>
                          {eng === chat.currentEngine && <Check className="size-3.5 shrink-0" />}
                        </button>
                      ))}
                      {(['antigravity', 'zcode', 'hermes'] as const).filter(eng => !selectableEngines.includes(eng)).map(eng => (
                        <button
                          key={eng}
                          type="button"
                          onClick={refreshEngineCatalog}
                          disabled={engineCatalogQuery.isFetching || engineCatalogRefreshing}
                          title={engineCatalogQuery.data?.engines.find(entry => entry.id === eng)?.probe.detail
                            ?? `重新检测 ${engineName(eng)} 是否可用`}
                          className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-xs text-[var(--color-muted-foreground)] hover:bg-[var(--color-accent)] disabled:cursor-wait"
                        >
                          <EngineIcon engine={eng} className="size-3.5" />
                          <span className="min-w-0 flex-1 truncate text-left">{engineName(eng)}</span>
                          <span className="shrink-0 text-[10px]">{engineCatalogQuery.isFetching || engineCatalogRefreshing ? '检测中' : '重新检测'}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
              </div>}
              <CodexTransportBadge
                engine={chat.currentEngine}
                providerKind={chat.currentProviderKind}
                diag={chat.providerDiag}
                className="cc-session-transport cc-session-runtime-item hidden border-0 bg-transparent shadow-none xl:inline-flex"
              />
              {/* 连接正常时不单独显示“已连接”：它只代表通道连通，不代表 Agent 空闲，主状态以执行状态条为准。 */}
              {chat.state !== 'ready' && <span className="cc-session-runtime-item inline-flex items-center gap-1 px-1.5 text-[10px] text-[var(--color-muted-foreground)]" title={stateLabel(chat.state)}>
                <StatusBadge
                  tone={stateTone(chat.state)}
                  pulse={chat.state === 'connecting'}
                  aria-label={stateLabel(chat.state)}
                  className="size-4 shrink-0 justify-center rounded-full border-0 px-0 shadow-none"
                />
                <span className="cc-session-state-label hidden lg:inline">{stateLabel(chat.state)}</span>
              </span>}
            </div>
          </>
        )}
        <div className="cc-session-header-tail ml-auto flex shrink-0 items-center justify-end gap-1">
        {currentSession?.shared && chat.sessionId && codexSyncAuth.user && (
          <SharedPresence key={`${chat.sessionId}:${codexSyncAuth.user.userId}`} sessionId={chat.sessionId} />
        )}
        {chat.sessionId && currentSession?.cwd && <button type="button" className="hidden shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-[var(--color-muted)] lg:inline-flex"
          onClick={event => { commitsReturnFocus.current = event.currentTarget; setExplorerView('workspace') }}><FolderGit2 className="size-3.5" />本地变更</button>}
        {chat.sessionId && currentSession?.cwd && (
          <button type="button" onClick={event => { commitsReturnFocus.current = event.currentTarget; setShowCommits(true) }}
            aria-label="代码与分支"
            title={[currentSession.cwd, ...linkedProjectPaths].join('\n')}
            className="hidden shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-[var(--color-muted)] md:inline-flex">
            <FolderGit2 className="size-3.5" />
            <span className="hidden sm:inline">代码与分支</span>
            <span>{linkedProjectPaths.length + 1}</span>
          </button>
        )}
        {/* 手势弹窗状态：开启后提示摄像头正在识别（隐私可见），点击可关 */}
        {gestureOn && (
          <button
            type="button"
            onClick={toggleGesture}
            title={gestureErr ? `手势弹窗出错：${gestureErr}（点击关闭）`
              : gestureStatus === 'running' ? '手势监控中：握拳=弹窗 / 张手=返回（摄像头开启中，点击关闭）'
              : gestureStatus === 'loading' ? '手势模型加载中…（点击关闭）'
              : '手势弹窗已开（点击关闭）'}
            className={`hidden shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] 2xl:flex ${gestureErr
              ? 'border-[var(--color-destructive)] text-[var(--color-destructive)]'
              : gestureStatus === 'running'
                ? 'border-emerald-500 text-emerald-600 dark:text-emerald-400'
                : 'text-[var(--color-muted-foreground)]'}`}
          >
            <Hand className={`size-3 ${gestureStatus === 'running' ? 'animate-pulse' : ''}`} />
            {gestureErr ? '手势×' : gestureStatus === 'loading' ? '手势…' : '手势'}
          </button>
        )}
        <SessionTotalBadge className="cc-session-usage hidden border-0 bg-transparent shadow-none lg:inline-flex" items={chat.items} serverTotal={sessionUsage} onClick={() => setSessionView('usage')} />
        <div className="cc-session-header-actions flex shrink-0 items-center max-sm:gap-0">
          {hasFeishuLibrary && <Button ref={feishuLibraryTrigger} variant="ghost" size="sm"
            className="min-h-11 min-w-11 gap-1 md:min-h-0 md:min-w-0"
            aria-label="打开飞书文档" aria-haspopup="dialog" aria-expanded={feishuLibraryOpen} title="飞书文档"
            onClick={() => openFeishuLibrary(feishuLibraryTrigger.current)}>
            <FileText aria-hidden className="size-4" /><span className="hidden xl:inline">飞书文档</span>
          </Button>}
          {/* 宽屏直接显示用量徽章；窄桌面仍可从「更多 → 会话」进入。 */}
          {/* 常用：带文字标签，一眼可辨 */}
          <Button variant="ghost" size="sm" className="hidden gap-1 px-2 md:inline-flex xl:px-3" onClick={() => setPanel(p => p === 'new' ? 'none' : 'new')} aria-label="新建会话">
            <Plus className="size-4" /> <span className="hidden xl:inline">新建</span>
          </Button>
          <Button variant="ghost" size="sm" className="hidden gap-1 px-2 md:inline-flex xl:px-3" onClick={() => setPanel(p => p === 'sessions' ? 'none' : 'sessions')} aria-label="会话列表">
            <List className="size-4" /> <span className="hidden xl:inline">会话</span>
          </Button>
          <Button variant={sessionView === 'supervision' || sessionView === 'autopilot' ? 'secondary' : 'ghost'} size="sm" className="hidden gap-1 px-2 md:inline-flex xl:px-3" onClick={openSupervision} aria-label="自动监督会话看板">
            <ListChecks className="size-4" /> <span className="hidden xl:inline">监督</span>
          </Button>
          <Button
            variant={panel === 'plugins' ? 'secondary' : 'ghost'}
            size="sm"
            className="hidden gap-1 px-3 2xl:inline-flex"
            onClick={() => setPanel(p => p === 'plugins' ? 'none' : 'plugins')}
            aria-label="团队依赖"
            title="拉取依赖项目并安装到 Claude Code / Codex"
          >
            <Package className="size-4" /> <span className="hidden sm:inline">团队依赖</span>
          </Button>
          {/* 其余功能收进「更多」菜单，每项带中文标签，避免一排没标识的图标 */}
          <SessionToolsMenu open={headerMenu} mockMode={mockMode} manageFocus={!guideOpen}
            activeGroupLabel={menuGroup ? SESSION_TOOL_GROUPS[menuGroup].label : undefined} onBack={() => setMenuGroup(null)}
            onOpenChange={open => {
              setHeaderMenu(open)
              if (open) { setMenuGroup(null); setPanel(current => current === 'new' ? 'none' : current) }
            }} triggerRef={sessionToolsTriggerRef}>
            {!menuGroup && <div className="grid grid-cols-3 gap-1 border-b px-1 pb-1 md:grid-cols-1" role="group" aria-label="常用会话操作">
              <span className="contents md:hidden">
                <HeaderMenuItem icon={<Plus className="size-4" />} label="新建会话" onClick={() => { setHeaderMenu(false); setPanel('new') }} />
                <HeaderMenuItem icon={<List className="size-4" />} label="会话列表" onClick={() => { setHeaderMenu(false); setPanel('sessions') }} />
              </span>
              {chat.sessionId && <span className={currentSession?.cwd ? 'contents lg:hidden' : 'contents'}>
                <HeaderMenuItem icon={<FolderGit2 className="size-4" />} label="本地变更" onClick={() => {
                  commitsReturnFocus.current = sessionToolsTriggerRef.current
                  setHeaderMenu(false)
                  setExplorerView('workspace')
                }} />
              </span>}
              <HeaderMenuItem icon={<Download className="size-4" />} label="引擎更新" onClick={() => { setHeaderMenu(false); setPanel('engines') }} />
            </div>}
            <MenuSection icon={<ListChecks className="size-4" />} {...SESSION_TOOL_GROUPS.navigation} open={menuGroup === 'navigation'} onToggle={() => setMenuGroup('navigation')}>
                <SessionWorkViews view={sessionView} hasSession={!!chat.sessionId} siteCount={linkedSites.length}
                  documentTitle={linkedPrd ? linkedPrd.title || '查看绑定文档' : undefined}
                  pendingReviewCount={reviewRelations && (reviewRelations.reviews.length > 0 || reviewRelations.pendingFeedback.length > 0)
                    ? reviewRelations.pendingFeedback.length + pendingReviewTodoCount : undefined}
                  onSelect={view => { setHeaderMenu(false); setPanel('none'); setSessionView(view); sessionToolsTriggerRef.current?.focus() }} />
              <HeaderMenuItem icon={<ListChecks className="size-4" />} label="自动监督看板" onClick={() => { setHeaderMenu(false); openSupervision() }} />
            </MenuSection>
            <MenuSection icon={<FolderTree className="size-4" />} {...SESSION_TOOL_GROUPS.workspace} open={menuGroup === 'workspace'} onToggle={() => setMenuGroup('workspace')}>
              {hasFeishuLibrary && <HeaderMenuItem nested icon={<FileText className="size-4" />} label="飞书文档" onClick={() => openFeishuLibrary(sessionToolsTriggerRef.current)} />}
              {chat.sessionId && (
                <HeaderMenuItem nested icon={<FolderOpen className="size-4" />} label="工作目录" hint={currentSession?.cwd || '展开目录，查看文件'} onClick={() => { setHeaderMenu(false); setPanel(p => p === 'filetree' ? 'none' : 'filetree') }} />
              )}
              {chat.sessionId && (
                <>
                  <HeaderMenuItem nested icon={<GitCommit className="size-4" />} label="代码与分支" hint={currentSession?.cwd ? `${linkedProjectPaths.length + 1} 个工作目录 · ${currentSession.cwd}` : '当前目录 Git 提交与差异'} onClick={() => { commitsReturnFocus.current = sessionToolsTriggerRef.current; setHeaderMenu(false); setShowCommits(true) }} />
                  <HeaderMenuItem nested icon={<FolderGit2 className="size-4" />} label="项目浏览器" hint="目录、历史、工作区与只读代码差异" onClick={() => { commitsReturnFocus.current = sessionToolsTriggerRef.current; setHeaderMenu(false); setExplorerView('history') }} />
                  <HeaderMenuItem nested icon={<GitBranch className="size-4" />} label="待提交文件" hint="按 Git 忽略规则和跟踪状态筛选" onClick={() => { setHeaderMenu(false); setShowGitStatus(true) }} />
                </>
              )}
              {chat.sessionId && <HeaderMenuItem nested icon={<GitBranch className="size-4" />} label="变更记录" hint="按轮次回看和检索文件变化" onClick={() => { setHeaderMenu(false); setChangesOpen(true) }} />}
              {chat.sessionId && !reviewOnlySession && (
                <HeaderMenuItem nested icon={<FolderGit2 className="size-4" />} label={linkedProjectPaths.length ? '管理附加项目' : '关联附加项目'} hint={linkedProjectPaths.length ? `已关联 ${linkedProjectPaths.length} 个跨项目目录，下一轮自动生效` : '多项目开发时补充关联目录，统一注入会话上下文'} onClick={() => { setHeaderMenu(false); setShowSessionProjects(true) }} />
              )}
              <p className="border-t px-3 py-2 text-xs text-[var(--color-muted-foreground)]">项目准备</p>
              <HeaderMenuItem nested icon={<GitBranch className="size-4" />} label="拉取项目到工作区" hint="git clone 远端仓库到工作区" onClick={() => { setHeaderMenu(false); setPanel(p => p === 'clone' ? 'none' : 'clone') }} />
              <HeaderMenuItem nested icon={<ListChecks className="size-4" />} label="项目初始化流水线" hint="拉取→画像→知识图谱→profile→聚合" onClick={() => { setHeaderMenu(false); setPanel(p => p === 'onboard' ? 'none' : 'onboard') }} />
            </MenuSection>
            <MenuSection icon={<MessageSquare className="size-4" />} {...SESSION_TOOL_GROUPS.session} open={menuGroup === 'session'} onToggle={() => setMenuGroup('session')} disabled={!chat.sessionId}>
              {chat.sessionId && !reviewOnlySession && !mockMode && (
                <HeaderMenuItem nested icon={<ListChecks className="size-4" />} label="多引擎方案评审" hint="引用方案，独立评审并查看历史建议" onClick={() => {
                  planReviewTrigger.current = sessionToolsTriggerRef.current
                  setHeaderMenu(false); setPlanReviewEntry({ sessionId: chat.sessionId! })
                }} />
              )}
              {chat.sessionId && (
                <HeaderMenuItem nested icon={<ListFilter className="size-4" />} label="我的提问" hint="只看我发的消息·搜索·点击跳到对应位置" onClick={() => { setHeaderMenu(false); setShowMsgNav(true) }} />
              )}
              {chat.sessionId && (
                <HeaderMenuItem nested icon={<ArrowUpToLine className="size-4" />} label="跳到会话开头" hint="自动加载全部更早历史，直接回到第一条消息" onClick={() => { setHeaderMenu(false); setJumpingToStart(true) }} />
              )}
              {chat.sessionId && (
                <HeaderMenuItem nested icon={<FileDown className="size-4" />} label="导出会话" hint="导出为 PDF/Word，含图片，发给同事/领导查看" onClick={() => { setHeaderMenu(false); setShowExport(true) }} />
              )}
              {chat.sessionId && !reviewOnlySession && (
                <HeaderMenuItem nested icon={<Share2 className="size-4" />} label="共享给指定用户" hint="限时继续同一会话，可随时撤回" onClick={() => {
                  if (chat.sessionId) setSharingPanel({ id: chat.sessionId, title: currentTitle ?? '未命名会话', trigger: sessionToolsTriggerRef.current })
                  setHeaderMenu(false)
                }} />
              )}
              <HeaderMenuItem nested icon={<Share2 className="size-4" />} label="共享给我" hint="查看其他用户授权的会话" onClick={() => { setHeaderMenu(false); setSharingPanel('inbox') }} />
              {chat.sessionId && !reviewOnlySession && (
                <HeaderMenuItem nested icon={<Share2 className="size-4" />} label="分享计划评审" hint="生成独立评审消息流，业务/测试可发送文字和附件，但不能执行编码" onClick={() => { setHeaderMenu(false); setShowReviewShare(true) }} />
              )}
              {chat.sessionId && (
                <HeaderMenuItem nested icon={<Link2 className="size-4" />} label={linkedPrd ? '管理规格关联' : '关联规格'} hint={linkedPrd ? `已关联：${linkedPrd.title || '（未命名）'}` : '搜索绑定一份规格，绑定后可同步更新核心规格与执行计划'} onClick={() => { setHeaderMenu(false); setShowPrdLink(true) }} />
              )}
            </MenuSection>
            <MenuSection icon={<Palette className="size-4" />} {...SESSION_TOOL_GROUPS.view} open={menuGroup === 'view'} onToggle={() => setMenuGroup('view')}>
              <HeaderMenuItem nested icon={<SlidersHorizontal className="size-4" />} label="工作区个性化" hint="布局与导航、阅读与外观、交互偏好" onClick={() => { setHeaderMenu(false); setPreferencesOpen(true) }} />
              <HeaderMenuItem nested icon={<Bell className="size-4" />} label="通知设置" onClick={() => { setHeaderMenu(false); setPanel(p => p === 'settings' ? 'none' : 'settings') }} />
              <HeaderMenuItem nested icon={<Maximize2 className="size-4" />} label="专注模式" hint="全屏仅显示对话与输入；Esc 退出" onClick={enterFocus} />
              <HeaderMenuItem nested icon={<PictureInPicture2 className="size-4" />} label="弹出悬浮窗" hint="切到其他模块常驻显示" onClick={() => { setHeaderMenu(false); popOutFloating() }} />
              <HeaderMenuItem nested icon={<EyeOff className="size-4" />} label={hideToolCalls ? '隐藏工具调用 · 开' : '隐藏工具调用 · 关'} hint="消息流里不再显示 MCP/命令/读写等工具调用气泡" onClick={() => { setHideToolCalls(!hideToolCalls) }} />
              <HeaderMenuItem nested icon={<Hand className="size-4" />} label={gestureOn ? '手势控制·开' : '手势控制·关'} hint={gestureOn ? '握拳=弹出悬浮窗；张手=返回会话页' : '开启后：握拳弹窗 / 张手返回(仅本模块)'} onClick={() => { setHeaderMenu(false); toggleGesture() }} />
            </MenuSection>
            <MenuSection icon={<Cpu className="size-4" />} {...SESSION_TOOL_GROUPS.engine} open={menuGroup === 'engine'} onToggle={() => setMenuGroup('engine')}>
              {!chat.multiEngine && <details className="md:hidden">
                <summary className="flex min-h-11 cursor-pointer items-center gap-2 px-3 text-sm"><Sparkles className="size-4" />切换 Agent<ChevronDown className="ml-auto size-4" /></summary>
                {selectableEngines.map(engine => (
                  <button
                    key={engine}
                    type="button"
                    disabled={chat.running || chat.engineSwitching || engine === chat.currentEngine}
                    onClick={() => { setHeaderMenu(false); pickEngine(engine) }}
                    className="flex min-h-11 w-full items-center gap-2 py-2 pl-9 pr-3 text-left text-sm hover:bg-[var(--color-muted)] disabled:opacity-45"
                  >
                    <EngineIcon engine={engine} className="size-4 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{engineName(engine)}</span>
                    {engine === chat.currentEngine && <Check className="size-3.5 shrink-0" />}
                  </button>
                ))}
              </details>}
              <HeaderMenuItem nested icon={<Download className="size-4" />} label="对话引擎更新" hint="检查并更新 Claude Code、Codex 等引擎，新模型通常随引擎更新出现" onClick={() => { setHeaderMenu(false); setPanel('engines') }} />
              <HeaderMenuItem nested icon={<Sparkles className="size-4" />} label="会话能力" hint="MCP / Tools / Plugins / Skills" onClick={() => {
                setHeaderMenu(false)
                if (panel === 'caps') {
                  setPanel('none')
                } else {
                  chat.refreshCapabilities()
                  setPanel('caps')
                }
              }} />
              {chat.sessionId && (
                <HeaderMenuItem nested icon={<RefreshCw className="size-4" />} label="重载会话" hint="重连原生会话，加载最新插件/技能/命令" onClick={() => { setHeaderMenu(false); chat.resumeCurrent() }} />
              )}
              {!mockMode && (!codexSyncAuth.user || codexSyncAuth.user.roles.includes('ADMIN')) && (
                <HeaderMenuItem nested icon={<RefreshCw className="size-4" />} label="同步 Codex 项目与会话" hint="读取本机账号目录，导入历史并续接原会话" onClick={() => { setHeaderMenu(false); setCodexSyncOpen(true) }} />
              )}
              <HeaderMenuItem nested icon={<Server className="size-4" />} label="服务商" hint="第三方网关(按会话,不动官方)" onClick={() => { setHeaderMenu(false); setPanel(p => p === 'providers' ? 'none' : 'providers') }} />
              {!mockMode && (!codexSyncAuth.user || codexSyncAuth.user.roles.includes('ADMIN')) && (
                <HeaderMenuItem nested icon={<KeyRound className="size-4" />} label="引擎配置" hint="给 Qwen、OpenCode、Hermes 等开源引擎配置第三方 Key 与默认模型" onClick={() => { setHeaderMenu(false); setPanel(p => p === 'engine-config' ? 'none' : 'engine-config') }} />
              )}
            </MenuSection>
            <MenuSection icon={<Settings className="size-4" />} {...SESSION_TOOL_GROUPS.system} open={menuGroup === 'system'} onToggle={() => setMenuGroup('system')}>
              <AssistantRestoreMenuItem />
              <HeaderMenuItem nested icon={<Package className="size-4" />} label="团队依赖" hint="拉取仓库并安装到 Claude Code / Codex" onClick={() => { setHeaderMenu(false); setPanel(p => p === 'plugins' ? 'none' : 'plugins') }} />
              <p className="border-t px-3 py-2 text-xs text-[var(--color-muted-foreground)]">诊断与恢复</p>
              <HeaderMenuItem nested icon={<FileText className="size-4" />} label="最新日志" hint="后端+sidecar 日志，一键复制排查" onClick={() => { setHeaderMenu(false); setShowLogs(true) }} />
              <HeaderMenuItem nested icon={<Bug className="size-4" />} label="调试模式" hint="实时交互日志（前端↔后端收发事件）" onClick={() => { setHeaderMenu(false); setShowDebug(true) }} />
              <HeaderMenuItem nested icon={<Hand className="size-4" />} label="手势自检" hint="逐步测试摄像头/模型/识别，排查能否启用" onClick={() => { setHeaderMenu(false); setShowGestureDebug(true) }} />
              <HeaderMenuItem nested icon={<RotateCw className="size-4" />} label="重启服务" hint="经守护进程重启后端" onClick={() => { setHeaderMenu(false); openRestart() }} />
            </MenuSection>
          </SessionToolsMenu>
        </div>
        </div>
      </header>
      </WorkspaceHeaderMount>

      {launchIntentError && (
        <div className="flex flex-wrap items-center gap-2 border-b border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-200">
          <TriangleAlert className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">启动交接失败：{launchIntentError}</span>
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            onClick={() => {
              handledLaunchIntentRef.current = null
              pendingDraftIntentRef.current = null
              setLaunchIntentRetry(value => value + 1)
            }}
          >
            重试
          </Button>
        </div>
      )}

      {/* 折叠面板 */}
      {panel === 'new' && <NewSessionPanel
        choice={newSessionPreferences.choice} roots={visibleNewRoots} root={visibleNewRoot} project={newSessionDirectory.project}
        engines={availableNewEngines} recent={recentNewSession} recentIssue={recentNewSessionIssue}
        multiEngine={newMultiEngine} onMultiEngineChange={enabled => {
          setNewMultiEngine(enabled)
          setNewSessionCreateError(null)
        }}
        issue={newSessionIssue} warning={newSessionCreateError ?? newEngineNotice ?? newSessionPreferences.warning}
        loading={newSessionLoading} workspacesLoading={newSessionWorkspacesLoading} creating={newSessionCreating}
        workspacesRefreshing={workspacesQuery.isFetching} onReloadWorkspaces={() => { void workspacesQuery.refetch() }}
        providerLabel={!newMultiEngine && newProviderId ? providers.find(profile => profile.id === newProviderId)?.name : undefined}
        onSelect={change => { selectNewSessionPreference(change); setNewSessionCreateError(null); setNewEngineNotice(undefined) }}
        onCreate={startNew} onClose={() => {
          setPanel('none')
          requestAnimationFrame(() => { const target = newSessionReturnFocus.current; if (target?.isConnected) target.focus(); else taRef.current?.focus() })
        }}
        onReload={() => { void workspacesQuery.refetch(); refreshEngineCatalog(); void refreshProviders() }}
        onEngines={refreshEngineCatalog}>
        <NewSessionEngineSettings engine={newEngine} providerId={newProviderId} providers={providers} nativeOnly={newMultiEngine}
          providersLoading={providersLoading} providersError={providersError?.message} model={newModel} models={providerModels}
          modelsLoading={providerModelsLoading} modelsError={providerModelsError} codexHome={newCodexHome}
          catalog={engineCatalogQuery.data} refreshing={engineCatalogQuery.isFetching || engineCatalogRefreshing}
          onCodexHome={setNewCodexHome} onProvider={providerId => selectNewSessionPreference({ providerId })} onModel={setNewModel}
          onManage={() => setPanel('providers')} onRetryProviders={() => void refreshProviders()}
          onRefresh={refreshEngineCatalog} />
      </NewSessionPanel>}
      {panel === 'clone' && (
        <CloneProjectPanel
          onCloned={dir => { void adoptNewWorkspace(dir) }}
          onClose={() => setPanel('none')}
        />
      )}
      {/* 工作目录：移动端用顶部折叠条；PC 端改用右侧常驻栏（见下方单会话视图右列，类 Codex） */}
      {panel === 'filetree' && chat.sessionId && (
        <div className="md:hidden">
          <FileTreePanel sessionId={chat.sessionId} onClose={() => setPanel('none')} onAddToChat={p => setDraft(d => d.trim() ? `${d} ${p}` : p)} />
        </div>
      )}
      {panel === 'onboard' && (
        <OnboardPipelinePanel
          onLaunch={(seed, cwd) => {
            // 等新会话身份确认后复用首条消息投递，确保原文能按目标会话保存。
            pendingSendIntentRef.current = { previousSessionId: chat.sessionId, seed }
            chat.open(cwd.trim(), undefined, undefined, 'claude')
            setPanel('none')
          }}
          onClose={() => setPanel('none')}
        />
      )}
      {panel === 'providers' && (
        <ProviderProfilesPanel onClose={() => { void qc.invalidateQueries({ queryKey: ['gateway-provider-profiles'] }); setPanel('new') }} />
      )}
      {/* 会话列表：左侧滑出抽屉（参考 app 菜单栏），PC/移动端一致的侧边会话导航。 */}
      <Sheet modal={!guideOpen} open={panel === 'sessions'} onOpenChange={o => { if (!o) setPanel('none') }}>
        <SheetContent side="left" onCloseAutoFocus={event => {
          const target = sessionsReturnFocus.current
          sessionsReturnFocus.current = null
          if (target?.isConnected) { event.preventDefault(); target.focus() }
        }} data-guide-location={guideLocation === 'sessions' ? 'sessions' : undefined} className="w-72 max-w-[85vw] p-0">
          <SheetTitle className="sr-only">AI 工作区</SheetTitle>
          <div className="flex h-full flex-col">
            <div className="flex items-center gap-1 px-3 pt-3">
              <TabBtn active={sessTab === 'tool'} onClick={() => setSessTab('tool')}>工具会话</TabBtn>
              <TabBtn active={sessTab === 'history'} onClick={() => setSessTab('history')}>本机历史</TabBtn>
              {sessTab === 'tool' && (
                <button
                  type="button"
                  onClick={() => { setSelecting(v => !v); setSelected(new Set()) }}
                  className={`ml-auto rounded-full px-3 py-0.5 text-xs ${selecting
                    ? 'bg-[var(--color-primary)] text-[var(--color-primary-foreground)]'
                    : 'text-[var(--color-muted-foreground)] hover:bg-[var(--color-accent)]'}`}
                >
                  {selecting ? '取消多选' : '多选并看'}
                </button>
              )}
            </div>
            <div className="scrollbar-autohide min-h-0 flex-1 overflow-y-auto">
              {sessTab === 'tool' ? (
                <>
                  {!selecting && (
                    <RecentSessions
                      onShare={shareFromRow}
                      currentSessionId={chat.sessionId}
                      onSwitch={(id, hintRunning) => { chat.switchTo(id, hintRunning); setPanel('none') }}
                      onDuplicate={(id, codexHome) => { chat.duplicateSession(id, codexHome); setPanel('none') }}
                      duplicatingSessionId={chat.duplicatingSessionId}
                    />
                  )}
                  <SessionList
                    onShare={shareFromRow}
                    currentSessionId={chat.sessionId}
                    onSwitch={(id, hintRunning) => { chat.switchTo(id, hintRunning); setPanel('none') }}
                    onDuplicate={(id, codexHome) => { chat.duplicateSession(id, codexHome); setPanel('none') }}
                    duplicatingSessionId={chat.duplicatingSessionId}
                    selectable={selecting}
                    selectedIds={selected}
                    onToggleSelect={toggleSelect}
                  />
                </>
              ) : (
                <HistoryList
                  defaultCwd={newCwd}
                  onPick={(sid, cwd) => { chat.resumeHistory(sid, cwd); setPanel('none') }}
                />
              )}
            </div>
            {selecting && sessTab === 'tool' && (
              <div className="flex items-center gap-2 border-t px-3 py-2">
                <span className="text-xs text-[var(--color-muted-foreground)]">已选 {selected.size} 个</span>
                <Button size="sm" className="ml-auto" disabled={selected.size === 0} onClick={enterMulti}>
                  并行查看选中（{selected.size}）
                </Button>
              </div>
            )}
          </div>
        </SheetContent>
      </Sheet>
      {panel === 'settings' && (
        <div className="scrollbar-autohide max-h-[60vh] overflow-y-auto border-b">
          <NotifySettings onClose={() => setPanel('none')} />
        </div>
      )}
      {panel === 'engines' && (
        <div className="scrollbar-autohide max-h-[70vh] overflow-y-auto">
          <EngineUpdatePanel catalog={engineCatalogQuery.data} onClose={() => setPanel('none')} />
        </div>
      )}
      {panel === 'engine-config' && (
        <div className="scrollbar-autohide max-h-[70vh] overflow-y-auto">
          <EngineNativeConfigPanel onClose={() => setPanel('none')} />
        </div>
      )}
      {panel === 'plugins' && (
        <div className="scrollbar-autohide max-h-[60vh] overflow-y-auto">
          <PluginPanel sessionId={chat.sessionId ?? undefined} catalog={engineCatalogQuery.data}
            onClose={() => setPanel('none')} />
        </div>
      )}

      {panel === 'caps' && (
        <SessionCapsPanel
          skills={chat.skills}
          skillDetails={chat.skillDetails}
          plugins={chat.plugins}
          agents={chat.agents}
          mcpServers={chat.mcpServers}
          outputStyle={chat.outputStyle}
          slashCount={chat.slashCommands.length}
          engine={chat.currentEngine}
          capabilitySource={chat.capabilitySource}
          capabilityRefreshedAt={chat.capabilityRefreshedAt}
          capabilityErrors={chat.capabilityErrors}
          refreshing={chat.capabilitiesRefreshing}
          onRefresh={chat.refreshCapabilities}
          onClose={() => setPanel('none')}
        />
      )}

      {/* 会话目录 git 提交记录（复用通用 CommitsPanel，按 sessionId 服务端解析 cwd） */}
      {explorerView && chat.sessionId && <Suspense fallback={null}><ProjectExplorer key={chat.sessionId} initialView={explorerView} title={currentSession?.cwd?.split(/[\\/]/).pop() || '当前项目'} endpoint={`/claude-chat/sessions/${encodeURIComponent(chat.sessionId)}/review`} fetchRepos={() => listSessionGitRepos(chat.sessionId!)} restoreFocus={() => commitsReturnFocus.current?.focus()} onClose={() => setExplorerView(null)} /></Suspense>}
      {showCommits && chat.sessionId && (
        <Suspense fallback={null}>
        <SessionCommitsPanel
          key={chat.sessionId}
          sessionId={chat.sessionId}
          primaryCwd={currentSession?.cwd ?? ''}
          onDirectoriesChanged={setLinkedProjectPaths}
          restoreFocus={() => commitsReturnFocus.current?.focus()}
          onClose={() => setShowCommits(false)}
        />
        </Suspense>
      )}

      {showGitStatus && chat.sessionId && (
        <Suspense fallback={null}>
          <GitStatusPanel
            title="会话目录"
            fetchRepos={() => listSessionGitRepos(chat.sessionId!)}
            fetchStatus={repo => fetchSessionGitStatus(chat.sessionId!, repo)}
            fetchFileDiff={(filePath, x, repo) => fetchSessionGitFileDiff(chat.sessionId!, filePath, x, repo)}
            restoreFocus={() => sessionToolsTriggerRef.current?.focus()}
            onClose={() => setShowGitStatus(false)}
          />
        </Suspense>
      )}

      {/* 会话导出：PDF/Word（含图片），发给同事/领导查看 */}
      {showExport && (
        <ExportSessionDialog items={chat.items} sessionTitle={currentTitle || 'Vibe Coding 会话记录'} onClose={() => setShowExport(false)} />
      )}

      {/* 关联 PRD：查看/建立/更换与 PRD 澄清助手某条记录的绑定，绑定后可一键同步更新开发文档。 */}
      {showPrdLink && chat.sessionId && (
        <PrdLinkPanel
          sessionId={chat.sessionId}
          suggestedPrdSessionId={scopedPrdSessionId}
          onLinkedChange={setLinkedPrd}
          onSpecSyncRequested={(prompt) => {
            const sendOpenSpecSync = () => {
              if (chat.running) chat.enqueue(prompt, undefined, '同步关联规格到 OpenSpec')
              else chat.send(prompt, undefined, '同步关联规格到 OpenSpec')
            }
            void ensureOpenSpecReady({
              path: currentSession?.cwd || '',
              sessionId: chat.sessionId || undefined,
              tool: chat.currentEngine === 'codex' ? 'codex' : 'claude',
            }, sendOpenSpecSync)
          }}
          onClose={() => setShowPrdLink(false)}
        />
      )}
      {pendingOpenSpecInitialization && (
        <OpenSpecInitializationDialog
          path={pendingOpenSpecInitialization.request.path}
          tool={pendingOpenSpecInitialization.request.tool}
          phase={pendingOpenSpecInitialization.phase}
          message={pendingOpenSpecInitialization.message}
          detail={pendingOpenSpecInitialization.detail}
          onConfirm={() => void initializePendingOpenSpec()}
          onRetry={retryPendingOpenSpecCheck}
          onClose={cancelPendingOpenSpec}
        />
      )}
      {sharingPanel && (
        <SessionSharingPanel key={sharingPanel === 'inbox' ? 'inbox' : sharingPanel.id}
          sessionId={sharingPanel === 'inbox' ? undefined : sharingPanel.id}
          sessionTitle={sharingPanel === 'inbox' ? undefined : sharingPanel.title}
          onSharingChange={() => void qc.invalidateQueries({ queryKey: ['claude-chat-sessions'] })}
          onClose={() => setSharingPanel(null)} returnFocus={() => {
            const trigger = sharingPanel === 'inbox' ? null : sharingPanel.trigger
            const target = trigger?.isConnected ? trigger : sessionToolsTriggerRef.current
            target?.focus()
          }} />
      )}
      {planReviewEntry && planReviewEntry.sessionId === chat.sessionId && (
        <PlanReviewDialog key={`${planReviewEntry.sessionId}:${planReviewEntry.mode ?? 'REVIEW'}:${planReviewEntry.initial?.id ?? 'history'}`}
          sessionId={planReviewEntry.sessionId} initial={planReviewEntry.initial} initialMode={planReviewEntry.mode} engines={selectableEngines}
          currentEngine={chat.currentEngine}
          onClose={() => setPlanReviewEntry(null)}
          returnFocus={() => (planReviewTrigger.current?.isConnected ? planReviewTrigger.current : sessionToolsTriggerRef.current)?.focus()}
          onQuote={text => { setDraft(current => current.trim() ? `${current}\n\n${text}` : text) }} />
      )}
      {showReviewShare && chat.sessionId && (
        <ReviewShareDialog
          open
          sessionId={chat.sessionId}
          sessionTitle={currentTitle}
          cwd={currentSession?.cwd || ''}
          systemName={currentSession?.group || headerCwdName(currentSession?.cwd || '') || '当前系统'}
          moduleName={currentSession?.subgroup || currentTitle || '当前需求'}
          engine={chat.currentEngine}
          sdkSessionId={currentSession?.sdkSessionId}
          codexHome={currentSession?.codexHome || newCodexHome}
          officialProvider={currentSession?.providerKind !== 'thirdParty'}
          items={chat.items}
          linkedPrd={linkedPrd}
          onClose={() => {
            setShowReviewShare(false)
            void refetchReviewRelations()
          }}
        />
      )}

      {sitePreviewSession && sitePreviewSession === chat.sessionId && <PagePreviewDialog
        entryPath="/tools/fore-consult/preview?device=desktop"
        onClose={() => setSitePreviewSession(null)}
        returnFocus={() => composerMoreTrigger.current?.focus({ preventScroll: true })}
      />}
      {showSessionSites && chat.sessionId && (
        <SessionSitesDialog
          sessionId={chat.sessionId}
          onChanged={setLinkedSites}
          onClose={() => setShowSessionSites(false)}
        />
      )}
      {showSessionProjects && chat.sessionId && currentSession && (
        <SessionProjectDirectoriesDialog
          sessionId={chat.sessionId}
          primaryCwd={currentSession.cwd}
          onChanged={setLinkedProjectPaths}
          onClose={() => setShowSessionProjects(false)}
        />
      )}

      {/* PRD 文档快捷附加：搜索 PRD 澄清助手里的记录，把 PRD/开发文档内容附加进当前对话直接提问，
          不用用户自己去找文件——PRD/开发文档本来就是本系统自己管理的数据。 */}
      {showPrdAttach && chat.sessionId && (
        <PrdAttachPanel
          onPick={handlePrdAttach}
          onClose={() => setShowPrdAttach(false)}
        />
      )}

      {/* 我的提问：只列自己发的消息，支持搜索，点击滚到消息流对应位置并高亮——方便事后找回某个问答。
          目标消息若还没加载进 chat.items（分页更早历史），交给 pendingScroll 效果自动追加加载直到找到。 */}
      {showMsgNav && (
        <MessageNavPanel
          items={chat.items}
          onSelect={item => { setShowMsgNav(false); setSessionView('conversation'); setPendingScroll(item) }}
          onClose={() => setShowMsgNav(false)}
        />
      )}

      {/* 最新日志：后端内存缓冲（含透传的 sidecar 日志），排查时一键复制 */}
      {showLogs && <LogsPanel onClose={() => setShowLogs(false)} />}

      {/* 手势自检：逐步测试摄像头/模型/识别，区分 bug 还是模型/网络/权限问题 */}
      {showGestureDebug && <GestureDebugPanel onClose={() => setShowGestureDebug(false)} />}
      {showDebug && <DebugPanel onClose={() => setShowDebug(false)} />}

      {/* 一键重启：应用内弹层（移动端 window.prompt 不可用，必须用页面内输入框收 token） */}
      {restartOpen && <RestartDialog onClose={() => setRestartOpen(false)} />}

      {/* 同步空洞提示：断线较久时部分消息已被服务端缓冲淘汰，回放补不回 */}
      {viewMode === 'single' && chat.syncWarning && (
        <div className="flex items-start gap-2 border-b border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-200">
          <span className="flex-1">{chat.syncWarning}</span>
          <button
            type="button"
            onClick={chat.dismissSyncWarning}
            aria-label="关闭提示"
            className="shrink-0 rounded px-1.5 py-0.5 hover:bg-amber-200 dark:hover:bg-amber-800"
          >
            知道了
          </button>
        </div>
      )}

      {/* 主体：多会话分屏 / 单会话（左侧常驻会话导航 + 右侧消息流与输入） */}
      <div className={panel === 'new' ? 'hidden' : 'contents'}>
      {viewMode === 'multi' ? (
        <MultiSessionView
          sessionIds={multiIds}
          onExit={() => setViewMode('single')}
          onRemove={id => setMultiIds(prev => {
            const next = prev.filter(x => x !== id)
            if (next.length === 0) setViewMode('single')
            return next
          })}
        />
      ) : (
        <div className="flex min-h-0 min-w-0 flex-1">
          {/* 常驻会话导航（lg+ 显示，可折叠）：窄屏继续通过顶部「会话」入口切换，避免双侧栏挤压输入区 */}
          {railOpen ? (
            <aside data-focus-chrome className="cc-workspace-surface-solid hidden w-72 shrink-0 flex-col border-r border-[var(--color-border)] bg-[var(--color-background)] lg:flex">
              <div className="workspace-contextbar cc-chat-contextbar flex items-center gap-1 px-2">
                <span className="text-xs font-medium text-[var(--color-muted-foreground)]">AI 工作区</span>
                <button type="button" onClick={() => setPanel('new')} className="ml-auto rounded p-1 hover:bg-[var(--color-accent)]" aria-label="新建会话" title="新建会话">
                  <Plus className="size-4" />
                </button>
                <button type="button" onClick={() => setRailOpen(false)} className="rounded p-1 hover:bg-[var(--color-accent)]" aria-label="收起会话列表" title="收起">
                  <PanelLeftClose className="size-4" />
                </button>
              </div>
              <div className="scrollbar-autohide min-h-0 flex-1 overflow-y-auto">
                <RecentSessions currentSessionId={chat.sessionId} onSwitch={(id, hintRunning) => chat.switchTo(id, hintRunning)}
                  onShare={shareFromRow} onDuplicate={chat.duplicateSession} duplicatingSessionId={chat.duplicatingSessionId} />
                <SessionList
                  onShare={shareFromRow}
                  currentSessionId={chat.sessionId}
                  onSwitch={(id, hintRunning) => chat.switchTo(id, hintRunning)}
                  onDuplicate={chat.duplicateSession}
                  duplicatingSessionId={chat.duplicatingSessionId}
                />
              </div>
            </aside>
          ) : (
            <aside data-focus-chrome className="cc-workspace-surface-solid hidden w-8 shrink-0 flex-col border-r border-[var(--color-border)] bg-[var(--color-background)] lg:flex">
              <button
                type="button"
                onClick={() => setRailOpen(true)}
                className="workspace-contextbar cc-chat-contextbar flex w-full items-center justify-center text-[var(--color-muted-foreground)] hover:bg-[var(--color-accent)]"
                aria-label="展开会话列表"
                title="展开会话列表"
              >
                <PanelLeftOpen className="size-4" />
              </button>
            </aside>
          )}

          {/* 右侧：消息流 + 输入 */}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <SessionViewTabs desktopOnly view={sessionView} onSelect={setSessionView} hasSession={!!chat.sessionId}
              documentTitle={linkedPrd ? linkedPrd.title || '查看绑定文档' : undefined} siteCount={linkedSites.length}
              pendingReviewCount={reviewRelations && (reviewRelations.reviews.length > 0 || reviewRelations.pendingFeedback.length > 0)
                ? reviewRelations.pendingFeedback.length + pendingReviewTodoCount : undefined} />
            {chat.sessionId && sessionView !== 'supervision' && sessionView !== 'board' && sessionView !== 'autopilot' && (
              <div data-focus-chrome className={sessionView === 'conversation' ? 'hidden md:block' : undefined}>
              <SessionAutopilotStatus
                sessionId={chat.sessionId}
                projectRoot={currentSession?.cwd ?? ''}
                onOpenDashboard={openSupervision}
                agentRunning={chat.running}
                onSupplementSpec={changeId => {
                  const target = changeId ? `补齐 OpenSpec change ${changeId}` : '根据本会话最近的目标与规划创建对应的 OpenSpec change'
                  const prompt = `用户已确认${target}。先读取项目 openspec/config.yaml，核对已有规格、最近会话目标和未完成任务，只补用户已确认范围内的最小可用内容，复用现有文档。proposal 简述目标、范围和影响；delta specs 只写本次变化与必要验收场景；design 仅说明实际需要的实现决定、风险和验证；tasks 按可用功能组织，集中做最小充分验收，不按文件、接口或每个场景拆测试任务。保留现有权限、数据安全、必要主流程验证及人工事项。范围外扩展和新增安全能力须取得用户明确确认才可纳入规格或任务；可逆的暂定选择仅限已有范围内的实现细节。交付时按实际代码核对结构，无需为普通编码增加前置确认。运行规格严格校验。不要在这一轮执行代码任务或自行启动监督。已确认范围的规格补齐后结束本轮，Forge 会重新预检并按已确认的绑定继续。`
                  if (chat.running) chat.enqueue(prompt, undefined, '补齐自动推进规格')
                  else chat.send(prompt, undefined, '补齐自动推进规格')
                }}
              />
              </div>
            )}
            {/* 跨会话待确认放在统一 Context Strip 下方，避免提示出现时左右两列的顶线错位。 */}
            <div data-focus-chrome><PendingSessionsBanner
              sessions={chat.pendingSessions}
              currentSessionId={chat.sessionId}
              onGo={sid => chat.switchTo(sid)}
            /></div>
            <main className="cc-workspace-view flex min-h-0 min-w-0 flex-1 flex-col">
              <Suspense fallback={<div className="p-4 text-sm text-[var(--color-muted-foreground)]" role="status">{sessionView === 'conversation' ? '正在加载会话记录…' : '正在打开视图…'}</div>}>
              {sessionView === 'board' ? (
                <SessionBoard currentSessionId={chat.sessionId} onNewSession={() => { setSessionView('conversation'); setPanel('new') }} onOpenSession={(id, hintRunning) => {
                  chat.switchTo(id, hintRunning)
                  setSessionView('conversation')
                }} />
              ) : sessionView === 'supervision' ? (
                <AutopilotDashboard onBackToConversation={leaveSupervision} onOpenSession={(sessionId, changeId) => { setInspectedAutopilot({ sessionId, changeId }); chat.switchTo(sessionId); leaveSupervision(); setSessionView('autopilot_detail') }} />
              ) : chat.sessionId ? (
                sessionView === 'autopilot' ? (
                  <AutopilotDashboard onBackToConversation={leaveSupervision} initialScope="all" currentSessionId={currentSession?.id}
                    onOpenSession={(sessionId, changeId) => { setInspectedAutopilot({ sessionId, changeId }); chat.switchTo(sessionId); setSessionView('autopilot_detail') }} />
                ) : sessionView === 'autopilot_detail' ? (
                  <AutopilotProgressWorkspace key={`autopilot-${chat.sessionId}`} sessionId={chat.sessionId}
                    changeId={new URLSearchParams(location.search).get('changeId') ?? (inspectedAutopilot?.sessionId === chat.sessionId ? inspectedAutopilot.changeId : undefined)}
                    onOpenAll={() => setSessionView('autopilot')} onOpenConversation={leaveSupervision} />
                ) : sessionView === 'trajectory' ? (
                  <TrajectoryView
                    key={`trajectory-${chat.sessionId}`}
                    items={chat.items}
                    running={chat.running}
                    onLoadEarlier={handleLoadEarlier}
                    loadingEarlier={chat.historyLoading}
                    exhausted={chat.historyExhausted}
                  />
                ) : sessionView === 'communications' ? (
                  <SessionCommunicationWorkspace sessionId={chat.sessionId} sessionTitle={currentSession?.title || '当前会话'}
                    readOnly={planLocked} onReference={handleCommunicationReference}
                    initialRecordId={new URLSearchParams(location.search).get('sessionId') === chat.sessionId
                      ? new URLSearchParams(location.search).get('recordId') ?? undefined : undefined} />
                ) : sessionView === 'documents' && linkedPrd ? (
                  <SessionDocumentsWorkspace
                    key={`documents-${chat.sessionId}-${linkedPrd.id}`}
                    session={linkedPrd}
                    onManage={() => setShowPrdLink(true)}
                    onOpenSource={() => navigate(`/tools/prd-clarify?viewSession=${encodeURIComponent(linkedPrd.id)}`)}
                  />
                ) : sessionView === 'sites' ? (
                  <SessionSitesWorkspace
                    key={`sites-${chat.sessionId}`}
                    sessionId={chat.sessionId}
                    onChanged={setLinkedSites}
                  />
                ) : sessionView === 'usage' ? (
                  <UsageWorkspace session={sessionUsage} quotaContext={currentSession ? { ...currentSession, model: chat.currentModel } : undefined} quotaSessions={sessions} engineCatalog={engineCatalogQuery.data} />
                ) : sessionView === 'review' && reviewRelations ? (
                  <ReviewWorkspace
                    relation={reviewRelations}
                    feedbackBusy={reviewFeedbackBusy}
                    feedbackError={reviewFeedbackError}
                    onOpenSession={chat.switchTo}
                    onChanged={() => refetchReviewRelations()}
                    onApplyFeedbacks={applyReviewFeedbacks}
                    onDismissFeedback={dismissReviewFeedback}
                  />
                ) : (
                  <MessageList
                    showUserAuthors={currentSession?.shared}
                    ref={messageListRef}
                    renderAssistantAction={!reviewOnlySession && !mockMode && chat.sessionId ? item => (
                      <button type="button" className="min-h-11 px-2 text-xs text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)] disabled:opacity-40"
                        disabled={chat.running || !item.text.trim()} onClick={event => {
                          planReviewTrigger.current = event.currentTarget
                          setPlanReviewEntry({ sessionId: chat.sessionId!, initial: { id: item.id, text: item.text } })
                        }}>多引擎评审</button>
                    ) : undefined}
                    sessionKey={chat.sessionId ?? undefined}
                    items={chat.items}
                    running={chat.running}
                    onLoadEarlier={handleLoadEarlier}
                    onLoadLatest={handleLoadLatest}
                    loadingEarlier={chat.historyLoading}
                    exhausted={chat.historyExhausted}
                    loadEarlierError={chat.historyError}
                    onFork={chat.multiEngine ? undefined : chat.forkSession}
                    engineLabel={engineDisplayName(chat.currentEngine, chat.currentProviderKind)}
                    onCleanRetry={chat.cleanRetry}
                    onNewSession={currentSession ? handleNewSession : undefined}
                    turnTokens={chat.turnTokens}
                    connState={chat.state}
                    showRunningFooter={false}
                    mobileWorkspace
                    executionInDock={!focus.focused}
                    recoveryActions={!reviewOnlySession && !planLocked ? {
                      onDraft: text => {
                        setDraft(current => current.trim() ? `${current}\n\n${text}` : text)
                        taRef.current?.focus()
                      },
                      onContinue: () => {
                        if (sessionRuntime.data?.canSend && !chat.running && !chat.pending && chat.state === 'ready') {
                          chat.send('请核对上一轮任务的实际进度，继续处理尚未完成的部分，不重复已完成的操作；保持原权限边界。')
                        }
                      },
                      onConfigure: () => {
                        setMoreOpen(false)
                        setSessionConfigOpen(true)
                        if (currentSession?.engine === 'codex' && currentSession.providerKind !== 'thirdParty') {
                          void codexHomesQuery.refetch()
                        }
                      },
                      onNewSession: currentSession ? handleNewSession : undefined,
                      canContinue: sessionRuntime.data?.canSend === true && !chat.running && !chat.pending && chat.state === 'ready',
                      canCompact: chat.slashCommands.includes('compact'),
                    } : undefined}
                  />
                )
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-[var(--color-muted-foreground)]">
                  {newSessionCreateError && panel !== 'new' ? <p role="alert">{newSessionCreateError}</p>
                    : <p>{newSessionCreating ? '正在等待会话创建确认…' : '选一个历史会话，或新建一个开始对话'}</p>}
                  <Button size="lg" className="shadow-md" onClick={() => setPanel('new')}>
                    <Plus className="size-4" /> 新建会话
                  </Button>
                </div>
              )}
              </Suspense>
            </main>

            {/* 底部只常驻执行摘要与输入；详情及诊断按需打开。 */}
            {chat.sessionId && sessionView !== 'supervision' && sessionView !== 'board' && (
              <ComposerFileDropZone sessionId={chat.sessionId} onFiles={handleFiles}
                disabledReason={planLocked ? '当前会话已锁定，请恢复后再上传附件' : attachments.length + uploading >= MAX_ATTACHMENTS ? `每条消息最多 ${MAX_ATTACHMENTS} 个附件，请移除附件或分批发送` : undefined}
                className="cc-focus-composer cc-desktop-composer cc-workspace-surface border-t border-[var(--color-border)] bg-[var(--color-background)] pb-[env(safe-area-inset-bottom)] md:pb-0">
          <div><MobileAgentDock
            key={chat.sessionId}
            status={{ workspace: true, sessionId: chat.sessionId, items: chat.items, running: chat.running, queueCheck: chat.queueCheck,
              runtimeRevision: chat.runtimeRevision, pending: chat.pending,
              engineLabel: engineDisplayName(chat.currentEngine, chat.currentProviderKind),
              turnTokens: chat.turnTokens, connState: chat.state, backgroundTasks: chat.backgroundTasks,
              usage: sessionUsage, usageLoading: sessionUsage == null && Boolean(usageSid),
              onOpenUsage: () => setShowUsage(true), onOpenTrajectory: () => setSessionView('trajectory'),
              onOpenSessionList: () => setSessionView('board'),
              onInterrupt: chat.interrupt, interrupting: chat.interrupting,
              onOpenSupervision: () => setSessionView('autopilot'),
              onSwitchSession: (id, hintRunning) => chat.switchTo(id, hintRunning) }}
            queue={{ items: chat.queued,
              pausedReason: chat.queuePausedReason,
              waitingReason: chat.backgroundTasks.length > 0 && chat.queued.length > 0 ? '后台任务仍在执行，结束后继续处理队列。' : null,
              canSendNow: !chat.running && !chat.pending && chat.backgroundTasks.length === 0,
              onSendNow: chat.sendQueuedNow, onRemove: chat.removeQueued, onEdit: chat.editQueued, onStop: chat.stopQueued, onPause: chat.pauseQueued, onClear: chat.clearQueued }}
            voiceEnabled={nativeCallEligible && !nativeCallActive && !composerVoiceActive} voiceDisabled={nativeCallDisabled}
            onStartVoice={() => nativeVoiceControlRef.current?.start()}
            storage={<CurrentSessionStorage session={currentSession} compact />}
            diagnostics={<Suspense fallback={<p role="status" className="text-xs">正在加载诊断…</p>}>
              <SessionRuntimeHealth sessionId={chat.sessionId} running={chat.running} runtimeRevision={chat.runtimeRevision} onRecover={chat.resumeCurrent} />
              <SessionSummaryBar usage={sessionUsage} loading={sessionUsage == null && Boolean(usageSid)} running={usageRunning} onOpenDetails={() => setShowUsage(true)} />
              {chat.currentProviderKind === 'thirdParty' && <ProviderDiagPanel providerKind={chat.currentProviderKind}
                providerBaseUrl={chat.currentProviderBaseUrl} currentModel={chat.currentModel} diag={chat.providerDiag} compact />}
              {chat.currentEngine === 'deepseekHarness' && <p className="px-3 py-2 text-xs text-[var(--color-muted-foreground)]"
                title={currentEngineCatalogEntry?.probe.detail ?? 'DeepSeek Harness Runtime 握手已通过'}>
                实验 · SDK JSON-RPC{currentEngineCatalogEntry?.probe.runtimeVersion ? ` · ${currentEngineCatalogEntry.probe.runtimeVersion}` : ''}
              </p>}
            </Suspense>}
          /></div>
          {nativeCallEligible && (
            <div data-focus-chrome><NativeVoiceControl sessionId={chat.sessionId} transport={chat.voiceTransport}
              connected={chat.state === 'ready'} disabled={planLocked || composerVoiceActive || chat.engineSwitching}
              busy={chat.running} mobileDisclosure hideIdle onActiveChange={setNativeCallActive}
              onReturnFocus={() => taRef.current?.focus()} controlRef={nativeVoiceControlRef} /></div>
          )}
          <AttachmentChips
            items={attachments}
            uploading={uploading}
            error={attachmentUploadError}
            onDismissError={clearAttachmentUploadError}
            onRemove={id => setAttachments(prev => {
              const t = prev.find(a => a.id === id)
              if (t?.previewUrl) URL.revokeObjectURL(t.previewUrl)
              return prev.filter(a => a.id !== id)
            })}
          />
          {showSlash && (
            <SlashCommandMenu commands={slashFiltered} activeIndex={slashActive} onPick={pickSlash} />
          )}
          <ProjectMentionMenu
            open={projectMention.open}
            references={projectMention.references}
            activeIndex={projectMention.activeIndex}
            loading={projectMention.loading}
            warning={projectMention.warning}
            actionError={projectMention.actionError}
            busyKey={projectMention.busyKey}
            className="mx-3 mb-1"
            onPick={reference => { void projectMention.pickReference(reference) }}
          />
          <SessionPlanLockNotice session={currentSession} />
          {chat.multiEngine && mobileLayout && !composerVoiceActive && (
            <div className="cc-mobile-engine-bar mx-3 mt-0.5 flex min-w-0 items-center justify-between gap-2">
              {engineOptions}
              <span className="max-w-[30%] shrink-0 truncate text-xs text-[var(--color-muted-foreground)]">
                {chat.engineSwitching ? '正在切换…' : engineName(chat.currentEngine)}
              </span>
            </div>
          )}
          <div data-expanded={composerExpanded} data-voice-active={composerVoiceActive} className="cc-inline-composer mobile-composer-card mx-2 my-1 grid min-h-[4.5rem] min-w-0 grid-cols-[minmax(0,1fr)_auto_auto] grid-rows-[auto_2.5rem] items-center gap-x-1 gap-y-0.5 rounded-xl border border-[var(--color-border)] bg-[var(--color-background)] px-2 py-0.5 focus-within:border-[var(--color-ring)] focus-within:ring-1 focus-within:ring-[var(--color-ring)] md:mx-3 md:my-2 md:min-h-[5rem] md:grid-rows-[auto_2rem] md:gap-x-2 md:px-3 md:py-2">
            <div className="cc-composer-tools col-start-1 row-start-2 flex min-w-0 items-center gap-1">
            {!mobileLayout && engineOptions}
            {/* 微信式「+ 更多功能」：附件 / 指令收纳其中 */}
            <div className="cc-composer-more relative">
              <Button
                ref={composerMoreTrigger}
                variant="ghost"
                size="icon"
                className="max-md:size-8"
                disabled={planLocked}
                onClick={() => { setMoreOpen(o => !o); setCmdMenuOpen(false) }}
                aria-label="更多功能"
                aria-expanded={moreOpen}
                aria-controls="composer-more-actions"
                title="更多功能（附件 / 指令 / 规格文档 / 站点预览）"
              >
                <Plus className={`size-5 transition-transform${moreOpen ? ' rotate-45' : ''}`} />
              </Button>
              {moreOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => { setMoreOpen(false); composerMoreTrigger.current?.focus() }} />
                  <div id="composer-more-actions" role="group" aria-label="消息附加功能" className="absolute bottom-full left-0 z-20 mb-2 max-h-[60dvh] w-64 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border bg-[var(--color-card)] p-2 shadow-sm">
                    <div className="grid grid-cols-3 gap-1">
                      {/* 保留可见的浏览器原生按钮，不依赖透明覆盖层、标签转发或脚本唤起。 */}
                      <div className="col-span-3 mb-1 space-y-1 border-b pb-2">
                        {[{ label: '照片', name: '选择照片', accept: 'image/*' }, { label: '文件', name: '添加附件', accept: undefined }].map(picker => (
                          <label key={picker.name} className="flex min-h-11 min-w-0 items-center gap-2 px-1 text-xs">
                            <span className="shrink-0">{picker.label}</span>
                            <input
                              aria-label={picker.name}
                              type="file"
                              accept={picker.accept}
                              multiple
                              className="block min-h-11 w-full min-w-0 text-xs file:mr-2 file:min-h-11 file:cursor-pointer file:rounded-md file:border file:border-[var(--color-border)] file:bg-[var(--color-background)] file:px-3 file:text-[var(--color-foreground)] focus-visible:outline-2 focus-visible:outline-[var(--color-ring)] disabled:opacity-50"
                              disabled={planLocked || attachments.length + uploading >= MAX_ATTACHMENTS}
                              onChange={event => {
                                const files = Array.from(event.currentTarget.files ?? [])
                                event.currentTarget.value = ''
                                if (!files.length) return
                                void handleFiles(files)
                                setMoreOpen(false)
                              }}
                            />
                          </label>
                        ))}
                      </div>
                      {/* 指令：打开斜杠命令菜单 */}
                      <button
                        type="button"
                        disabled={planLocked}
                        onClick={() => { setMoreOpen(false); setCmdMenuOpen(true) }}
                        className="flex flex-col items-center gap-1.5 rounded-lg p-2.5 text-xs hover:bg-[var(--color-accent)]"
                      >
                        <Slash className="size-5 text-[var(--color-primary)]" />
                        指令
                      </button>
                      {/* PRD 文档：搜索 PRD 澄清助手里的记录，一键附加 PRD/开发文档内容，不用自己去找文件 */}
                      <button
                        type="button"
                        disabled={planLocked || attachments.length + uploading >= MAX_ATTACHMENTS}
                        onClick={() => { setMoreOpen(false); setShowPrdAttach(true) }}
                        className={`flex flex-col items-center gap-1.5 rounded-lg p-2.5 text-xs hover:bg-[var(--color-accent)]${planLocked || attachments.length + uploading >= MAX_ATTACHMENTS ? ' pointer-events-none opacity-50' : ''}`}
                      >
                        <FileText className="size-5 text-[var(--color-primary)]" />
                        规格文档
                      </button>
                      <button type="button" disabled={!chat.sessionId} onClick={() => {
                        setMoreOpen(false); setCmdMenuOpen(false); setSitePreviewSession(chat.sessionId)
                      }} className="flex min-h-11 flex-col items-center gap-1.5 rounded-lg p-2.5 text-xs hover:bg-[var(--color-accent)] disabled:opacity-50">
                        <Globe2 className="size-5 text-[var(--color-primary)]" />站点预览
                      </button>
                    </div>
                    {chat.sessionId && !reviewOnlySession && !mockMode && (
                      <div className="mt-1 border-t pt-1">
                        <button
                          type="button"
                          disabled={planLocked}
                          onClick={() => { setMoreOpen(false); setCmdMenuOpen(false); openLatestPlanReview(composerMoreTrigger.current) }}
                          className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-[var(--color-accent)] disabled:opacity-50"
                        >
                          <ListChecks aria-hidden="true" className="size-4 text-[var(--color-primary)]" />
                          <span className="min-w-0 flex-1 truncate">多引擎方案评审</span>
                          {!mobileLayout && <kbd className="rounded border px-1 py-0.5 text-[10px] text-[var(--color-muted-foreground)]">Alt+Shift+R</kbd>}
                        </button>
                        <button
                          type="button"
                          disabled={planLocked}
                          onClick={() => { setMoreOpen(false); setCmdMenuOpen(false); openProposalSynthesis(composerMoreTrigger.current) }}
                          className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-[var(--color-accent)] disabled:opacity-50"
                        >
                          <Sparkles aria-hidden="true" className="size-4 text-[var(--color-primary)]" />
                          <span className="min-w-0 flex-1 truncate">多引擎独立出方案</span>
                          {!mobileLayout && <kbd className="rounded border px-1 py-0.5 text-[10px] text-[var(--color-muted-foreground)]">Alt+Shift+P</kbd>}
                        </button>
                      </div>
                    )}
                    {mobileLayout && <div className="mt-1 border-t pt-1">
                      <button type="button" disabled={planLocked || composerVoiceActive} onClick={() => {
                        setComposerExpanded(value => !value); setMoreOpen(false)
                        requestAnimationFrame(() => taRef.current?.focus({ preventScroll: true }))
                      }} className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-[var(--color-accent)] disabled:opacity-50">
                        <Maximize2 aria-hidden="true" className="size-4" />{composerExpanded ? '收起输入' : '展开输入'}
                      </button>
                      <div ref={setSessionConfigTarget} />
                      <button type="button" disabled={planLocked} onClick={() => {
                        setMoreOpen(false); setCmdMenuOpen(false); projectMention.togglePicker()
                      }} className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-[var(--color-accent)] disabled:opacity-50">
                        <AtSign aria-hidden="true" className="size-4 text-[var(--color-muted-foreground)]" />引用项目或规格
                      </button>
                    </div>}
                  </div>
                </>
              )}
              {cmdMenuOpen && (
                <CommandMenu
                  commands={chat.slashCommands}
                  models={chat.models}
                  currentModel={chat.currentModel}
                  engine={chat.currentEngine}
                  onClose={() => setCmdMenuOpen(false)}
                  onPickCommand={cmd => { setDraft('/' + cmd + ' '); setCmdMenuOpen(false) }}
                  onPickAssistant={prompt => { setDraft(prompt); setCmdMenuOpen(false) }}
                  onPickModel={value => { chat.setModel(value); setCmdMenuOpen(false) }}
                  onRefreshModels={chat.refreshModels}
                  modelsRefreshing={chat.modelsRefreshing}
                />
              )}
            </div>
            {!mobileLayout && <ProjectMentionButton
              active={projectMention.open}
              className="max-md:size-8"
              disabled={planLocked}
              onToggle={() => {
                setMoreOpen(false)
                setCmdMenuOpen(false)
                projectMention.togglePicker()
              }}
            />}
            {mobileLayout && composerTextarea}
            <div className="cc-composer-voice flex min-w-0 items-center" hidden={mobileLayout && !composerVoiceActive && (!!draft.trim() || attachments.length > 0 || uploading > 0)}>
            {nativeCallEligible && !nativeCallActive && !composerVoiceActive && (
              <Button type="button" variant="ghost" size="icon" className="shrink-0 max-md:size-11"
                aria-label="实时语音通话" title={nativeCallReason ?? '实时语音通话'}
                disabled={Boolean(nativeCallReason)} onClick={() => {
                  setMoreOpen(false)
                  nativeVoiceControlRef.current?.start()
                }}>
                <Phone aria-hidden="true" className="size-4" />
              </Button>
            )}
            <VoiceInputButton
              key={`${chat?.sessionId}:${chat?.currentEngine}:${currentSession?.codexHome ?? ''}`}
              codexSessionId={chat?.currentEngine === 'codex' ? chat.sessionId ?? '' : undefined}
              className="max-md:size-11"
              onActiveChange={setComposerVoiceActive}
              onIdleActivate={() => setMoreOpen(false)}
              disabled={planLocked || nativeCallActive}
              onText={t => setDraft(d => d.trim() ? `${d} ${t}` : t)}
            />
            </div>
            </div>
            <SessionConfigSheet
              open={sessionConfigOpen}
              onOpenChange={setSessionConfigOpen}
              summary={sessionConfigSummary}
              compactSummary={sessionConfigCompactSummary}
              disabled={planLocked}
              triggerContainer={mobileLayout ? sessionConfigTarget : undefined}
              onOpen={() => {
                setMoreOpen(false)
                if (currentSession?.engine === 'codex' && currentSession.providerKind !== 'thirdParty') {
                  void codexHomesQuery.refetch()
                }
              }}
              onReturnFocus={mobileLayout ? () => composerMoreTrigger.current?.focus() : undefined}
              quickSelection={!reviewOnlySession && chat.currentEngine === 'codex' && chat.currentProviderKind !== 'thirdParty'
                ? onCustom => <CodexQuickPicker key={chat.sessionId} models={chat.models} model={chat.currentModel}
                    effort={chat.codexReasoningEffort} speed={chat.codexSpeed} refreshing={chat.modelsRefreshing} disabled={planLocked}
                    onCustom={onCustom} onApply={preset => {
                      if (preset.model !== chat.currentModel) chat.setModel(preset.model)
                      chat.setCodexOptions(preset.effort, codexSpeedSupported(preset.catalogModel, chat.codexSpeed) ? chat.codexSpeed : 'default')
                    }} /> : undefined}
            >
              {!reviewOnlySession && supportsModelCatalog && <section className="space-y-3">
                <h3 className="text-sm font-semibold">模型配置 · {currentEngineLabel}</h3>
                {chat.running && <p role="status" className="text-xs leading-relaxed text-[var(--color-muted-foreground)]">
                  {activeModelLabel ? `本轮请求：${activeModelLabel}；实际参数受引擎限制。` : '本轮请求参数尚未回传。'} 以下选择用于下一轮。
                </p>}
                <ModelConfigurationPicker
                  engine={chat.currentEngine} engineLabel={currentEngineLabel} models={chat.models}
                  model={chat.currentModel} selection={modelSelection}
                  gateway={chat.currentProviderKind === 'thirdParty' && supportsSessionProvider(chat.currentEngine)}
                  disabled={planLocked || chat.state !== 'ready'} refreshing={chat.modelsRefreshing} onRefresh={chat.refreshModels}
                  onChange={(model, adjusted) => {
                    chat.setModel(model)
                    if (!adjusted) return
                    if (chat.currentEngine === 'claude') chat.setClaudeOptions({ effort: adjusted.effort as ClaudeEffort, ultracode: adjusted.ultracode })
                    else if (chat.currentEngine === 'codex') chat.setCodexOptions(adjusted.effort as CodexReasoningEffort, adjusted.speed)
                  }}
                  onEffortChange={effort => {
                    if (chat.currentEngine === 'claude') chat.setClaudeOptions({ ...claudeOptions, effort: effort as ClaudeEffort })
                    else if (chat.currentEngine === 'codex') chat.setCodexOptions(effort as CodexReasoningEffort, chat.codexSpeed)
                  }}
                  onSpeedChange={speed => chat.setCodexOptions(chat.codexReasoningEffort, speed)}
                  onResetClaudeOptions={() => chat.setClaudeOptions({ ...claudeOptions, effort: 'auto' })}
                />
              </section>}
              {!reviewOnlySession && !supportsModelCatalog && <p className="text-xs text-[var(--color-muted-foreground)]">
                {currentEngineCatalogEntry ? '当前引擎未提供模型目录。' : <>引擎能力尚未核验。<button type="button" className="underline" onClick={() => void engineCatalogQuery.refetch()}>重新检测</button></>}
              </p>}
              <section className="space-y-2 border-t pt-3">
                <h3 className="text-sm font-semibold">执行权限</h3>
                {reviewOnlySession
                  ? <span className="text-sm text-emerald-700 dark:text-emerald-300">仅计划评审</span>
                  : <ModeSwitch engine={chat.currentEngine} mode={chat.mode} onChange={chat.setMode} disabled={planLocked} inlineConfirmation inlineSelection />}
              </section>
              {!reviewOnlySession && (supportsSessionProvider(chat.currentEngine) || chat.currentEngine === 'codex'
                || chat.currentEngine === 'claude') && (
                <details className="border-t pt-3">
                  <summary className="cursor-pointer text-sm font-medium">高级设置</summary>
                  <div className="mt-3 space-y-3">
                    {!chat.multiEngine && supportsSessionProvider(chat.currentEngine) && <ProviderSwitch
                      engine={chat.currentEngine} providerKind={chat.currentProviderKind} providerBaseUrl={chat.currentProviderBaseUrl}
                      onSwitch={chat.switchProvider} onPickModel={chat.setModel} disabled={planLocked} hideManage inlineSelection />}
                    {chat.currentEngine === 'codex' && currentSession?.engine === 'codex' && currentSession.providerKind !== 'thirdParty' && <CodexAuthDirectory
                      current={currentSession.codexHome} homes={availableCodexHomes}
                      loading={codexHomesQuery.isPending || codexHomesQuery.isFetching} disabled={planLocked}
                      onChange={codexHome => chat.duplicateSession(currentSession.id, codexHome, buildCodexAuthHandoff({
                        items: chat.items, sourceHome: currentSession.codexHome, targetHome: codexHome, cwd: currentSession.cwd,
                      }))} />}
                    {chat.currentEngine === 'claude' && <ClaudeUltracodeOption options={claudeOptions}
                      disabled={planLocked || chat.state !== 'ready'} onChange={chat.setClaudeOptions} />}
                    {supportsSessionProvider(chat.currentEngine) && <div className="md:hidden"><ProviderDiagPanel
                      providerKind={chat.currentProviderKind} providerBaseUrl={chat.currentProviderBaseUrl}
                      currentModel={chat.currentModel} diag={chat.providerDiag} compact /></div>}
                  </div>
                </details>
              )}
            </SessionConfigSheet>
            {!mobileLayout && composerTextarea}
            {mobileLayout ? (
              !composerVoiceActive && (!!draft.trim() || attachments.length > 0 || uploading > 0) && (canInsertRunningMessage ? (
                <MobileRunningSend canSteer mobileTriggerClassName="cc-composer-send size-11 shrink-0 px-0"
                  disabled={planLocked || chat.engineSwitching || uploading > 0}
                  onSteer={() => submit('steer')} onEnqueue={() => submit('queue')} onReturnFocus={() => taRef.current?.focus()} />
              ) : <Button
                size="icon" className="cc-composer-send size-11 shrink-0 px-0"
                aria-label={shouldQueueMessage ? '加入待发送队列' : '发送'}
                disabled={planLocked || chat.engineSwitching || uploading > 0 || (!draft.trim() && attachments.length === 0)}
                onClick={() => submit(shouldQueueMessage ? 'queue' : undefined)}><Send className="size-4" /></Button>)
            ) : shouldQueueMessage ? (
              <div className="cc-composer-send col-start-3 row-start-2 flex shrink-0 gap-1">
                {chat.running && <Button variant="outline" size="icon" className="size-9 max-md:size-10 px-0" onClick={chat.interrupt} disabled={chat.interrupting}
                  aria-label={chat.interrupting ? '正在中断' : '中断'} title={chat.interrupting ? '正在校正会话状态' : '中断'}>
                  {chat.interrupting ? <Loader2 className="size-4 animate-spin" /> : <Square className="size-4" />}
                </Button>}
                <MobileRunningSend canSteer={canInsertRunningMessage}
                  desktop={!mobileLayout}
                  disabled={planLocked || chat.engineSwitching || uploading > 0 || (!draft.trim() && attachments.length === 0)}
                  onSteer={() => submit('steer')} onEnqueue={() => submit('queue')} onReturnFocus={() => taRef.current?.focus()} />
              </div>
            ) : (
              <Button
                size="icon"
                className="cc-composer-send col-start-3 row-start-2 size-9 max-md:size-10 px-0"
                onClick={() => submit()}
                disabled={planLocked || chat.engineSwitching || uploading > 0 || (!draft.trim() && attachments.length === 0)}
                aria-label="发送"
              >
                <Send className="size-4" />
              </Button>
            )}
          </div>
        </ComposerFileDropZone>
            )}
          </div>
          {/* PC 端右侧文件树栏（类 Codex）：与聊天并排；移动端改用上方顶部折叠条 */}
          {panel === 'filetree' && chat.sessionId && (
            <div className="hidden shrink-0 md:flex">
              <FileTreePanel sessionId={chat.sessionId} onClose={() => setPanel('none')} variant="side" onAddToChat={p => setDraft(d => d.trim() ? `${d} ${p}` : p)} />
            </div>
          )}
        </div>
      )}

      {/* 本地用量弹层 */}
      </div>
      {viewMode === 'single' && panel !== 'new' && chat.sessionId && sessionView !== 'communications' && <SessionCommunicationDock
        key={`${communicationUser}:${chat.sessionId}`} sessionId={chat.sessionId}
        sessionTitle={currentSession?.title || '当前会话'} readOnly={planLocked}
        onReference={handleCommunicationReference} />}
      {showUsage && <Suspense fallback={null}><UsagePanel onClose={() => setShowUsage(false)} session={sessionUsage} quotaContext={currentSession ? { ...currentSession, model: chat.currentModel } : undefined} quotaSessions={sessions} engineCatalog={engineCatalogQuery.data} /></Suspense>}

      {/* 可视化决策弹窗（仅单会话视图；分屏下各块自管弹窗） */}
      {viewMode === 'single' && pending?.kind === 'permission' && (
        <PermissionDialog
          toolName={pending.toolName}
          input={pending.input}
          onAllow={() => chat.decide({ type: 'decision', reqId: pending.reqId, behavior: 'allow' })}
          onDeny={() => chat.decide({ type: 'decision', reqId: pending.reqId, behavior: 'deny' })}
        />
      )}
      {viewMode === 'single' && pending?.kind === 'question' && (
        <QuestionDialog
          questions={pending.questions}
          onCancel={() => chat.decide({ type: 'decision', reqId: pending.reqId, behavior: 'deny' })}
          onSubmit={answers => chat.decide({ type: 'decision', reqId: pending.reqId, behavior: 'allow', answers })}
        />
      )}
    </div>
  )
}

function TabBtn({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        'rounded-t-md px-3 py-1.5 text-sm ' +
        (active ? 'border-b-2 border-[var(--color-primary)] font-medium' : 'text-[var(--color-muted-foreground)]')
      }
    >
      {children}
    </button>
  )
}
