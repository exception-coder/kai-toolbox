import { SessionSharedBadge } from './SessionSharedBadge'
import { SessionMultiEngineBadge } from './SessionMultiEngineBadge'
import { useRecentSessionsExpanded } from '../lib/workspacePreferences'
import { useEffect, useId, useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronRight, Clock3, Link2, LockKeyhole, Pin } from 'lucide-react'
import { cn } from '@/lib/utils'
import { deleteSession, listSessions, renameSession, setSessionFavorite, setSessionGroupApi } from '../api'
import { engineDisplayName } from './chatStatus'
import { getSessionsByDevSessions } from '@/features/prd-clarify/public-api'
import { SessionActivityBar } from './SessionActivityBar'
import { EngineIcon } from './EngineIcon'
import { SessionGroupPicker } from './SessionList'
import { SessionRowActions } from './SessionRowActions'
import { SessionImportBadge } from './SessionImportBadge'
import { SessionStorageLabel } from './SessionStorageLabel'
import { useSessionStorage } from '../hooks/useSessionStorage'
import { useConfirm } from '@/components/ui/confirm-dialog'
import type { ClaudeChatSessionView } from '../types'
import { useSessionPlanState } from '../hooks/useSessionPlanState'
import { isSessionStatusVisible, useVisibleSessionStatuses } from '../lib/sessionStatusFilter'
import { isVibeCodingSession } from '../lib/sessionScope'
import { sessionDisplayName } from '../lib/sessionDisplayName'
import { renameSessionOptimistically } from '../lib/optimisticSessionRename'
import { sessionWorkspaceLabel } from '../lib/sessionProjectGroups'
import { useStableSessionOrder } from '../hooks/useStableSessionOrder'
import { orderRecentSessions, recordSessionVisit, useRecentSessionVisits } from '../lib/recentSessionVisits'

interface Props {
  currentSessionId: string | null
  /** hintRunning：目标会话此刻是否仍在跑（status=RUNNING 且 live=挂在活跃 sidecar 上）——
   *  切过去时用它乐观点亮"中断"按钮，不用等 Ready 校正（ready 只会关不会开，见 switchTo 里的说明）。 */
  onSwitch: (sessionId: string, hintRunning?: boolean) => void
  onDuplicate?: (sessionId: string, codexHome?: string) => void
  onShare?: React.ComponentProps<typeof SessionRowActions>['onShare']
  duplicatingSessionId?: string | null
  limit?: number
}

const SESSION_QUERY_KEY = ['claude-chat-sessions']

/**
 * 最近会话快速入口：显示最近 N 条会话，风格与 SessionList 保持一致。
 * 视觉层级：Section 标题（一级）→ 会话行（二级）→ 时间元信息（三级）。
 * 双击标题可直接改名（与 SessionList / 顶栏标题一致的交互）。
 */
