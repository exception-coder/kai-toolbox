import { useEffect, useState, type ReactNode, type RefObject } from 'react'
import { CalendarClock, History, MessagesSquare, MoreHorizontal, Plus, Route } from 'lucide-react'
import type { ConsultSessionView } from '../api'
import './consult-desktop-workspace.css'

const consultationDate = (value: number) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit' }).format(value)

export function isPreviousConsultDay(createdAt: number, now = Date.now()) {
  return createdAt > 0 && consultationDate(createdAt) < consultationDate(now)
}

export interface ConsultContinuationReference {
  sourceSessionId: string
  sourceTitle: string
  excerptTurnCount: number
}

export function readContinuationReference(snapshot: string | null | undefined): ConsultContinuationReference | null {
  if (!snapshot) return null
  try {
    const reference = (JSON.parse(snapshot) as { continuation?: ConsultContinuationReference }).continuation
    return reference && typeof reference.sourceSessionId === 'string' && typeof reference.sourceTitle === 'string'
      && typeof reference.excerptTurnCount === 'number' ? reference : null
  } catch { return null }
}

export function ConsultDesktopHeader({ disabled, graphOpen, historyOpen = false, toolsOpen, toolsRef, suggestionEntry, onNew, onHistory, onGraph, onTools }: {
  disabled: boolean; graphOpen: boolean; historyOpen?: boolean; toolsOpen: boolean; toolsRef?: RefObject<HTMLButtonElement | null>
  suggestionEntry?: ReactNode
  onNew: () => void; onHistory: () => void; onGraph: () => void; onTools: () => void
}) {
  return <header className="fc-desktop-header">
    <div className="fc-desktop-heading">
      <span className="fc-desktop-brand-icon" aria-hidden="true"><MessagesSquare className="size-4" /></span>
      <div className="fc-desktop-brand-text">
        <h1>业务咨询</h1>
        <span className="fc-desktop-brand-sub">Forge</span>
      </div>
    </div>
    <nav aria-label="咨询操作">
      <button type="button" className="fc-btn-primary" disabled={disabled} onClick={onNew}><Plus className="size-4" />新建咨询</button>
      <button type="button" className="fc-btn-secondary" aria-pressed={historyOpen || undefined} onClick={onHistory}><History className="size-4" />历史咨询</button>
      <button type="button" className="fc-btn-secondary" aria-pressed={graphOpen} onClick={onGraph}><Route className="size-4" />系统图谱</button>
      {suggestionEntry}
      <button ref={toolsRef} type="button" className="fc-btn-icon" aria-label="更多咨询设置" aria-expanded={toolsOpen} aria-controls="fc-consult-tools"
        onKeyDown={event => { if (toolsOpen && event.key === 'Escape') onTools() }} onClick={onTools}><MoreHorizontal className="size-4" /></button>
    </nav>
  </header>
}

/** 跨日只是提醒，不改变原会话发送权或自动归档；跨午夜及切回页面时重新检查。 */
export function ConsultDayReminder({ session, disabled, onNew, onExtend }: {
  session: Pick<ConsultSessionView, 'sessionId' | 'createdAt'>; disabled: boolean
  onNew: () => void; onExtend: () => void
}) {
  const [now, setNow] = useState(Date.now)
  const [dismissed, setDismissed] = useState('')
  useEffect(() => {
    const update = () => setNow(Date.now())
    const interval = window.setInterval(update, 60_000)
    document.addEventListener('visibilitychange', update)
    return () => { window.clearInterval(interval); document.removeEventListener('visibilitychange', update) }
  }, [])
  const key = `${session.sessionId}:${consultationDate(now)}`
  if (!isPreviousConsultDay(session.createdAt, now) || dismissed === key) return null
  return <aside className="fc-desktop-notice" aria-label="跨天咨询提醒">
    <span className="fc-desktop-notice-text">
      <CalendarClock className="size-3.5 shrink-0" aria-hidden="true" />
      <span>这条咨询开始于 {consultationDate(session.createdAt)} · 跨天咨询选项</span>
    </span>
    <div className="fc-desktop-notice-actions">
      <button type="button" disabled={disabled} onClick={onNew}>新开今天的咨询</button>
      <button type="button" disabled={disabled} onClick={onExtend}>带上旧内容新建</button>
      <button type="button" onClick={() => setDismissed(key)}>继续当前对话</button>
    </div>
  </aside>
}
