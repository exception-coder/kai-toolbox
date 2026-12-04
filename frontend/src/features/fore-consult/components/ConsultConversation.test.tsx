import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { UseClaudeChatSocket } from '@/features/claude-chat/public-api'
import { ConsultConversation, type ConsultConversationDraft } from './ConsultConversation'

const mocks = vi.hoisted(() => ({ phase: 'running', dispatch: vi.fn(), registerBug: vi.fn() }))
vi.mock('@/features/claude-chat/public-api', async importOriginal => ({
  ...await importOriginal<typeof import('@/features/claude-chat/public-api')>(),
  Markdown: ({ text }: { text: string }) => <span>{text}</span>, uploadAttachment: vi.fn(),
}))
vi.mock('../api', () => ({
  dispatchConsultQuestion: mocks.dispatch, classifyConsultQuestion: vi.fn(async () => ({ classification: 'FOLLOW_UP' })),
  registerBug: mocks.registerBug, submitFeedback: vi.fn(),
}))
vi.mock('../consultConversationState', () => ({
  useConsultConversationRuntimeState: () => ({
    state: { phase: mocks.phase }, runtimeState: { effectiveStatus: 'IDLE' }, refetchRuntime: vi.fn(),
  }),
}))
vi.mock('./ConsultDocuments', () => ({ ConsultDocuments: () => null }))
vi.mock('./ConsultRoutingStatus', () => ({ ConsultRoutingStatus: () => null }))
vi.mock('./ConsultVoiceActions', () => ({ ConsultVoiceActions: () => null }))
vi.mock('./ConsultPanel', () => ({
  ConsultPanel: ({ children }: { children: (controls: null) => React.ReactNode }) => <div>{children(null)}</div>,
  ConsultAnswerContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

beforeEach(() => { HTMLElement.prototype.scrollTo = vi.fn() })
afterEach(() => { cleanup(); vi.clearAllMocks(); mocks.phase = 'running' })

function setup() {
  const chat = {
    state: 'ready', sessionId: 'dev-1', running: true, items: [], send: vi.fn(),
    interrupt: vi.fn(), clearQueued: vi.fn(), dismissFollowUpPrediction: vi.fn(), currentEngine: 'codex',
  } as unknown as UseClaudeChatSocket
  const props = { chat, consultId: 'consult-1', systemLabel: 'ERP', roleLabel: '业务员',
    onClose: vi.fn(), onArchive: vi.fn(), onStartNew: vi.fn(), archiving: false }
  return { chat, props }
}

it.each([false, true])('folds pasted markdown without sending it (phone=%s)', phone => {
  const { chat, props } = setup()
  mocks.phase = 'idle'
  chat.running = false
  const markdown = '# 调拨规则\n\n核对库存与明细。'
  render(<ConsultConversation {...props} compactComposer={phone} phoneLayout={phone} />)
  const input = screen.getByRole('textbox', { name: phone ? '咨询问题描述' : '追问草稿' })
  fireEvent.paste(input, { clipboardData: { files: [], getData: (type: string) => type === 'text/markdown' ? markdown : '' } })
  expect(input).toHaveValue('')
  expect(screen.getByText('调拨规则')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '在文本框中显示粘贴的长文本' }))
  expect(input).toHaveValue(markdown)
  expect(chat.send).not.toHaveBeenCalled()
})

it('forks the selected completed Codex reply by native turn anchor', () => {
  const { chat, props } = setup()
  mocks.phase = 'idle'
  chat.running = false
  chat.forkSession = vi.fn()
  chat.items = [
    { kind: 'assistant', id: 'answer', text: '可以查看调拨单。', forkAnchor: 'native-turn' },
  ]
  const view = render(<ConsultConversation {...props} />)
  fireEvent.click(screen.getByRole('button', { name: '从此处分叉' }))
  expect(chat.forkSession).toHaveBeenCalledWith('native-turn')
  view.rerender(<ConsultConversation {...props} readOnly />)
  expect(screen.queryByRole('button', { name: '从此处分叉' })).not.toBeInTheDocument()
})

it('reads the displayed final ERP reply and stops when switching consultations', () => {
  const speak = vi.fn()
  const cancel = vi.fn()
  vi.stubGlobal('speechSynthesis', { speak, cancel })
  vi.stubGlobal('SpeechSynthesisUtterance', class { constructor(readonly text: string) {} })
  try {
    const { chat, props } = setup()
    const answer = '销售审核先检查子客户账期，进入父级授信校验后再检查父客户账期。'
    chat.items = [
      { kind: 'user', id: 'question', text: '把表结构和代码路径发我，销售审核怎么取账期？' },
      { kind: 'tool', id: 'lookup', toolName: 'source_read', input: null, output: 'src/CreditService.java' },
      { kind: 'assistant', id: 'answer', text: answer },
    ]
    const view = render(<ConsultConversation {...props} />)
    expect(screen.queryByRole('button', { name: /^朗读$/ })).not.toBeInTheDocument()
    mocks.phase = 'idle'
    chat.running = false
    view.rerender(<ConsultConversation {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /^朗读$/ }))
    expect(speak).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: answer, lang: 'zh-CN' }))
    expect(screen.getByRole('button', { name: '停止朗读' })).toBeInTheDocument()
    view.rerender(<ConsultConversation {...props} consultId="another-consult" />)
    expect(cancel).toHaveBeenCalledOnce()
  } finally {
    cleanup()
    vi.unstubAllGlobals()
  }
})

