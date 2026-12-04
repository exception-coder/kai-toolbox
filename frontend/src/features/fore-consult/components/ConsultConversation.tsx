import {
  memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ClipboardEvent as ReactClipboardEvent, type ReactNode,
} from 'react'
import { Archive, BookOpen, Bug, ChevronDown, CircleDashed, Database, FileCode2, GitBranch, Layers, Loader2, MessagesSquare, Paperclip, Send, ShieldAlert, Sparkles, Square, ThumbsDown, ThumbsUp, X } from 'lucide-react'
import {
  ComposerTextarea,
  attachmentRequestUrl,
  Markdown,
  uploadAttachment,
  type ChatItem,
  type UseClaudeChatSocket,
} from '@/features/claude-chat/public-api'
import { classifyConsultQuestion, dispatchConsultQuestion, registerBug, submitFeedback } from '../api'
import { buildConsultTurnAudits, type AuditEvidence, type AuditState, type ConsultTurnAudit } from '../consultAudit'
import type { ConsultDraftAttachment } from '../consultAttachmentDispatch'
import { useConsultConversationRuntimeState } from '../consultConversationState'
import { consultAnswerItems, visibleConsultAnswer } from '../consultAnswer'
import { ConsultMessageActions } from './ConsultMessageActions'
import { ConsultAttachmentThumbnail } from './ConsultAttachmentThumbnail'
import { ConsultAnswerContent, ConsultPanel } from './ConsultPanel'
import { ConsultDocuments } from './ConsultDocuments'
import { ConsultRoutingStatus } from './ConsultRoutingStatus'
import { ConsultVoiceActions } from './ConsultVoiceActions'
import { checkConsultFiles, oversizedConsultPaste } from '../consultAttachmentPolicy'
import { MobileConsultComposer } from './MobileConsultComposer'
import { ConsultPersonalLogin } from './ConsultPersonalLogin'

// AI 在回答里判定为缺陷时输出的机器可读块，前端解析登记并从展示中剥离。
const BUG_RE = /<<<BUG_REPORT>>>\s*([\s\S]*?)\s*<<<END_BUG_REPORT>>>/
interface ParsedBug {
  title?: string; type?: string; severity?: string; module?: string
  reproduce?: string; expected?: string; actual?: string; suspectArea?: string; confidence?: number
}
function extractBug(text: string): ParsedBug | null {
  const m = text.match(BUG_RE)
  if (!m) return null
  try {
    return JSON.parse(m[1].trim()) as ParsedBug
  } catch {
    return null
  }
}
function stripBug(text: string): string {
  return text.replace(BUG_RE, '')
}

function hasUnansweredBrowserFailure(items: ChatItem[], index: number, running: boolean): boolean {
  const failure = items[index]
  if (failure.kind !== 'tool' || !failure.isError || !['cua_repl/js', 'mcp__cua_repl__js'].includes(failure.toolName)) return false
  for (let i = index + 1; i < items.length; i++) {
    const next = items[i]
    if (next.kind === 'user') return true
    if (next.kind === 'tool' || next.kind === 'error' || (next.kind === 'assistant' && visibleConsultAnswer(stripBug(next.text)))) return false
  }
  return !running
}
import { ImageLightbox } from './ImageLightbox'
import { ConsultConversationRuntimeStatus } from './ConsultConversationRuntimeStatus'
import { useConsultResponseRecovery } from '../useConsultResponseRecovery'

type Att = ConsultDraftAttachment
export interface ConsultConversationDraft {
  text: string
  attachments: ConsultDraftAttachment[]
}
type Rating = 'GOOD' | 'BAD'

const BAD_CATEGORIES = ['答非所问', '信息有误', '不够具体', '入口/步骤不对', '其他']
const HISTORY_LOAD_THRESHOLD_PX = 48
const BOTTOM_FOLLOW_THRESHOLD_PX = 64

interface Props {
  chat: UseClaudeChatSocket
  consultId: string
  questionTitle?: string | null
  sourceRoutingEnabled?: boolean
  systemLabel: string
  roleLabel: string
  onBugRegistered?: () => void
  onClose: () => void
  onArchive: () => void
  onStartNew: (title: string, question: string, attachments: Att[]) => Promise<void>
  archiving: boolean
  startupPending?: boolean
  startupError?: string | null
  onRetryStartup?: () => void
  embedded?: boolean
  compactComposer?: boolean
  phoneLayout?: boolean
  draftCache?: Map<string, ConsultConversationDraft>
  readOnly?: boolean
  voiceVisible?: boolean
  nativeVoiceEnabled?: boolean
  onViewArchive?: () => void
}

/**
 * 业务咨询独立会话面板：玻璃侧边栏，只做「发消息 / 附件 / 查看」。
 * 复用 claude-chat 协议的业务咨询专用 WS（chat.open/send/items）驱动，结果在本面板同步渲染。
 * 会话从 consult 专用通道打开；服务端强制 consult-readonly，只允许读取与白名单 MCP。
 */
