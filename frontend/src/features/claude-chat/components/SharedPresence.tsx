import { useEffect, useState } from 'react'
import { UsersRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { ApiError } from '@/lib/api'
import { useMobileViewport } from '../hooks/useMobileViewport'
import { heartbeatSharedSession, type SharedMember } from '../sessionSharingApi'
import { SharedMemberAvatar } from './SharedMemberAvatar'

const roleLabel = { OWNER: '会话拥有者', COLLABORATOR: '可回复', READER: '只读' }
const intervalMs = 10_000

export function SharedPresence({ sessionId, onAccessLost }: { sessionId: string; onAccessLost?: () => void }) {
  const mobile = useMobileViewport()
  const [members, setMembers] = useState<SharedMember[] | null>(null)
  const [unavailable, setUnavailable] = useState(false)

  useEffect(() => {
    let activeRequest: AbortController | null = null
    let disposed = false
    let denied = false
    const refresh = async () => {
      if (disposed || denied || activeRequest || document.visibilityState === 'hidden') return
      const request = new AbortController()
      activeRequest = request
      const timeout = window.setTimeout(() => request.abort(), intervalMs)
      try {
        const online = await heartbeatSharedSession(sessionId, request.signal)
        if (!disposed) {
          setMembers(online)
          setUnavailable(false)
        }
      } catch (error) {
        if (disposed) return
        setMembers(null)
        setUnavailable(true)
        denied = error instanceof ApiError && [401, 403, 404].includes(error.status)
        if (denied) onAccessLost?.()
      } finally {
        window.clearTimeout(timeout)
        activeRequest = null
      }
    }
    void refresh()
    const timer = window.setInterval(() => void refresh(), intervalMs)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      disposed = true
      activeRequest?.abort()
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [sessionId, onAccessLost])

  const label = members ? `${members.length} 人正在看` : '在线成员'
  const trigger = <Button variant="ghost" type="button" aria-label={label} className="h-11 shrink-0 gap-1.5 px-2 text-xs text-muted-foreground">
    {members?.length ? <span className="flex -space-x-1.5" aria-hidden="true">
      {members.slice(0, mobile ? 2 : 3).map(member =>
        <SharedMemberAvatar key={member.userId} userId={member.userId} className="size-5 ring-1 ring-background" />)}
    </span> : <UsersRound className="size-4" />}
    {members && <span aria-hidden="true">{mobile ? members.length : label}</span>}
  </Button>
  const list = members?.length ? <ul className="min-h-0 divide-y overflow-y-auto overscroll-contain">
    {members.map(member => <li key={member.userId} className="flex items-center gap-2.5 py-2">
      <SharedMemberAvatar userId={member.userId} className="size-8" />
      <span className="min-w-0 flex-1 break-words text-sm font-medium">{member.displayName}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{roleLabel[member.role]}</span>
    </li>)}
  </ul> : <p role="status" className="py-2 text-sm text-muted-foreground">
    {unavailable ? '暂时无法读取在线成员' : members ? '当前无在线成员' : '正在核对在线状态…'}
  </p>

  return mobile
    ? <Sheet><SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent side="bottom" hideCloseButton className="flex max-h-[75dvh] flex-col gap-2 rounded-t-xl bg-background p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
        <div className="flex shrink-0 items-center justify-between gap-2">
          <div><SheetTitle>在线成员</SheetTitle><SheetDescription>{members ? label : '共享会话'}</SheetDescription></div>
          <SheetClose asChild><Button variant="ghost" className="min-h-11">关闭</Button></SheetClose>
        </div>
        {list}
      </SheetContent>
    </Sheet>
    : <Popover><PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="end" aria-label="在线成员" className="flex max-h-[min(24rem,70dvh)] w-64 flex-col gap-2 p-3">
        <h2 className="shrink-0 text-sm font-semibold">在线成员</h2>
        {list}
      </PopoverContent>
    </Popover>
}