it('opens the authorized original image in a restored consultation', () => {
  const { chat, props } = setup()
  const url = '/api/claude-chat/attachments/file?path=one.png'
  localStorage.setItem('toolbox.auth.token', 'fixture-session')
  try {
    chat.items = [{ kind: 'user', id: 'user', text: '请看截图',
      attachments: [{ name: 'one.png', path: 'one.png', mime: 'image/png', url }] }]
    render(<ConsultConversation {...props} />)
    const authorized = url + '&access_token=fixture-session'
    expect(screen.getByAltText('one.png')).toHaveAttribute('src', authorized)
    fireEvent.click(screen.getByRole('button', { name: '预览 one.png' }))
    expect(screen.getByRole('dialog').querySelector('img')).toHaveAttribute('src', authorized)
    fireEvent.click(screen.getByRole('button', { name: '关闭图片预览' }))
    fireEvent.error(screen.getByAltText('one.png'))
    expect(screen.getByText('one.png · 图片暂时无法读取')).toBeVisible()
  } finally { localStorage.removeItem('toolbox.auth.token') }
})

it.each([
  { phone: false, state: 'ready' }, { phone: false, state: 'connecting' },
  { phone: true, state: 'ready' }, { phone: true, state: 'connecting' },
] as const)('offers the current suggestion as a draft (phone=$phone, connection=$state)', ({ phone, state }) => {
  const { props, chat } = setup()
  mocks.phase = 'idle'
  chat.running = false
  chat.state = state
  chat.dismissFollowUpPrediction = vi.fn()
  chat.followUpPrediction = { sessionId: 'another-session', sdkSessionId: 'thread', sourceTurnId: 'turn', text: '在哪里查询审批记录？' }
  const { rerender } = render(<ConsultConversation {...props} compactComposer={phone} phoneLayout={phone} />)
  expect(screen.queryByRole('button', { name: '采纳续问建议' })).not.toBeInTheDocument()
  chat.followUpPrediction = { ...chat.followUpPrediction, sessionId: 'dev-1' }
  rerender(<ConsultConversation {...props} compactComposer={phone} phoneLayout={phone} />)
  const input = screen.getByRole('textbox', { name: phone ? '咨询问题描述' : '追问草稿' })
  if (phone) expect(screen.getByText('在哪里查询审批记录？')).toBeVisible()
  else expect(input).toHaveAttribute('placeholder', '在哪里查询审批记录？')
  expect(screen.getByRole('button', { name: '采纳续问建议' })).toBeVisible()
  expect(input).toHaveValue('')
  if (phone) fireEvent.click(screen.getByRole('button', { name: '采纳续问建议' }))
  else fireEvent.keyDown(input, { key: 'Tab' })
  expect(input).toHaveValue('在哪里查询审批记录？')
  fireEvent.change(input, { target: { value: '我想查上一笔的审批记录' } })
  expect(input).toHaveValue('我想查上一笔的审批记录')
  if (state === 'connecting') {
    expect(screen.getByRole('button', { name: phone ? '发送咨询' : '恢复中' })).toBeDisabled()
  }
  expect(chat.dismissFollowUpPrediction).toHaveBeenCalledOnce()
  expect(mocks.dispatch).not.toHaveBeenCalled()
  expect(chat.send).not.toHaveBeenCalled()
})

