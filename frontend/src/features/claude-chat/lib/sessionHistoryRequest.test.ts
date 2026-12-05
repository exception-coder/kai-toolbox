import { describe, expect, it } from 'vitest'
import type { ChatItem } from '../types'
import {
  isCurrentSessionHistoryRequest,
  isSessionHistoryPageExhausted,
  mergeResetHistoryItems,
  insertTurnCard,
  markRejectedSend,
  sessionHistoryLoadErrorMessage,
} from './sessionHistoryRequest'

describe('isCurrentSessionHistoryRequest', () => {
  it('只允许当前会话的最新历史请求回写', () => {
    expect(isCurrentSessionHistoryRequest(
      { requestId: 4, sessionId: 'session-b' },
      4,
      'session-b',
    )).toBe(true)
  })

  it('拒绝切换会话前仍在执行的历史请求', () => {
    expect(isCurrentSessionHistoryRequest(
      { requestId: 3, sessionId: 'session-a' },
      4,
      'session-b',
    )).toBe(false)
  })

  it('即使请求编号相同也拒绝写入其他会话', () => {
    expect(isCurrentSessionHistoryRequest(
      { requestId: 4, sessionId: 'session-a' },
      4,
      'session-b',
    )).toBe(false)
  })
})

describe('mergeResetHistoryItems', () => {
  it('replaces an authored realtime message with the matching history item across refresh', () => {
    const author = { userId: 8, displayName: '同事' }
    const persisted: ChatItem = { kind: 'user', id: 'hb4', sourceMessageId: 'one', text: '相同文字', ts: 10, author }
    const replay: ChatItem = { kind: 'user', id: 'queued-user-one', text: '相同文字', ts: 12, author }
    const later: ChatItem = { kind: 'user', id: 'two', text: '相同文字', ts: 13 }
    expect(mergeResetHistoryItems([persisted], [replay, later])).toEqual([persisted, later])
  })
  it('权威空页清除旧缓存，但保留请求期间的新消息', () => {
    const live: ChatItem = { kind: 'user', id: 'local-1', text: '刚发送' }
    expect(mergeResetHistoryItems([], [{ kind: 'assistant', id: 'h1', text: '缓存' }, live])).toEqual([live])
  })
  it('用带分类的新历史替换内存中的旧历史副本', () => {
    const previous: ChatItem[] = [{ kind: 'user', id: 'h1', text: '隐藏工具调用', ts: 10 }]
    const history: ChatItem[] = [{
      kind: 'user', id: 'h1', text: '隐藏工具调用', ts: 10,
      reviewIntent: {
        sourceMessageId: 'message-1', intent: 'REQUIREMENT', classificationStatus: 'CONFIRMED',
        confidence: 0.98, reason: '明确变更', signals: ['隐藏'],
      },
    }]

    const merged = mergeResetHistoryItems(history, previous)

    expect(merged).toHaveLength(1)
    expect(merged[0].kind === 'user' && merged[0].reviewIntent?.intent).toBe('REQUIREMENT')
  })

  it('保留历史请求期间新发送的乐观消息', () => {
    const history: ChatItem[] = [{ kind: 'result', id: 'h8', stopReason: 'end_turn', ts: 20 }]
    const optimistic: ChatItem[] = [{ kind: 'user', id: 'i9', text: '新消息', ts: 21 }]

    expect(mergeResetHistoryItems([...history], [...optimistic])).toEqual([...history, ...optimistic])
    expect(mergeResetHistoryItems([], [...optimistic])).toEqual(optimistic)
  })
})

describe('sessionHistoryLoadErrorMessage', () => {
  it('keeps an in-window rejected send or replay notice when history arrives after the notice', () => {
    const history: ChatItem[] = [{ kind: 'user', id: 'h1', text: 'start', ts: 10 },
      { kind: 'user', id: 'h2', text: 'retry', ts: 30 }]
    const optimistic: ChatItem = { kind: 'user', id: 'rejected', text: 'retry', ts: 20 }
    for (const existing of [[], [optimistic]]) {
      const marked = markRejectedSend(existing, 'rejected', '未发送', 21)
      const merged = mergeResetHistoryItems(history, marked)
      expect(merged).toEqual([history[0], marked[0], history[1]])
      expect(mergeResetHistoryItems(history, merged)).toEqual(merged)
    }
  })

  it('将超时和取消归一为可重试的超时提示', () => {
    expect(sessionHistoryLoadErrorMessage({ name: 'TimeoutError' })).toBe('加载更早消息超时，请点击重试')
    expect(sessionHistoryLoadErrorMessage({ name: 'AbortError' })).toBe('加载更早消息超时，请点击重试')
    expect(sessionHistoryLoadErrorMessage({ name: 'TimeoutError' }, true)).toBe('加载最近消息超时，请点击重试')
  })

  it('普通失败不泄露底层异常，提供明确重试动作', () => {
    expect(sessionHistoryLoadErrorMessage(new Error('internal url'))).toBe('加载更早消息失败，请点击重试')
  })
})

describe('isSessionHistoryPageExhausted', () => {
  it('识别服务端终点、空页和游标无进展', () => {
    expect(isSessionHistoryPageExhausted(30, 120, null)).toBe(true)
    expect(isSessionHistoryPageExhausted(0, 120, 90)).toBe(true)
    expect(isSessionHistoryPageExhausted(30, 120, 120)).toBe(true)
  })

  it('游标正常前进时允许继续加载', () => {
    expect(isSessionHistoryPageExhausted(30, 120, 90)).toBe(false)
  })
  it('字节游标不依赖条数，空窗口仍可继续且不反复读取同一游标', () => {
    expect(isSessionHistoryPageExhausted(2, null, 'cursor-a')).toBe(false)
    expect(isSessionHistoryPageExhausted(0, 'cursor-a', 'cursor-b')).toBe(false)
    expect(isSessionHistoryPageExhausted(30, 'cursor-a', 'cursor-a')).toBe(true)
    expect(isSessionHistoryPageExhausted(30, 'cursor-a', null)).toBe(true)
  })
})

it('places replayed error and result under their user and preserves them across history refresh', () => {
  const first: ChatItem = { kind: 'user', id: 'm1', text: 'build', ts: 10 }
  const next: ChatItem = { kind: 'user', id: 'm2', text: 'follow-up', ts: 30 }
  const failed = { kind: 'error' as const, id: 'error', code: 'TIMEOUT', message: 'timeout', ts: 20, turnId: 't', sourceMessageId: 'm1' }
  const result = { kind: 'result' as const, id: 'result', stopReason: 'error', ts: 21, turnId: 't', sourceMessageId: 'm1' }
  let items = insertTurnCard([first, next], result)
  items = insertTurnCard(items, failed)
  items = insertTurnCard(items, { ...failed, id: 'redelivered' })
  expect(items.map(item => item.id)).toEqual(['m1', 'error', 'result', 'm2'])
  expect(mergeResetHistoryItems([{ ...first, id: 'h1' }, { ...next, id: 'h2' }], items).map(item => item.id))
    .toEqual(['h1', 'error', 'result', 'h2'])
})
