import type { ChatItem } from '../types'

export interface SessionHistoryRequestToken {
  requestId: number
  sessionId: string | null
}

/** 历史分页属于交互型请求，不能无限占用会话级加载锁。 */
export const SESSION_HISTORY_PAGE_TIMEOUT_MS = 20_000
export type HistoryCursor = number | string | null

export function isCurrentSessionHistoryRequest(
  token: SessionHistoryRequestToken,
  activeRequestId: number,
  currentSessionId: string | null,
): boolean {
  return token.requestId === activeRequestId && token.sessionId === currentSessionId
}

export function sessionHistoryLoadErrorMessage(error: unknown, initial = false): string {
  const name = error && typeof error === 'object' && 'name' in error
    ? String((error as { name?: unknown }).name ?? '')
    : ''
  if (name === 'TimeoutError' || name === 'AbortError') {
    return `${initial ? '加载最近' : '加载更早'}消息超时，请点击重试`
  }
  return `${initial ? '加载最近' : '加载更早'}消息失败，请点击重试`
}

/**
 * 整数协议空页收口；字节窗口可能没有可见项，以游标是否推进决定能否继续。
 * 后端明确终点或游标重复时停止，避免顶部反复请求同一页。
 */
export function isSessionHistoryPageExhausted(
  itemCount: number,
  previousBefore: HistoryCursor,
  nextBefore: HistoryCursor,
): boolean {
  if (typeof nextBefore === 'string') return !nextBefore || nextBefore === previousBefore
  return nextBefore == null
    || nextBefore <= 0
    || itemCount === 0
    || (previousBefore != null && nextBefore === previousBefore)
}

/** 重载最近一页时替换旧历史，仅保留请求期间新产生的实时消息。 */
export function mergeResetHistoryItems(history: ChatItem[], existing: ChatItem[]): ChatItem[] {
  if (history.length === 0) return existing.filter(item => !item.id.startsWith('h'))
  const historyIds = new Set(history.map(item => item.id))
  const authoredSources = new Set(history.flatMap(item =>
    item.kind === 'user' && item.sourceMessageId ? [item.sourceMessageId, 'queued-user-' + item.sourceMessageId] : []))
  const newestHistoryTimestamp = history.reduce<number | null>((latest, item) => {
    if (item.ts == null) return latest
    return latest == null ? item.ts : Math.max(latest, item.ts)
  }, null)
  const liveItems = existing.filter(item => {
    if (historyIds.has(item.id) || authoredSources.has(item.id) || item.id.startsWith('h')) return false
    if ((item.kind === 'result' || item.kind === 'error') && item.turnId) return false
    return newestHistoryTimestamp == null || item.ts == null || item.ts > newestHistoryTimestamp
  })
  const oldest = history.reduce((ts, item) => Math.min(ts, item.ts ?? Infinity), Infinity)
  let merged = [...history, ...liveItems]
  for (const item of existing) {
    if (item.kind === 'user' && item.submissionRejection && item.ts != null && item.ts >= oldest) {
      merged = merged.some(entry => entry.id === item.id)
        ? markRejectedSend(merged, item.id, item.submissionRejection, item.ts)
        : insertByTime(merged, item)
    }
    if (item.kind === 'warning' && item.code === 'SEND_NOT_DISPATCHED' && item.sourceMessageId
      && item.ts != null && item.ts >= oldest) {
      merged = markRejectedSend(merged, item.sourceMessageId, item.message, item.ts)
    }
    if ((item.kind === 'error' || item.kind === 'result') && item.turnId
      && (item.ts == null || oldest === Infinity || item.ts >= oldest || merged.some(entry => entry.id === item.sourceMessageId))) {
      merged = insertTurnCard(merged, item)
    }
  }
  return merged
}

function insertByTime(items: ChatItem[], item: ChatItem): ChatItem[] {
  const next = items.findIndex(entry => entry.ts != null && item.ts != null && entry.ts > item.ts)
  return next < 0 ? [...items, item] : [...items.slice(0, next), item, ...items.slice(next)]
}

export function markRejectedSend(items: ChatItem[], id: string, reason: string, ts: number): ChatItem[] {
  const warningId = 'send-rejection-' + id
  if (items.some(item => item.kind === 'user' && item.id === id)) {
    return items.filter(item => item.id !== warningId).map(item =>
      item.kind === 'user' && item.id === id ? { ...item, submissionRejection: reason } : item)
  }
  if (items.some(item => item.id === warningId)) return items
  return insertByTime(items, { kind: 'warning', id: warningId, sourceMessageId: id, code: 'SEND_NOT_DISPATCHED', message: reason, ts })
}

/** Prefer the original user message, then the server timestamp when history has native message IDs. */
export function insertTurnCard(items: ChatItem[], card: Extract<ChatItem, { kind: 'result' | 'error' }>): ChatItem[] {
  if (!card.turnId) return [...items, card]
  const same = items.findIndex(item => item.id === card.id || (item.kind === card.kind && item.turnId === card.turnId
    && (item.kind === 'result' || card.kind === 'error' && item.code === card.code && item.message === card.message)))
  if (same >= 0) return items.map((item, i) => i === same ? { ...card, id: item.id } : item)
  const owner = items.findIndex(item => item.kind === 'user' && (item.turnId === card.turnId ||
    card.sourceMessageId && (item.id === card.sourceMessageId || item.id === 'queued-user-' + card.sourceMessageId)))
  const next = items.findIndex((item, index) => index > owner && item.kind === 'user' &&
    (owner >= 0 || card.ts != null && item.ts != null && item.ts > card.ts))
  let end = next < 0 ? items.length : next
  if (card.kind === 'error') {
    const result = items.findIndex(item => item.kind === 'result' && item.turnId === card.turnId)
    if (result >= 0) end = result
  }
  if (card.kind === 'result' && card.ts != null) {
    // A native archive may contain the same result without its Forge turn ID.
    const native = items.findIndex((item, index) => index > owner && index < end && item.kind === 'result'
      && !item.turnId && item.stopReason === card.stopReason && item.ts === card.ts)
    if (native >= 0) return items.map((item, i) => i === native ? { ...card, id: item.id } : item)
  }
  return [...items.slice(0, end), card, ...items.slice(end)]
}
