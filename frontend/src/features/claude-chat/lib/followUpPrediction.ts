import type { ChatItem } from '../types'

export interface FollowUpPrediction {
  engine?: 'claude' | 'codex'
  sessionId: string
  sdkSessionId: string
  sourceTurnId: string
  text: string
}

function predictionKey(account: string, sessionId: string) {
  return `forge:follow-up:${account}:${sessionId}`
}

export function saveFollowUpPrediction(account: string | null, sessionId: string | null, prediction: FollowUpPrediction | null) {
  if (!account || !sessionId) return
  try {
    const key = predictionKey(account, sessionId)
    if (prediction) localStorage.setItem(key, JSON.stringify(prediction))
    else localStorage.removeItem(key)
  } catch { /* Storage can be unavailable in private browsing. */ }
}

export function restoreFollowUpPrediction(
  account: string | null, sessionId: string | null, sdkSessionId: string | null,
  items: ChatItem[], running: boolean, engine: string,
): FollowUpPrediction | null {
  if (!account || !sessionId || !sdkSessionId || running || (engine !== 'codex' && engine !== 'claude')) return null
  let sourceTurnId: string | null = null
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]
    if (item.kind === 'user') break
    if (item.kind === 'assistant' && item.forkAnchor) {
      sourceTurnId = item.forkAnchor
      break
    }
  }
  if (!sourceTurnId) return null
  try {
    const value: unknown = JSON.parse(localStorage.getItem(predictionKey(account, sessionId)) ?? 'null')
    if (!value || typeof value !== 'object') return null
    return currentFollowUpPrediction(value as FollowUpPrediction, { sessionId, sdkSessionId, sourceTurnId, running, engine })
  } catch {
    return null
  }
}

export function currentFollowUpPrediction(
  prediction: FollowUpPrediction,
  context: { sessionId: string | null; sdkSessionId: string | null; sourceTurnId: string | null; running: boolean; engine: string },
): FollowUpPrediction | null {
  if (context.running || context.engine !== (prediction.engine ?? 'codex') || prediction.sessionId !== context.sessionId
    || prediction.sdkSessionId !== context.sdkSessionId || prediction.sourceTurnId !== context.sourceTurnId) return null
  const text = typeof prediction.text === 'string' ? prediction.text.trim() : ''
  return text && text.length <= 1_000 ? { ...prediction, text } : null
}