export function ConsultConversation({
  chat, consultId, questionTitle, systemLabel, roleLabel, onBugRegistered, onClose,
  onArchive, onStartNew, archiving, startupPending = false, startupError, onRetryStartup, sourceRoutingEnabled = false, embedded = false, compactComposer = embedded, phoneLayout = false, draftCache, readOnly = false, voiceVisible = true, nativeVoiceEnabled = true, onViewArchive,
}: Props) {
  const [text, setText] = useState(() => draftCache?.get(consultId)?.text ?? '')
  const [readingHistory, setReadingHistory] = useState(false)
  const [copiedMessageId, setCopiedMessageId] = useState<string | null>(null)
  const [atts, setAtts] = useState<Att[]>(() => draftCache?.get(consultId)?.attachments ?? [])
  useEffect(() => {
    draftCache?.set(consultId, { text, attachments: atts })
  }, [draftCache, consultId, text, atts])
  const [uploading, setUploading] = useState(0)
  const checkingAttachments = useRef(false)
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const [ratings, setRatings] = useState<Map<number, Rating>>(new Map())
  const [badDialog, setBadDialog] = useState<number | null>(null) // 打开不满意弹框的 turnIndex
  const [lightbox, setLightbox] = useState<string | null>(null) // 图片灯箱 src
  const [bugTurns, setBugTurns] = useState<Set<string>>(new Set()) // 已登记 BUG 的 assistant 消息 id
  const registeredRef = useRef<Set<string>>(new Set())
  const sendingRef = useRef(false)
  const [dictating, setDictating] = useState(false)
  const dispatchAbortRef = useRef<AbortController | null>(null)
  const [dispatching, setDispatching] = useState(false)
  const pendingAccountDraft = useRef<{ message: string; attachments: Att[] } | null>(null)
  useEffect(() => {
    const latest = chat.items.at(-1)
    if (latest?.kind !== 'error' || latest.code !== 'CONSULT_ACCOUNT_HANDOFF_FAILED') return
    const draft = pendingAccountDraft.current
    if (!draft) return
    pendingAccountDraft.current = null
    setText(current => !current || current === draft.message ? draft.message : `${draft.message}\n\n${current}`)
    setAtts(current => [...current, ...draft.attachments.filter(attachment => !current.some(existing => existing.path === attachment.path))])
  }, [chat.items])
  const [newQuestionReason, setNewQuestionReason] = useState<string | null>(null)
  const [newQuestionDraft, setNewQuestionDraft] = useState<{ message: string; attachments: Att[] } | null>(null)
  const [newQuestionTitle, setNewQuestionTitle] = useState('')
  const [startingNewQuestion, setStartingNewQuestion] = useState(false)
  const [newQuestionError, setNewQuestionError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)
  const historyScrollSnapshotRef = useRef<{ scrollHeight: number; scrollTop: number; itemCount: number } | null>(null)
  const isNearBottomRef = useRef(true)
  const previousRenderRef = useRef({ itemCount: 0, firstId: '', lastId: '', running: false })
  const [historyPagingEnabled, setHistoryPagingEnabled] = useState(chat.historyLoading)

  // 引用某条消息：原文转 Markdown 引用块带进输入框，空一行让用户在下面接着追问。
  const quoteMessage = (raw: string) => {
    const MAX = 800
    const src = raw.length > MAX ? raw.slice(0, MAX).trimEnd() + ' …' : raw
    const block = src
      .split('\n')
      .map((l) => (l.trim() ? '> ' + l : '>'))
      .join('\n')
    setText((prev) => (prev.trim() ? prev.replace(/\n+$/, '') + '\n\n' : '') + block + '\n\n')
    setTimeout(() => {
      const el = textRef.current
      if (el) {
        el.focus()
        const len = el.value.length
        el.setSelectionRange(len, len)
        el.scrollTop = el.scrollHeight
      }
    }, 0)
  }

  const copyMessage = async (messageId: string, raw: string) => {
    try {
      await navigator.clipboard.writeText(raw)
    } catch {
      const textarea = document.createElement('textarea')
      textarea.value = raw
      textarea.style.position = 'fixed'
      textarea.style.opacity = '0'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      textarea.remove()
    }
    setCopiedMessageId(messageId)
    window.setTimeout(() => {
      setCopiedMessageId((current) => current === messageId ? null : current)
    }, 1600)
  }

  const interruptGeneration = () => {
    dispatchAbortRef.current?.abort()
    dispatchAbortRef.current = null
    sendingRef.current = false
    setDispatching(false)
    chat.clearQueued()
    if (chat.running) chat.interrupt()
  }

  useEffect(() => () => dispatchAbortRef.current?.abort(), [])

  const rateGood = (turnIndex: number) => {
    setRatings((prev) => new Map(prev).set(turnIndex, 'GOOD'))
    submitFeedback(consultId, turnIndex, { rating: 'GOOD' }).catch(() => {})
  }
  const submitBad = (turnIndex: number, category: string, reason: string, correctAnswer: string) => {
    setRatings((prev) => new Map(prev).set(turnIndex, 'BAD'))
    setBadDialog(null)
    submitFeedback(consultId, turnIndex, {
      rating: 'BAD',
      category,
      reason: reason.trim() || null,
      correctAnswer: correctAnswer.trim() || null,
    }).catch(() => {})
  }

  const items = chat.items
  const running = !!chat?.running
  const busy = running || dispatching
  const pending = chat?.pending
  const sessionReady = chat.state === 'ready'
  const lastItem = items[items.length - 1]
  const runtime = useConsultConversationRuntimeState({
    sessionId: chat.sessionId,
    items,
    localRunning: running,
    dispatching,
  })
  const reloadResponseHistory = useCallback(async () => (await chat.loadHistory(true)) === true, [chat.loadHistory])
  const responseRecovery = useConsultResponseRecovery(runtime.turnKey, runtime.state.phase, reloadResponseHistory)
  const conversationState = responseRecovery.phase === runtime.state.phase ? runtime.state
    : { ...runtime.state, phase: responseRecovery.phase, waiting: responseRecovery.phase === 'checking' }
  const displayingActiveTurn = !readOnly && conversationState.phase === 'running'
  const displayedItems = useMemo(() => consultAnswerItems(items, displayingActiveTurn), [items, displayingActiveTurn])
  const speech = typeof SpeechSynthesisUtterance === 'function' ? window.speechSynthesis : undefined
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null)
  const [readingId, setReadingId] = useState<string | null>(null)
  const [readErrorId, setReadErrorId] = useState<string | null>(null)
  useEffect(() => {
    setReadingId(null)
    setReadErrorId(null)
    return () => {
      if (!utteranceRef.current) return
      utteranceRef.current = null
      speech?.cancel()
    }
  }, [consultId, speech])
  function readPublishedAnswer(id: string, body: string) {
    if (!speech) return
    setReadErrorId(null)
    if (utteranceRef.current) {
      utteranceRef.current = null
      speech.cancel()
    }
    if (readingId === id) {
      setReadingId(null)
      return
    }
    const utterance = new SpeechSynthesisUtterance(body)
    utterance.lang = 'zh-CN'
    utteranceRef.current = utterance
    function finish(failed: boolean) {
      if (utteranceRef.current !== utterance) return
      utteranceRef.current = null
      setReadingId(null)
      if (failed) setReadErrorId(id)
    }
    utterance.onend = () => finish(false)
    utterance.onerror = () => finish(true)
    setReadingId(id)
    try {
      speech.speak(utterance)
    } catch {
      finish(true)
    }
  }
  const sendLocked = !sessionReady
    || conversationState.phase === 'dispatching'
    || conversationState.phase === 'running'
    || conversationState.phase === 'checking'
    || conversationState.phase === 'runtimeUnavailable'
  const draftLocked = archiving || startupPending || chat.collaborationAccessLost
  const prediction = chat.followUpPrediction
  const suggestion = prediction && !readOnly && !draftLocked && !busy && !pending
    && !text && !atts.length && !uploading && chat.currentEngine === 'codex'
    && prediction.sessionId === chat.sessionId ? prediction.text : null
  const acceptSuggestion = (value: string) => {
    if (!suggestion || value !== suggestion) return
    setText(value)
    chat.dismissFollowUpPrediction()
  }
  const sessionSendableRef = useRef(false)
  const runtimeTerminalRef = useRef(false)
  sessionSendableRef.current = sessionReady && !sendLocked
  runtimeTerminalRef.current = runtime.runtimeState?.effectiveStatus === 'IDLE'
    || runtime.runtimeState?.effectiveStatus === 'INTERRUPTED'
  const firstItemId = items[0]?.id ?? ''
  const lastItemId = lastItem?.id ?? ''
  const turnAudits = useMemo(() => buildConsultTurnAudits(items, running), [items, running])

  const restoreLastQuestion = () => {
    let lastUser: Extract<ChatItem, { kind: 'user' }> | undefined
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index].kind === 'user') {
        lastUser = items[index] as Extract<ChatItem, { kind: 'user' }>
        break
      }
    }
    if (!lastUser || lastUser.kind !== 'user') return
    setText(lastUser.displayText ?? lastUser.text)
    window.setTimeout(() => textRef.current?.focus(), 0)
  }

  const reconnectSession = () => {
    if (chat.sessionId) chat.switchTo(chat.sessionId, false)
  }

  useEffect(() => {
    setHistoryPagingEnabled(chat.historyLoading)
    historyScrollSnapshotRef.current = null
    isNearBottomRef.current = true
    pendingAccountDraft.current = null
    previousRenderRef.current = { itemCount: 0, firstId: '', lastId: '', running: false }
  }, [consultId])

  useEffect(() => {
    if (chat.historyLoading) setHistoryPagingEnabled(true)
  }, [chat.historyLoading])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return

    if (chat.historyLoading) {
      historyScrollSnapshotRef.current ??= {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        itemCount: items.length,
      }
      return
    }

    const snapshot = historyScrollSnapshotRef.current
    if (snapshot) {
      if (items.length > snapshot.itemCount) {
        el.scrollTop = snapshot.scrollTop + el.scrollHeight - snapshot.scrollHeight
      }
      historyScrollSnapshotRef.current = null
      previousRenderRef.current = { itemCount: items.length, firstId: firstItemId, lastId: lastItemId, running: busy }
      return
    }

    const previous = previousRenderRef.current
    const initialContent = previous.itemCount === 0 && items.length > 0
    const appended = items.length > previous.itemCount && previous.firstId === firstItemId
    const runningChanged = previous.running !== busy
    if (initialContent || (isNearBottomRef.current && (appended || runningChanged))) {
      el.scrollTo({ top: el.scrollHeight, behavior: initialContent ? 'auto' : 'smooth' })
    }
    previousRenderRef.current = { itemCount: items.length, firstId: firstItemId, lastId: lastItemId, running: busy }
  }, [busy, chat.historyLoading, firstItemId, items.length, lastItemId])

  const handleMessageScroll = () => {
    if (phoneLayout) setReadingHistory((scrollRef.current?.scrollTop ?? 0) > 40)
    const el = scrollRef.current
    if (!el) return
    isNearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= BOTTOM_FOLLOW_THRESHOLD_PX
    if (
      historyPagingEnabled
      && el.scrollTop <= HISTORY_LOAD_THRESHOLD_PX
      && !chat.historyLoading
      && !chat.historyExhausted
    ) {
      chat.loadHistory(false)
    }
  }

  // C 端咨询界面不再自动登记 BUG；历史会话由独立后台模块统一整理。

  const MAX_ATT = 10
  const handleFiles = async (files: FileList | readonly File[] | null) => {
    if (readOnly) return
    if (!files || files.length === 0) return
    const candidates = Array.from(files)
    const sessionId = chat.sessionId
    if (!sessionId) {
      setAttachmentError('会话尚未就绪，请稍后再上传附件')
      return
    }
    setAttachmentError(null)
    if (checkingAttachments.current) { setAttachmentError('正在检查上一批附件，请稍后再添加。'); return }
    checkingAttachments.current = true
    setUploading(value => value + 1)
    let checked: Awaited<ReturnType<typeof checkConsultFiles>>
    try { checked = await checkConsultFiles(candidates) } catch {
      setAttachmentError('无法读取附件限制，本次未上传文件，请重试；原输入已保留。'); return
    } finally {
      checkingAttachments.current = false; setUploading(value => value - 1)
    }
    const room = MAX_ATT - atts.length - uploading
    if (checked.notice) setAttachmentError(checked.notice)
    else if (checked.files.length > room) setAttachmentError(`每条消息最多 ${MAX_ATT} 个附件，超出的文件未添加`)
    for (const f of checked.files.slice(0, Math.max(0, room))) {
      setUploading((n) => n + 1)
      try {
        const up = await uploadAttachment(sessionId, f)
        const url = f.type.startsWith('image/') ? URL.createObjectURL(f) : undefined
        setAtts((prev) => [...prev, {
          name: up.name,
          path: up.path,
          mime: up.mime,
          url,
          file: f,
          uploadedSessionId: sessionId,
        }])
      } catch (e) {
        console.error('[fore-consult] 附件上传失败', e)
        setAttachmentError(e instanceof Error ? e.message : '附件上传失败，请重试')
      } finally {
        setUploading((n) => n - 1)
      }
    }
    if (fileRef.current) fileRef.current.value = ''
  }
  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = e.clipboardData?.files
    if (files && files.length > 0) {
      e.preventDefault()
      void handleFiles(files)
      return
    }
    const attachment = oversizedConsultPaste(e.clipboardData, text)
    if (attachment) {
      e.preventDefault()
      void handleFiles([attachment])
    }
  }
  const removeAtt = (path: string) => {
    setAtts((prev) => {
      const hit = prev.find((a) => a.path === path)
      if (hit?.url) URL.revokeObjectURL(hit.url)
      return prev.filter((a) => a.path !== path)
    })
  }

  const hasSendableContent = (!!text.trim() || atts.length > 0) && uploading === 0
  const canSend = hasSendableContent && !sendLocked && !dictating
  const dispatchMessage = (
    message: string,
    attachments: Array<{ name: string; path: string; mime?: string; url?: string }> | undefined,
    developerInstructions?: string,
    preparedDispatch = false,
  ): boolean => {
    if (!sessionSendableRef.current
      && !(preparedDispatch && sessionReady && (!running || runtimeTerminalRef.current))) return false
    isNearBottomRef.current = true
    pendingAccountDraft.current = { message, attachments: [...atts] }
    chat.send(message, attachments, undefined, developerInstructions)
    // 调度期间仍可编辑；只清除已发送的原草稿和附件。
    setText(current => current === message ? '' : current)
    const sentPaths = new Set(attachments?.map(attachment => attachment.path))
    setAtts(current => current.filter(attachment => !sentPaths.has(attachment.path)))
    return true
  }

  const send = async () => {
    if (readOnly) return
    if (!chat || !canSend || sendingRef.current) return
    sendingRef.current = true
    const message = text
    const draftAttachments = [...atts]
    const attachments = atts.length
      ? atts.map((a) => ({ name: a.name, path: a.path, mime: a.mime ?? undefined, url: a.url }))
      : undefined
    const firstQuestion = items.find((item) => item.kind === 'user')
    if (sourceRoutingEnabled || !firstQuestion || firstQuestion.kind !== 'user') {
      dispatchMessage(message, attachments)
      sendingRef.current = false
      return
    }

    const dispatchAbort = new AbortController()
    dispatchAbortRef.current = dispatchAbort
    setDispatching(true)
    let dispatched = false
    try {
      const dispatch = await dispatchConsultQuestion(
        consultId,
        message.trim() || '补充附件',
        firstQuestion.displayText ?? firstQuestion.text,
        true,
        chat.currentEngine === 'claude' ? 'claude' : 'codex',
        dispatchAbort.signal,
      )
      if (dispatchAbort.signal.aborted) return
      dispatched = dispatchMessage(message, attachments, dispatch.prompt ?? undefined, true)
    } catch {
      if (dispatchAbort.signal.aborted) return
      dispatched = dispatchMessage(message, attachments, undefined, true)
    } finally {
      if (dispatchAbortRef.current === dispatchAbort) {
        dispatchAbortRef.current = null
        sendingRef.current = false
        setDispatching(false)
      }
    }
    if (!dispatched) return

    void classifyConsultQuestion(
        consultId,
        message.trim() || '补充附件',
        firstQuestion.displayText ?? firstQuestion.text,
        chat.currentEngine === 'claude' ? 'claude' : 'codex',
      )
      .then((result) => {
        if (result.classification !== 'NEW_QUESTION') return
        setNewQuestionDraft({ message, attachments: draftAttachments })
        setNewQuestionReason(result.reason)
      })
      .catch(() => undefined)
  }

  const title = questionTitle?.trim() || systemLabel
  const sessionContext = (systemStatus: string, routing: ReactNode) => {
    if (!phoneLayout) {
      return (
        <div className="fc-desktop-session-header" data-reading={readingHistory || undefined}>
          <div className="fc-desktop-session-row">
            <span className="fc-session-title-icon" aria-hidden="true">
              <MessagesSquare className="size-3.5" />
            </span>
            <h2 className="fc-desktop-session-title" title={title}>{title}</h2>
            <span className="fc-session-status-pill" data-state={readOnly ? 'archived' : archiving ? 'archiving' : 'active'}>
              <span className="fc-session-status-dot" aria-hidden="true" />
              {readOnly ? '已归档' : archiving ? '归档中…' : '进行中'}
            </span>
            {systemStatus !== title && <span className="fc-phone-context-status">{systemStatus}</span>}
          </div>
          {(routing || (!readOnly && !startupPending)) && (
            <div className="fc-desktop-session-meta">
              {routing ?? <span className="text-xs text-muted-foreground">当前系统 · {systemStatus}</span>}
              {!readOnly && !startupPending && <div className="fc-desktop-session-meta-extras">
                <ConsultPersonalLogin key={consultId} consultId={consultId} />
              </div>}
            </div>
          )}
        </div>
      )
    }
    return (
      <details className="fc-phone-context fc-session-context" data-reading={readingHistory || undefined}>
        <summary>
          <span className="fc-phone-title" title={title}>{title}</span>
          {(readOnly || archiving) && <span className="fc-session-archive-state">{readOnly ? '已归档' : '归档中…'}</span>}
          {systemStatus !== title && <span className="fc-phone-context-status">{systemStatus}</span>}
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </summary>
        <div className="fc-phone-context-details">
          {routing ?? <p className="px-3 pb-2 text-xs text-muted-foreground">当前系统 · {systemStatus}</p>}
          {!readOnly && !startupPending && <ConsultPersonalLogin key={consultId} consultId={consultId} />}
        </div>
      </details>
    )
  }

  return (
    <div className={embedded ? 'fc-embedded-conversation' : 'fc-conversation-layer absolute inset-0 z-30'} onClick={embedded ? undefined : onClose}>
      <ConsultPanel side="left" initialWidth={520} className="fc-console" onFiles={handleFiles}
        dropDisabled={readOnly || !sessionReady || archiving || startupPending} embedded={embedded}>
        {sizeControls => <>
        <div className="fc-console-scan" />

        {/* 头部 */}
        {embedded ? (!readOnly && sourceRoutingEnabled
          ? <ConsultRoutingStatus consultId={consultId} render={sessionContext} />
          : sessionContext(systemLabel, null)) : <>
        <div className="fc-conversation-header flex shrink-0 items-center justify-between gap-3 border-b border-slate-200/80 p-4">
          <div className="flex min-w-0 items-center gap-2.5">
            <MessagesSquare className="size-4 shrink-0 text-sky-600" />
            <div className="min-w-0">
              <div className="truncate text-[10px] uppercase tracking-[0.16em] text-sky-600/70">
                Consult Session · {systemLabel} · {roleLabel}
              </div>
              <h2 className="truncate text-sm font-semibold text-slate-900" title={questionTitle?.trim() || systemLabel}>
                {questionTitle?.trim() || systemLabel}
              </h2>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {sizeControls}
            {!readOnly && <button
              type="button"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                onArchive()
              }}
              disabled={archiving}
              className="flex min-w-[76px] items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-emerald-200 bg-emerald-50/80 px-2.5 py-1 text-[11px] text-emerald-700 transition-colors hover:bg-emerald-100 disabled:cursor-wait disabled:opacity-60"
              title="结束并归档本次咨询"
            >
              {archiving ? <Loader2 className="size-3 animate-spin" /> : <Archive className="size-3" />}
              {archiving ? '归档中…' : '结束归档'}
            </button>}
            {!embedded && <button type="button" onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-900" aria-label="收起">
              <X className="size-4" />
            </button>}
          </div>
        </div>

        {!readOnly && sourceRoutingEnabled && <ConsultRoutingStatus consultId={consultId} />}
        {!readOnly && !startupPending && <ConsultPersonalLogin key={consultId} consultId={consultId} />}
        </>}
        {/* 正常 bypass 不会触发；异常出现待确认时留在咨询面板提示，避免跳入 ADMIN-only 悬浮窗。 */}
        {pending && (
          <div className="shrink-0 border-b border-amber-200 bg-amber-50/80 px-4 py-2 text-[11px] text-amber-700">
            AI 需要额外确认，请在输入框补充相关信息后重新发送；业务咨询不会跳转到管理员专用悬浮窗。
          </div>
        )}

        {/* 消息流 */}
        <div ref={scrollRef} onScroll={handleMessageScroll} className="fc-message-stream min-h-0 min-w-0 flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {historyPagingEnabled && chat.historyLoading && items.length > 0 && (
            <div className="flex items-center justify-center gap-1.5 py-1 text-[11px] text-slate-400">
              <Loader2 className="size-3 animate-spin" /> 正在加载更早消息…
            </div>
          )}
          {historyPagingEnabled && chat.historyExhausted && items.length > 0 && (
            <div className="py-1 text-center text-[11px] text-slate-400">已到会话最早消息</div>
          )}
          {items.length === 0 && !running && (
            <p className="pt-8 text-center text-sm text-slate-400">正在接入 Forge…</p>
          )}
          {(() => {
            let userCount = 0
            return displayedItems.map((it, idx) => {
              if (it.kind === 'user') userCount += 1
              const turnIdx = userCount
              const next = displayedItems[idx + 1]
              const quotable = it.kind === 'assistant' ? visibleConsultAnswer(stripBug(it.text), running && !next) : it.kind === 'user' ? it.displayText ?? it.text : ''
              if (it.kind === 'assistant' && !quotable && !bugTurns.has(it.id)) return null
              if (it.kind === 'tool' && hasUnansweredBrowserFailure(displayedItems, idx, displayingActiveTurn)) {
                return <p key={it.id} role="status" className="pl-1 text-xs text-slate-600">浏览器调用失败，本轮没有返回页面结果。可以在本咨询中重试。</p>
              }
              if (it.kind !== 'assistant' && it.kind !== 'user' && it.kind !== 'error') return null
              const showRating = it.kind === 'assistant' && !!quotable && ((!next && !running) || next?.kind === 'user' || next?.kind === 'result')
              return (
                <div key={it.id} className="group space-y-1.5">
                  <MessageRow item={it} shown={quotable} onImageClick={setLightbox} />
                  {quotable.trim() && (
                    <div className={`fc-response-actions ${phoneLayout ? 'fc-phone-response-details' : ''} ${it.kind === 'user' ? 'justify-end' : ''}`}>
                      <ConsultMessageActions
                        align={it.kind === 'user' ? 'end' : 'start'}
                        copied={copiedMessageId === it.id}
                        onQuote={readOnly ? undefined : () => quoteMessage(quotable)}
                        onCopy={() => void copyMessage(it.id, quotable)}
                        onRead={speech && showRating && it.kind === 'assistant'
                          ? () => readPublishedAnswer(it.id, quotable) : undefined}
                        reading={readingId === it.id}
                      />
                      {showRating && it.kind === 'assistant' && it.forkAnchor && !readOnly && chat.currentEngine === 'codex' && (
                        <button type="button" aria-label="从此处分叉" title="从此处分叉"
                          className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline focus-visible:outline-2 disabled:opacity-50 sm:size-7"
                          disabled={running || chat.state !== 'ready'} onClick={() => chat.forkSession(it.forkAnchor!)}>
                          <GitBranch className="size-4 sm:size-3.5" aria-hidden="true" />
                        </button>
                      )}
                      {showRating && <>
                        {turnAudits.get(it.id) && <ConsultAuditRow audit={turnAudits.get(it.id)!} />}
                        {!readOnly && (phoneLayout ? (
                          <details><summary>{ratings.has(turnIdx) ? '已评价' : '评价'}</summary>
                            <RatingRow rating={ratings.get(turnIdx)} onGood={() => rateGood(turnIdx)} onBad={() => setBadDialog(turnIdx)} />
                          </details>
                        ) : (
                          <RatingRow rating={ratings.get(turnIdx)} onGood={() => rateGood(turnIdx)} onBad={() => setBadDialog(turnIdx)} />
                        ))}
                      </>}
                    </div>
                  )}
                  {readErrorId === it.id && <p role="status" className="text-xs text-muted-foreground">暂时无法朗读，可以重试或直接阅读这条回复。</p>}
                  {bugTurns.has(it.id) && (
                    <div className="flex items-center gap-1.5 pl-1 text-[11px] text-amber-700">
                      <Bug className="size-3" /> 已识别为缺陷并自动登记到 Bug 库
                    </div>
                  )}
                </div>
              )
            })
          })()}
          <ConsultDocuments key={consultId} sessionId={consultId} running={running} />
          {readOnly && chat.historyError && <div role="alert" className="text-sm text-slate-600">
            原会话暂时无法读取，归档内容仍保留。
            {onViewArchive && <button type="button" className="ml-2 min-h-11 underline" onClick={onViewArchive}>查看归档副本</button>}
          </div>}
          {readOnly ? null : startupError ? (
            <div className="flex items-start justify-between gap-3 border-l-2 border-red-300 pl-3 text-xs text-slate-600">
              <div>
                <p className="font-medium text-slate-800">首问发送失败</p>
                <p className="mt-1 leading-5 text-slate-500">{startupError}</p>
              </div>
              {onRetryStartup && (
                <button type="button" onClick={onRetryStartup} className="shrink-0 rounded-lg border border-slate-200 px-2.5 py-1.5 font-medium text-slate-700 hover:bg-slate-50">
                  重试发送
                </button>
              )}
            </div>
          ) : startupPending ? (
            <div className="flex items-center gap-2 text-xs text-slate-500">
              <Loader2 className="size-3.5 animate-spin" /> 正在上传附件并发送首问…
            </div>
          ) : (
            <ConsultConversationRuntimeStatus
              phase={conversationState.phase}
              sessionReady={sessionReady}
              runtimeFetching={runtime.runtimeFetching}
              onRestoreQuestion={restoreLastQuestion}
              onReconnect={reconnectSession}
              onRefetchRuntime={() => { responseRecovery.retry(); void runtime.refetchRuntime() }}
            />
          )}
        </div>

        {/* 组合器 */}
        {readOnly ? <div className="shrink-0 border-t border-slate-200 px-4 py-3 text-xs leading-5 text-slate-500">已归档 · 仅供阅读。如需继续讨论，请新建咨询。</div> : compactComposer ? <MobileConsultComposer inline={phoneLayout} inputRef={textRef} value={text} dictating={dictating} onChange={setText} attachments={atts}
          suggestion={suggestion} onAcceptSuggestion={acceptSuggestion} onDismissSuggestion={chat.dismissFollowUpPrediction}
          onFiles={handleFiles} onRemove={removeAtt} onPaste={onPaste} onSend={() => void send()} canSend={canSend}
          disabled={draftLocked} attachmentsDisabled={!sessionReady || atts.length + uploading >= MAX_ATT}
          busy={sendLocked} notice={attachmentError || (uploading ? '附件上传中…' : !sessionReady ? '连接恢复中，可先编辑追问' : sendLocked ? '正在回答，可先准备下一条问题' : null)}
          modelLabel={chat.currentModel ?? '当前咨询模型'}
          voice={voiceVisible && <ConsultVoiceActions key={consultId} iconOnly={phoneLayout} chat={chat} nativeVoiceEnabled={nativeVoiceEnabled} disabled={!sessionReady || archiving || startupPending || dispatching || uploading > 0} draftPending={Boolean(text.trim() || atts.length)} onDictatingChange={setDictating} onText={value => setText(previous => previous ? `${previous}\n${value}` : value)} />}
          interrupt={sessionReady && running ? <button type="button" aria-label="中断当前回答" onClick={interruptGeneration}><Square className="size-4" /></button> : undefined}
        /> : <div className="fc-desktop-composer shrink-0 border-t border-slate-200/80 p-3">
          <div className="rounded-2xl border border-slate-200 bg-white/65 p-2 shadow-[0_10px_28px_-24px_rgba(15,23,42,0.3)] transition-colors focus-within:border-sky-300 focus-within:bg-white/85 focus-within:shadow-[0_0_0_3px_rgba(56,189,248,0.1)]">
            {(atts.length > 0 || uploading > 0) && (
              <div className="mb-1.5 flex max-h-20 flex-wrap gap-2 overflow-y-auto px-1">
                {atts.map((a) => (
                  <div key={a.path} className="fc-attach-thumb relative flex items-center gap-1.5 rounded-lg py-1 pl-1 pr-6 text-[11px] text-slate-600">
                    {a.url ? <img src={a.url} alt={a.name} onClick={() => setLightbox(a.url!)} className="size-7 cursor-zoom-in rounded object-cover" /> : <span className="flex size-7 items-center justify-center rounded bg-slate-100 text-sky-600/80">📄</span>}
                    <span className="max-w-[120px] truncate">{a.name}</span>
                    <button type="button" onClick={() => removeAtt(a.path)} className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-900" aria-label="移除">
                      <X className="size-3" />
                    </button>
                  </div>
                ))}
                {uploading > 0 && (
                  <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 px-2 py-1.5 text-[11px] text-slate-500">
                    <Loader2 className="size-3.5 animate-spin" /> 上传中…
                  </div>
                )}
              </div>
            )}
            {attachmentError && (
              <p className="px-2 pb-1 text-xs text-red-600">{attachmentError}</p>
            )}
            <input ref={fileRef} type="file" multiple disabled={!sessionReady} className="hidden" onChange={(e) => handleFiles(e.target.files)} />
            <div className="fc-compose-line">
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={!sessionReady || atts.length + uploading >= MAX_ATT}
                className="flex items-center gap-1 rounded-lg px-1.5 py-1 text-[11px] text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40"
                aria-label="附件"
                title="上传附件：图片/Excel/Word/Markdown/PDF"
              >
                <Paperclip className="size-4" />
              </button>
              <ComposerTextarea
                ref={textRef}
                disabled={draftLocked}
                suggestion={suggestion}
                onAcceptSuggestion={value => { acceptSuggestion(value); textRef.current?.focus() }}
                onDismissSuggestion={chat.dismissFollowUpPrediction}
                rows={1}
                value={text}
                readOnly={dictating}
                onValueChange={setText}
                draftScope={consultId}
                aria-label="追问草稿"
                onPaste={onPaste}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || !e.shiftKey) return
                  e.preventDefault()
                  void send()
                }}
                placeholder={sendLocked
                  ? '可先编写追问，当前处理结束且会话就绪后可发送…'
                  : '继续追问或粘贴截图…'}
                title="Shift+Enter 发送，Enter 换行"
                className="w-full resize-none bg-transparent px-2 py-1.5 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none"
              />
              <div className="fc-compose-actions flex min-w-0 max-w-full flex-wrap items-center gap-1">
                {voiceVisible && <ConsultVoiceActions key={consultId} chat={chat} iconOnly
                  nativeVoiceEnabled={nativeVoiceEnabled}
                  onDictatingChange={setDictating}
                  disabled={!sessionReady || archiving || startupPending || dispatching || uploading > 0}
                  draftPending={Boolean(text.trim() || atts.length)}
                  onText={value => setText(previous => previous ? `${previous}\n${value}` : value)} />}
                {sessionReady
                  && (conversationState.phase === 'dispatching' || conversationState.phase === 'running')
                  && (
                  <button
                    type="button"
                    onClick={interruptGeneration}
                    className="flex items-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3 py-1.5 text-sm font-medium text-red-600 transition-colors hover:border-red-300 hover:bg-red-100"
                    title="中断当前处理并清除待发送消息"
                  >
                    <Square className="size-3.5 fill-current" /> 中断
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void send()}
                  disabled={!canSend}
                  className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-xs font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Send className="size-4" />
                  {!sessionReady ? '恢复中' : sendLocked ? '处理中' : '发送'}
                </button>
              </div>
            </div>
          </div>
        </div>

        }
        {badDialog !== null && (
          <BadFeedbackDialog onCancel={() => setBadDialog(null)} onSubmit={(c, r, co) => submitBad(badDialog, c, r, co)} />
        )}
        {newQuestionReason !== null && (
          <div className="absolute inset-0 z-50 flex items-center justify-center bg-slate-200/55 p-5 backdrop-blur-md">
            <div className="w-full max-w-sm rounded-2xl border border-white/90 bg-white/90 p-5 shadow-2xl">
              <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-amber-700">
                <ShieldAlert className="size-4" /> 这可能是一个新问题
              </div>
              <p className="text-sm leading-6 text-slate-600">
                当前输入与首轮问题可能不是同一事项。填写新标题后可直接开启新咨询，当前咨询会继续保留为进行中状态。
              </p>
              <p className="mt-2 text-xs text-slate-400">识别依据：{newQuestionReason}</p>
              <input
                value={newQuestionTitle}
                onChange={(event) => setNewQuestionTitle(event.target.value)}
                maxLength={33}
                autoFocus
                placeholder="填写新问题标题（必填）"
                className="mt-4 h-10 w-full rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-800 outline-none placeholder:text-slate-400 focus:border-amber-300"
              />
              {newQuestionError && <p className="mt-2 text-xs text-rose-600">{newQuestionError}</p>}
              <div className="mt-5 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setNewQuestionReason(null)
                    setNewQuestionDraft(null)
                    setNewQuestionTitle('')
                    setNewQuestionError(null)
                  }}
                  className="rounded-xl px-3 py-2 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-900"
                >
                  仍作为追问
                </button>
                <button
                  type="button"
                  disabled={!newQuestionTitle.trim() || startingNewQuestion}
                  onClick={async () => {
                    setStartingNewQuestion(true)
                    setNewQuestionError(null)
                    try {
                      if (!newQuestionDraft) return
                      await onStartNew(newQuestionTitle.trim(), newQuestionDraft.message, newQuestionDraft.attachments)
                      setNewQuestionReason(null)
                      setNewQuestionDraft(null)
                      setNewQuestionTitle('')
                    } catch (error) {
                      setNewQuestionError(error instanceof Error ? error.message : '新建咨询失败，请重试')
                    } finally {
                      setStartingNewQuestion(false)
                    }
                  }}
                  className="flex min-w-[88px] items-center justify-center gap-1 rounded-xl bg-amber-400 px-3 py-2 text-sm font-medium text-amber-950 hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {startingNewQuestion && <Loader2 className="size-3.5 animate-spin" />}
                  新建咨询
                </button>
              </div>
            </div>
          </div>
        )}
        </>}
      </ConsultPanel>
      {lightbox && <ImageLightbox src={lightbox} onClose={() => setLightbox(null)} />}
    </div>
  )
}

