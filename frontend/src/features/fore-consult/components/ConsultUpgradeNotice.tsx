import { useRef, useState, type RefObject } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, X } from 'lucide-react'
import { useFullscreenPortalContainer } from '@/lib/fullscreen-portal'
import { CONSULT_UPGRADE_NOTES, type ConsultUpgradeNote } from '../data/upgradeNotes'
import './consult-upgrade-note.css'

interface UpgradeNoticeProps {
  notices?: readonly ConsultUpgradeNote[]
  userId?: number
  showPaper?: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>
}

function readDismissed(key: string): string {
  try { return localStorage.getItem(key) ?? '' } catch { return '' }
}

export function ConsultUpgradeNotice({ notices = CONSULT_UPGRADE_NOTES, userId, showPaper = false, open, onOpenChange, fallbackFocusRef }: UpgradeNoticeProps) {
  const [dismissed, setDismissed] = useState<Record<string, string>>({})
  const returnFocus = useRef<HTMLElement | null>(null)
  const portalContainer = useFullscreenPortalContainer()
  const sortedNotes = [...notices].sort((a, b) => b.date.localeCompare(a.date))
  const latest = sortedNotes[0]
  const storageKey = `toolbox.consult.upgrade-dismissed.v1:${userId ?? 'guest'}`
  const version = sortedNotes.filter(note => note.date === latest?.date).map(note => note.id).join('|')
  const isDismissed = (dismissed[storageKey] ?? readDismissed(storageKey)) === version

  const showDetails = () => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    onOpenChange(true)
  }

  const dismiss = () => {
    setDismissed(values => ({ ...values, [storageKey]: version }))
    try { localStorage.setItem(storageKey, version) } catch { /* 存储不可用时仅在本次页面收起。 */ }
    fallbackFocusRef?.current?.focus()
  }

  if (!latest) return null
  return <>
    {showPaper && !isDismissed && (
      <aside aria-label="近期升级纸签" className="fc-release-note group pointer-events-auto text-[#343434]">
        <span className="fc-release-note__paper" aria-hidden="true" />
        <span className="fc-release-note__pin" aria-hidden="true" />
        <button type="button" onClick={showDetails} aria-label="查看近期升级详情" className="relative block w-full px-4 pb-4 pt-5 text-left focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-stone-500">
          <span className="block text-xs font-medium text-stone-500">近期升级</span>
          <span role="list" aria-label="最近五项重大更新" className="mb-3 mt-3 block space-y-2">
            {sortedNotes.slice(0, 5).map((note, index) => (
              <span key={note.id} role="listitem" className="flex items-baseline gap-2 text-[12.5px] font-medium leading-5">
                <span aria-hidden="true" className="text-[10px] font-normal tabular-nums text-stone-400">{String(index + 1).padStart(2, '0')}</span>
                <span>{note.title}</span>
              </span>
            ))}
          </span>
          <span className="flex items-center gap-1 text-xs text-stone-500">查看更新详情<ArrowUpRight className="size-3" aria-hidden="true" /></span>
        </button>
        <button type="button" aria-label="收起升级纸签" onClick={dismiss} className="absolute right-1 top-1 rounded-md p-1 text-stone-500 opacity-0 hover:bg-stone-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-stone-500 group-hover:opacity-100 group-focus-within:opacity-100">
          <X className="size-3" />
        </button>
      </aside>
    )}
    <Dialog.Root modal={false} open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal container={portalContainer}>
        <Dialog.Content aria-describedby="consult-upgrade-description"
          onOpenAutoFocus={() => {
            if (!returnFocus.current && document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
              returnFocus.current = document.activeElement
            }
            if (isDismissed) {
              setDismissed(values => ({ ...values, [storageKey]: '' }))
              try { localStorage.removeItem(storageKey) } catch { /* 页面内仍可恢复纸签。 */ }
            }
          }}
          onCloseAutoFocus={event => {
            event.preventDefault()
            const target = returnFocus.current
            if (target?.isConnected) target.focus()
            if (!target || document.activeElement !== target) fallbackFocusRef?.current?.focus()
            returnFocus.current = null
          }}
          onInteractOutside={event => event.preventDefault()}
          className="fixed bottom-4 right-4 top-4 z-50 flex w-[calc(100%-32px)] max-w-[352px] flex-col rounded-xl border border-[#e9e5db] bg-[#fffef9] text-stone-800 shadow-[0_8px_28px_rgba(56,48,32,0.12)] focus:outline-none lg:bottom-6 lg:right-6 lg:top-20">
          <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#e9e5db] px-5 py-4">
            <div><Dialog.Title className="text-sm font-medium">近期升级</Dialog.Title><Dialog.Description id="consult-upgrade-description" className="mt-1 text-xs text-stone-500">重要变化与使用方法</Dialog.Description></div>
            <Dialog.Close aria-label="关闭升级详情" className="rounded-md p-1 text-stone-500 hover:bg-stone-100 focus-visible:outline-2 focus-visible:outline-stone-500"><X className="size-4" /></Dialog.Close>
          </div>
          <ol tabIndex={0} aria-label="完整升级记录" className="min-h-0 flex-1 overflow-y-auto px-5 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-stone-400">
            {sortedNotes.map(note => <li key={note.id} className="border-b border-[#e9e5db] py-4 last:border-0">
              <time dateTime={note.date} className="text-[11px] tabular-nums text-stone-500">{note.date}</time>
              <h3 className="mt-2 text-[13px] font-medium">{note.title}</h3>
              <p className="mt-1 text-xs leading-5 text-stone-600">{note.summary}</p>
            </li>)}
          </ol>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>
}
