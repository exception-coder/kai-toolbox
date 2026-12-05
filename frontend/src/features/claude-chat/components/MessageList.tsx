import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { readingChangeEvent, useReadingDensity, useReadingFont } from '../lib/workspacePreferences'
import { attachmentRequestUrl } from '../lib/attachmentAccess'
import { Virtuoso } from 'react-virtuoso'
import { LATEST_BOTTOM_TOLERANCE_PX, useLatestMessageNavigation } from '../hooks/useLatestMessageNavigation'
import { TurnChangesDialog } from './changes/TurnChangesDialog'
import { AlertTriangle, ArrowDown, Bot, Check, CircleX, Coins, Database, FileImage, FilePenLine, FileText, FolderOpen, GitBranch, ListTodo, Route, Shrink, Terminal, Timer, Wifi } from 'lucide-react'
import { cn } from '@/lib/utils'
import { MarkdownCardDialog } from '@/features/markdown-card/public-api/dialog'
import type { ChatItem, ConnState } from '../types'
import { abbr, cacheHitRate, fmtMs, formatTime, parseUsage } from '../lib/metrics'
import { setHideToolCalls, useHideToolCalls } from '../lib/toolVisibilityPref'
import { ToolCallBubble } from './ToolCallBubble'
import { Markdown } from './Markdown'
import { AssistantReply } from './messages/AssistantReply'
import { TurnResultDetails } from './messages/TurnResultDetails'
import { TurnFailureRecovery, type TurnRecoveryActions } from './messages/TurnFailureRecovery'
import { CrossEngineReviewRow } from './messages/CrossEngineReviewRow'
import { crossEngineReviewRows, reviewToolId } from '../lib/crossEngineReview'
import { latestSettledResult, resultFailure, turnResultLabel } from '../lib/turnFailure'
import { MessageCopyButton as CopyButton } from './MessageCopyButton'
import { MessageImage } from './messages/MessageImage'
import { ImageLightbox } from './ImageLightbox'
import { MessageSendRecords } from './MessageSendRecords'
import { ThinkingIndicator, type ActiveTask } from './ThinkingIndicator'
import { EngineIcon, engineIdFromDisplayName } from './EngineIcon'
import { engineName } from './chatStatus'
import { useMobileViewport } from '../hooks/useMobileViewport'
import { SharedMemberAvatar } from './SharedMemberAvatar'
import { isExecutionDetail, isRoutineExecution } from '../lib/mobileExecutionPresentation'
import * as Popover from '@radix-ui/react-popover'
import { useFullscreenPortalContainer } from '@/lib/fullscreen-portal'
import '../styles/mobile-workspace.css'
import '../styles/message-hierarchy.css'

interface Props {
  recoveryActions?: TurnRecoveryActions
  items: ChatItem[]
  running: boolean
  /** 用户点击顶部入口加载更早一页 */
  onLoadEarlier?: () => void
  /** 空闲或恢复连接时更新最近页；实时输出中直接定位，避免滞后历史覆盖。 */
  onLoadLatest?: () => Promise<boolean | null>
  /** 正在加载更早 */
  loadingEarlier?: boolean
  /** 已无更早历史 */
  exhausted?: boolean
  /** 最近一次历史分页错误；展示为原位重试入口。 */
  loadEarlierError?: string | null
  /** 从某条 AI 回答处分叉新会话（Claude message UUID / Codex turn ID） */
  onFork?: (forkAnchor: string) => void
  /** 引擎展示名（Claude / Codex），用于「正在思考」文案 */
  engineLabel?: string
  /** QUERY_FAILED/No conversation found 时在同目录新建会话。 */
  onNewSession?: () => void
  /** 清理异常并继续：坏 thinking 块等毒化会话、每轮都报错时，分叉到出错前并续上。 */
  onCleanRetry?: () => void
  /** 本轮进行中的实时输出 token 数，显示在「进行时」指示器上（0=不显示）。 */
  turnTokens?: number
  /** WS 连接状态：非 ready 时「进行时」指示器改显示「连接中断，重连中」，避免误导为 AI 在思考。 */
  connState?: ConnState
  /** 会话标识：用于会话切换时重置虚拟列表内部状态（滚动位置/反向分页游标等），
   *  不传则退化为不区分会话（分屏/悬浮窗按各自的 sessionId 传，主视图按 chat.sessionId 传）。 */
  sessionKey?: string
  /** 输入区已经提供常驻作业条时关闭列表 Footer，避免同一状态重复展示。 */
  showRunningFooter?: boolean
  /** 主 Coding 工作区：正常执行与指标在 Dock / 轮次详情，手机另收敛阅读布局。 */
  mobileWorkspace?: boolean
  /** 当前轮终态与技术事件由已挂载的 Dock 承载；其他嵌入场景保留原入口。 */
  executionInDock?: boolean
  /** 特定场景覆盖 AI 头像；加载失败自动回退引擎图标。 */
  assistantAvatarUrl?: string
  assistantAvatarAlt?: string
  /** 公开评审页为业务人员消息补充轻量分类标记。 */
  getUserMessageBadge?: (item: Extract<ChatItem, { kind: 'user' }>) => UserMessageBadge | null
  renderAssistantAction?: (item: Extract<ChatItem, { kind: 'assistant' }>) => ReactNode
  copyOnly?: boolean
  showUserAuthors?: boolean
  showExecutionDetails?: boolean
}

interface UserMessageBadge {
  label: string
  tone: 'primary' | 'muted' | 'warning'
  title?: string
}

/** 供外部（如「我的提问」导航面板）滚到指定消息并短暂高亮，方便一眼找到目标气泡。 */
export interface MessageListHandle {
  /** Preserve a visible message and its offset across a presentation-only layout change. */
  captureReadingPosition: () => () => void
  scrollToItem: (id: string) => void
  /** 滚到当前已加载的最早一条（index 0）。调用方需先自行把历史加载到头（exhausted），
   *  本方法本身不触发加载——「已加载的最早」和「整个会话的第一条」是否等价取决于调用方。 */
  scrollToStart: () => void
}

/** 反向分页起始游标：足够大，保证翻多少页历史都不会减到负数。 */
const FIRST_ITEM_INDEX_START = 100_000_000

