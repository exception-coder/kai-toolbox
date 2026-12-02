import { useMemo } from 'react'
import { Clock, PanelLeftClose, PanelLeftOpen, SlidersHorizontal } from 'lucide-react'
import type { ConsultSessionView } from '../api'

interface ConsultTimelineRailProps {
  sessions: ConsultSessionView[]
  activeSessionId: string | null
  collapsed: boolean
  onToggleCollapsed: () => void
  onSelect: (session: ConsultSessionView) => void
  onOpenFullHistory: () => void
  displayName: (systemName: string) => string
}

const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const timeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const mdFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
})

function dayKey(ts: number): string {
  return dayFormatter.format(ts)
}

function groupLabel(ts: number, todayKey: string, yesterdayKey: string, weekCutoff: number): string {
  const key = dayKey(ts)
  if (key === todayKey) return '今天'
  if (key === yesterdayKey) return '昨天'
  if (ts >= weekCutoff) return '近 7 天'
  return '更早'
}

export function ConsultTimelineRail({
  sessions,
  activeSessionId,
  collapsed,
  onToggleCollapsed,
  onSelect,
  onOpenFullHistory,
  displayName,
}: ConsultTimelineRailProps) {
  const groups = useMemo(() => {
    const now = Date.now()
    const todayKey = dayKey(now)
    const yesterdayKey = dayKey(now - 86_400_000)
    const weekCutoff = now - 7 * 86_400_000
    const sorted = [...sessions].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
    const map = new Map<string, ConsultSessionView[]>()
    for (const s of sorted) {
      const label = groupLabel(s.createdAt || 0, todayKey, yesterdayKey, weekCutoff)
      const list = map.get(label)
      if (list) list.push(s)
      else map.set(label, [s])
    }
    return [...map.entries()]
  }, [sessions])

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggleCollapsed}
        className="fc-timeline-reopen"
        aria-label="展开历史会话时间线"
        title="展开历史会话时间线"
      >
        <PanelLeftOpen className="size-4" />
        <span>会话</span>
      </button>
    )
  }

  const todayKey = dayKey(Date.now())

  return (
    <nav className="fc-timeline-rail" aria-label="历史会话时间线">
      <div className="fc-timeline-header">
        <span className="fc-timeline-heading">
          <Clock className="size-3.5" aria-hidden="true" />
          <span>最近会话</span>
          {sessions.length > 0 && <span className="fc-timeline-count tabular-nums">{sessions.length}</span>}
        </span>
        <button
          type="button"
          onClick={onToggleCollapsed}
          className="fc-timeline-icon-btn"
          aria-label="收起历史会话时间线"
          title="收起侧栏"
        >
          <PanelLeftClose className="size-3.5" />
        </button>
      </div>

      <div className="fc-timeline-scroll">
        {groups.length === 0 ? (
          <p className="fc-timeline-empty">暂无历史会话</p>
        ) : (
          groups.map(([label, list]) => (
            <section key={label} className="fc-timeline-group">
              <h3 className="fc-timeline-group-title">{label}</h3>
              <ul className="fc-timeline-list">
                {list.map((s) => {
                  const active = s.sessionId === activeSessionId
                  const isToday = dayKey(s.createdAt || 0) === todayKey
                  const shortTime = s.createdAt
                    ? (isToday ? timeFormatter.format(s.createdAt) : mdFormatter.format(s.createdAt))
                    : ''
                  const title = s.questionTitle || displayName(s.systemName)
                  return (
                    <li key={s.sessionId}>
                      <button
                        type="button"
                        onClick={() => onSelect(s)}
                        aria-current={active ? 'true' : undefined}
                        title={title}
                        className={`fc-timeline-item ${active ? 'is-active' : ''}`}
                      >
                        <span className="fc-timeline-item-title">{title}</span>
                        <span className="fc-timeline-item-meta">
                          <span className={`fc-timeline-dot ${s.archiveStatus === 'PENDING' ? 'is-live' : ''}`} aria-hidden="true" />
                          <span className="truncate">{displayName(s.systemName)}</span>
                          {shortTime && <time className="ml-auto shrink-0 tabular-nums">{shortTime}</time>}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </section>
          ))
        )}
      </div>

      <div className="fc-timeline-footer">
        <button type="button" onClick={onOpenFullHistory} className="fc-timeline-more">
          <SlidersHorizontal className="size-3.5" aria-hidden="true" />
          <span>筛选与管理全部历史</span>
        </button>
      </div>
    </nav>
  )
}