export function RecentSessions({ currentSessionId, onSwitch, onDuplicate, onShare, duplicatingSessionId, limit = 12 }: Props) {
  const qc = useQueryClient()
  const confirm = useConfirm()
  const listId = useId()
  const defaultExpanded = useRecentSessionsExpanded()
  const [sectionExpanded, setSectionExpanded] = useState(defaultExpanded)
  useEffect(() => setSectionExpanded(defaultExpanded), [defaultExpanded])
  const { busyId: planBusyId, expire: expirePlan, unlock: unlockPlan } = useSessionPlanState()
  const { data: sessions = [], isPending } = useQuery({
    queryKey: SESSION_QUERY_KEY,
    queryFn: listSessions,
    staleTime: 5_000,
    refetchInterval: 10_000,
    refetchIntervalInBackground: false,
  })
  const visibleStatuses = useVisibleSessionStatuses()
  const recentCandidates = useMemo(() => sessions.filter(isVibeCodingSession), [sessions])
  const eligible = recentCandidates
    .filter(session => !session.planExpired)
    .filter(session => isSessionStatusVisible(session, visibleStatuses))
  const stableOrder = useStableSessionOrder(eligible, visibleStatuses.join(','))
  const { visits, warning: visitsWarning } = useRecentSessionVisits()
  const visited = new Map(visits.map(visit => [visit.id, visit.openedAt]))
  const stableIds = new Set(stableOrder.ordered.map(session => session.id))
  const ordered = orderRecentSessions(eligible.filter(session => stableIds.has(session.id) || visited.has(session.id)), visits, stableOrder.compare)
  const normalIds = new Set(ordered.filter(session => !session.favorite).slice(0, limit).map(session => session.id))
  const recent = ordered.filter(session => session.favorite || normalIds.has(session.id))

  // 同 SessionList：批量查一次这几条会话里哪些绑了 PRD，行首标个小图标，不用点开才知道。
  const recentIdsKey = useMemo(() => [...recent.map(s => s.id)].sort().join(','), [recent])
  const { data: prdLinks = {} } = useQuery({
    queryKey: ['claude-chat-sessions-prd-links', recentIdsKey],
    queryFn: () => getSessionsByDevSessions(recent.map(s => s.id)),
    enabled: recent.length > 0,
    staleTime: 60_000,
  })

  // 双击改名：本地记录正在编辑的会话 id + 草稿文本，提交后写回并刷新列表。
  const storage = useSessionStorage(recent)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [renameError, setRenameError] = useState<string | null>(null)
  const [groupPickFor, setGroupPickFor] = useState<ClaudeChatSessionView | null>(null)
  const [favoriteBusyId, setFavoriteBusyId] = useState<string | null>(null)
  const allGroupPaths = useMemo(() => recentCandidates
    .map(session => ({
      project: (session.group ?? '').trim(),
      requirement: (session.subgroup ?? '').trim(),
    }))
    .filter(path => path.project), [recentCandidates])
  const startEdit = (id: string, cur: string) => { setRenameError(null); setEditingId(id); setDraft(cur) }
  const commitEdit = async (id: string) => {
    const t = draft.trim()
    if (editingId !== id) return
    setEditingId(null)
    if (t) {
      try {
        await renameSessionOptimistically(qc, id, t, renameSession)
      } catch (error) {
        setRenameError(`重命名失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  const applyGroup = async (id: string, project: string | null, requirement?: string | null) => {
    await setSessionGroupApi(id, project, requirement)
    await qc.invalidateQueries({ queryKey: SESSION_QUERY_KEY })
  }

  const toggleFavorite = async (session: ClaudeChatSessionView) => {
    if (favoriteBusyId) return
    setRenameError(null)
    setFavoriteBusyId(session.id)
    try {
      await setSessionFavorite(session.id, !session.favorite)
      qc.setQueryData<ClaudeChatSessionView[]>(SESSION_QUERY_KEY, previous => previous?.map(row => row.id === session.id
        ? { ...row, favorite: !session.favorite, pinnedAt: session.favorite ? null : Date.now() } : row))
      await qc.invalidateQueries({ queryKey: SESSION_QUERY_KEY })
    } catch (error) {
      setRenameError(`置顶更新失败：${error instanceof Error ? error.message : String(error)}，请重试前核对当前状态。`)
    } finally {
      setFavoriteBusyId(null)
    }
  }

  const remove = async (session: ClaudeChatSessionView) => {
    const title = sessionDisplayName(session)
    const ok = await confirm({
      title: '删除会话？',
      description: `会话“${title}”删除后无法恢复。`,
      confirmText: '确认删除',
      cancelText: '取消',
      variant: 'destructive',
    })
    if (!ok) return
    await deleteSession(session.id)
    await qc.invalidateQueries({ queryKey: SESSION_QUERY_KEY })
  }

  if (isPending || recentCandidates.length === 0) return null

  return (
    <>
    <section className="mb-2 border-b border-[var(--color-border)]/60 pb-2">
      {/* Section 标题：与 SessionList 分组 header 对齐 */}
      <div className="flex items-center">
      <button type="button" aria-expanded={sectionExpanded} aria-controls={`${listId}-recent`}
        onClick={() => setSectionExpanded(value => !value)}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-1.5 px-3 text-left focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]">
        <ChevronRight className={cn('size-3', sectionExpanded && 'rotate-90')} aria-hidden="true" />
        <Clock3 className="size-3 shrink-0 text-[var(--color-muted-foreground)]" />
        <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--color-muted-foreground)]">
          最近会话
        </span>
      </button>
      <button type="button" onClick={stableOrder.refresh} className="min-h-11 shrink-0 px-3 text-[11px] text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)] focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]" aria-label="更新最近会话排序">{stableOrder.hasUpdates ? '有新活动 · 更新排序' : '更新排序'}</button>
      </div>
      <div id={`${listId}-recent`} hidden={!sectionExpanded}>
      {renameError && <p role="alert" className="px-3 pb-2 text-xs text-[var(--color-destructive)]">{renameError}</p>}
      {visitsWarning && <p role="status" className="px-3 pb-2 text-xs text-[var(--color-muted-foreground)]">{visitsWarning}</p>}

      {recent.length === 0 ? (
        <p className="px-3 pb-2 text-xs text-[var(--color-muted-foreground)]">当前状态筛选下没有最近会话</p>
      ) : <ul aria-label="最近使用的会话" className="scrollbar-autohide max-h-[55vh] overflow-y-auto overscroll-contain">
        {recent.map(session => {
          const isActive = session.id === currentSessionId
          const title = sessionDisplayName(session)
          const engineLabel = engineDisplayName(session.engine ?? 'claude', session.providerKind)
          const isEditing = editingId === session.id
          const linkedPrd = prdLinks[session.id]
          const isRunning = session.status === 'RUNNING' && session.live

          return (
            <li
              key={session.id}
              className={cn(
                'group relative isolate flex items-center transition-colors duration-100',
                session.planExpired
                  ? 'bg-[var(--color-muted)]/60 hover:bg-[var(--color-muted)]/80'
                  : isActive ? 'bg-[var(--color-primary)]/10' : 'hover:bg-[var(--color-accent)]',
              )}
            >
              {isRunning && <SessionActivityBar />}
              {/* Left Accent Bar：与 SessionList 完全一致 */}
              <div className={cn(
                'absolute inset-y-0 left-0 z-20 w-[3px] rounded-r-sm transition-colors duration-100',
                session.planExpired
                  ? 'bg-[var(--color-muted-foreground)]/45'
                  : isActive ? 'bg-[var(--color-primary)]' : 'bg-transparent group-hover:bg-[var(--color-border)]',
              )} />

              {isEditing ? (
                <div className="relative z-10 flex min-h-[44px] w-full items-center gap-2 py-2 pl-5 pr-1">
                  <input
                    autoFocus
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    onBlur={() => void commitEdit(session.id)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') { e.preventDefault(); void commitEdit(session.id) }
                      else if (e.key === 'Escape') setEditingId(null)
                    }}
                    className="min-w-0 flex-1 rounded border border-[var(--color-primary)] bg-[var(--color-background)] px-1.5 py-0.5 text-sm outline-none"
                  />
                  <button
                    type="button"
                    onMouseDown={event => event.preventDefault()}
                    onClick={() => void commitEdit(session.id)}
                    aria-label="确认重命名"
                    className="rounded p-1.5 text-[var(--color-primary)]"
                  >
                    <Check className="size-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => { recordSessionVisit(session.id); onSwitch(session.id, session.status === 'RUNNING' && session.live) }}
                  onDoubleClick={e => { e.stopPropagation(); startEdit(session.id, title) }}
                  title={`${title}\n${session.cwd}\n（双击重命名）`}
                  className="relative z-10 min-h-[52px] min-w-0 flex-1 py-2 pl-5 pr-2 text-left"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span aria-hidden="true" title={engineLabel} className="inline-flex shrink-0">
                      <EngineIcon engine={session.engine || 'claude'} thirdParty={session.providerKind === 'thirdParty'} className="size-3.5" muted={!session.live} />
                    </span>
                    {session.live && <span aria-hidden="true" title="引擎已连接" className="size-1.5 shrink-0 rounded-full bg-emerald-500 ring-[2.5px] ring-emerald-500/20" />}
                    <span className={cn(
                      'min-w-0 flex-1 truncate text-sm leading-snug',
                      session.planExpired
                        ? 'font-medium text-[var(--color-muted-foreground)]'
                        : isActive
                        ? 'font-semibold text-[var(--color-primary)]'
                        : 'font-medium text-[var(--color-foreground)]',
                    )}>
                      {title}
                    </span>
                    {session.favorite && (
                      <Pin
                        aria-label="已置顶"
                        className="size-3 shrink-0 text-[var(--color-muted-foreground)]"
                      />
                    )}
                    {linkedPrd && (
                      <span
                        title={`已关联规格：${linkedPrd.title || '（未命名）'}`}
                        className="shrink-0 text-[var(--color-primary)] opacity-70"
                      >
                        <Link2 className="size-3" />
                      </span>
                    )}
                  </div>
                  <div className={cn(
                    'mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[11px] leading-snug',
                    isActive ? 'text-[var(--color-primary)]/60' : 'text-[var(--color-muted-foreground)]',
                  )}>
                    <SessionMultiEngineBadge multiEngine={session.multiEngine} />
                    <span className="shrink-0 rounded bg-[var(--color-muted)] px-1 py-0.5 text-[10px]">{engineLabel}</span>
                    <span className="max-w-32 truncate" title={session.cwd}>{sessionWorkspaceLabel(session.cwd || '')}</span>
                    <SessionImportBadge session={session} />
                    <SessionSharedBadge shared={session.shared} />
                    {session.planExpired && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-medium text-amber-700 opacity-100 dark:bg-amber-950 dark:text-amber-300">
                        <LockKeyhole className="size-2.5" />规划已过期
                      </span>
                    )}
                    <span className="truncate tabular-nums">{isActive ? '当前' : visited.has(session.id) ? `查看 · ${relativeTime(visited.get(session.id)!)}` : relativeTime(session.lastSeenAt)}</span>
                    <SessionStorageLabel {...storage.values.get(session.id)} />
                  </div>
                </button>
              )}

              {!isEditing && (
                <SessionRowActions
                  onShare={onShare}
                  sessionId={session.id} title={title} favorite={session.favorite}
                  favoriteBusy={favoriteBusyId !== null} planExpired={session.planExpired}
                  planBusy={planBusyId === session.id} running={isRunning}
                  duplicating={duplicatingSessionId === session.id} duplicateBusy={duplicatingSessionId != null}
                  onDuplicate={onDuplicate ? () => onDuplicate(session.id,
                    session.engine === 'codex' && session.providerKind !== 'thirdParty' ? session.codexHome || undefined : undefined) : undefined}
                  onFavorite={() => void toggleFavorite(session)}
                  onPlan={() => void (session.planExpired ? unlockPlan(session) : expirePlan(session))}
                  onGroup={() => setGroupPickFor(session)}
                  onRename={() => startEdit(session.id, title)}
                  onDelete={() => void remove(session)}
                />
              )}
            </li>
          )
        })}
      </ul>}
      </div>
    </section>
    {groupPickFor && (
      <SessionGroupPicker
        currentProject={(groupPickFor.group ?? '').trim()}
        currentRequirement={(groupPickFor.subgroup ?? '').trim()}
        all={allGroupPaths}
        onPick={(project, requirement) => {
          void applyGroup(groupPickFor.id, project, requirement)
          setGroupPickFor(null)
        }}
        onClose={() => setGroupPickFor(null)}
      />
    )}
    </>
  )
}

function relativeTime(epochMs: number): string {
  const elapsed = Math.max(0, Date.now() - epochMs)
  const minutes = Math.floor(elapsed / 60_000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} 天`
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(epochMs)
}
