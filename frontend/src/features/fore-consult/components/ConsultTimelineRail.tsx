import { useMemo } from 'react'
import { Check, Clock, Copy, PanelLeftClose, PanelLeftOpen, Pencil, Trash2, X } from 'lucide-react'
import type { ConsultSessionView } from '../api'

interface ConsultTimelineRailProps {
  sessions: ConsultSessionView[]
  totalCount: number
  activeSessionId: string | null
  collapsed: boolean
  dateFilter: string
  userFilter: string
  copiedSessionId: string | null
  onDateFilterChange: (value: string) => void
  onUserFilterChange: (value: string) => void
  onToggleCollapsed: () => void
  onSelect: (session: ConsultSessionView) => void
  onCopyId: (sessionId: string) => void
  onRename: (session: ConsultSessionView) => void
  onDelete: (session: ConsultSessionView) => void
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
  totalCount,
  activeSessionId,
  collapsed,
  dateFilter,
  userFilter,
  copiedSessionId,
  onDateFilterChange,
  onUserFilterChange,
  onToggleCollapsed,
  onSelect,
  onCopyId,
  onRename,
  onDelete,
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
  const hasFilter = Boolean(dateFilter || userFilter.trim())

  return (
    <nav className="fc-timeline-rail" aria-label="历史会话时间线">
      <div className="fc-timeline-header">
        <span className="fc-timeline-heading">
          <Clock className="size-3.5" aria-hidden="true" />
          <span>最近会话</span>
          {totalCount > 0 && (
            <span className="fc-timeline-count tabular-nums">
              {hasFilter ? `${sessions.length}/${totalCount}` : totalCount}
            </span>
          )}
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

      <form
        name="consult-timeline-filters"
        autoComplete="off"
        onSubmit={(event) => event.preventDefault()}
        className="fc-timeline-filters"
      >
        <input
          type="date"
          name="consult-timeline-date"
          autoComplete="off"
          value={dateFilter}
          onChange={(event) => onDateFilterChange(event.target.value)}
          className="fc-timeline-input"
          aria-label="侧栏按日期筛选"
          title="按创建日期筛选"
        />
        <div className="fc-timeline-search-wrap">
          <input
            type="search"
            name="consult-timeline-user"
            autoComplete="off"
            value={userFilter}
            onChange={(event) => onUserFilterChange(event.target.value)}
            placeholder="提问用户"
            className="fc-timeline-input"
            aria-label="侧栏按提问用户筛选"
          />
          {hasFilter && (
            <button
              type="button"
              onClick={() => { onDateFilterChange(''); onUserFilterChange('') }}
              className="fc-timeline-clear"
              aria-label="清空侧栏筛选"
              title="清空筛选"
            >
              <X className="size-3" />
            </button>
          )}
        </div>
      </form>

      <div className="fc-timeline-scroll">
        {groups.length === 0 ? (
          <p className="fc-timeline-empty">{hasFilter ? '没有符合筛选条件的会话' : '暂无历史会话'}</p>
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
                  const copied = copiedSessionId === s.sessionId
                  return (
                    <li key={s.sessionId} className={`fc-timeline-row group ${active ? 'is-active' : ''}`}>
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
                          {s.creatorName && <span className="truncate opacity-75">· {s.creatorName}</span>}
                          {shortTime && <time className="ml-auto shrink-0 tabular-nums">{shortTime}</time>}
                        </span>
                      </button>
                      <div className="fc-timeline-row-actions">
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); onCopyId(s.sessionId) }}
                          className="fc-timeline-action-btn"
                          aria-label={`复制 ${title} 的会话 ID`}
                          title={copied ? '已复制' : '复制会话 ID'}
                        >
                          {copied ? <Check className="size-3 text-emerald-600" /> : <Copy className="size-3" />}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); onRename(s) }}
                          className="fc-timeline-action-btn"
                          aria-label={`重命名 ${title}`}
                          title="重命名"
                        >
                          <Pencil className="size-3" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); onDelete(s) }}
                          className="fc-timeline-action-btn is-danger"
                          aria-label={`删除 ${title}`}
                          title="删除"
                        >
                          <Trash2 className="size-3" />
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </section>
          ))
        )}
      </div>
    </nav>
  )
}