/** 只在已经贴底时才跟随新内容自动滚动（'auto'=瞬间贴底，不用 'smooth' 避免流式逐字滚动动画抖动）。 */
function followOutput(isAtBottom: boolean): 'auto' | false {
  return isAtBottom ? 'auto' : false
}

/** 传给 Header/Footer 的高频变化值（流式输出期间 turnTokens 几乎每个 delta 都变）——
 *  必须走 virtuoso 的 context 机制而不是闭包 + useMemo 依赖，否则每次变化都会让
 *  components.Header/Footer 拿到"新的组件类型"，被 React 整个卸载重挂载一次，
 *  白白丢一次 ThinkingIndicator 的挂载态、还多做一次浏览器渲染。 */
interface ListContext {
  loadingEarlier: boolean
  exhausted: boolean
  loadEarlierError: string | null
  onLoadEarlier?: () => void
  itemCount: number
  running: boolean
  engineLabel: string
  turnTokens: number
  connState: ConnState
  activeTask: ActiveTask | null
}

function ListHeader({ context }: { context?: ListContext }) {
  if (!context) return null
  return (
    <div className="cc-message-history flex min-h-9 items-center justify-center py-1.5 text-xs text-[var(--color-muted-foreground)]">
      {!context.exhausted && context.onLoadEarlier && (
        <button
          type="button"
          disabled={context.loadingEarlier}
          onClick={context.onLoadEarlier}
          className={cn(
            'rounded-md px-2.5 py-1 transition-colors hover:bg-[var(--color-muted)] hover:text-[var(--color-foreground)] disabled:cursor-wait disabled:opacity-60',
            context.loadEarlierError && 'text-[var(--color-destructive)] hover:text-[var(--color-destructive)]',
          )}
        >
          {context.loadingEarlier ? (context.itemCount === 0 ? '正在加载最近消息…' : '正在加载消息…')
            : context.loadEarlierError ?? (context.itemCount === 0 ? '加载消息' : '加载更早')}
        </button>
      )}
      {context.exhausted && context.itemCount > 0 && (
        <span>— 没有更早了 —</span>
      )}
    </div>
  )
}

function ListFooter({ context }: { context?: ListContext }) {
  if (!context?.running) return null
  return (
    <div className="cc-message-row px-3 pb-3">
      <ThinkingIndicator
        engineLabel={context.engineLabel}
        tokens={context.turnTokens}
        connState={context.connState}
        activeTask={context.activeTask}
      />
    </div>
  )
}

/** 模块级常量：Header/Footer 的组件引用永远不变，靠上面的 context（而非闭包）拿最新值。 */
const LIST_COMPONENTS = { Header: ListHeader, Footer: ListFooter }

/**
 * 消息流：用户气泡靠右、assistant 文本靠左、工具调用与系统标记居中。顶部显式加载更早历史。
 *
 * 用 react-virtuoso 做虚拟滚动：同一时刻只挂载可视区域附近的消息节点，翻多少页历史 DOM
 * 规模都不再增长（此前是把每次 loadHistory 拉到的更早历史永久挂在 DOM 里，翻页越多、
 * 消息里的代码块/mermaid/图片越多，滚动和流式渲染就越卡）。
 *
 * 三个原本手写的滚动行为，都换成 virtuoso 内置能力：
 * - 反向分页（加载后不跳动）：firstItemIndex，每次 prepend 就把它减去新增的条数。
 * - 贴底跟随/锁定：followOutput（默认只在已经贴底时才跟新内容走）+ atBottomStateChange。
 * - 跳到指定消息：scrollToIndex，配合 highlightedId 做短暂高亮（不再依赖 DOM 查询）。
 */
