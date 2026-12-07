import { useCallback, useEffect, useRef, useState } from 'react'
import { Navigate, useParams } from 'react-router-dom'
import { Lock } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError } from '@/lib/api'
import { MessageCopyButton } from '../components/MessageCopyButton'
import { ReceivedShareNavigation } from '../components/ReceivedShareNavigation'
import { SharedConversationHeader } from '../components/SharedConversationHeader'
import { SharedMemberAvatar } from '../components/SharedMemberAvatar'
import { useWorkbenchPageTheme, useWorkbenchTheme } from '../lib/workbenchTheme'
import { useSharedDiscussion } from '../hooks/useSharedDiscussion'
import { attachmentRequestUrl } from '../lib/attachmentAccess'
import { collaborationPath, discussionImages, getSharedMessages, getSharedSession, type SharedMessage, type SharedSession } from '../sessionSharingApi'
import { engineName } from '../components/chatStatus'

/** 只读投影，讨论图片按会话授权读取。 */
export function SharedSessionPage() {
  useWorkbenchPageTheme(useWorkbenchTheme())
  const { sessionId = '' } = useParams()
  return <SharedSessionContent key={sessionId} sessionId={sessionId} />
}

function SharedSessionContent({ sessionId }: { sessionId: string }) {
  const [session, setSession] = useState<SharedSession | null>(null)
  const [messages, setMessages] = useState<SharedMessage[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [denied, setDenied] = useState(false)
  const [warning, setWarning] = useState('')
  const discussion = useSharedDiscussion(sessionId, session?.discussionEnabled !== undefined && !denied)
  const visible: (SharedMessage & { discussion?: boolean; attachments?: ReturnType<typeof discussionImages> })[] =
    discussion.messages.length ? [...messages, ...discussion.messages.map(message => ({
    ...message, id: `discussion-${message.id}`, kind: 'user', discussion: true, engine: undefined,
    attachments: discussionImages(sessionId, message),
  }))].sort((left, right) => (left.ts ?? 0) - (right.ts ?? 0)) : messages
  const generation = useRef(0)
  const load = useCallback(async (older?: string) => {
    const request = ++generation.current
    setBusy(true); setError(''); setDenied(false)
    try {
      const info = await getSharedSession(sessionId)
      if (generation.current !== request) return
      if (info.id !== sessionId) throw new ApiError(403, null, 'Shared session mismatch')
      setSession(info)
      if (info.collaborate) return
      const page = await getSharedMessages(sessionId, older)
      if (generation.current !== request) return
      setMessages(previous => older ? [...page.items, ...previous].filter((m, i, all) => all.findIndex(x => x.id === m.id) === i) : page.items)
      setCursor(page.nextCursor)
      setWarning(page.transcriptMissing ? '早期会话记录已不可读取。' : page.historyGap ? '部分会话记录不可用。' : '')
    } catch (e) {
      if (generation.current !== request) return
      setSession(null); setMessages([]); setCursor(null); setWarning('')
      const accessDenied = e instanceof ApiError && [401, 403, 404].includes(e.status)
      setDenied(accessDenied)
      setError(accessDenied ? '无法继续访问。请确认登录账号，或联系分享人核对授权。' : '暂时无法读取共享会话，请检查网络后重试。')
    } finally { if (generation.current === request) setBusy(false) }
  }, [sessionId])
  useEffect(() => { setSession(null); setMessages([]); void load(); return () => { generation.current++ } }, [load])
  const recheckAccess = useCallback(() => { void load() }, [load])

  if (session?.collaborate) return <Navigate replace to={collaborationPath(sessionId)} />

  return <div className="flex h-full min-h-0 w-full min-w-0 overflow-hidden bg-background">
    {session && <ReceivedShareNavigation session={session} />}
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
    <SharedConversationHeader title={session?.title} mode={denied ? '无访问权限' : session ? '只读' : '正在核验'}
      session={session} onRefresh={session && !busy ? recheckAccess : undefined} onAccessLost={recheckAccess} />
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3 sm:px-6">
      <div className="mx-auto max-w-4xl">
      {error && <div className="space-y-3 py-3 text-sm"><p role="alert">{error}</p>
        <Button variant="outline" className="min-h-11" onClick={() => void load()}>重新检查</Button></div>}
      {warning && <p role="status" className="mb-4 text-sm text-muted-foreground">{warning}</p>}
      {cursor && <Button variant="ghost" disabled={busy} onClick={() => void load(cursor)}>加载更早消息</Button>}
      {discussion.cursor && <Button variant="ghost" disabled={discussion.loading} onClick={() => void discussion.older()}>更早的成员讨论</Button>}
      {busy && <p role="status" className="py-3 text-sm">正在读取…</p>}
      {!busy && session && !visible.length && !cursor && !warning && <p className="py-5 text-sm text-muted-foreground">暂无已落盘的对话文字。</p>}
      <ol className="space-y-3">{visible.map(message => <li key={message.id} className={`flex min-w-0 flex-col py-1 ${message.kind === 'user' ? 'items-end' : 'items-start'}`}>
        <div className="mb-1 flex max-w-full items-center gap-1.5 text-xs text-muted-foreground">
          {message.kind === 'user' && message.author && <SharedMemberAvatar userId={message.author.userId} />}
          <span className="min-w-0 truncate">{message.kind === 'user' ? message.author?.displayName ?? '用户' : message.engine ? engineName(message.engine) : '助手'}</span>
          {message.discussion && <span className="shrink-0">成员讨论</span>}
          {message.ts && <time className="shrink-0">{new Date(message.ts).toLocaleString()}</time>}
        </div>
        {!!message.attachments?.length && <div className="flex max-w-full flex-wrap justify-end gap-2">
          {message.attachments.map(image => <img key={image.url} src={attachmentRequestUrl(image.url)}
            loading="lazy" alt={image.name} className="max-h-64 max-w-full rounded-lg object-contain" />)}
        </div>}
        {message.text && <p className={`max-w-full whitespace-pre-wrap rounded-lg border px-3 py-2 text-sm leading-6 [overflow-wrap:anywhere] sm:max-w-[88%] ${message.kind === 'user' ? 'border-primary/10 bg-primary/10' : 'bg-background'}`}>{message.text}</p>}
        {message.text && <MessageCopyButton text={message.text} label="复制消息" />}
      </li>)}</ol>
      </div>
    </div>
    {session && <p className="flex shrink-0 items-center gap-2 border-t px-4 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-xs text-muted-foreground">
      <Lock aria-hidden="true" className="size-3.5" /> 此会话仅供查看
    </p>}
    </main>
  </div>
}