it('keeps a manually written follow-up when a prediction arrives during recovery', () => {
  const { props, chat } = setup()
  chat.state = 'connecting'
  chat.running = false
  chat.dismissFollowUpPrediction = vi.fn()
  mocks.phase = 'idle'
  const { rerender } = render(<ConsultConversation {...props} />)
  const input = screen.getByRole('textbox', { name: '追问草稿' })
  fireEvent.change(input, { target: { value: '我的追问' } })
  chat.followUpPrediction = { sessionId: 'dev-1', sdkSessionId: 'thread', sourceTurnId: 'turn', text: '建议的问题' }
  rerender(<ConsultConversation {...props} />)
  expect(screen.queryByRole('button', { name: '采纳续问建议' })).not.toBeInTheDocument()
  fireEvent.keyDown(input, { key: 'Tab' })
  expect(input).toHaveValue('我的追问')
  expect(chat.send).not.toHaveBeenCalled()
})

it('reads the original archived messages without exposing follow-up, archive or bug writes', () => {
  const { props, chat } = setup()
  chat.running = false
  chat.historyError = '原会话记录无法访问'
  mocks.phase = 'idle'
  chat.items = [{ id: 'q1', kind: 'user', text: '原问题', ts: 1 },
    { id: 'a1', kind: 'assistant', text: '原会话完整回答\n<<<BUG_REPORT>>>\n{"title":"历史缺陷"}\n<<<END_BUG_REPORT>>>', ts: 2 }]
  const onViewArchive = vi.fn()
  render(<ConsultConversation {...props} readOnly embedded onViewArchive={onViewArchive} />)
  expect(screen.getByText('原问题')).toBeVisible()
  expect(screen.getByText('原会话完整回答')).toBeVisible()
  expect(screen.getByText(/已归档 · 仅供阅读/)).toBeVisible()
  expect(screen.queryByRole('button', { name: '结束归档' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '编辑咨询' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '引用' })).not.toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: '复制' })).toHaveLength(2)
  expect(mocks.registerBug).not.toHaveBeenCalled()
  expect(chat.send).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '查看归档副本' }))
  expect(onViewArchive).toHaveBeenCalledOnce()
})

it('hides a browser protocol bubble while retaining the follow-up and tool failure explanation', () => {
  const { chat, props } = setup()
  const marker = '::browser-complete{title="Could not access browser"}'
  chat.items = [{ kind: 'user', id: 'q', text: '帮我核对页面' },
    { kind: 'assistant', id: 'progress', text: '我会检查页面。' },
    { kind: 'assistant', id: 'directive', text: marker.slice(0, -3), ts: 1 }]
  const { rerender } = render(<ConsultConversation {...props} />)
  expect(screen.queryByText(/::browser-complete/)).not.toBeInTheDocument()
  expect(screen.queryByText('我会检查页面。')).not.toBeInTheDocument()
  chat.items = [...chat.items.slice(0, -1),
    { kind: 'assistant', id: 'directive', text: marker, ts: 1 },
    { kind: 'assistant', id: 'reply', text: marker + '登录已失效，请在原咨询检查登录。' }]
  chat.running = false
  mocks.phase = 'idle'
  rerender(<ConsultConversation {...props} />)
  expect(screen.queryByText(/::browser-complete/)).not.toBeInTheDocument()
  expect(screen.getByText('登录已失效，请在原咨询检查登录。')).toBeVisible()
  expect(screen.getAllByRole('button', { name: '复制' })).toHaveLength(3)
})

it('shows a terminal browser failure when only its protocol marker followed the failed call', () => {
  const { chat, props } = setup()
  chat.items = [{ kind: 'user', id: 'q', text: '查看页面' },
    { kind: 'tool', id: 't', toolName: 'cua_repl/js', input: {}, isError: true, output: 'private tool details' },
    { kind: 'assistant', id: 'marker', text: '::browser-complete{title="Could not access browser"}' }]
  const { rerender } = render(<ConsultConversation {...props} />)
  expect(screen.queryByText(/本轮没有返回页面结果/)).not.toBeInTheDocument()
  chat.running = false
  mocks.phase = 'idle'
  rerender(<ConsultConversation {...props} />)
  expect(screen.getByText(/本轮没有返回页面结果/)).toBeVisible()
  expect(screen.queryByText('private tool details')).not.toBeInTheDocument()
  chat.items = [...chat.items, { kind: 'assistant', id: 'result', text: '登录过期，可在原咨询检查登录。' }]
  rerender(<ConsultConversation {...props} />)
  expect(screen.getByText('登录过期，可在原咨询检查登录。')).toBeVisible()
  expect(screen.queryByText(/本轮没有返回页面结果/)).not.toBeInTheDocument()
})

