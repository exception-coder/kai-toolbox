import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { VoiceInputButton } from './VoiceInputButton'
import { transcribe, transcribeCodexDictation, codexDictationAvailable, sttAvailable } from '../api'

const voice = vi.hoisted(() => ({ recording: false, start: vi.fn(), stop: vi.fn() }))
vi.mock('../hooks/useVoiceRecorder', () => ({ useVoiceRecorder: () => ({ ...voice, supported: true, seconds: 0 }) }))
vi.mock('../api', () => ({ sttAvailable: vi.fn().mockResolvedValue(true), transcribe: vi.fn().mockResolvedValue('语音文字'),
  codexDictationAvailable: vi.fn().mockResolvedValue({ available: true }),
  transcribeCodexDictation: vi.fn().mockResolvedValue('Codex 听写文字') }))
afterEach(() => { cleanup(); voice.recording = false; vi.clearAllMocks(); vi.mocked(sttAvailable).mockResolvedValue(true) })

it('moves only the idle entry into the menu and keeps recording controls after the menu closes', async () => {
  const target = document.createElement('div')
  document.body.append(target)
  const closeMenu = vi.fn(), onText = vi.fn()
  const view = render(<VoiceInputButton onText={onText} idleTarget={target} onIdleActivate={closeMenu} />)
  await waitFor(() => expect(screen.getByRole('button', { name: '语音输入' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
  expect(voice.start).toHaveBeenCalledOnce()
  expect(closeMenu).toHaveBeenCalledOnce()
  voice.recording = true
  view.rerender(<VoiceInputButton onText={onText} idleTarget={null} />)
  target.remove()
  expect(screen.getByRole('button', { name: '取消录音' })).toBeVisible()
  voice.stop.mockResolvedValue(new Blob(['audio']))
  fireEvent.click(screen.getByRole('button', { name: '停止并转写' }))
  await waitFor(() => expect(onText).toHaveBeenCalledWith('语音文字'))
})

it('uses Codex for a consultation follow-up and discards a late transcript after changing context', async () => {
  let complete!: (text: string) => void
  vi.mocked(transcribeCodexDictation).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  voice.recording = true
  voice.stop.mockResolvedValue(new Blob(['audio']))
  const onText = vi.fn()
  const page = render(<VoiceInputButton scope="consultation" codexSessionId="consult-runtime" onText={onText} />)
  fireEvent.click(screen.getByRole('button', { name: '停止并转写' }))
  await waitFor(() => expect(transcribeCodexDictation).toHaveBeenCalledWith(
    { consultationSessionId: 'consult-runtime' }, expect.any(Blob), expect.any(AbortSignal)))
  expect(sttAvailable).not.toHaveBeenCalled()
  expect(transcribe).not.toHaveBeenCalled()
  page.unmount()
  complete('不应进入新会话')
  await Promise.resolve()
  expect(onText).not.toHaveBeenCalled()
})

it('dictates a new consultation draft without a session or a Whisper service', async () => {
  vi.mocked(sttAvailable).mockResolvedValue(false)
  const onText = vi.fn()
  const page = render(<VoiceInputButton scope="consultation" onText={onText} />)
  await waitFor(() => expect(screen.getByRole('button', { name: '语音输入' })).toBeEnabled())
  expect(codexDictationAvailable).toHaveBeenCalledWith({ consultationSessionId: undefined }, expect.any(AbortSignal))
  voice.recording = true
  voice.stop.mockResolvedValue(new Blob(['audio']))
  page.rerender(<VoiceInputButton scope="consultation" onText={onText} />)
  expect(transcribeCodexDictation).not.toHaveBeenCalled()
  expect(onText).not.toHaveBeenCalled()
  const stop = screen.getByRole('button', { name: '停止并转写' })
  fireEvent.click(stop)
  fireEvent.click(stop)
  await waitFor(() => expect(onText).toHaveBeenCalledWith('Codex 听写文字'))
  expect(transcribeCodexDictation).toHaveBeenCalledTimes(1)
  expect(sttAvailable).not.toHaveBeenCalled()
  expect(transcribe).not.toHaveBeenCalled()
})

it('uses native Codex dictation and only returns draft text once after duplicate stop clicks', async () => {
  vi.mocked(sttAvailable).mockResolvedValue(false)
  const onText = vi.fn()
  const page = render(<VoiceInputButton codexSessionId="original-session" onText={onText} />)
  await waitFor(() => expect(screen.getByRole('button', { name: '语音输入' })).toBeEnabled())
  expect(codexDictationAvailable).toHaveBeenCalledWith('original-session', expect.any(AbortSignal))
  expect(sttAvailable).not.toHaveBeenCalled()
  voice.recording = true
  voice.stop.mockResolvedValue(new Blob(['audio']))
  page.rerender(<VoiceInputButton codexSessionId="original-session" onText={onText} />)
  const stop = screen.getByRole('button', { name: '停止并转写' })
  fireEvent.click(stop)
  fireEvent.click(stop)
  await waitFor(() => expect(onText).toHaveBeenCalledWith('Codex 听写文字'))
  expect(transcribeCodexDictation).toHaveBeenCalledTimes(1)
  expect(transcribe).not.toHaveBeenCalled()
})

it('never falls back to Whisper before the Codex session has connected', async () => {
  render(<VoiceInputButton codexSessionId="" onText={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: '语音输入状态与恢复' }))
  expect(screen.getByRole('status')).toHaveTextContent('请先连接会话后使用语音输入')
  expect(transcribe).not.toHaveBeenCalled()
  expect(codexDictationAvailable).not.toHaveBeenCalled()
})

it('explains an unloaded backend on touch and retries without recording or falling back', async () => {
  vi.mocked(codexDictationAvailable).mockResolvedValueOnce({ available: false, message: 'Codex 听写尚未加载，请更新后端服务后重试' })
  const onText = vi.fn()
  render(<VoiceInputButton codexSessionId="original-session" onText={onText} />)
  fireEvent.click(await screen.findByRole('button', { name: '语音输入状态与恢复' }))
  expect(screen.getByRole('status')).toHaveTextContent('请更新后端服务')
  expect(voice.start).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '重新检查语音服务' }))
  await waitFor(() => expect(screen.getByRole('button', { name: '语音输入' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
  expect(voice.start).toHaveBeenCalledOnce()
  expect(transcribe).not.toHaveBeenCalled()
  expect(onText).not.toHaveBeenCalled()
})

it('keeps native failures visible without falling back and aborts late native results on leaving', async () => {
  voice.recording = true
  voice.stop.mockResolvedValue(new Blob(['audio']))
  vi.mocked(transcribeCodexDictation).mockRejectedValueOnce(new Error('当前 Codex 账号无法访问听写服务'))
  const onText = vi.fn()
  const page = render(<VoiceInputButton codexSessionId="original" onText={onText} />)
  fireEvent.click(screen.getByRole('button', { name: '停止并转写' }))
  voice.recording = false
  page.rerender(<VoiceInputButton codexSessionId="original" onText={onText} />)
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('账号无法访问'))
  expect(transcribe).not.toHaveBeenCalled()
  let complete!: (text: string) => void
  vi.mocked(transcribeCodexDictation).mockReturnValueOnce(new Promise(resolve => { complete = resolve }))
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await waitFor(() => expect(transcribeCodexDictation).toHaveBeenCalledTimes(2))
  const signal = vi.mocked(transcribeCodexDictation).mock.calls[1][2]
  page.unmount()
  expect(signal.aborted).toBe(true)
  complete('旧会话内容')
  await Promise.resolve()
  expect(onText).not.toHaveBeenCalled()
})

it('长听写按顺序合并，只重试失败段，不重复回填', async () => {
  const onText = vi.fn()
  const view = render(<VoiceInputButton codexSessionId="test" onText={onText} />)
  await waitFor(() => expect(screen.getByRole('button', { name: '语音输入' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
  const append = voice.start.mock.calls[0][1]
  const first = new Blob(['a']), second = new Blob(['b']), last = new Blob(['c'])
  vi.mocked(transcribeCodexDictation).mockResolvedValueOnce('一').mockRejectedValueOnce(new Error('HTTP 502'))
    .mockResolvedValueOnce('三').mockResolvedValueOnce('二')
  append(Promise.resolve(first))
  append(Promise.resolve(second))
  voice.recording = true
  voice.stop.mockResolvedValue(last)
  view.rerender(<VoiceInputButton codexSessionId="test" onText={onText} />)
  fireEvent.click(screen.getByRole('button', { name: '停止并转写' }))
  const retry = await screen.findByRole('button', { name: '重试' })
  expect(onText).not.toHaveBeenCalled()
  fireEvent.click(retry)
  await waitFor(() => expect(onText).toHaveBeenCalledExactlyOnceWith('一 二 三'))
  expect(vi.mocked(transcribeCodexDictation).mock.calls.map(call => call[1])).toEqual([first, second, last, second])
})