export const MessageList = memo(forwardRef<MessageListHandle, Props>(function MessageList(
  { items, running, onLoadEarlier, onLoadLatest, loadingEarlier, exhausted, loadEarlierError, onFork, engineLabel = 'Claude', onNewSession, onCleanRetry, turnTokens = 0, connState = 'ready', sessionKey, showRunningFooter = true, mobileWorkspace = false, executionInDock = false, assistantAvatarUrl, assistantAvatarAlt, getUserMessageBadge, renderAssistantAction, recoveryActions, copyOnly, showUserAuthors = false, showExecutionDetails = true },
  ref,
) {
  // 是否存在可分叉的用户消息（有 sdkUuid），供错误行的「清理异常并继续」判断可用性
  const hasForkTarget = useMemo(() => items.some(it => it.kind === 'user' && !!it.sdkUuid), [items])
  // 「隐藏工具调用」开关：开启时消息流里的工具调用气泡（MCP/命令/读写/子代理…）整条不渲染，减少视觉噪音
  const hideToolCalls = useHideToolCalls()
  const mobile = useMobileViewport()
  const readingDensity = useReadingDensity(), readingFont = useReadingFont()
  const compactMobile = mobileWorkspace && mobile
  const dockPresentation = compactMobile && executionInDock
  const recoveryResult = useMemo(() => running ? null : latestSettledResult(items), [items, running])
  const latestResultId = useMemo(() => {
    if (!dockPresentation || running) return null
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]
      if (item.kind === 'user' && item.discussionId == null) break
      if (items[index].kind === 'result') return items[index].id
    }
    return null
  }, [items, running, dockPresentation])
  const liveReplyKey = useMemo(() => {
    if (!running) return ''
    const ids: string[] = []
    for (let index = items.length - 1; index >= 0; index--) {
      const item = items[index]
      if (item.kind === 'result' || item.kind === 'user' && item.discussionId == null) break
      if (item.kind === 'assistant') ids.push(item.id)
    }
    return ids.join('\0')
  }, [items, running])
  const liveReplyIds = useMemo(() => new Set(liveReplyKey ? liveReplyKey.split('\0') : []), [liveReplyKey])
  const reviewRows = useMemo(() => showExecutionDetails ? crossEngineReviewRows(items, running) : new Map(),
    [items, running, showExecutionDetails])
  const visibleItems = useMemo(() => items.filter(item => {
    if (!showExecutionDetails && (item.kind === 'tool' || item.kind === 'activity')) return false
    if (reviewRows.has(item.id)) return true
    if (item.kind === 'activity' && item.activityType === 'tool' && reviewRows.has(reviewToolId(item.id))) return false
    if (dockPresentation && hideToolCalls && isExecutionDetail(item)) return false
    if (item.id === latestResultId && item.kind === 'result' && !resultFailure(item)) return false
    if (hideToolCalls && item.kind === 'tool' && !(mobileWorkspace && item.isError)) return false
    if (mobileWorkspace && isRoutineExecution(item)) return false
    // 统一作业卡只在进行中或失败时保留；成功后由详细工具卡承载结果，避免重复占位。
    return !(item.kind === 'activity'
      && (item.activityType === 'tool' || item.activityType === 'turn')
      && item.status === 'completed')
  }), [items, hideToolCalls, mobileWorkspace, dockPresentation, latestResultId, showExecutionDetails, reviewRows])
  const currentVisibleItems = useRef(visibleItems)
  currentVisibleItems.current = visibleItems
  const activeTask = useMemo<ActiveTask | null>(() => {
    if (!showExecutionDetails) return null
    for (let index = items.length - 1; index >= 0; index -= 1) {
      const item = items[index]
      if (item.kind === 'result') break
      if (item.kind === 'activity' && isActivityRunning(item.status)) {
        const data = item.data && typeof item.data === 'object' && !Array.isArray(item.data)
          ? item.data as Record<string, unknown>
          : undefined
        return { id: item.id, title: item.title, detail: item.detail,
          elapsedMs: typeof data?.elapsedMs === 'number' ? data.elapsedMs : undefined }
      }
    }
    return null
  }, [items, showExecutionDetails])

  // 「复制本轮回复」：类似 ChatGPT，一轮回答可能被拆成好几个 assistant 气泡（工具调用打断、
  // 多段文本），单条气泡的「复制」不够用。按 kind='result' 的回合结束标记回溯到上一条
  // kind='user'，把中间所有 assistant 气泡的文本拼起来，键是这个 result 项的 id，供
  // TurnStatus 渲染复制按钮用。基于完整 items（非过滤后的 visibleItems）计算，
  // 不受「隐藏工具调用」开关影响——工具气泡本来就不参与文本拼接。
  const turnTextByResultId = useMemo(() => {
    const map = new Map<string, string>()
    let buf: string[] = []
    for (const it of items) {
      if (it.kind === 'user') {
        if (it.discussionId == null) buf = []
        continue
      }
      if (it.kind === 'assistant') { if (it.text.trim()) buf.push(it.text); continue }
      if (it.kind === 'result') { if (buf.length > 0) map.set(it.id, buf.join('\n\n')); buf = []; continue }
      // 'tool' / 'error'：不参与拼接，也不清空缓冲（工具调用打断文本不算新一轮）
    }
    return map
  }, [items])
  const turnTextByResultIdRef = useRef(turnTextByResultId)
  turnTextByResultIdRef.current = turnTextByResultId

  // 切会话或工具过滤时重挂载列表，清除旧尺寸、分页游标及在途定位意图。
  const resetKey = `${sessionKey ?? ''}::${hideToolCalls ? 1 : 0}`
  const currentResetKey = useRef(resetKey)
  currentResetKey.current = resetKey
  const { virtuosoRef, captureScroller, settleJump, scrollToLatest, jumpToBottom, cancelJump, listRevision,
    atBottom, onBottomStateChange, loadingLatest, latestError } = useLatestMessageNavigation({
    sessionKey: resetKey, lastItemId: visibleItems.at(-1)?.id,
    historyLoading: loadingEarlier, historyError: loadEarlierError, onLoadLatest,
    liveOutput: running && connState === 'ready',
  })
  // 点击聊天里的图片放大查看（桌面点击 / 移动端轻触均可）
  const [viewer, setViewer] = useState<{ src: string; alt: string } | null>(null)
  const openImage = useCallback((src: string, alt: string) => setViewer({ src, alt }), [])
  const cardReturnFocus = useRef<HTMLElement | null>(null), listElement = useRef<HTMLDivElement>(null)
  const [card, setCard] = useState<{ text: string; session?: string } | null>(null)
  useEffect(() => { setCard(null) }, [sessionKey])
  const openCard = useCallback((text: string, trigger: HTMLElement) => {
    cardReturnFocus.current = trigger
    setCard({ text, session: sessionKey })
  }, [sessionKey])
  // 「锁定位置」：贴底时新内容自动跟；用户滚离底部后 virtuoso 判定 atBottom=false，新增内容不再拽着视图跑。
  // 「我的提问」等外部调用 scrollToItem 后短暂高亮的目标 id（配合 kai-msg-flash 做一次性闪烁）。
  const [highlightedId, setHighlightedId] = useState<string | null>(null)

  // ── 反向分页游标：prepend 时把 firstItemIndex 减去新增条数，virtuoso 就知道"这批是往前接的"，
  //    保持滚动位置不跳动。在渲染期间比对 items 引用变化并同步调整（React 官方推荐的
  //    "根据 prop 变化调整 state"写法），避免多一个 effect 造成的一帧延迟/闪烁。
  const [firstItemIndex, setFirstItemIndex] = useState(FIRST_ITEM_INDEX_START)
  const prevResetKeyRef = useRef(resetKey)
  const prevItemsRef = useRef(visibleItems)
  if (resetKey !== prevResetKeyRef.current) {
    // 切会话/切过滤条件：virtuoso 会因为下面 key={resetKey} 整体重挂载，这里把游标也归零，两边保持一致。
    prevResetKeyRef.current = resetKey
    prevItemsRef.current = visibleItems
    if (firstItemIndex !== FIRST_ITEM_INDEX_START) setFirstItemIndex(FIRST_ITEM_INDEX_START)
  } else if (visibleItems !== prevItemsRef.current) {
    const prevArr = prevItemsRef.current
    const prevLen = prevArr.length
    const newLen = visibleItems.length
    // 用重叠消息保持绝对索引：最近页会裁掉前缀，分页也可能同时收到末尾新消息。
    const prepended = prevLen === 0 ? newLen : visibleItems.findIndex(item => item.id === prevArr[0].id)
    const removed = prevArr.findIndex(item => item.id === visibleItems[0]?.id)
    if (prepended > 0) setFirstItemIndex(idx => idx - prepended)
    else if (removed > 0) setFirstItemIndex(idx => idx + removed)
    prevItemsRef.current = visibleItems
  }

  // 一轮开始（running 从 false→true，Footer 里的「思考中」指示器刚出现）时，若本来就贴底，
  // 主动贴一下——指示器的出现不改变 data 长度，followOutput 不会自动因此触发。
  useEffect(() => {
    if (running && atBottom) {
      scrollToLatest()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running])

  // 供「我的提问」导航面板等外部调用：滚到指定消息 + 短暂高亮闪一下，方便一眼找到目标气泡。
  const captureReadingPosition = useCallback(() => {
      const scroller = listElement.current?.querySelector<HTMLElement>('.cc-message-scroller')
      if (!scroller) return () => {}
      const bottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= LATEST_BOTTOM_TOLERANCE_PX
      const top = scroller.getBoundingClientRect().top
      const anchor = Array.from(scroller.querySelectorAll<HTMLElement>('[data-msg-id]'))
        .find(row => row.getBoundingClientRect().bottom > top)
      const id = anchor?.dataset.msgId
      const offset = anchor ? anchor.getBoundingClientRect().top - top : 0
      if (!bottom) cancelJump()
      return () => {
        if (currentResetKey.current !== resetKey) return
        if (bottom) { scrollToLatest(); return }
        const index = currentVisibleItems.current.findIndex(item => item.id === id)
        if (index >= 0) virtuosoRef.current?.scrollToIndex({ index, align: 'start', offset: -offset, behavior: 'auto' })
      }
    }, [cancelJump, resetKey, scrollToLatest, virtuosoRef])
  useEffect(() => {
    let frame = 0
    const preserve = () => {
      const restore = captureReadingPosition()
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => { frame = requestAnimationFrame(restore) })
    }
    window.addEventListener(readingChangeEvent, preserve)
    return () => { window.removeEventListener(readingChangeEvent, preserve); cancelAnimationFrame(frame) }
  }, [captureReadingPosition])
  useImperativeHandle(ref, () => ({
    captureReadingPosition,
    scrollToItem: (id: string) => {
      const idx = visibleItems.findIndex(it => it.id === id)
      if (idx === -1) return
      cancelJump()
      virtuosoRef.current?.scrollToIndex({ index: idx, align: 'center', behavior: 'smooth' })
      setHighlightedId(id)
      window.setTimeout(() => setHighlightedId(cur => (cur === id ? null : cur)), 1500)
    },
    scrollToStart: () => {
      cancelJump()
      virtuosoRef.current?.scrollToIndex({ index: 0, align: 'start', behavior: 'smooth' })
    },
  }), [visibleItems, cancelJump, virtuosoRef, captureReadingPosition])

  const itemContent = useCallback((_index: number, item: ChatItem) => {
    const review = reviewRows.get(item.id)
    return (
    <div data-msg-id={item.id} className={cn('cc-message-row px-3 pb-3', item.id === highlightedId && 'kai-msg-flash rounded-2xl')}>
      {review ? <CrossEngineReviewRow review={review} /> : <Row item={item} onFork={onFork} onToCard={copyOnly ? undefined : openCard} engineLabel={engineLabel} onNewSession={onNewSession}
        compactMobile={compactMobile}
        streaming={liveReplyIds.has(item.id)}
        compactMetrics={mobileWorkspace} renderAssistantAction={renderAssistantAction}
        sessionId={copyOnly && item.kind === 'result' ? undefined : sessionKey}
        showExecutionDetails={showExecutionDetails}
        showUserAuthors={showUserAuthors}
        assistantAvatarUrl={assistantAvatarUrl} assistantAvatarAlt={assistantAvatarAlt}
        userMessageBadge={item.kind === 'user' ? getUserMessageBadge?.(item) : undefined}
        onCleanRetry={hasForkTarget ? onCleanRetry : undefined}
        onOpenImage={openImage}
        turnText={item.kind === 'result' ? turnTextByResultIdRef.current.get(item.id) : undefined} />}
      {item.kind === 'warning' && item.code === 'NATIVE_HISTORY_UNAVAILABLE' && onLoadLatest &&
        <button type="button" disabled={loadingEarlier || running} className="min-h-10 px-1 text-xs underline"
          onClick={() => { void onLoadLatest() }}>重试读取原生历史</button>}
      {item.kind === 'result' && item.id === recoveryResult?.id && recoveryActions
        && <TurnFailureRecovery key={item.id} item={item} actions={recoveryActions} />}
    </div>
    )
  }, [highlightedId, onFork, openCard, copyOnly, openImage, engineLabel, onNewSession, onCleanRetry, hasForkTarget, sessionKey, assistantAvatarUrl, assistantAvatarAlt, getUserMessageBadge, renderAssistantAction, compactMobile, mobileWorkspace, liveReplyIds, recoveryResult, recoveryActions, showExecutionDetails, showUserAuthors, reviewRows, onLoadLatest, loadingEarlier, running])

  // 高频变化值走 context（见 ListHeader/ListFooter 顶部注释），LIST_COMPONENTS 引用永远不变。
  const listContext: ListContext = {
    loadingEarlier: !!loadingEarlier,
    exhausted: !!exhausted,
    loadEarlierError: loadEarlierError ?? null,
    onLoadEarlier,
    itemCount: visibleItems.length,
    running: running && showRunningFooter,
    engineLabel,
    turnTokens,
    connState,
    activeTask,
  }

  return (
    <div ref={listElement} tabIndex={-1} className={cn('relative flex min-h-0 min-w-0 flex-1 flex-col', mobileWorkspace && 'cc-mobile-conversation cc-layered-conversation')}
      data-reading-density={mobileWorkspace ? readingDensity : undefined}
      style={mobileWorkspace ? { '--cc-reading-font': `${readingFont}px` } as CSSProperties : undefined}
      onWheelCapture={cancelJump}
      onTouchStartCapture={event => { if (!(event.target instanceof Element && event.target.closest('[data-latest-navigation]'))) cancelJump() }}
      onPointerDownCapture={event => { if (!(event.target instanceof Element && event.target.closest('[data-latest-navigation]'))) cancelJump() }}
      onKeyDownCapture={event => {
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) cancelJump()
      }}>
      {showExecutionDetails && visibleItems.length === 0 && hideToolCalls && !compactMobile && items.some(item => item.kind === 'tool') && (
        <div role="status" className="px-4 py-3 text-sm text-[var(--color-muted-foreground)]">
          最近记录已加载，工具调用当前已隐藏。
          <button type="button" onClick={() => setHideToolCalls(false)}
            className="ml-2 underline underline-offset-4 hover:text-[var(--color-foreground)]">显示工具记录</button>
        </div>
      )}
      <MessageSendRecords key={sessionKey} sessionId={sessionKey} />
      <Virtuoso
        key={`${resetKey}::${listRevision}`}
        ref={virtuosoRef}
        scrollerRef={captureScroller}
        totalListHeightChanged={settleJump}
        style={{ height: '100%' }}
        className="cc-message-scroller scrollbar-autohide min-w-0 overflow-x-hidden"
        data={visibleItems}
        context={listContext}
        firstItemIndex={firstItemIndex}
        initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
        alignToBottom
        followOutput={followOutput}
        atBottomThreshold={LATEST_BOTTOM_TOLERANCE_PX}
        atBottomStateChange={onBottomStateChange}
        computeItemKey={(_index, item) => item.id}
        itemContent={itemContent}
        components={LIST_COMPONENTS}
      />
      {/* 已锁定位置（滚离了底部）时的提示 + 快捷跳回：回答生成中最有用——一边看着之前内容，
          一边知道「新内容没有打断我、想看的话点一下就能追上」。 */}
      {(!atBottom || loadingLatest || latestError) && (
        <button
          type="button"
          data-latest-navigation
          onClick={jumpToBottom}
          disabled={loadingLatest}
          aria-busy={loadingLatest}
          className="absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--color-border)] bg-[var(--color-card)] px-3 py-1.5 text-xs font-medium text-[var(--color-card-foreground)] shadow-lg transition-colors hover:bg-[var(--color-accent)]"
        >
          <ArrowDown className="size-3.5" />
          {loadingLatest ? '正在获取最新消息…' : latestError ? '获取最新消息失败 · 跳到最新重试'
            : <>位置已锁定{running ? '· 新回复生成中' : ''} · 跳到最新</>}
        </button>
      )}
      {viewer && <ImageLightbox src={viewer.src} alt={viewer.alt} onClose={() => setViewer(null)} />}
      {card && card.session === sessionKey && <MarkdownCardDialog sourceText={card.text} onClose={() => setCard(null)} returnFocus={() => {
        const target = cardReturnFocus.current?.isConnected ? cardReturnFocus.current : listElement.current
        target?.focus({ preventScroll: true })
      }} />}
    </div>
  )
}))

