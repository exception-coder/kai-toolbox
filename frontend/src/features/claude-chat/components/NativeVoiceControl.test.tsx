import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { VoiceEvent, VoiceTransport } from '../lib/nativeVoice'
import { NativeVoiceControl } from './NativeVoiceControl'
import { createRef } from 'react'

const media = vi.hoisted(() => ({ offer: vi.fn(), instances: [] as Array<{ connect: () => void; close: ReturnType<typeof vi.fn> }> }))
vi.mock('../lib/nativeVoice', async importOriginal => ({
  ...await importOriginal<typeof import('../lib/nativeVoice')>(),
  voiceAvailability: () => null,
  NativeVoiceConnection: class {
    close = vi.fn()
    answer = vi.fn().mockResolvedValue(undefined)
    mute = vi.fn()
    offer = media.offer
    constructor(readonly connect: () => void) { media.instances.push(this) }
  },
}))

beforeEach(() => {
  sessionStorage.clear()
  media.instances.length = 0
  media.offer.mockReset().mockResolvedValue('v=0')
})
afterEach(() => { cleanup(); vi.restoreAllMocks() })

function fixture() {
  const listeners = new Set<(event: VoiceEvent) => void>()
  const transport: VoiceTransport = {
    start: vi.fn().mockReturnValue(true), control: vi.fn(),
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const view = (busy = false, sessionId = 'session-1', connected = true, disabled = false) => (
    <NativeVoiceControl sessionId={sessionId} transport={transport} connected={connected} busy={busy} disabled={disabled} />
  )
  return { transport, view, listeners }
}

it.each([
  { code: 'VOICE_THREAD_ENDED', message: '原语音连接已失效' },
  { message: '原语音线程已结束，请重新点击语音对话' },
])('replaces a lost thread with an explicit idle restart, including after refresh ($message)', async event => {
  sessionStorage.setItem('kai.native-voice-recovery:session-1', '1')
  const f = fixture()
  const first = render(f.view(true))
  fireEvent.click(screen.getByRole('button', { name: '恢复语音' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledOnce())
  const offer = vi.mocked(f.transport.start).mock.calls[0][0]
  act(() => f.listeners.forEach(listener => listener({ type: 'voiceEvent', seq: 0,
    callId: offer.callId, event: 'error', ...event })))
  expect(screen.queryByRole('button', { name: '恢复语音' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '重新开启语音' })).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('代码任务继续执行')
  expect(sessionStorage.getItem('kai.native-voice-recovery:session-1')).toBe('expired')
  expect(media.instances[0].close).toHaveBeenCalledOnce()
  first.unmount()

  const second = render(f.view(true))
  fireEvent.click(screen.getByRole('button', { name: '重新开启语音' }))
  expect(f.transport.start).toHaveBeenCalledOnce()
  second.rerender(f.view(false))
  expect(screen.getByRole('button', { name: '重新开启语音' })).toBeEnabled()
  expect(f.transport.start).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: '重新开启语音' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledTimes(2))
  act(() => media.instances[1].connect())
  expect(screen.getByRole('button', { name: '语音已连接' })).toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(sessionStorage.getItem('kai.native-voice-recovery:session-1')).toBe('1')
  expect(vi.mocked(f.transport.control).mock.calls.every(([, , action]) => action === 'stop')).toBe(true)
})

it('uses consultation copy and stops only audio when the view closes', async () => {
  const f = fixture()
  const page = render(<NativeVoiceControl sessionId="consult-runtime" transport={f.transport}
    connected context="consultation" compact />)
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledOnce())
  act(() => media.instances[0].connect())
  expect(screen.getByRole('status')).toHaveTextContent('咨询继续执行')
  expect(screen.queryByText(/代码任务/)).not.toBeInTheDocument()
  page.unmount()
  expect(media.instances[0].close).toHaveBeenCalled()
  expect(f.transport.control).toHaveBeenCalledWith('consult-runtime', expect.any(String), 'stop')
})

it('shows release-before-retry guidance for a writer conflict without a text bypass hint', async () => {
  media.offer.mockRejectedValueOnce(new Error('thread native-thread-id already has an active writer'))
  const f = fixture()
  render(f.view())
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  const alert = await screen.findByRole('alert')
  expect(alert).toHaveTextContent('占用')
  expect(alert).toHaveTextContent('释放')
  expect(alert).not.toHaveTextContent('Codex')
  expect(alert).not.toHaveTextContent('继续使用文字')
  expect(alert).not.toHaveTextContent('可重新点击')
  expect(f.transport.start).not.toHaveBeenCalled()
})

it('connects immediately while code runs and does not restart when the task finishes', async () => {
  const f = fixture()
  const page = render(f.view(true))
  expect(screen.getByRole('button', { name: '语音对话' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledTimes(1))
  act(() => media.instances[0].connect())
  expect(screen.getByRole('button', { name: '语音已连接' })).toBeInTheDocument()
  page.rerender(f.view(false))
  expect(f.transport.start).toHaveBeenCalledTimes(1)
})

it('restores the interrupted hint after remount and reconnects on click while code still runs', async () => {
  const f = fixture()
  const beforeRefresh = render(f.view())
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledTimes(1))
  act(() => media.instances[0].connect())
  beforeRefresh.unmount()
  expect(media.instances[0].close).toHaveBeenCalledTimes(1)
  render(f.view(true))
  expect(screen.getByRole('button', { name: '恢复语音' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: '语音已连接' })).not.toBeInTheDocument()
  expect(f.transport.start).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '恢复语音' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledTimes(2))
})

it('explicit hangup clears the saved recovery hint', async () => {
  const f = fixture()
  const first = render(f.view())
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledTimes(1))
  act(() => media.instances[0].connect())
  fireEvent.click(screen.getByRole('button', { name: '结束通话' }))
  first.unmount()
  render(f.view())
  expect(screen.getByRole('button', { name: '语音对话' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '恢复语音' })).not.toBeInTheDocument()
})

