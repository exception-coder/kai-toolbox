import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Check, ChevronDown, ImagePlus, Plus, Send, Sparkles, Square, UsersRound } from 'lucide-react'
import { Link, Navigate } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ApiError } from '@/lib/api'
import { useAuth } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { ComposerTextarea } from '../components/ComposerTextarea'
import { MessageList } from '../components/MessageList'
import { PermissionDialog } from '../components/PermissionDialog'
import { QuestionDialog } from '../components/QuestionDialog'
import { ReceivedShareNavigation } from '../components/ReceivedShareNavigation'
import { SharedConversationHeader } from '../components/SharedConversationHeader'
import { SharedQueueControl } from '../components/SharedQueueControl'
import { useComposerFileUpload } from '../hooks/useComposerFileUpload'
import { useMobileViewport } from '../hooks/useMobileViewport'
import { useSharedDiscussion } from '../hooks/useSharedDiscussion'
import { useDraftAttachments, useDraftAttachmentUploads } from '../lib/attachmentDraftPref'
import { useDraft } from '../lib/draftPref'
import { useWorkbenchPageTheme, useWorkbenchTheme } from '../lib/workbenchTheme'
import { useChatRuntime } from '../runtime/ChatRuntimeContext'
import { discussionImages, getSharedSession, postDiscussion, sharedSessionPath } from '../sessionSharingApi'
import type { ChatItem } from '../types'
import '../styles/workbench-theme.css'
import '../styles/mobile-workspace.css'
import '../styles/mobile-composer.css'

function readDiscussionRecipient(key: string) {
  try { return localStorage.getItem(key) === 'ai' } catch { return false }
}