/** 将完整回复交给列表外的卡片弹框，避免虚拟行或菜单卸载带走编辑器。 */
function ToCardButton({ onClick }: { onClick: (trigger: HTMLElement) => void }) {
  return (
    <button
      type="button"
      onClick={event => onClick(event.currentTarget)}
      aria-label="转为卡片"
      title="在当前对话中编辑卡片并导出图片"
      className="mt-1 flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--color-muted-foreground)] hover:bg-[var(--color-muted)] active:bg-[var(--color-muted)]"
    >
      <FileImage className="size-3.5" />
      转卡片
    </button>
  )
}

type Tone = 'violet' | 'sky' | 'emerald' | 'rose' | 'teal' | 'muted'
const TONE: Record<Tone, string> = {
  violet: 'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-900 dark:bg-violet-950 dark:text-violet-300',
  sky: 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-900 dark:bg-sky-950 dark:text-sky-300',
  emerald: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300',
  rose: 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-300',
  teal: 'border-teal-200 bg-teal-50 text-teal-700 dark:border-teal-900 dark:bg-teal-950 dark:text-teal-300',
  muted: 'border-[var(--color-border)] bg-[var(--color-muted)] text-[var(--color-muted-foreground)]',
}

/** 指标标签（圆角 badge，带图标/颜色）。有 onClick 则为可点（展开明细）。 */
function Chip({ tone, icon, children, onClick, title }: { tone: Tone; icon?: ReactNode; children?: ReactNode; onClick?: () => void; title?: string }) {
  const cls = cn('inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium leading-none tabular-nums', TONE[tone], onClick && 'cursor-pointer select-none active:opacity-80')
  return onClick
    ? <button data-chip-tone={tone} type="button" onClick={onClick} title={title} className={cls}>{icon}{children}</button>
    : <span data-chip-tone={tone} title={title} className={cls}>{icon}{children}</span>
}

