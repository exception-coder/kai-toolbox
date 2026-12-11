import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { VirtuosoMockContext } from 'react-virtuoso'
import { afterEach, expect, it, vi } from 'vitest'
import { ConfirmProvider } from '@/components/ui/confirm-dialog'
import { saveDrafts } from '../lib/draftPref'
import { setAttachmentsFor } from '../lib/attachmentDraftPref'
import { readWorkbenchTheme, setWorkbenchTheme } from '../lib/workbenchTheme'
import { SharedConversation } from './SharedConversation'

const runtime = vi.hoisted(() => ({ activate: vi.fn(), chat: null as unknown, discussion: undefined as boolean | undefined,
  post: vi.fn(), upload: vi.fn() }))
vi.mock('../api', async importOriginal => ({
  ...(await importOriginal<typeof import('../api')>()),
  uploadAttachment: runtime.upload,
}))
vi.mock('../runtime/ChatRuntimeContext', () => ({ useChatRuntime: () => runtime }))
vi.mock('../sessionSharingApi', async importOriginal => ({
  ...(await importOriginal<typeof import('../sessionSharingApi')>()),
  getSharedSession: async (id: string) => ({ id, title: '共享测试会话', projectName: '协作主工程', collaborate: true,
    discussionEnabled: runtime.discussion }),
  heartbeatSharedSession: async () => [],
  getDiscussion: async () => ({ enabled: true, owner: false, nextBefore: null, imagesSupported: true,
    items: [{ id: 42, ts: 1, text: '这条可以引用', author: { userId: 8, displayName: '林工' } }] }),
  postDiscussion: runtime.post,
}))

const scrollBy = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollBy')
afterEach(() => {
  cleanup()
  if (scrollBy) Object.defineProperty(HTMLElement.prototype, 'scrollBy', scrollBy)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollBy')
  runtime.chat = null; runtime.discussion = undefined; runtime.post.mockReset(); runtime.upload.mockReset()
  setAttachmentsFor('discussion:shared-keyboard:', [])
  saveDrafts({}); localStorage.clear(); vi.unstubAllGlobals()
})