it('cancelling a connecting call prevents a late offer from being dispatched', async () => {
  let resolveOffer!: (sdp: string) => void
  media.offer.mockReturnValue(new Promise<string>(resolve => { resolveOffer = resolve }))
  const f = fixture()
  const page = render(f.view(true))
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  fireEvent.click(screen.getByRole('button', { name: '取消连接' }))
  expect(screen.getByRole('button', { name: '语音对话' })).toHaveFocus()
  page.rerender(f.view(false))
  await act(async () => resolveOffer('v=0'))
  expect(f.transport.start).not.toHaveBeenCalled()
  expect(media.instances[0].close).toHaveBeenCalledTimes(1)
})

it('closes old media on session switch and keeps recovery hints isolated', async () => {
  const f = fixture()
  const page = render(f.view(true))
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledTimes(1))
  act(() => media.instances[0].connect())
  page.rerender(f.view(false, 'session-2'))
  expect(screen.getByRole('button', { name: '语音对话' })).toBeInTheDocument()
  expect(media.instances[0].close).toHaveBeenCalledTimes(1)
  page.rerender(f.view(false))
  expect(screen.getByRole('button', { name: '恢复语音' })).toBeInTheDocument()
  expect(media.offer).toHaveBeenCalledTimes(1)
})

it('closes media on socket loss and requires another click after reconnection', async () => {
  const f = fixture()
  const page = render(f.view(true))
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledTimes(1))
  act(() => media.instances[0].connect())
  page.rerender(f.view(true, 'session-1', false))
  page.rerender(f.view(false))
  expect(media.offer).toHaveBeenCalledTimes(1)
  expect(media.instances[0].close).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: '恢复语音' })).toBeEnabled()
})

it('releases audio when the page is hidden without automatically reconnecting', async () => {
  const f = fixture()
  const page = render(f.view(true))
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledTimes(1))
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent(document, new Event('visibilitychange'))
  hidden.mockReturnValue(false)
  page.rerender(f.view(false))
  expect(media.offer).toHaveBeenCalledTimes(1)
  expect(media.instances[0].close).toHaveBeenCalledTimes(1)
})

it('shows permission failure with explicit retry and never retries it automatically', async () => {
  media.offer.mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
  const f = fixture()
  const page = render(f.view())
  fireEvent.click(screen.getByRole('button', { name: '语音对话' }))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('麦克风权限被拒绝'))
  page.rerender(f.view())
  expect(media.offer).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: '语音对话' })).toBeEnabled()
  expect(f.transport.start).not.toHaveBeenCalled()
})

it('discloses idle voice through the dock without starting or unmounting media', async () => {
  const f = fixture()
  const controlRef = createRef<{ start: () => void }>()
  render(<NativeVoiceControl sessionId="session-1" transport={f.transport} connected mobileDisclosure controlRef={controlRef} />)
  expect(screen.getByLabelText('原生语音对话')).toHaveClass('hidden')
  expect(media.offer).not.toHaveBeenCalled()
  act(() => controlRef.current?.start())
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledOnce())
  expect(screen.getByLabelText('原生语音对话')).not.toHaveClass('hidden')
  act(() => media.instances[0].connect())
  expect(screen.getByRole('button', { name: '结束通话' })).toBeInTheDocument()
})

it('hides idle desktop voice but retains the connection when disclosure changes', async () => {
  const f = fixture()
  const controlRef = createRef<{ start: () => void }>()
  const restoreFocus = vi.fn()
  const view = (busy: boolean) => <NativeVoiceControl sessionId="session-1" transport={f.transport} connected busy={busy} hideIdle onReturnFocus={restoreFocus} controlRef={controlRef} />
  const page = render(view(true))
  expect(screen.getByLabelText('原生语音对话')).toHaveClass('hidden')
  expect(media.offer).not.toHaveBeenCalled()
  act(() => controlRef.current?.start())
  await waitFor(() => expect(f.transport.start).toHaveBeenCalledOnce())
  act(() => media.instances[0].connect())
  page.rerender(view(false))
  expect(screen.getByLabelText('原生语音对话')).not.toHaveClass('hidden')
  expect(screen.getByRole('button', { name: '结束通话' })).toBeInTheDocument()
  expect(media.instances[0].close).not.toHaveBeenCalled()
  expect(f.transport.start).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: '结束通话' }))
  expect(screen.getByLabelText('原生语音对话')).toHaveClass('hidden')
  expect(restoreFocus).toHaveBeenCalledOnce()
})

it('keeps restricted sessions disabled even when a task is running', () => {
  const f = fixture()
  render(f.view(true, 'session-1', true, true))
  expect(screen.getByRole('button', { name: '语音对话' })).toBeDisabled()
  expect(media.offer).not.toHaveBeenCalled()
})

it('does not start automatically when a session becomes eligible', () => {
  const f = fixture()
  const page = render(f.view(true, 'session-1', true, true))
  page.rerender(f.view(false))
  expect(media.offer).not.toHaveBeenCalled()
})