export function SharedConversation({ sessionId }: { sessionId: string }) {
  const { activate, chat } = useChatRuntime()
  const { user } = useAuth()
  const mobile = useMobileViewport()
  useWorkbenchPageTheme(useWorkbenchTheme())
  const textarea = useRef<HTMLTextAreaElement>(null)
  const { data: session, error: accessError, refetch } = useQuery({
    queryKey: ['claude-chat-collaboration', user?.userId, sessionId],
    queryFn: () => getSharedSession(sessionId),
    retry: false,
    refetchInterval: 10_000,
  })
  const recheckAccess = useCallback(() => { void refetch() }, [refetch])
  const current = chat?.sessionId === sessionId ? chat : null
  const canReply = session?.id === sessionId && session.collaborate === true && !accessError
  useEffect(() => { if (canReply) activate() }, [activate, canReply])
  const denied = current?.collaborationAccessLost || (session && session.id !== sessionId)
    || (accessError instanceof ApiError && [401, 403, 404].includes(accessError.status))
  const ready = canReply && !denied && current?.state === 'ready' && !current.reviewOnly
  const discussion = useSharedDiscussion(sessionId, canReply && !denied && session?.discussionEnabled !== undefined)
  const groupMode = discussion.enabled ?? session?.discussionEnabled ?? false
  const canAttach = !groupMode || discussion.imagesSupported
  const recipientKey = `forge.shared-recipient:${user?.userId ?? 'local'}:${sessionId}`
  const savedMention = useMemo(() => readDiscussionRecipient(recipientKey), [recipientKey])
  const [recipient, setRecipient] = useState<{ key: string; ai: boolean }>()
  const mention = recipient?.key === recipientKey ? recipient.ai : savedMention
  const [recipientOpen, setRecipientOpen] = useState(false)
  const [quotePicker, setQuotePicker] = useState(false)
  const restoreComposerFocus = useRef(false)
  const [quotes, setQuotes] = useState<Array<{ id: number; label: string }>>([])
  const [posting, setPosting] = useState(false)
  const [postNotice, setPostNotice] = useState<{ text: string; failed: boolean }>()
  const retry = useRef<{ key: string; requestId: string } | null>(null)
  const submitting = useRef(false)
  const draftScope = groupMode ? `discussion:${sessionId}` : sessionId
  const attachmentScope = groupMode ? `${draftScope}:${user?.userId ?? ''}` : sessionId
  const [draft, setDraft] = useDraft(draftScope)
  useEffect(() => { setRecipientOpen(false); setQuotePicker(false); setQuotes([]); setPostNotice(undefined) }, [groupMode, recipientKey])
  const [attachments, setAttachments] = useDraftAttachments(attachmentScope)
  const [uploading] = useDraftAttachmentUploads(attachmentScope)
  const { uploadFiles, error } = useComposerFileUpload({ sessionId, draftKey: attachmentScope, imageOnly: groupMode,
    disabled: !canAttach || (groupMode ? !canReply || Boolean(denied) : !ready) || posting, limit: 10 })
  const pending = current?.pending
  const shouldEnqueue = ready && (current.running || current.backgroundTasks.length > 0 || !!pending || current.queued.length > 0)
  const items = useMemo(() => {
    const conversation = current?.items.filter(item => item.kind !== 'error'
      && (item.kind !== 'warning' || item.code === 'SEND_NOT_DISPATCHED' && item.sourceMessageId)) ?? []
    if (!discussion.messages.length) return conversation
    const merged = conversation.slice() as ChatItem[]
    for (const message of discussion.messages) {
      const row: ChatItem = { ...message, kind: 'user', id: `discussion-${message.id}`, discussionId: message.id,
        attachments: discussionImages(sessionId, message) }
      const next = merged.findIndex(item => item.ts != null && item.ts > message.ts)
      merged.splice(next < 0 ? merged.length : next, 0, row)
    }
    return merged
  }, [current?.items, discussion.messages, sessionId])
  const suggestion = !groupMode && ready && !current.running && current.backgroundTasks.length === 0 && !pending
    && current.currentEngine === (current.followUpPrediction?.engine ?? 'codex') && current.currentProviderKind !== 'thirdParty'
    && !attachments.length && !uploading && current.followUpPrediction?.sessionId === sessionId
    ? current.followUpPrediction.text : null

  const quoteDiscussion = useCallback((item: (typeof discussion.messages)[number]) => {
    setQuotes(previous => previous.length >= 5 || previous.some(quote => quote.id === item.id) ? previous : [
      ...previous, { id: item.id, label: `${item.author.displayName} · ${item.text.slice(0, 60) || '图片'}` },
    ])
    setRecipientOpen(false)
    setQuotePicker(false)
  }, [])

  function chooseRecipient(ai: boolean) {
    setRecipient({ key: recipientKey, ai })
    try { localStorage.setItem(recipientKey, ai ? 'ai' : 'members') } catch { /* Use the in-page choice if storage is unavailable. */ }
    setRecipientOpen(false)
    if (!ai) { setQuotePicker(false); setQuotes([]) }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (groupMode) {
      if (!canReply || denied || submitting.current || uploading || (!draft.trim() && !attachments.length)
        || (attachments.length > 0 && !canAttach) || (mention && !ready)) return
      const references = mention ? quotes.map(quote => quote.id) : []
      const attachmentIds = attachments.map(file => file.id)
      const key = JSON.stringify([sessionId, mention, draft, references, attachmentIds])
      const requestId = retry.current?.key === key ? retry.current.requestId : crypto.randomUUID()
      retry.current = { key, requestId }
      submitting.current = true
      setPosting(true)
      setPostNotice(undefined)
      try {
        await postDiscussion(sessionId, mention, { requestId, text: draft, references, attachmentIds })
        retry.current = null
        setDraft('')
        setAttachments([])
        setQuotes([])
        if (mention) setPostNotice({ text: '已提交给 AI，可在发送记录核对进度。', failed: false })
        else void discussion.refresh()
      } catch (failure) {
        const rejected = failure instanceof ApiError && failure.status >= 400 && failure.status < 500
        setPostNotice({ text: rejected ? `${failure.message}。草稿已保留。` : '发送结果未确认。草稿已保留，可重试。', failed: true })
        void refetch()
        void discussion.refresh()
      } finally {
        submitting.current = false
        setPosting(false)
      }
      return
    }
    if (!current || !ready || uploading || (!draft.trim() && !attachments.length)) return
    const files = attachments.map(({ name, path, mime, previewUrl }) => ({ name, path, mime, url: previewUrl }))
    if (shouldEnqueue) {
      if (current.enqueue(draft, files) === false) return
    } else if (current.send(draft, files) === false) return
    setDraft('')
    setAttachments([])
  }

  if (!denied && !accessError && session?.id === sessionId && !session.collaborate) {
    return <Navigate replace to={sharedSessionPath(sessionId)} />
  }
  if (denied || accessError) return <section className="flex h-full min-h-0 flex-col bg-background">
    <SharedConversationHeader title={null} mode={denied ? '无访问权限' : '正在核验'} />
    <div className="mx-auto w-full max-w-xl space-y-3 p-5 text-sm">
      <p role="alert">{denied ? '无法继续访问。请确认登录账号，或联系分享人核对授权。' : '暂时无法核验权限，请检查网络后重试。'}</p>
      {denied ? <Button asChild variant="outline" className="min-h-11"><Link to={sharedSessionPath(sessionId)} replace>重新检查共享权限</Link></Button>
        : <Button variant="outline" className="min-h-11" onClick={() => void refetch()}>重试</Button>}
    </div>
  </section>

  return <div className="flex h-full min-h-0 w-full min-w-0 overflow-hidden bg-background">
    {canReply && <ReceivedShareNavigation session={session} />}
    <section className="cc-mobile-coding-workspace cc-shared-conversation flex min-h-0 min-w-0 flex-1 flex-col overflow-clip bg-background">
    <SharedConversationHeader title={canReply ? session.title : null} mode={canReply ? '可回复' : '正在核验'}
      session={canReply ? session : null} onAccessLost={recheckAccess} />
    {canReply && (current || groupMode) ? <div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col">
      {discussion.cursor && <Button type="button" variant="ghost" className="min-h-11 self-start" disabled={discussion.loading}
        onClick={() => void discussion.older()}>更早的成员讨论</Button>}
      {discussion.error && <button type="button" className="min-h-11 px-2 text-left text-sm underline"
        onClick={() => void discussion.refresh()}>讨论暂不可读，重新检查</button>}
      <MessageList sessionKey={sessionId} items={items} running={current?.running ?? false}
      engineLabel={session?.engine ?? undefined} connState={current?.state} copyOnly mobileWorkspace showUserAuthors showExecutionDetails={false}
      getUserMessageBadge={item => item.discussionId != null ? { label: '成员讨论', tone: 'muted' } : null}
      onLoadEarlier={current ? () => void current.loadHistory(false) : undefined} onLoadLatest={current ? () => current.loadHistory(true) : undefined}
      loadingEarlier={current?.historyLoading} exhausted={current?.historyExhausted}
      loadEarlierError={current?.historyError ? '历史读取失败，点此重试' : null} /></div>
      : <p role="status" className="flex-1 p-4 text-sm text-muted-foreground">正在连接共享会话…</p>}
    {canReply && current?.errorMessage && <p role="alert" className="shrink-0 border-t px-4 py-2 text-sm text-muted-foreground">{current.errorMessage}</p>}
    {canReply && !ready && <p role="status" className="shrink-0 border-t px-4 py-2 text-sm text-muted-foreground">{groupMode ? 'AI 连接就绪后可以请 AI 回复。' : '连接就绪后可以回复。'}</p>}
    {(ready || canReply && groupMode) && <div className="cc-focus-composer mx-auto w-full max-w-5xl shrink-0 border-t bg-background px-3 pb-[max(20px,env(safe-area-inset-bottom))]">
      {ready && current && <SharedQueueControl key={sessionId} chat={current} mobile={mobile} />}
      <form onSubmit={submit}>
      {groupMode && <>
        {postNotice && <p role={postNotice.failed ? 'alert' : 'status'} className="px-2 text-sm text-muted-foreground">{postNotice.text}</p>}
        {mention && quotes.length > 0 && <div className="cc-shared-quotes flex max-h-24 flex-wrap overflow-y-auto">{quotes.map(quote => <Button key={quote.id} type="button" variant="ghost" className="max-w-full min-h-11"
          aria-label={`移除引用 ${quote.label}`} disabled={posting}
          onClick={() => setQuotes(previous => previous.filter(item => item.id !== quote.id))}>
          <span className="truncate">{quote.label}</span><span aria-hidden="true">×</span>
        </Button>)}</div>}
      </>}
      {attachments.length > 0 && <div className="flex max-h-24 min-w-0 flex-wrap gap-1 overflow-y-auto">
        {attachments.map(file => <Button key={file.id} type="button" variant="ghost" size="sm" className="min-w-0 max-w-full"
          aria-label={`移除附件 ${file.name}`} disabled={posting} onClick={() => setAttachments(files => files.filter(item => item.id !== file.id))}>
          {groupMode && file.previewUrl && <img src={file.previewUrl} alt="" className="size-6 shrink-0 rounded object-cover" />}
          <span className="truncate">{file.name}</span><span aria-hidden="true">×</span>
        </Button>)}
      </div>}
      {error && <p role="alert" className="mb-2 text-sm text-destructive">{error}</p>}
      <div className="mobile-composer-card cc-inline-composer flex min-w-0 items-end gap-1 rounded-xl border bg-background p-1 focus-within:ring-1 focus-within:ring-ring [&>.cc-composer-text]:flex-1 [&>.cc-composer-text]:self-center">
        {canAttach && <label className="cc-composer-more relative inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-md focus-within:ring-2">
          {groupMode ? <ImagePlus aria-hidden="true" className="size-5" /> : <Plus aria-hidden="true" className="size-5" />}
          <input type="file" multiple accept={groupMode ? 'image/png,image/jpeg,image/gif,image/webp' : undefined}
            aria-label={groupMode ? '添加图片' : '添加附件'} disabled={!!uploading || posting} className="sr-only" onChange={event => {
            void uploadFiles(event.target.files)
            event.target.value = ''
          }} />
        </label>}
        <ComposerTextarea ref={textarea} aria-label="消息输入" value={draft} onChange={event => setDraft(event.target.value)}
          readOnly={posting} maxLength={groupMode ? 6000 : undefined}
          compact={mobile} draftScope={draftScope} suggestion={suggestion}
          onAcceptSuggestion={text => {
            if (draft || !suggestion) return
            setDraft(text)
            current?.dismissFollowUpPrediction()
            textarea.current?.focus()
          }}
          onDismissSuggestion={() => current?.dismissFollowUpPrediction()}
          onKeyDown={event => {
            if (event.key !== 'Enter' || event.shiftKey || window.matchMedia?.('(pointer: coarse)').matches) return
            event.preventDefault()
            if (!event.repeat) event.currentTarget.form?.requestSubmit()
          }}
          onPaste={event => { if (canAttach && event.clipboardData.files.length) { event.preventDefault(); void uploadFiles(event.clipboardData.files) } }}
          rows={1} className="block max-h-32 min-h-11 w-full resize-none bg-transparent px-2 py-2.5 text-base leading-6 outline-none" placeholder={groupMode ? mention ? '问 AI…' : '和成员讨论…' : '输入消息…'} />
        {current?.running && <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0" disabled={current.interrupting}
          aria-label="停止当前回复" onClick={current.interrupt}><Square /></Button>}
        {groupMode && <Popover open={recipientOpen} onOpenChange={open => { setRecipientOpen(open); if (!open) setQuotePicker(false) }}>
          <PopoverTrigger asChild><Button type="button" variant="ghost" disabled={posting}
            aria-label={`发送对象：${mention ? 'AI' : '成员'}`}
            className={cn('min-h-11 shrink-0 gap-1 rounded-full px-2', mention ? 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary' : 'bg-muted/55')}
            onPointerDown={() => { restoreComposerFocus.current = document.activeElement === textarea.current }}>
            {mention ? <Sparkles aria-hidden="true" /> : <UsersRound aria-hidden="true" className="text-muted-foreground" />}
            {mention ? 'AI' : '成员'}<ChevronDown aria-hidden="true" className="text-muted-foreground" />
          </Button></PopoverTrigger>
          <PopoverContent side="top" align="end" collisionPadding={12} aria-label={quotePicker ? '选择讨论' : '发给谁'}
            className="max-h-[min(48dvh,var(--radix-popover-content-available-height))] w-52 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl p-1.5"
            onInteractOutside={() => { restoreComposerFocus.current = false }}
            onCloseAutoFocus={event => {
              if (!restoreComposerFocus.current) return
              event.preventDefault()
              restoreComposerFocus.current = false
              textarea.current?.focus({ preventScroll: true })
            }}>
            {quotePicker ? <>
              <Button autoFocus type="button" variant="ghost" className="min-h-11 w-full justify-start" onClick={() => setQuotePicker(false)}>返回发送对象</Button>
              {!discussion.messages.length && <p className="p-3 text-sm text-muted-foreground">暂无可引用的讨论</p>}
              {discussion.messages.slice().reverse().map(item => <Button key={item.id} type="button" variant="ghost"
                className="min-h-11 w-full justify-start text-left" disabled={quotes.some(quote => quote.id === item.id) || quotes.length >= 5}
                onClick={() => quoteDiscussion(item)}><span className="truncate">{item.author.displayName} · {item.text || '图片'}</span></Button>)}
            </> : <>
              <p className="px-3 py-2 text-xs font-medium text-muted-foreground">发给谁</p>
              {[false, true].map(ai => {
                const label = ai ? 'AI' : '成员'
                const description = ai ? '请 AI 回复' : '在共享会话里讨论'
                const selected = mention === ai
                return <Button key={label} type="button" variant="ghost" aria-label={label} aria-description={description}
                  aria-pressed={selected} className={cn('h-auto min-h-12 w-full justify-start gap-2.5 px-2 py-1.5 text-left', selected && 'bg-accent')}
                  onClick={() => chooseRecipient(ai)}>
                  <span className={cn('grid size-8 shrink-0 place-items-center rounded-md', ai ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground')}>
                    {ai ? <Sparkles aria-hidden="true" /> : <UsersRound aria-hidden="true" />}
                  </span>
                  <span className="min-w-0 flex-1 leading-tight">
                    <span className="block">{label}</span>
                    <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{description}</span>
                  </span>
                  {selected && <Check aria-hidden="true" className="text-primary" />}
                </Button>
              })}
              {mention && <div className="border-t">
                <Button type="button" variant="ghost" className="min-h-11 w-full justify-start"
                  disabled={quotes.length >= 5} onClick={() => setQuotePicker(true)}>引用讨论</Button>
                <p className="px-3 pb-2 text-xs text-muted-foreground">AI 接收本条消息、图片和手动引用</p>
              </div>}
            </>}
          </PopoverContent>
        </Popover>}
        <Button type="submit" size="icon" className="cc-composer-send size-11 shrink-0"
            disabled={!!uploading || (!draft.trim() && !attachments.length) || (!canAttach && attachments.length > 0)
              || groupMode && (posting || mention && !ready)}
            aria-label={groupMode ? mention ? '发送给 AI' : '发送给成员' : shouldEnqueue ? '加入待发送' : '发送'}>
          <Send />
        </Button>
      </div>
      {!!uploading && <p role="status" className="px-3 text-xs text-muted-foreground">正在上传附件…</p>}
      </form>
    </div>}
    {ready && pending?.kind === 'permission' && <PermissionDialog toolName={pending.toolName} input={pending.input}
      onAllow={() => current?.decide({ type: 'decision', reqId: pending.reqId, behavior: 'allow' })}
      onDeny={() => current?.decide({ type: 'decision', reqId: pending.reqId, behavior: 'deny' })} />}
    {ready && pending?.kind === 'question' && <QuestionDialog questions={pending.questions}
      onCancel={() => current?.decide({ type: 'decision', reqId: pending.reqId, behavior: 'deny' })}
      onSubmit={answers => current?.decide({ type: 'decision', reqId: pending.reqId, behavior: 'allow', answers })} />}
    </section>
  </div>
}