it('renders only the complete reply of each researched turn from the restored journal', () => {
  const { chat, props } = setup()
  chat.running = false
  mocks.phase = 'idle'
  const answer = '缺货排单记录客户尚未满足的要货需求。\n\n回货后转成大货任务安排配货。'
  chat.items = [
    { kind: 'user', id: 'q0', text: '首问' },
    { kind: 'assistant', id: 'a0', text: '首问的答复' },
    { kind: 'user', id: 'q1', text: '缺货排单的逻辑是怎样的' },
    { kind: 'assistant', id: 'plan', text: '我会重点核对。' },
    { kind: 'tool', id: 't1', toolName: 'source_search', input: {} },
    { kind: 'assistant', id: 'progress', text: '已经核实排单量。' },
    { kind: 'tool', id: 't2', toolName: 'source_read', input: {} },
    { kind: 'assistant', id: 'final', text: answer },
    { kind: 'result', id: 'r', stopReason: 'end_turn' },
  ]
  render(<ConsultConversation {...props} />)
  expect(screen.getByText('首问的答复')).toBeVisible()
  expect(screen.queryByText('我会重点核对。')).not.toBeInTheDocument()
  expect(screen.queryByText('已经核实排单量。')).not.toBeInTheDocument()
  expect(screen.getByText(/缺货排单记录客户/)).toHaveTextContent('回货后转成大货任务安排配货。')
})

it('keeps follow-up drafts separate when switching to a new consultation and back', () => {
  const { props } = setup()
  const draftCache = new Map<string, ConsultConversationDraft>()
  const { rerender } = render(<ConsultConversation key="first" {...props} draftCache={draftCache} />)
  fireEvent.change(screen.getByRole('textbox', { name: '追问草稿' }), { target: { value: '原咨询的待发追问' } })
  rerender(<ConsultConversation key="second" {...props} consultId="consult-2" draftCache={draftCache} />)
  expect(screen.getByRole('textbox', { name: '追问草稿' })).toHaveValue('')
  fireEvent.change(screen.getByRole('textbox', { name: '追问草稿' }), { target: { value: '新咨询的追问' } })
  rerender(<ConsultConversation key="first" {...props} draftCache={draftCache} />)
  expect(screen.getByRole('textbox', { name: '追问草稿' })).toHaveValue('原咨询的待发追问')
  expect(draftCache.get('consult-2')?.text).toBe('新咨询的追问')
})

it('allows drafting and attachments during an answer, blocks sending, and keeps the draft when it finishes', () => {
  const { chat, props } = setup()
  const { rerender } = render(<ConsultConversation {...props} />)
  const draft = screen.getByRole('textbox', { name: '追问草稿' })
  expect(draft).toBeEnabled()
  expect(draft.className).not.toContain('cursor-wait')
  expect(screen.getByRole('button', { name: '附件' })).toBeEnabled()
  fireEvent.change(draft, { target: { value: '下一步请比较 SRM 的日期' } })
  fireEvent.keyDown(draft, { key: 'Enter', shiftKey: true })
  expect(chat.send).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: '处理中' })).toBeDisabled()
  mocks.phase = 'idle'
  chat.running = false
  rerender(<ConsultConversation {...props} />)
  expect(draft).toHaveValue('下一步请比较 SRM 的日期')
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
  expect(chat.send).not.toHaveBeenCalled()
})

