import { useState } from 'react'
import { ChevronUp, Clock, X } from 'lucide-react'
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import type { UseClaudeChatSocket } from '../hooks/useClaudeChatSocket'
import { useControlSheetViewport } from '../hooks/useControlSheetViewport'
import { QueuedList } from './QueuedList'

export function SharedQueueControl({ chat, mobile }: { chat: UseClaudeChatSocket; mobile: boolean }) {
  const [open, setOpen] = useState(false)
  const viewport = useControlSheetViewport(open)
  const count = chat.queued.length
  const waiting = chat.backgroundTasks.length > 0
  return <Sheet open={open} onOpenChange={setOpen}>
    <SheetTrigger asChild>
      <button type="button" className="flex min-h-11 w-full items-center gap-2 px-1 text-xs text-muted-foreground hover:bg-accent">
        <Clock aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 text-left">待发送 {count} 条{count > 0 && chat.queuePausedReason ? ' · 已暂停' : ''}</span>
        <span className="flex shrink-0 items-center gap-1 font-medium text-primary">会话控制<ChevronUp aria-hidden="true" className="size-4" /></span>
      </button>
    </SheetTrigger>
    {!open && chat.syncWarning && <p role="alert" className="pb-1 text-sm text-muted-foreground">{chat.syncWarning}</p>}
    <SheetContent side="bottom" hideCloseButton
      style={mobile ? { bottom: viewport.bottom, maxHeight: viewport.height * 0.8 } : undefined}
      className="mx-auto flex max-h-[80dvh] max-w-2xl flex-col overflow-hidden rounded-t-xl bg-background p-0 pb-[env(safe-area-inset-bottom)] md:bottom-4 md:w-[calc(100%-2rem)] md:rounded-xl md:border">
      <div className="flex shrink-0 items-center justify-between border-b px-4 py-1">
        <SheetTitle>会话控制</SheetTitle>
        <SheetClose type="button" aria-label="关闭会话控制" className="inline-flex size-11 items-center justify-center rounded-md hover:bg-accent"><X className="size-4" /></SheetClose>
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain px-4 py-3">
        <SheetDescription className="font-medium text-foreground">待发送消息 · {count} 条</SheetDescription>
        {count > 0 ? <>
          {chat.queuePausedReason || waiting ? <p className="mt-1 text-xs text-muted-foreground">
            {chat.queuePausedReason ?? '后台任务仍在执行，结束后继续处理队列。'}
          </p> : null}
          <QueuedList compact className="border-0 px-0" items={chat.queued}
            canSendNow={!chat.running && !chat.pending && !waiting}
            onSendNow={chat.sendQueuedNow} onRemove={chat.removeQueued} onEdit={chat.editQueued}
            onStop={chat.stopQueued} onPause={chat.pauseQueued} onClear={chat.clearQueued} />
        </> : <p className="mt-1 text-sm text-muted-foreground">暂无待发送消息</p>}
        {chat.syncWarning && <p role="alert" className="mt-2 text-sm text-muted-foreground">{chat.syncWarning}</p>}
      </div>
    </SheetContent>
  </Sheet>
}
