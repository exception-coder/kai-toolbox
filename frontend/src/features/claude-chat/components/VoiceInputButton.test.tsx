import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { VoiceInputButton } from './VoiceInputButton'
import { transcribe, transcribeCodexDictation, codexDictationAvailable, sttAvailable } from '../api'

const voice = vi.hoisted(() => ({ recording: false, start: vi.fn(), stop: vi.fn() }))
const live = vi.hoisted(() => ({ phase: 'idle', preview: '', seconds: 0, supported: true, start: vi.fn(), stop: vi.fn(), cancel: vi.fn() }))
vi.mock('../hooks/useLiveDictation', () => ({ useLiveDictation: () => live }))
vi.mock('../hooks/useVoiceRecorder', () => ({ useVoiceRecorder: () => ({ ...voice, supported: true, seconds: 0 }) }))
vi.mock('../api', () => ({ sttAvailable: vi.fn().mockResolvedValue(true), transcribe: vi.fn().mockResolvedValue('语音文字'),
  codexDictationAvailable: vi.fn().mockResolvedValue({ available: true, streaming: true }),
  transcribeCodexDictation: vi.fn().mockResolvedValue('Codex 听写文字') }))
afterEach(() => { cleanup(); voice.recording = false; live.phase = 'idle'; live.preview = ''; vi.clearAllMocks(); vi.mocked(sttAvailable).mockResolvedValue(true) })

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
  voice.stop.mockResolvedValue(new Blob())
  fireEvent.click(screen.getByRole('button', { name: '停止并转写' }))
  await waitFor(() => expect(onText).toHaveBeenCalledWith('语音文字'))
})

it('shows live consultation text before stop and keeps it out of the draft until finalization', async () => {
  const onText = vi.fn()
  const onPreview = vi.fn()
  const button = <VoiceInputButton scope="consultation" codexSessionId="consult-runtime" onText={onText} onPreview={onPreview} />
  const page = render(button)
  await waitFor(() => expect(screen.getByRole('button', { name: '语音输入' })).toBeEnabled())
  expect(codexDictationAvailable).toHaveBeenCalledWith({ consultationSessionId: 'consult-runtime' }, expect.any(AbortSignal))
  fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
  expect(live.start).toHaveBeenCalledOnce()
  live.phase = 'recording'
  live.preview = '正在识别的句子'
  page.rerender(<VoiceInputButton scope="consultation" codexSessionId="consult-runtime" onText={onText} onPreview={onPreview} />)
  expect(onPreview).toHaveBeenLastCalledWith('正在识别的句子')
  expect(screen.queryByText('正在识别的句子')).not.toBeInTheDocument()
  expect(onText).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '结束并整理到输入框' }))
  expect(live.stop).toHaveBeenCalledOnce()
  expect(transcribeCodexDictation).not.toHaveBeenCalled()
  expect(sttAvailable).not.toHaveBeenCalled()
  page.unmount()
  expect(onPreview).toHaveBeenLastCalledWith('')
})

it('starts a consultation draft without creating a model session or using Whisper', async () => {
  render(<VoiceInputButton scope="consultation" onText={vi.fn()} />)
  await waitFor(() => expect(screen.getByRole('button', { name: '语音输入' })).toBeEnabled())
  expect(codexDictationAvailable).toHaveBeenCalledWith({ consultationSessionId: undefined }, expect.any(AbortSignal))
  fireEvent.click(screen.getByRole('button', { name: '语音输入' }))
  expect(live.start).toHaveBeenCalledOnce()
  expect(voice.start).not.toHaveBeenCalled()
  expect(sttAvailable).not.toHaveBeenCalled()
  expect(transcribe).not.toHaveBeenCalled()
})

it('uses end-of-recording dictation when the backend only supports the original endpoint', async () => {
  vi.mocked(codexDictationAvailable).mockResolvedValueOnce({ available: true })
  voice.stop.mockResolvedValue(new Blob())
  const onText = vi.fn()
  const page = render(<VoiceInputButton scope="consultation" codexSessionId="consult-runtime" onText={onText} />)
  fireEvent.click(await screen.findByRole('button', { name: '语音输入' }))
  expect(voice.start).toHaveBeenCalledOnce()
  expect(live.start).not.toHaveBeenCalled()
  voice.recording = true
  page.rerender(<VoiceInputButton scope="consultation" codexSessionId="consult-runtime" onText={onText} />)
  fireEvent.click(screen.getByRole('button', { name: '停止并转写' }))
  await waitFor(() => expect(onText).toHaveBeenCalledWith('Codex 听写文字'))
  expect(transcribeCodexDictation).toHaveBeenCalledWith(
    { consultationSessionId: 'consult-runtime' }, expect.any(Blob), expect.any(AbortSignal))
})

it('uses native Codex dictation and only returns draft text once after duplicate stop clicks', async () => {
  vi.mocked(sttAvailable).mockResolvedValue(false)
  const onText = vi.fn()
  const page = render(<VoiceInputButton codexSessionId="original-session" onText={onText} />)
  await waitFor(() => expect(screen.getByRole('button', { name: '语音输入' })).toBeEnabled())
  expect(codexDictationAvailable).toHaveBeenCalledWith('original-session', expect.any(AbortSignal))
  expect(sttAvailable).not.toHaveBeenCalled()
  voice.recording = true
  voice.stop.mockResolvedValue(new Blob())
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
  voice.stop.mockResolvedValue(new Blob())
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
  voice.recording = true
  page.rerender(<VoiceInputButton codexSessionId="original" onText={onText} />)
  fireEvent.click(screen.getByRole('button', { name: '停止并转写' }))
  await waitFor(() => expect(transcribeCodexDictation).toHaveBeenCalledTimes(2))
  const signal = vi.mocked(transcribeCodexDictation).mock.calls[1][2]
  page.unmount()
  expect(signal.aborted).toBe(true)
  complete('旧会话内容')
  await Promise.resolve()
  expect(onText).not.toHaveBeenCalled()
})
