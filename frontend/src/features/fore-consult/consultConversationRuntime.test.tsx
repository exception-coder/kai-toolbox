import type { ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChatItem, SessionRuntimeState } from '@/features/claude-chat/public-api'
import { useConsultConversationRuntimeState } from './consultConversationState'

const readRuntime = vi.fn()
vi.mock('@/features/claude-chat/public-api', () => ({
  getSessionRuntimeState: (...args: unknown[]) => readRuntime(...args),
}))
afterEach(() => { cleanup(); readRuntime.mockReset() })

function deferred<T>() {
  let resolve!: (value: T) => void
  return { promise: new Promise<T>(done => { resolve = done }), resolve: (value: T) => resolve(value) }
}

it('前一问迟到的空闲快照不能覆盖当前问的准备状态', async () => {
  const old = deferred<SessionRuntimeState>(), current = deferred<SessionRuntimeState>()
  readRuntime.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
  const { result, rerender } = renderHook(({ id }) => useConsultConversationRuntimeState({
    sessionId: 'consult', items: [{ kind: 'user', id, text: '问题', ts: Date.now() - 60_000 }] as ChatItem[],
    localRunning: true, dispatching: false,
  }), { initialProps: { id: 'old-question' }, wrapper })
  await waitFor(() => expect(readRuntime).toHaveBeenCalledTimes(1))
  const oldSignal = readRuntime.mock.calls[0][1] as AbortSignal
  rerender({ id: 'new-question' })
  await waitFor(() => expect(readRuntime).toHaveBeenCalledTimes(2))
  expect(oldSignal.aborted).toBe(true)
  const preparing: SessionRuntimeState = {
    sessionId: 'consult', effectiveStatus: 'RUNNING', consistency: 'CONSISTENT', persistedStatus: 'IDLE', backendStatus: 'IDLE',
    browserConnected: true, javaSidecarConnected: true, sidecarSessionPresent: null, sidecarActive: null,
    pendingDecision: null, backgroundTaskCount: 0, activeTurnId: null, phase: 'preparing', agentState: 'preparing',
    lastHeartbeatAt: null, observedAt: Date.now(), stale: false, canSend: false, canQueue: false,
    canInterrupt: false, reason: '', recommendedAction: '',
  }
  await act(async () => current.resolve(preparing))
  await waitFor(() => expect(result.current.state.phase).toBe('dispatching'))
  await act(async () => old.resolve({ ...preparing, effectiveStatus: 'IDLE', phase: null, observedAt: Date.now() + 100 }))
  expect(result.current.state.phase).toBe('dispatching')
  expect(result.current.turnKey).toBe('consult:new-question')
})