it('has explicit AI intent and sends only selected discussion references', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollBy', { configurable: true, value: vi.fn() })
  runtime.discussion = true
  runtime.post.mockResolvedValue(undefined)
  const { input, send, enqueue } = await renderComposer(false)
  const recipient = () => screen.getByRole('button', { name: /^发送对象：/ })
  const pick = (name: '成员' | 'AI') => {
    fireEvent.click(recipient())
    fireEvent.click(within(screen.getByRole('dialog', { name: '发给谁' })).getByRole('button', { name }))
  }
  expect(recipient()).toHaveAccessibleName('发送对象：成员')
  expect(screen.queryByRole('button', { name: 'AI' })).not.toBeInTheDocument()
  fireEvent.change(input, { target: { value: '复制的 @AI 文字' } })
  pick('AI')
  expect(recipient()).toHaveAccessibleName('发送对象：AI')
  pick('成员')
  expect(input).toHaveValue('复制的 @AI 文字')
  fireEvent.click(screen.getByRole('button', { name: '发送给成员' }))
  await waitFor(() => expect(runtime.post).toHaveBeenNthCalledWith(1, 'shared-keyboard', false,
    expect.objectContaining({ text: '复制的 @AI 文字', references: [] })))
  await waitFor(() => expect(input).toHaveValue(''))
  pick('AI')
  fireEvent.click(recipient())
  expect(screen.getByRole('button', { name: 'AI' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('button', { name: '引用讨论' }))
  fireEvent.click(await screen.findByRole('button', { name: '林工 · 这条可以引用' }))
  fireEvent.change(input, { target: { value: '请核对这一条' } })
  fireEvent.click(screen.getByRole('button', { name: '发送给 AI' }))
  await waitFor(() => expect(runtime.post).toHaveBeenNthCalledWith(2, 'shared-keyboard', true,
    expect.objectContaining({ text: '请核对这一条', references: [42] })))
  await waitFor(() => expect(input).toHaveValue(''))
  expect(recipient()).toHaveAccessibleName('发送对象：AI')
  fireEvent.change(input, { target: { value: '继续问下一条' } })
  fireEvent.click(screen.getByRole('button', { name: '发送给 AI' }))
  await waitFor(() => expect(runtime.post).toHaveBeenNthCalledWith(3, 'shared-keyboard', true,
    expect.objectContaining({ text: '继续问下一条', references: [] })))
  cleanup()
  await renderComposer(false)
  expect(recipient()).toHaveAccessibleName('发送对象：AI')
  expect(send).not.toHaveBeenCalled()
  expect(enqueue).not.toHaveBeenCalled()
})

it('sends a picture-only discussion while the engine is disconnected and keeps the image on retry', async () => {
  Object.defineProperty(HTMLElement.prototype, 'scrollBy', { configurable: true, value: vi.fn() })
  runtime.discussion = true
  runtime.upload.mockResolvedValue({ id: 'att_example', name: '截图.png', mime: 'image/png', path: 'server-only', size: 15 })
  runtime.post.mockRejectedValueOnce(new Error('断开')).mockResolvedValueOnce(undefined)
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><SharedConversation sessionId="shared-keyboard" />
  </QueryClientProvider></MemoryRouter>)
  const upload = await screen.findByLabelText('添加图片')
  fireEvent.change(upload, { target: { files: [new File(['picture'], '截图.png')] } })
  expect(await screen.findByRole('button', { name: '移除附件 截图.png' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '发送给成员' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('草稿已保留')
  fireEvent.click(screen.getByRole('button', { name: '发送给成员' }))
  await waitFor(() => expect(runtime.post).toHaveBeenCalledTimes(2))
  expect(runtime.post).toHaveBeenCalledWith('shared-keyboard', false, {
    requestId: expect.any(String), text: '', references: [], attachmentIds: ['att_example'],
  })
  expect(runtime.post.mock.calls[1]).toEqual(runtime.post.mock.calls[0])
  await waitFor(() => expect(screen.queryByRole('button', { name: '移除附件 截图.png' })).not.toBeInTheDocument())
})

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

function mountQueue() {
  const sessionId = 'shared-with-queue'
  const chat = {
    sessionId, state: 'ready', running: false, items: [], backgroundTasks: [], collaborationAccessLost: false,
    queued: [
      { id: 'blocked', ownerSessionId: sessionId, text: '核对当前任务', createdAt: 1, deliveryState: 'BLOCKED' },
      { id: 'later', ownerSessionId: sessionId, text: '等待执行的后续问题', createdAt: 2 },
    ],
    sendQueuedNow: vi.fn(), pauseQueued: vi.fn(), stopQueued: vi.fn(),
    editQueued: vi.fn().mockResolvedValue(undefined), removeQueued: vi.fn(), clearQueued: vi.fn(),
    send: vi.fn(), enqueue: vi.fn(),
  }
  runtime.chat = chat
  const query = new QueryClient()
  const page = (id = sessionId) => <MemoryRouter><QueryClientProvider client={query}><ConfirmProvider>
    <SharedConversation sessionId={id} />
  </ConfirmProvider></QueryClientProvider></MemoryRouter>
  const view = render(page())
  return { chat, rerender: (id?: string) => view.rerender(page(id)) }
}

async function openQueue() {
  fireEvent.click(await screen.findByRole('button', { name: /会话控制/ }))
  return within(await screen.findByRole('dialog', { name: '会话控制' }))
}

it('appends a new reply behind pending work even when the engine is idle', async () => {
  const { chat } = mountQueue()
  const input = await screen.findByRole('textbox', { name: '消息输入' })
  fireEvent.change(input, { target: { value: '排在已有任务之后' } })
  fireEvent.click(screen.getByRole('button', { name: '加入待发送' }))
  expect(chat.enqueue).toHaveBeenCalledExactlyOnceWith('排在已有任务之后', [])
  expect(chat.send).not.toHaveBeenCalled()
})

it('lets a collaborator inspect a blocked head and continue the original queue', async () => {
  const { chat } = mountQueue()
  const panel = await openQueue()
  expect(panel.getByText('核对当前任务')).toBeVisible()
  expect(panel.getByText('等待执行的后续问题')).toBeVisible()
  expect(panel.queryByText('最近会话')).not.toBeInTheDocument()
  fireEvent.click(panel.getByRole('button', { name: '标记完成，继续队列' }))
  expect(chat.sendQueuedNow).toHaveBeenCalledExactlyOnceWith('blocked')
  expect(chat.send).not.toHaveBeenCalled()
})

it('edits a pending message in place from the shared controls', async () => {
  const { chat } = mountQueue()
  const input = await screen.findByRole('textbox', { name: '消息输入' })
  fireEvent.change(input, { target: { value: '未发送的草稿' } })
  const panel = await openQueue()
  fireEvent.click(panel.getByRole('button', { name: '编辑' }))
  fireEvent.change(panel.getByRole('textbox', { name: '编辑队列消息' }), { target: { value: '修订的问题' } })
  fireEvent.click(panel.getByRole('button', { name: '保存' }))
  expect(chat.editQueued).toHaveBeenCalledExactlyOnceWith('later', '修订的问题')
  expect(await panel.findByText('已保存，保留原排队位置')).toBeVisible()
  fireEvent.click(panel.getByRole('button', { name: '关闭会话控制' }))
  expect(input).toHaveValue('未发送的草稿')
  expect(chat.send).not.toHaveBeenCalled()
  expect(chat.enqueue).not.toHaveBeenCalled()
})

it.each(['断线', '撤权', '切换会话'])('removes shared queue controls and contents after %s', async reason => {
  const { chat, rerender } = mountQueue()
  const panel = await openQueue()
  expect(panel.getByText('等待执行的后续问题')).toBeVisible()
  if (reason === '断线') chat.state = 'disconnected'
  if (reason === '撤权') chat.collaborationAccessLost = true
  rerender(reason === '切换会话' ? 'other-session' : undefined)
  expect(screen.queryByRole('dialog', { name: '会话控制' })).not.toBeInTheDocument()
  expect(screen.queryByText('等待执行的后续问题')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /会话控制/ })).not.toBeInTheDocument()
})

async function renderComposer(running: boolean, background = false, prediction?: string) {
  const send = vi.fn(), enqueue = vi.fn()
  const dismiss = vi.fn()
  runtime.chat = { sessionId: 'shared-keyboard', state: 'ready', running, backgroundTasks: background ? [{ taskId: 'agent' }] : [],
    items: [], queued: [], send, enqueue, currentEngine: 'codex', currentProviderKind: 'official',
    followUpPrediction: prediction ? { sessionId: 'shared-keyboard', text: prediction } : null, dismissFollowUpPrediction: dismiss }
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}>
    <VirtuosoMockContext.Provider value={{ viewportHeight: 300, itemHeight: 48 }}>
      <SharedConversation sessionId="shared-keyboard" />
    </VirtuosoMockContext.Provider>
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