const AUDIT_TONE: Record<AuditState, string> = {
  running: 'border-sky-200 bg-sky-50 text-sky-700',
  pass: 'border-emerald-200 bg-emerald-50 text-emerald-700',
  idle: 'border-slate-200 bg-slate-50/80 text-slate-500',
  warn: 'border-amber-200 bg-amber-50 text-amber-700',
}

function ConsultAuditRow({ audit }: { audit: ConsultTurnAudit }) {
  const { domain, sources, knowledge, database } = audit
  if (!domain.evidence.length && !database.evidence.length && !sources.length && !knowledge.length) return null
  const evidenceCount = sources.length + knowledge.length + domain.evidence.length + database.evidence.length

  return (
    <details className="fc-answer-evidence">
      <summary className="fc-evidence-trigger">
        <Layers className="size-3.5 shrink-0" aria-hidden="true" />
        <span>查看依据</span>
        {evidenceCount > 0 && <span className="fc-evidence-count">{evidenceCount}</span>}
        <ChevronDown className="fc-evidence-chevron size-3 shrink-0" aria-hidden="true" />
      </summary>
      <div className="fc-evidence-tray">
        {sources.length > 0 && <AuditBadge icon={<FileCode2 className="size-3" />} label={`源码 · ${sources.length} 次`} state="idle" evidence={sources} />}
        {knowledge.length > 0 && <AuditBadge icon={<BookOpen className="size-3" />} label={`业务资料 · ${knowledge.length} 次`} state="idle" evidence={knowledge} />}
        {domain.evidence.length > 0 && <AuditBadge
          icon={<GitBranch className="size-3" />}
          label={`业务图 · ${domain.evidence.length} 次`}
          state={domain.state}
          evidence={domain.evidence}
        />}
        {database.evidence.length > 0 && <AuditBadge
          icon={database.state === 'warn' ? <ShieldAlert className="size-3" /> : <Database className="size-3" />}
          label={database.label}
          state={database.state}
          evidence={database.evidence}
        />}
      </div>
    </details>
  )
}

