import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { saveDrafts } from '../lib/draftPref'
import { readWorkbenchTheme, setWorkbenchTheme } from '../lib/workbenchTheme'
import { SharedConversation } from './SharedConversation'

const runtime = vi.hoisted(() => ({ activate: vi.fn(), chat: null as unknown }))
vi.mock('../runtime/ChatRuntimeContext', () => ({ useChatRuntime: () => runtime }))
vi.mock('../sessionSharingApi', async importOriginal => ({
  ...(await importOriginal<typeof import('../sessionSharingApi')>()),
  getSharedSession: async (id: string) => ({ id, title: '共享测试会话', projectName: '协作主工程', collaborate: true }),
}))

afterEach(() => { cleanup(); runtime.chat = null; saveDrafts({}); localStorage.clear(); vi.unstubAllGlobals() })

it.each([null, 'tokyo-night'] as const)('only overrides global appearance for a saved theme (%s)', async (savedTheme) => {
  if (savedTheme) setWorkbenchTheme(savedTheme)
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
    <SharedConversation sessionId="shared-theme-default" />
  </QueryClientProvider></MemoryRouter>)
  expect(await screen.findByRole('heading', { name: '共享测试会话' })).toBeVisible()
  expect(document.documentElement.getAttribute('data-workbench-theme')).toBe(savedTheme)
})

it('uses the saved workbench appearance and updates that preference from the shared page', async () => {
  setWorkbenchTheme('atelier-paper', undefined, 0.35)
  const view = render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
    <SharedConversation sessionId="shared-theme-test" />
  </QueryClientProvider></MemoryRouter>)
  expect(await screen.findByRole('heading', { name: '共享测试会话' })).toBeVisible()
  const root = document.documentElement
  expect(root).toHaveAttribute('data-workbench-theme', 'atelier-paper')
  expect(root.style.getPropertyValue('--wb-material-strength')).toBe('0.35')
  const trigger = screen.getByRole('button', { name: '更多共享会话选项' })
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', { name: '工作台主题' }))
  expect(screen.getByRole('dialog', { name: '工作台主题' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '恢复默认外观' }))
  expect(readWorkbenchTheme()).toBe('inherit')
  expect(root).not.toHaveAttribute('data-workbench-theme')
  fireEvent.click(screen.getByRole('button', { name: '关闭主题设置' }))
  await waitFor(() => expect(trigger).toHaveFocus())
  view.unmount()
})

it.each([false, true])('uses the normal submit path on PC (running=%s)', async (running) => {
  const { input, send, enqueue } = await renderComposer(running)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(running ? enqueue : send).toHaveBeenCalledExactlyOnceWith('继续检查', [])
  expect(running ? send : enqueue).not.toHaveBeenCalled()
  expect(input).toHaveValue('')
})

it('leaves Shift+Enter, IME confirmation and touch keyboard Enter to the editor', async () => {
  const { input, send, enqueue } = await renderComposer(false)
  expect(fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })).toBe(true)
  expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true)
  expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true)
  vi.stubGlobal('matchMedia', vi.fn(query => ({ matches: query === '(pointer: coarse)', addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true)
  expect(send).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
  expect(input).toHaveValue('继续检查')
})

it('hides history and actions when the shared connection loses access', async () => {
  runtime.chat = { sessionId: 'revoked', state: 'error', collaborationAccessLost: true,
    items: [{ kind: 'assistant', id: 'old', text: '撤回后不可显示' }] }
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
    <SharedConversation sessionId="revoked" />
  </QueryClientProvider></MemoryRouter>)
  expect(await screen.findByRole('alert')).toHaveTextContent('请确认登录账号')
  expect(screen.getByText('无访问权限')).toBeVisible()
  expect(screen.queryByText('撤回后不可显示')).not.toBeInTheDocument()
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
})

it('queues follow-up while background agents outlive the main reply', async () => {
  const { input, send, enqueue } = await renderComposer(false, true)
  fireEvent.click(screen.getByRole('button', { name: '加入待发送' }))
  expect(enqueue).toHaveBeenCalledExactlyOnceWith('继续检查', [])
  expect(send).not.toHaveBeenCalled()
  expect(input).toHaveValue('')
})

it.each([false, true])('accepts shared predictions as a draft only (mobile=%s)', async mobile => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: mobile, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  const { input, send, enqueue, dismiss } = await renderComposer(false, false, '复核这份报告')
  expect(input).toHaveValue('')
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
  if (mobile) {
    expect(screen.getByRole('group', { name: '续问建议' })).toHaveTextContent('复核这份报告')
    fireEvent.click(screen.getByRole('button', { name: '采纳续问建议' }))
  } else {
    expect(input).toHaveAttribute('placeholder', '复核这份报告')
    fireEvent.keyDown(input, { key: 'Tab' })
  }
  expect(input).toHaveValue('复核这份报告')
  expect(input).toHaveFocus()
  expect(dismiss).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
})

it('keeps the regular input while the shared session is running', async () => {
  const { input, dismiss } = await renderComposer(true, false, '过期建议')
  expect(input).toHaveAttribute('placeholder', '输入消息…')
  expect(screen.queryByRole('button', { name: '采纳续问建议' })).not.toBeInTheDocument()
  expect(dismiss).not.toHaveBeenCalled()
})

async function renderComposer(running: boolean, background = false, prediction?: string) {
  const send = vi.fn(), enqueue = vi.fn()
  const dismiss = vi.fn()
  runtime.chat = { sessionId: 'shared-keyboard', state: 'ready', running, backgroundTasks: background ? [{ taskId: 'agent' }] : [],
    items: [], queued: [], send, enqueue, currentEngine: 'codex', currentProviderKind: 'official',
    followUpPrediction: prediction ? { sessionId: 'shared-keyboard', text: prediction } : null, dismissFollowUpPrediction: dismiss }
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
    <SharedConversation sessionId="shared-keyboard" />
  </QueryClientProvider></MemoryRouter>)
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  const input = await screen.findByRole('textbox', { name: '消息输入' })
  expect(screen.getByText('协作主工程 · 可回复')).toBeVisible()
  if (!prediction) {
    expect(input).toHaveAttribute('rows', '1')
    fireEvent.change(input, { target: { value: '继续检查' } })
  }
  return { input, send, enqueue, dismiss }
}