/** 消息头：角色名 + 时间（轻量、低饱和），按对齐方向排列。 */
function MsgHeader({ label, ts, align, authorId }: { label?: string; ts?: number; align: 'start' | 'end'; authorId?: number }) {
  const t = formatTime(ts)
  if (!label && !t) return null
  return (
    <div className={cn('cc-message-header mb-0.5 flex max-w-full items-center gap-1.5 px-1 text-[11px]', align === 'end' && 'flex-row-reverse')}>
      {authorId !== undefined && <SharedMemberAvatar userId={authorId} className="size-5" />}
      {label && <span className="min-w-0 truncate font-medium text-[var(--color-muted-foreground)]">{label}</span>}
      {t && <time className="shrink-0 tabular-nums text-[var(--color-muted-foreground)] opacity-70">{t}</time>}
    </div>
  )
}

/** 本轮状态条：成功弱化为 ✓，token（紫，可点开明细）+ 耗时（蓝）+ 时间 + 复制本轮完整回复。 */
function TurnStatus({ item, turnText, sessionId, compactMobile, showExecutionDetails }: { item: Extract<ChatItem, { kind: 'result' }>; turnText?: string; sessionId?: string; compactMobile?: boolean; showExecutionDetails: boolean }) {
  const [changesOpen, setChangesOpen] = useState(false)
  const [open, setOpen] = useState(false)
  const ok = ['success', 'end_turn', 'completed', 'stop'].includes(item.stopReason.trim().toLowerCase())
  const u = parseUsage(item.usage)
  const hit = cacheHitRate(item.usage)
  const time = formatTime(item.ts)
  if (compactMobile || !showExecutionDetails) return <div className="cc-turn-status text-xs text-[var(--color-muted-foreground)]" data-turn-success={ok}>
    <details>
      <summary className={cn('flex min-h-11 cursor-pointer items-center gap-2', !ok && 'text-[var(--color-destructive)]')}>
        {ok ? <Check className="size-3.5" /> : <AlertTriangle className="size-3.5" />}<span>{turnResultLabel(item)}</span>
        {time && <span className="tabular-nums">· {time}</span>}<span className="ml-auto">详情 ›</span>
      </summary>
      <div className="border-t py-3"><TurnResultDetails item={item} turnText={turnText} sessionId={sessionId} showDiagnostics={showExecutionDetails} /></div>
    </details>
    {changesOpen && sessionId && item.turnId && <TurnChangesDialog sessionId={sessionId} turnId={item.turnId} open onOpenChange={setChangesOpen} />}
  </div>
  return (
    <div className="cc-turn-status my-1 flex flex-col items-center gap-1" data-turn-success={ok}>
      {sessionId && item.turnId && <><button className="min-h-9 px-2 text-xs text-[var(--color-muted-foreground)] underline underline-offset-4" onClick={() => setChangesOpen(true)}>本轮变更</button>
        {changesOpen && <TurnChangesDialog sessionId={sessionId} turnId={item.turnId} open onOpenChange={setChangesOpen} />}</>}
      <div className="flex flex-wrap items-center justify-center gap-1.5">
        <Chip tone={ok ? 'emerald' : 'rose'} icon={ok ? <Check className="size-3" /> : <AlertTriangle className="size-3" />} title={`本轮结束：${item.stopReason}`}>
          {ok ? <span className="cc-focus-only">本轮</span> : turnResultLabel(item)}
        </Chip>
        {turnText && <CopyButton text={turnText} label="复制本轮" />}
        {u && u.total > 0 && (
          <Chip tone="violet" icon={<Coins className="size-3" />} onClick={() => setOpen(o => !o)} title="点击查看 token 明细">
            {abbr(u.total)}<span className="cc-focus-only"> tokens</span>
          </Chip>
        )}
        {hit != null && hit > 0 && (
          <Chip tone="teal" icon={<Database className="size-3" />} onClick={() => setOpen(o => !o)} title="缓存命中率（命中部分≈不计费）；向下取整，仅真正全命中才显示 100%">
            {Math.floor(hit * 100)}%
          </Chip>
        )}
        {item.latencyMs != null && (
          <Chip tone="sky" icon={<Timer className="size-3" />} title={item.ttftMs != null ? `首字 ${fmtMs(item.ttftMs)}` : undefined}>
            {fmtMs(item.latencyMs)}
          </Chip>
        )}
        {time && <span className="px-1 text-[10px] tabular-nums text-[var(--color-muted-foreground)] opacity-70">{time}</span>}
      </div>
      {open && u && (
        <div className="flex flex-wrap justify-center gap-x-3 gap-y-0.5 text-[10px] tabular-nums text-[var(--color-muted-foreground)]">
          <span>输入 {abbr(u.input)}</span>
          <span>输出 {abbr(u.output)}</span>
          {u.cache > 0 && <span>缓存读 {abbr(u.cacheRead)} / 写 {abbr(u.cache - u.cacheRead)}</span>}
          {hit != null && <span>命中 {Math.floor(hit * 100)}%</span>}
          {item.ttftMs != null && <span>首字 {fmtMs(item.ttftMs)}</span>}
          {item.latencyMs != null && <span>总耗时 {fmtMs(item.latencyMs)}</span>}
        </div>
      )}
    </div>
  )
}