function AuditBadge({ icon, label, state, evidence = [] }: {
  icon: ReactNode
  label: string
  state: AuditState
  evidence?: AuditEvidence[]
}) {
  const details = evidence
    .map((entry) => [
      entry.toolName,
      entry.input ? `输入：${entry.input}` : '',
      entry.output ? `结果：${entry.output}` : '',
      entry.isError ? '调用失败' : '',
    ].filter(Boolean).join('\n'))
    .join('\n\n')
  const content = (
    <span className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] ${AUDIT_TONE[state]}`}>
      {state === 'running' ? <CircleDashed className="size-3 animate-spin" /> : icon}
      {label}
    </span>
  )
  return details ? <details className="group/audit cursor-pointer" title="点击查看调用证据"><summary className="list-none">{content}</summary><pre className="mt-1 max-w-[460px] whitespace-pre-wrap rounded-lg border border-slate-200 bg-slate-900 p-2 text-[10px] leading-relaxed text-slate-200">{details}</pre></details> : content
}

function RatingRow({ rating, onGood, onBad }: { rating?: Rating; onGood: () => void; onBad: () => void }) {
  return (
    <div className="flex items-center gap-2 pl-1 pt-0.5">
      <span className="text-[10px] text-slate-400">这条回答满意吗？</span>
      <button
        type="button"
        onClick={onGood}
        className={`flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors ${rating === 'GOOD' ? 'bg-emerald-50 text-emerald-700' : 'text-slate-500 hover:bg-slate-100'}`}
      >
        <ThumbsUp className="size-3" /> 有帮助
      </button>
      <button
        type="button"
        onClick={onBad}
        className={`flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition-colors ${rating === 'BAD' ? 'bg-red-50 text-red-700' : 'text-slate-500 hover:bg-slate-100'}`}
      >
        <ThumbsDown className="size-3" /> 不满意
      </button>
      {rating && <span className="text-[10px] text-slate-400">已反馈，谢谢</span>}
    </div>
  )
}

function BadFeedbackDialog({ onSubmit, onCancel }: { onSubmit: (category: string, reason: string, correct: string) => void; onCancel: () => void }) {
  const [category, setCategory] = useState(BAD_CATEGORIES[0])
  const [reason, setReason] = useState('')
  const [correct, setCorrect] = useState('')
  return (
    <div className="fc-backdrop absolute inset-0 z-40 flex items-center justify-center p-5" onClick={onCancel}>
      <div className="fc-panel w-full max-w-md rounded-2xl p-5" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-900">
            <ThumbsDown className="size-4 text-red-500" /> 反馈这条回答的问题
          </h3>
          <button type="button" onClick={onCancel} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-900" aria-label="关闭">
            <X className="size-4" />
          </button>
        </div>
        <div className="mb-3">
          <div className="mb-1.5 text-[11px] text-slate-500">问题类型</div>
          <div className="flex flex-wrap gap-1.5">
            {BAD_CATEGORIES.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setCategory(c)}
                className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                  category === c ? 'border-sky-300 bg-sky-50 text-sky-700' : 'border-slate-200 bg-white/60 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {c}
              </button>
            ))}
          </div>
        </div>
        <div className="mb-3">
          <div className="mb-1.5 text-[11px] text-slate-500">具体原因</div>
          <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="哪里不对 / 你期望的是什么…" className="fc-glass-input w-full resize-none rounded-lg px-2.5 py-1.5 text-sm" />
        </div>
        <div className="mb-4">
          <div className="mb-1.5 text-[11px] text-slate-500">正确答案（可选，若你知道）</div>
          <textarea rows={2} value={correct} onChange={(e) => setCorrect(e.target.value)} placeholder="填写正确的操作/结论，帮助我们改进知识库" className="fc-glass-input w-full resize-none rounded-lg px-2.5 py-1.5 text-sm" />
        </div>
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onCancel} className="rounded-xl px-4 py-2 text-sm text-slate-500 hover:bg-slate-100 hover:text-slate-900">
            取消
          </button>
          <button
            type="button"
            onClick={() => onSubmit(category, reason, correct)}
            className="rounded-xl bg-gradient-to-r from-sky-400 to-indigo-500 px-4 py-2 text-sm font-medium text-white shadow-[0_8px_30px_-8px_rgba(99,102,241,0.8)] transition-transform hover:scale-[1.03]"
          >
            提交反馈
          </button>
        </div>
      </div>
    </div>
  )
}

const MessageRow = memo(function MessageRow({ item, shown, onImageClick }: { item: ChatItem; shown: string; onImageClick: (src: string) => void }) {
  const messageTime = formatMessageTime(item.ts)
  if (item.kind === 'user') {
    return (
      <div className="flex flex-col items-end gap-1">
        {item.attachments && item.attachments.length > 0 && (
          <div className="flex flex-wrap justify-end gap-1.5">
            {item.attachments.map((a, i) => {
              const src = a.url && attachmentRequestUrl(a.url)
              return src ? (
                <ConsultAttachmentThumbnail key={i} name={a.name} src={src} onOpen={onImageClick} className="size-16" />
              ) : (
                <span key={i} className="rounded-lg border border-slate-200 bg-white/65 px-2 py-1 text-[11px] text-slate-600">📄 {a.name}</span>
              )
            })}
          </div>
        )}
        {shown.trim() && (
          <div className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-tr-sm border border-blue-200 bg-blue-500 px-3 py-2 text-sm text-white shadow-[0_10px_24px_-16px_rgba(37,99,235,0.65)]">
            {shown}
          </div>
        )}
        {messageTime && <MessageTime timestamp={item.ts!} label={messageTime} align="right" />}
      </div>
    )
  }
  if (item.kind === 'assistant') {
    if (!shown) return null
    return (
      <div className="flex w-full min-w-0 max-w-full flex-col items-start gap-1.5">
        <div className="fc-assistant-card min-w-0 w-full max-w-full rounded-2xl border border-border/80 bg-card px-5 py-4 shadow-[0_2px_12px_-6px_rgba(15,23,42,0.08)]">
          <div className="fc-assistant-meta mb-2.5 flex items-center gap-2">
            <span className="fc-assistant-avatar" aria-hidden="true">
              <Sparkles className="size-3.5" />
            </span>
            <span className="text-xs font-semibold text-foreground">Forge 助手</span>
            {messageTime && <MessageTime timestamp={item.ts!} label={messageTime} align="left" />}
          </div>
          <ConsultAnswerContent text={shown}><Markdown text={shown} className="fc-md" /></ConsultAnswerContent>
        </div>
      </div>
    )
  }
  // 本模块聊天框不展示工具调用信息（item.kind === 'tool' 直接忽略）。
  if (item.kind === 'error') {
    return (
      <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
        出错：{item.message}
      </div>
    )
  }
  return null
})

function formatMessageTime(timestamp?: number): string | null {
  if (!timestamp) return null
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return null
  const now = new Date()
  const sameDay = date.toDateString() === now.toDateString()
  if (sameDay) return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const options: Intl.DateTimeFormatOptions = {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }
  if (date.getFullYear() !== now.getFullYear()) options.year = 'numeric'
  return date.toLocaleString([], options)
}

function MessageTime({ timestamp, label, align }: { timestamp: number; label: string; align: 'left' | 'right' }) {
  return (
    <time
      dateTime={new Date(timestamp).toISOString()}
      title={new Date(timestamp).toLocaleString()}
      className={`px-1 text-[10px] tabular-nums text-slate-400 ${align === 'right' ? 'text-right' : 'text-left'}`}
    >
      {label}
    </time>
  )
}
