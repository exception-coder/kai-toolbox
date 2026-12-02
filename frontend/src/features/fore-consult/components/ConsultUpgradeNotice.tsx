import { type RefObject } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useFullscreenPortalContainer } from '@/lib/fullscreen-portal'
import { CONSULT_UPGRADE_NOTES, type ConsultUpgradeNote } from '../data/upgradeNotes'

interface UpgradeNoticeProps {
  notices?: readonly ConsultUpgradeNote[]
  open: boolean
  onOpenChange: (open: boolean) => void
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>
}

export function ConsultUpgradeNotice({ notices = CONSULT_UPGRADE_NOTES, open, onOpenChange, fallbackFocusRef }: UpgradeNoticeProps) {
  const portalContainer = useFullscreenPortalContainer()
  const sortedNotes = [...notices].sort((a, b) => b.date.localeCompare(a.date))
  if (!sortedNotes.length) return null
  return <Dialog.Root modal={false} open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal container={portalContainer}>
      <Dialog.Content aria-describedby="consult-upgrade-description"
        onCloseAutoFocus={event => { event.preventDefault(); fallbackFocusRef?.current?.focus() }}
        onInteractOutside={event => event.preventDefault()}
        className="fixed bottom-4 right-4 top-4 z-50 flex w-[calc(100%-32px)] max-w-[352px] flex-col rounded-xl border border-border bg-background text-foreground shadow-lg focus:outline-none lg:bottom-6 lg:right-6 lg:top-20">
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
          <div><Dialog.Title className="text-sm font-medium">近期升级</Dialog.Title><Dialog.Description id="consult-upgrade-description" className="mt-1 text-xs text-muted-foreground">重要变化与使用方法</Dialog.Description></div>
          <Dialog.Close aria-label="关闭升级详情" className="rounded-md p-1 text-muted-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"><X className="size-4" /></Dialog.Close>
        </div>
        <ol tabIndex={0} aria-label="完整升级记录" className="min-h-0 flex-1 overflow-y-auto px-5 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring">
          {sortedNotes.map(note => <li key={note.id} className="border-b border-border py-4 last:border-0">
            <time dateTime={note.date} className="text-[11px] tabular-nums text-muted-foreground">{note.date}</time>
            <h3 className="mt-2 text-[13px] font-medium">{note.title}</h3>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">{note.summary}</p>
          </li>)}
        </ol>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