const Row = memo(function Row({ item, onFork, onToCard, engineLabel, onNewSession, onCleanRetry, onOpenImage, turnText, sessionId, assistantAvatarUrl, assistantAvatarAlt, userMessageBadge, compactMobile, compactMetrics, streaming, renderAssistantAction, showExecutionDetails, showUserAuthors }: { item: ChatItem; onFork?: (forkAnchor: string) => void; onToCard?: (text: string, trigger: HTMLElement) => void; engineLabel?: string; onNewSession?: () => void; onCleanRetry?: () => void; onOpenImage?: (src: string, alt: string) => void; turnText?: string; sessionId?: string; assistantAvatarUrl?: string; assistantAvatarAlt?: string; userMessageBadge?: UserMessageBadge | null; compactMobile?: boolean; compactMetrics?: boolean; streaming?: boolean; renderAssistantAction?: Props['renderAssistantAction']; showExecutionDetails: boolean; showUserAuthors: boolean }) {
  // displayText：Forge 机器人等「seed 转发」场景会隐藏实际发给 agent 的完整门控样板文案，只显示用户
  // 真正输入的那句话；保留一个不打眼的展开入口，避免完全不可见（可回看到底发了什么）。仅 'user' 项用到，
  // 但 Hooks 规则要求无条件调用，放在 switch 之外（对其它 kind 是无副作用的多余 state，可忽略）。
  const [showRaw, setShowRaw] = useState(false)
  switch (item.kind) {
    case 'user': {
      const hasOverride = !!item.displayText
      const shown = showRaw ? item.text : (item.displayText ?? item.text)
      const author = showUserAuthors ? item.author : undefined
      const label = item.submissionRejection ? '未发送' : showUserAuthors ? author?.displayName ?? '用户' : undefined
      return (
        <div className="flex min-w-0 max-w-full flex-col items-end">
          <MsgHeader label={label} authorId={author?.userId} ts={item.ts} align="end" />
          {item.submissionRejection && <span role="status" className="mb-1 max-w-full break-words px-1 text-xs text-[var(--color-muted-foreground)]">{item.submissionRejection}</span>}
          {userMessageBadge && (
            <span title={userMessageBadge.title} className={cn(
              'mb-1 inline-flex rounded-full px-2 py-0.5 text-[10px] font-medium',
              userMessageBadge.tone === 'primary' && 'bg-[var(--color-primary)]/10 text-[var(--color-primary)]',
              userMessageBadge.tone === 'muted' && 'bg-[var(--color-muted)] text-[var(--color-muted-foreground)]',
              userMessageBadge.tone === 'warning' && 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200',
            )}>{userMessageBadge.label}</span>
          )}
          {item.attachments && item.attachments.length > 0 && (
            <div className="mb-1 flex max-w-[85%] flex-col items-end gap-1.5">
              {/* 图片：有预览 URL，按两列网格展示 */}
              {item.attachments.filter(a => a.url && a.mime?.startsWith('image/')).length > 0 && (
                <div className={cn(
                  'flex flex-wrap justify-end gap-1.5',
                  item.attachments.filter(a => a.url && a.mime?.startsWith('image/')).length >= 2 && 'grid grid-cols-2',
                )}>
                  {item.attachments.filter(a => a.url && a.mime?.startsWith('image/')).map((a, i) => (
                    <MessageImage
                      key={`${i}:${a.url}`}
                      src={attachmentRequestUrl(a.url!)}
                      alt={a.name}
                      onOpen={onOpenImage}
                      className={cn(
                        'cursor-zoom-in rounded-xl border border-[var(--color-border)] object-cover transition-opacity hover:opacity-90',
                        item.attachments!.filter(a => a.url && a.mime?.startsWith('image/')).length === 1
                          ? 'max-h-60 max-w-full'
                          : 'h-32 w-full',
                      )}
                    />
                  ))}
                </div>
              )}
              {/* 非图片文件：文件卡片 */}
              {item.attachments.filter(a => !a.url || !a.mime?.startsWith('image/')).map((a, i) => (
                <div
                  key={i}
                  className="flex items-center gap-2 rounded-xl border border-[var(--color-primary)]/25 bg-[var(--color-primary)]/10 px-3 py-2 text-sm text-[var(--color-foreground)] shadow-sm"
                  title={a.name}
                >
                  <FileText className="size-4 shrink-0 text-[var(--color-primary)]" />
                  <span className="max-w-[16rem] truncate">{a.name}</span>
                  {a.mime && (
                    <span className="shrink-0 rounded bg-[var(--color-primary)]/10 px-1.5 py-0.5 text-[10px] font-medium uppercase text-[var(--color-primary)]">
                      {a.mime.split('/').pop()?.split('+')[0] ?? 'file'}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          {shown && (
            <div className="cc-user-message-body max-w-[85%] min-w-0 whitespace-pre-wrap wrap-anywhere rounded-2xl bg-[var(--color-primary)] px-4 py-2 text-[var(--color-primary-foreground)]">
              {shown}
            </div>
          )}
          {(shown.trim() || hasOverride) && (
            <div className="mt-1 flex items-center gap-1">
              {shown.trim() && <CopyButton text={shown} defaultFormat="markdown" />}
              {hasOverride && (
                <button
                  type="button"
                  onClick={() => setShowRaw(v => !v)}
                  aria-label={showRaw ? '收起，只看简述' : '查看实际发送的完整内容'}
                  title={showRaw ? '收起，只看简述' : '这条气泡隐藏了实际发给 AI 的完整内容，点开查看'}
                  className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--color-muted-foreground)] hover:bg-[var(--color-muted)] active:bg-[var(--color-muted)]"
                >
                  <FileText className="size-3.5" />
                  {showRaw ? '收起' : '完整内容'}
                </button>
              )}
            </div>
          )}
        </div>
      )
    }
    case 'assistant': {
      const replyEngine = item.engine ? engineName(item.engine) : engineLabel
      return (
        <div className="cc-assistant-row flex min-w-0 max-w-full items-start gap-2">
          <div className="cc-assistant-avatar mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-[var(--color-border)]/70 bg-[var(--color-card)] shadow-sm">
            <AssistantIdentityIcon avatarUrl={assistantAvatarUrl} alt={assistantAvatarAlt ?? replyEngine}
              engineLabel={replyEngine} />
          </div>
          <div className="cc-assistant-content flex min-w-0 flex-1 flex-col items-start">
            <MsgHeader label={replyEngine} ts={item.ts} align="start" />
            <div className="cc-assistant-body max-w-[90%] min-w-0 wrap-anywhere rounded-2xl border border-[var(--color-border)]/70 bg-[var(--color-card)] px-4 py-2 text-[var(--color-card-foreground)] shadow-sm">
              <AssistantReply text={item.text} sessionId={sessionId} compact={compactMobile} streaming={streaming} layered={compactMetrics} />
            </div>
            {item.text.trim() && (
              <div className="cc-message-actions flex items-center gap-1">
                <CopyButton text={item.text} />
                {onToCard && (compactMobile ? <MobileMessageMore text={item.text} onFork={onFork} onToCard={onToCard} forkAnchor={item.forkAnchor} /> : <>
                  <ToCardButton onClick={trigger => onToCard(item.text, trigger)} />
                  {onFork && item.forkAnchor && <ForkReplyButton onFork={() => onFork(item.forkAnchor!)} />}
                </>)}
                {renderAssistantAction?.(item)}
              </div>
            )}
          </div>
        </div>
      )
    }
    case 'tool':
      return <ToolCallBubble toolName={item.toolName} input={item.input} output={item.output} isError={item.isError} />
    case 'activity':
      return <CodexActivity item={item} />
    case 'result':
      return <TurnStatus item={item} turnText={turnText} sessionId={sessionId} compactMobile={compactMobile || compactMetrics} showExecutionDetails={showExecutionDetails} />
    case 'warning':
      return (
        <div className="cc-session-warning flex max-w-full items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">{item.message}</span>
        </div>
      )
    case 'error': {
      // 会话历史丢失（对应 JSONL 文件不存在），任何 resume 都无法恢复，需新建会话
      const isPermanentlyLost = item.code === 'QUERY_FAILED' && !!item.message?.includes('No conversation found')
      // 坏 thinking 块签名类 400：会话被毒化，原地 resume 会把坏块反复发出→每轮都失败，
      // 只能分叉到出错前（丢掉中毒回合）才能续。识别后主推「清理异常并继续」。
      const isPoisoned = !isPermanentlyLost && /signature in thinking block|invalid signature/i.test(item.message ?? '')
      return (
        <div className={cn('cc-session-error flex max-w-full flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-sm',
          isPermanentlyLost
            ? 'border-red-300 bg-red-50 text-red-800 dark:border-red-800 dark:bg-red-950 dark:text-red-200'
            : 'border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200',
        )}>
          <AlertTriangle className="size-4 shrink-0" />
          <span className="min-w-0 flex-1 break-words">
            {isPermanentlyLost
              ? '会话记录已永久丢失（Claude Code 历史文件不存在），resume 无法恢复。建议新建会话。'
              : isPoisoned
                ? `会话上下文异常（思考块签名失效），原地重试会一直失败。可「清理异常并继续」——分叉到出错前、丢掉异常回合后续上。（${item.message}）`
                : `${item.code}: ${item.message}`}
          </span>
          {isPermanentlyLost ? (
            onNewSession && (
              <button
                type="button"
                onClick={onNewSession}
                className="shrink-0 rounded-md border border-red-300 bg-[var(--color-background)] px-2 py-1 text-xs font-medium text-red-800 hover:bg-red-100 dark:border-red-700 dark:text-red-200 dark:hover:bg-red-900"
              >
                <FolderOpen className="mr-1 inline size-3.5" />
                新建会话（同目录）
              </button>
            )
          ) : isPoisoned && onCleanRetry ? (
            <button
              type="button"
              onClick={onCleanRetry}
              className="shrink-0 rounded-md border border-amber-400 bg-amber-100 px-2 py-1 text-xs font-medium text-amber-900 hover:bg-amber-200 dark:border-amber-600 dark:bg-amber-900 dark:text-amber-100 dark:hover:bg-amber-800"
            >
              清理异常并继续
            </button>
          ) : null}
        </div>
      )
    }
  }
})

function ForkReplyButton({ onFork }: { onFork: () => void }) {
  return <button type="button" onClick={onFork} aria-label="从这条回答处分叉对话"
    title="保留到这条回答为止，并从这里创建独立新会话"
    className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-[var(--color-muted-foreground)] hover:bg-[var(--color-muted)] active:bg-[var(--color-muted)]">
    <GitBranch className="size-3.5" />从此处分叉
  </button>
}

function MobileMessageMore({ text, onFork, onToCard, forkAnchor }: { text: string; onFork?: (anchor: string) => void; onToCard: (text: string, trigger: HTMLElement) => void; forkAnchor?: string }) {
  const portal = useFullscreenPortalContainer()
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const openingCard = useRef(false)
  return <Popover.Root open={open} onOpenChange={setOpen}><Popover.Trigger asChild>
    <button ref={trigger} type="button" aria-label="更多回复操作" className="min-h-11 min-w-11 rounded-md px-2 text-xs text-[var(--color-muted-foreground)]">···</button>
  </Popover.Trigger>
    <Popover.Portal container={portal}><Popover.Content aria-label="回复操作" align="start" sideOffset={4}
      onCloseAutoFocus={event => { if (openingCard.current) { event.preventDefault(); openingCard.current = false } }}
      className="z-[90] rounded-lg border bg-[var(--color-popover)] p-2 shadow-sm [&_button]:min-h-11">
      {onFork && forkAnchor && <ForkReplyButton onFork={() => { setOpen(false); onFork(forkAnchor) }} />}
      <ToCardButton onClick={() => { openingCard.current = true; setOpen(false); if (trigger.current) onToCard(text, trigger.current) }} />
    </Popover.Content></Popover.Portal>
  </Popover.Root>
}

function AssistantIdentityIcon({ avatarUrl, alt, engineLabel }: { avatarUrl?: string; alt?: string; engineLabel?: string }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [avatarUrl])
  if (avatarUrl && !failed) {
    return <img src={avatarUrl} alt={alt || 'AI'} className="size-8 rounded-full object-cover"
      onError={() => setFailed(true)} />
  }
  return <EngineIcon engine={engineIdFromDisplayName(engineLabel)}
    thirdParty={engineLabel?.includes('· 第三方')} className="size-5" title={engineLabel} />
}

function CodexActivity({ item }: { item: Extract<ChatItem, { kind: 'activity' }> }) {
  const Icon = item.activityType === 'agent' ? Bot
    : item.activityType === 'file' || item.activityType === 'diff' ? FilePenLine
      : item.activityType === 'plan' ? ListTodo
        : item.activityType === 'context' ? Shrink
          : item.activityType === 'model' ? Route
            : item.activityType === 'connection' ? Wifi
            : item.activityType === 'command' || item.activityType === 'tool' ? Terminal
              : Bot
  const failed = item.status === 'failed'
  const done = item.status === 'completed'
  const severity = item.severity ?? (failed ? 'error' : done ? 'success' : 'running')
  const informational = severity === 'info'
  const warning = severity === 'warning'
  const waiting = item.status === 'pending' || item.status === 'queued' || warning
  const state = severity === 'error' ? 'failed' : waiting ? 'waiting' : informational ? 'info' : done ? 'completed' : 'running'
  const dataText = formatActivityData(item.data)
  return (
    <details className="wb-agent-activity" data-agent-state={state}>
      <summary className="flex cursor-pointer list-none items-center gap-2">
        <Icon className="size-4 shrink-0 text-[var(--color-muted-foreground)]" />
        <span className="min-w-0 flex-1 truncate font-medium">{item.title}</span>
        <span className="wb-agent-status inline-flex shrink-0 items-center gap-1 text-[11px]">
          {state === 'failed' ? <CircleX className="size-3" /> : state === 'completed' ? <Check className="size-3" />
            : state === 'waiting' ? <Timer className="size-3" /> : state === 'running' ? <span className="wb-thinking-dot" aria-hidden="true" /> : null}
          {state === 'failed' ? '错误' : warning ? '需处理' : state === 'waiting' ? '等待中' : informational ? '结果' : done ? '已完成' : '进行中'}
        </span>
      </summary>
      {(item.detail || dataText) && (
        <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words border-t border-current/15 pt-2 font-mono text-[11px]">
          {[item.detail, dataText].filter(Boolean).join('\n')}
        </pre>
      )}
    </details>
  )
}

function formatActivityData(data: unknown): string {
  if (data == null) return ''
  if (Array.isArray(data)) {
    return data.map(value => {
      if (typeof value === 'string') return value
      if (value && typeof value === 'object') {
        const row = value as Record<string, unknown>
        return [row.status ? `[${String(row.status)}]` : '', row.step ?? row.path ?? row.kind ?? ''].filter(Boolean).join(' ')
      }
      return String(value)
    }).filter(Boolean).join('\n')
  }
  try { return JSON.stringify(data, null, 2) } catch { return String(data) }
}

function isActivityRunning(status: string): boolean {
  return status === 'inProgress' || status === 'in_progress' || status === 'running' || status === 'pending' || status === 'started'
}