it('preserves edits made while a follow-up is being dispatched', async () => {
  const { chat, props } = setup()
  chat.running = false
  chat.items = [{ id: 'q1', kind: 'user', text: '首问', ts: 1 }]
  mocks.phase = 'idle'
  let resolveDispatch!: (value: { prompt: string }) => void
  mocks.dispatch.mockImplementationOnce(() => new Promise(resolve => { resolveDispatch = resolve }))
  render(<ConsultConversation {...props} />)
  const draft = screen.getByRole('textbox', { name: '追问草稿' })
  fireEvent.change(draft, { target: { value: '本次追问' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  fireEvent.change(draft, { target: { value: '准备下一条问题' } })
  await act(async () => { resolveDispatch({ prompt: '服务端调度' }) })
  expect(chat.send).toHaveBeenCalledWith('本次追问', undefined, undefined, '服务端调度')
  expect(draft).toHaveValue('准备下一条问题')
})

it('sends automatic consultation follow-ups directly to their existing agent', () => {
  const { chat, props } = setup()
  chat.running = false
  chat.items = [{ id: 'q1', kind: 'user', text: '首问', ts: 1 }]
  mocks.phase = 'idle'
  render(<ConsultConversation {...props} sourceRoutingEnabled />)
  fireEvent.change(screen.getByRole('textbox', { name: '追问草稿' }), { target: { value: '请对比 SRM' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  expect(chat.send).toHaveBeenCalledExactlyOnceWith('请对比 SRM', undefined, undefined, undefined)
  expect(mocks.dispatch).not.toHaveBeenCalled()
})

it('uses an inline themed composer in a desktop embedded panel without opening a mobile editor', () => {
  const { props } = setup()
  render(<ConsultConversation {...props} questionTitle="订单审核" embedded compactComposer={false} />)
  const input = screen.getByRole('textbox', { name: '追问草稿' })
  expect(input).toHaveAttribute('rows', '1')
  const header = screen.getByText('订单审核').closest('.fc-desktop-session-header')!
  expect(header).toHaveTextContent('ERP')
  expect(screen.queryByRole('button', { name: '结束归档' })).not.toBeInTheDocument()
  expect(screen.getByText('当前系统 · ERP')).toBeVisible()
  fireEvent.change(input, { target: { value: '在面板内继续输入' } })
  expect(input).toHaveValue('在面板内继续输入')
  expect(input.closest('.fc-desktop-composer')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '编辑咨询' })).not.toBeInTheDocument()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('restores the unsent question on account preparation failure without automatically sending it again', () => {
  const { chat, props } = setup()
  chat.running = false
  mocks.phase = 'idle'
  const { rerender } = render(<ConsultConversation {...props} />)
  const draft = screen.getByRole('textbox', { name: '追问草稿' })
  fireEvent.change(draft, { target: { value: '按原规则继续' } })
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  expect(chat.send).toHaveBeenCalledTimes(1)
  fireEvent.change(draft, { target: { value: '准备下一条' } })
  chat.items = [{ id: 'failed', kind: 'error', code: 'CONSULT_ACCOUNT_HANDOFF_FAILED', message: '工作区授权失败，未发送', ts: 1 }]
  rerender(<ConsultConversation {...props} />)
  expect(draft).toHaveValue('按原规则继续\n\n准备下一条')
  expect(chat.send).toHaveBeenCalledTimes(1)
})

it.each([false, true])('shows only recorded evidence in the disclosure (phone=%s)', phoneLayout => {
  const { props, chat } = setup()
  mocks.phase = 'idle'
  chat.running = false
  const answer = { kind: 'assistant' as const, id: 'answer', text: '操作已核对。' }
  chat.items = [answer]
  const view = render(<ConsultConversation {...props} embedded={phoneLayout} phoneLayout={phoneLayout} />)
  expect(screen.queryByText('查看依据')).not.toBeInTheDocument()
  chat.items = [
    { kind: 'tool', id: 'lookup', toolName: 'mcp__domain-knowledge__query', input: {}, output: '订单处理规则' },
    { kind: 'tool', id: 'read', toolName: 'mcp__consult-readonly__source_read',
      input: { project: 'ERP', path: 'src/Approval.java', startLine: 68 }, output: '原始源码' },
    { kind: 'tool', id: 'database', toolName: 'mcp__consult-readonly__consult_resource_query',
      input: { bindingId: 'ERP-UAT', sql: 'select * from orders' }, output: '整行客户资料' },
    answer,
  ]
  view.rerender(<ConsultConversation {...props} embedded={phoneLayout} phoneLayout={phoneLayout} />)
  expect(screen.getByText('查看依据')).toBeVisible()
  expect(screen.getByText('业务图 · 1 次')).not.toBeVisible()
  expect(screen.queryByText(/代码图/)).not.toBeInTheDocument()
  expect(screen.queryByText(/未查询/)).not.toBeInTheDocument()
  fireEvent.click(screen.getByText('查看依据'))
  fireEvent.click(screen.getByText('源码 · 1 次'))
  expect(screen.getByText(/src\/Approval.java · 第 68 行/)).toBeVisible()
  fireEvent.click(screen.getByText('只读库查询'))
  expect(screen.getByText(/ERP-UAT/)).toBeVisible()
  expect(screen.queryByText(/整行客户资料|select \* from orders|原始源码/)).not.toBeInTheDocument()
})
