import { type MouseEventHandler, type ReactNode, type RefObject } from 'react'
import { History, MessagesSquare, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Plus, Route } from 'lucide-react'
import './consult-desktop-workspace.css'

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

export function ConsultDesktopHeader({ disabled, graphOpen, historyOpen = false, timelineOpen, toolsOpen, toolsRef, suggestionEntry, onNew, onHistory, onTimelineToggle, onGraph, onTools }: {
  disabled: boolean; graphOpen: boolean; historyOpen?: boolean; toolsOpen: boolean; toolsRef?: RefObject<HTMLButtonElement | null>
  timelineOpen?: boolean; onTimelineToggle?: () => void
  suggestionEntry?: ReactNode
  onNew: () => void; onHistory: MouseEventHandler<HTMLButtonElement>; onGraph: () => void; onTools: () => void
}) {
  return <header className="fc-desktop-header">
    <div className="fc-desktop-heading">
      {onTimelineToggle && <button type="button" className="fc-timeline-toggle"
        aria-label="最近会话侧栏" aria-expanded={timelineOpen} aria-controls="fc-consult-timeline"
        title={timelineOpen ? '收起最近会话' : '展开最近会话'} onClick={onTimelineToggle}>
        {timelineOpen ? <PanelLeftClose className="size-4" /> : <PanelLeftOpen className="size-4" />}
      </button>}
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
