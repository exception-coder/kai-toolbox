import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import type { SessionUsage } from '../api'
import type { ChatItem, ClaudeChatSessionView, SessionRuntimeState } from '../types'
import {
  MobileSessionStatus,
  deriveMobileSessionStatus,
} from './MobileSessionStatus'
import { MobileExecutionDetails } from './MobileExecutionDetails'

const getSessionRuntimeState = vi.fn()
const listSessions = vi.fn()

vi.mock('../api', () => ({
  getSessionRuntimeState: (...args: unknown[]) => getSessionRuntimeState(...args),
  listSessions: (...args: unknown[]) => listSessions(...args),
}))

const USAGE: SessionUsage = {
  inputTokens: 1_000,
  outputTokens: 500,
  cacheReadTokens: 0,
  cacheCreateTokens: 0,
  totalTokens: 1_500,
  turns: 3,
}

const CONSISTENT_RUNTIME: SessionRuntimeState = {
  sessionId: 'session-1',
  effectiveStatus: 'IDLE',
  consistency: 'CONSISTENT',
  persistedStatus: 'IDLE',
  backendStatus: 'IDLE',
  browserConnected: true,
  javaSidecarConnected: true,
  sidecarSessionPresent: true,
  sidecarActive: false,
  pendingDecision: false,
  backgroundTaskCount: 0,
  activeTurnId: null,
  phase: null,
  agentState: null,
  lastHeartbeatAt: null,
  observedAt: 1,
  stale: false,
  canSend: true,
  canQueue: false,
  canInterrupt: false,
  reason: '会话空闲',
  recommendedAction: '可以发送消息',
}

function renderWithQueryClient(children: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
    },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      {children}
    </QueryClientProvider>,
  )
}

afterEach(() => {
  cleanup()
  getSessionRuntimeState.mockReset()
  listSessions.mockReset()
  vi.unstubAllGlobals()
  localStorage.removeItem('forge:session-control-entry-discovered')
})

describe('deriveMobileSessionStatus', () => {
  it('原生重试和等待回答优先于运行标记，重试次数只展示实际证据', () => {
    const input = { items: [], running: true, engineLabel: 'Codex', turnTokens: 0,
      connState: 'ready' as const, backgroundTasks: [], runtimePending: false, runtimeError: false,
      usage: null, usageLoading: false }
    expect(deriveMobileSessionStatus({ ...input, runtimeState: { ...CONSISTENT_RUNTIME,
      effectiveStatus: 'AWAITING_INPUT' } })?.label).toBe('等待你回答')
    const retry = { ...CONSISTENT_RUNTIME, effectiveStatus: 'RETRYING' as const,
      nativeStatus: { source: 'claude' as const, state: 'retrying' as const, turnId: 'turn', attempt: 2, maxAttempts: 5 } }
    expect(deriveMobileSessionStatus({ ...input, runtimeState: retry })?.label).toContain('2/5')
    expect(deriveMobileSessionStatus({ ...input, runtimeState: { ...retry, nativeStatus: undefined } })?.label).not.toContain('/')
    expect(deriveMobileSessionStatus({ ...input, running: false, runtimeState: CONSISTENT_RUNTIME,
      items: [{ kind: 'result', id: 'r', stopReason: 'error', failure: { category: 'authentication' } }] })?.label).toContain('鉴权失效')
  })
  it('审批、收口和不一致状态不能被本地运行标记盖住', () => {
    const input = { items: [], running: true, engineLabel: 'Codex', turnTokens: 0,
      connState: 'ready' as const, backgroundTasks: [], runtimePending: false, runtimeError: false,
      usage: null, usageLoading: false }
    expect(deriveMobileSessionStatus({ ...input,
      pending: { kind: 'question', reqId: 'q', questions: [] },
    })?.label).toBe('等待你回答')
    expect(deriveMobileSessionStatus({ ...input,
      runtimeState: { ...CONSISTENT_RUNTIME, effectiveStatus: 'AWAITING_DECISION', pendingDecision: true },
    })?.label).toBe('等待你的确认')
    expect(deriveMobileSessionStatus({ ...input,
      runtimeState: { ...CONSISTENT_RUNTIME, effectiveStatus: 'FINALIZING' },
    })?.label).toBe('正在收口本轮结果…')
    expect(deriveMobileSessionStatus({ ...input,
      runtimeState: { ...CONSISTENT_RUNTIME, consistency: 'TURN_MISMATCH' },
    })?.label).toContain('状态待校正')
    expect(deriveMobileSessionStatus({ ...input, interrupting: true })?.label).toBe('正在终止…')
    expect(deriveMobileSessionStatus({ ...input, running: false,
      items: [{ kind: 'result', id: 'old', stopReason: 'end_turn' }],
      runtimeState: { ...CONSISTENT_RUNTIME, canSend: false },
    })?.label).toBe('会话状态待确认')
  })

  it('系统发起的队列完成核对单独说明，不显示为原任务正在运行', () => {
    const status = deriveMobileSessionStatus({
      items: [], running: true, engineLabel: 'Codex', queueCheck: { attempt: 2, maxAttempts: 3 }, turnTokens: 0,
      connState: 'ready', backgroundTasks: [], runtimePending: false, runtimeError: false, usage: null, usageLoading: false,
    })
    expect(status).toMatchObject({ kind: 'running', label: '正在核对上一轮是否完成 · 2/3' })
  })

  it('运行与断线重连优先于后台任务和历史完成结果', () => {
    const items: ChatItem[] = [
      { kind: 'result', id: 'result-1', stopReason: 'end_turn', latencyMs: 2_000 },
    ]

    expect(deriveMobileSessionStatus({
      items,
      running: true,
      engineLabel: 'Codex',
      turnTokens: 2_400,
      connState: 'ready',
      backgroundTasks: [{ taskId: 'task-1', taskType: 'analysis', description: '分析代码' }],
      runtimeState: CONSISTENT_RUNTIME,
      runtimePending: false,
      runtimeError: false,
      usage: USAGE,
      usageLoading: false,
    })).toEqual({
      kind: 'running',
      label: 'Codex 正在运行',
      detail: undefined,
    })

    expect(deriveMobileSessionStatus({
      items,
      running: true,
      engineLabel: 'Codex',
      turnTokens: 0,
      connState: 'closed',
      backgroundTasks: [],
      runtimeState: CONSISTENT_RUNTIME,
      runtimePending: false,
      runtimeError: false,
      usage: null,
      usageLoading: false,
    })).toEqual({
      kind: 'running',
      label: '正在重连会话…',
      detail: 'Agent 可能仍在后台执行，连接恢复前不会误判为空闲。',
    })
  })

  it('主回合结束后仍有子任务时显示后台作业而不是已完成', () => {
    const status = deriveMobileSessionStatus({
      items: [{ kind: 'result', id: 'result-1', stopReason: 'end_turn' }],
      running: false,
      engineLabel: 'Codex',
      turnTokens: 0,
      connState: 'ready',
      backgroundTasks: [{ taskId: 'task-1', taskType: 'subagent', description: '检查移动端布局' }],
      runtimeState: CONSISTENT_RUNTIME,
      runtimePending: false,
      runtimeError: false,
      usage: USAGE,
      usageLoading: false,
    })

    expect(status).toEqual({
      kind: 'background',
      label: '后台任务进行中 · 1',
      detail: '检查移动端布局',
    })
  })

  it('全链路查询失败或状态不一致时显示可解释的警告', () => {
    expect(deriveMobileSessionStatus({
      items: [],
      running: false,
      engineLabel: 'Codex',
      turnTokens: 0,
      connState: 'ready',
      backgroundTasks: [],
      runtimePending: false,
      runtimeError: true,
      usage: null,
      usageLoading: false,
    })).toEqual({
      kind: 'warning',
      label: '全链路状态暂不可用',
      detail: '发送前仍会由后端再次核对会话状态。',
    })

    expect(deriveMobileSessionStatus({
      items: [],
      running: false,
      engineLabel: 'Codex',
      turnTokens: 0,
      connState: 'ready',
      backgroundTasks: [],
      runtimeState: {
        ...CONSISTENT_RUNTIME,
        effectiveStatus: 'BACKGROUND_RUNNING',
        consistency: 'PERSISTENCE_DRIFT',
        reason: '浏览器与持久化状态不一致',
      },
      runtimePending: false,
      runtimeError: false,
      usage: null,
      usageLoading: false,
    })).toEqual({
      kind: 'warning',
      label: '状态待校正 · 后台作业中',
      detail: '浏览器与持久化状态不一致',
    })
  })

  it('正常结果合并耗时和输出 Token，异常结果保留中断语义', () => {
    expect(deriveMobileSessionStatus({
      items: [{
        kind: 'result',
        id: 'result-1',
        stopReason: 'end_turn',
        latencyMs: 65_000,
        usage: { output_tokens: 2_500 },
      }],
      running: false,
      engineLabel: 'Codex',
      turnTokens: 0,
      connState: 'ready',
      backgroundTasks: [],
      runtimeState: CONSISTENT_RUNTIME,
      runtimePending: false,
      runtimeError: false,
      usage: USAGE,
      usageLoading: false,
    })).toEqual({ kind: 'completed', label: '空闲 · 最近一轮完成', detail: '1m5s · 2.5千 Token' })

    expect(deriveMobileSessionStatus({
      items: [{ kind: 'result', id: 'result-2', stopReason: 'interrupted' }],
      running: false,
      engineLabel: 'Codex',
      turnTokens: 0,
      connState: 'ready',
      backgroundTasks: [],
      runtimeState: CONSISTENT_RUNTIME,
      runtimePending: false,
      runtimeError: false,
      usage: USAGE,
      usageLoading: false,
    })).toEqual({
      kind: 'warning',
      label: '本轮已中断',
      detail: '待发送队列不会自动继续。',
    })
  })

  it('最新用户消息之后没有结果时退化为累计用量，加载期间不占位', () => {
    const items: ChatItem[] = [
      { kind: 'result', id: 'old-result', stopReason: 'end_turn' },
      { kind: 'user', id: 'new-turn', text: '继续' },
    ]
    const base = {
      items,
      running: false,
      engineLabel: 'Codex',
      turnTokens: 0,
      connState: 'ready' as const,
      backgroundTasks: [],
      runtimeState: CONSISTENT_RUNTIME,
      runtimePending: false,
      runtimeError: false,
      usage: USAGE,
    }

    expect(deriveMobileSessionStatus({ ...base, usageLoading: false })).toEqual({
      kind: 'usage',
      label: 'Codex · 空闲',
      detail: '会话累计 · 3 轮 · 1.5千 Token',
    })
    expect(deriveMobileSessionStatus({ ...base, usageLoading: true })).toBeNull()
  })

  it('首次全链路查询期间不基于旧 result 闪现已完成', () => {
    expect(deriveMobileSessionStatus({
      items: [{ kind: 'result', id: 'result-1', stopReason: 'end_turn' }],
      running: false,
      engineLabel: 'Codex',
      turnTokens: 0,
      connState: 'ready',
      backgroundTasks: [],
      runtimePending: true,
      runtimeError: false,
      usage: USAGE,
      usageLoading: false,
    })).toBeNull()
  })

  it('全链路一致的运行与后台状态不会被历史 result 覆盖', () => {
    const input = {
      items: [{ kind: 'result', id: 'result-1', stopReason: 'end_turn' }] as ChatItem[],
      running: false,
      engineLabel: 'Codex',
      turnTokens: 800,
      connState: 'ready' as const,
      backgroundTasks: [],
      runtimePending: false,
      runtimeError: false,
      usage: USAGE,
      usageLoading: false,
    }

    expect(deriveMobileSessionStatus({
      ...input,
      runtimeState: {
        ...CONSISTENT_RUNTIME,
        effectiveStatus: 'RUNNING',
        phase: 'tool_call',
        reason: 'Agent 仍在执行工具',
      },
    })).toEqual({
      kind: 'running',
      label: 'Codex 正在运行',
      detail: 'tool_call',
    })

    expect(deriveMobileSessionStatus({
      ...input,
      runtimeState: {
        ...CONSISTENT_RUNTIME,
        effectiveStatus: 'BACKGROUND_RUNNING',
        backgroundTaskCount: 2,
        reason: '子 Agent 仍在作业',
      },
    })).toEqual({
      kind: 'background',
      label: '后台任务进行中 · 2',
      detail: '子 Agent 仍在作业',
    })
  })
})

describe('MobileSessionStatus', () => {
  it('本轮结束后不沿用结束前的运行快照，新快照到达前显示核对中', async () => {
    getSessionRuntimeState.mockResolvedValueOnce({ ...CONSISTENT_RUNTIME, effectiveStatus: 'RUNNING', backendStatus: 'RUNNING', sidecarActive: true })
    let resolveIdle: (value: SessionRuntimeState) => void = () => {}
    getSessionRuntimeState.mockReturnValueOnce(new Promise<SessionRuntimeState>(resolve => { resolveIdle = resolve }))
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
    const view = (running: boolean) => (
      <QueryClientProvider client={queryClient}>
        <MobileSessionStatus sessionId="settle" items={[]} running={running} engineLabel="Codex"
          turnTokens={0} connState="ready" backgroundTasks={[]} usage={null} usageLoading={false}
          onOpenUsage={() => {}} onOpenTrajectory={() => {}} />
      </QueryClientProvider>
    )
    const { rerender } = render(view(true))
    await waitFor(() => expect(getSessionRuntimeState).toHaveBeenCalledTimes(1))
    rerender(view(false))
    const trigger = await screen.findByRole('button', { name: '打开会话控制，正在核对会话状态…' })
    expect(trigger).not.toHaveAccessibleName(/正在运行/)
    resolveIdle(CONSISTENT_RUNTIME)
    await screen.findByRole('button', { name: '打开会话控制，Codex · 空闲' })
    expect(getSessionRuntimeState).toHaveBeenCalledTimes(2)
  })

  it('空闲无历史无队列时保留入口，关闭恢复展开语义与焦点，不触发任务操作', async () => {
    getSessionRuntimeState.mockResolvedValue(CONSISTENT_RUNTIME)
    const onOpenUsage = vi.fn(), onOpenTrajectory = vi.fn()
    renderWithQueryClient(<MobileSessionStatus sessionId="idle" items={[]} running={false} engineLabel="Codex"
      turnTokens={0} connState="ready" backgroundTasks={[]} usage={null} usageLoading={false}
      onOpenUsage={onOpenUsage} onOpenTrajectory={onOpenTrajectory} />)
    const trigger = await screen.findByRole('button', { name: '打开会话控制，Codex · 空闲' })
    expect(trigger).toHaveTextContent('会话控制')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: '会话控制' })
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(trigger).toHaveAttribute('aria-controls', dialog.id)
    expect(trigger).toHaveAccessibleName('关闭会话控制，Codex · 空闲')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(onOpenUsage).not.toHaveBeenCalled()
    expect(onOpenTrajectory).not.toHaveBeenCalled()
  })

  it('首次手机引导不打开面板，首次使用后跨挂载不再提示', async () => {
    vi.stubGlobal('matchMedia', vi.fn(query => ({ matches: query.includes('max-width'), addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    getSessionRuntimeState.mockResolvedValue(CONSISTENT_RUNTIME)
    const content = <MobileSessionStatus sessionId="idle" items={[]} running={false} engineLabel="Codex"
      turnTokens={0} connState="ready" backgroundTasks={[]} usage={null} usageLoading={false}
      onOpenUsage={vi.fn()} onOpenTrajectory={vi.fn()} />
    const first = renderWithQueryClient(content)
    expect(screen.getByText('点击此栏管理队列与会话')).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /打开会话控制/ }))
    expect(localStorage.getItem('forge:session-control-entry-discovered')).toBe('1')
    first.unmount()
    renderWithQueryClient(content)
    expect(screen.queryByText('点击此栏管理队列与会话')).not.toBeInTheDocument()
  })

  it('keeps tool warnings in one dock and exposes their original details only after opening', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    getSessionRuntimeState.mockResolvedValue(CONSISTENT_RUNTIME)
    const items: ChatItem[] = [
      { kind: 'user', id: 'user', text: '修复页面' },
      { kind: 'tool', id: 'tool', toolName: '运行测试', input: { command: 'vitest' }, output: '测试断言失败', isError: true },
      { kind: 'activity', id: 'activity', activityType: 'command', title: '正在修复断言', status: 'running' },
    ]
    renderWithQueryClient(<MobileSessionStatus workspace sessionId="session-1" items={items} running engineLabel="Codex"
      turnTokens={61} connState="ready" backgroundTasks={[]} usage={null} usageLoading={false} onOpenUsage={vi.fn()} onOpenTrajectory={vi.fn()}>
      <MobileExecutionDetails items={items} running turnTokens={61}/>
    </MobileSessionStatus>)
    expect(screen.getByText('执行提示')).toBeVisible()
    expect(screen.queryByText('运行测试')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /打开会话控制/ }))
    fireEvent.click(screen.getByRole('button', { name: '运行详情' }))
    expect(screen.getByText('运行测试')).toBeVisible()
    expect(screen.getByText('当前轮输出 61 Token')).toBeVisible()
  })

  it('mobile completion has one dock summary with copied round text and recovered tool evidence', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
    getSessionRuntimeState.mockResolvedValue(CONSISTENT_RUNTIME)
    const items: ChatItem[] = [
      { kind: 'user', id: 'user', text: '修复页面' },
      { kind: 'tool', id: 'tool', toolName: '已处理的失败尝试', input: {}, output: '之前的断言失败', isError: true },
      { kind: 'assistant', id: 'first', text: '已修复。' },
      { kind: 'assistant', id: 'second', text: '定向验证通过。' },
      { kind: 'result', id: 'result', turnId: 'turn-1', stopReason: 'end_turn', latencyMs: 1000 },
    ]
    renderWithQueryClient(<MobileSessionStatus workspace sessionId="session-1" items={items} running={false} engineLabel="Codex"
      turnTokens={0} connState="ready" backgroundTasks={[]} usage={null} usageLoading={false} onOpenUsage={vi.fn()} onOpenTrajectory={vi.fn()}>
      <MobileExecutionDetails items={items} running={false} turnTokens={0} sessionId="session-1"/>
    </MobileSessionStatus>)
    const trigger = await screen.findByRole('button', { name: '打开会话控制，本轮完成' })
    expect(screen.queryByText('执行提示')).not.toBeInTheDocument()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: '运行详情' }))
    expect(screen.getByText('已处理的失败尝试')).toBeVisible()
    expect(screen.getByRole('button', { name: '本轮变更' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '复制本轮' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith('已修复。\n\n定向验证通过。'))
  })
  it('按需显示超过五条最近会话，在面板内滚动并保持真实状态与切换入口', async () => {
    getSessionRuntimeState.mockResolvedValue(CONSISTENT_RUNTIME)
    const session = (id: string, status: 'IDLE' | 'RUNNING', lastSeenAt: number): ClaudeChatSessionView => ({
      id, cwd: `D:/work/${id}`, title: id, sdkSessionId: null, status,
      startedAt: lastSeenAt, lastSeenAt, live: status === 'RUNNING',
    })
    listSessions.mockResolvedValue([session('current', 'IDLE', 3), { ...session('active', 'RUNNING', 2), engine: 'codex', shared: true }, session('recent', 'IDLE', 1), session('older', 'IDLE', 0),
      { ...session('fifth', 'IDLE', -1), engine: 'codex', codexHome: 'C:\\Users\\test\\.codex-account-yq' },
      { ...session('sixth', 'IDLE', -2), engine: 'codex', codexHome: '/home/test/.codex' },
      { ...session('locked', 'IDLE', 5), planExpired: true },
      { ...session('locked-active', 'RUNNING', 6), planExpired: true }])
    const onSwitchSession = vi.fn()
    renderWithQueryClient(<MobileSessionStatus sessionId="current" items={[]} running={false} engineLabel="Codex"
      turnTokens={0} connState="ready" backgroundTasks={[]} usage={null} usageLoading={false}
      onOpenUsage={vi.fn()} onOpenTrajectory={vi.fn()} onSwitchSession={onSwitchSession} />)
    fireEvent.click(screen.getByRole('button', { name: /打开会话控制/ }))
    expect(listSessions).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '最近会话' }))
    expect(await screen.findByRole('region', { name: '快速切换会话' })).toBeInTheDocument()
    expect(await screen.findByText('最近会话 · 6')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /fifth/ })).getByLabelText('非默认授权目录 yq')).toHaveTextContent('yq')
    expect(screen.getAllByLabelText(/非默认授权目录/)).toHaveLength(1)
    expect(screen.getByText('进行中')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /locked/ })).not.toBeInTheDocument()
    const scrollable = screen.getByRole('region', { name: '会话操作与运行详情' })
    expect(scrollable).toHaveClass('overflow-y-auto', 'overscroll-contain', 'min-h-0')
    expect(scrollable).toContainElement(screen.getByRole('button', { name: /sixth/ }))
    expect(screen.getByRole('button', { name: /current/ })).toHaveAttribute('aria-current', 'page')
    expect(within(screen.getByRole('button', { name: /active/ })).getByRole('img', { name: 'Codex' })).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /current/ })).getByRole('img', { name: 'Claude' })).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /active/ })).getByText('已共享')).toBeInTheDocument()
    expect(within(screen.getByRole('button', { name: /current/ })).queryByText('已共享')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /active/ }))
    expect(onSwitchSession).toHaveBeenCalledWith('active', true)
  })
  it('暂停队列在摘要可见，明细按需展开且不触发发送', async () => {
    getSessionRuntimeState.mockResolvedValue(CONSISTENT_RUNTIME)
    const action = vi.fn()
    renderWithQueryClient(<MobileSessionStatus sessionId="session-1" items={[]} running engineLabel="Codex"
      turnTokens={279} connState="ready" backgroundTasks={[]} usage={null} usageLoading={false}
      queueCount={1} queuePausedReason="本轮异常结束，队列已暂停" onOpenUsage={vi.fn()} onOpenTrajectory={vi.fn()}>
      <button onClick={action}>处理待发送消息</button>
    </MobileSessionStatus>)
    expect(screen.getByText('队列 1 · 已暂停')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '处理待发送消息' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /打开会话控制/ }))
    fireEvent.click(screen.getByRole('button', { name: '运行详情' }))
    expect(screen.getByRole('button', { name: '处理待发送消息' })).toBeInTheDocument()
    expect(action).not.toHaveBeenCalled()
  })
  it('点击摘要打开详情，并从详情进入轨迹', async () => {
    getSessionRuntimeState.mockResolvedValue(CONSISTENT_RUNTIME)
    const onOpenTrajectory = vi.fn()
    const onOpenUsage = vi.fn()

    renderWithQueryClient(
      <MobileSessionStatus
        sessionId="session-1"
        items={[{ kind: 'result', id: 'result-1', stopReason: 'end_turn', latencyMs: 2_000 }]}
        running={false}
        engineLabel="Codex"
        turnTokens={0}
        connState="ready"
        backgroundTasks={[]}
        usage={USAGE}
        usageLoading={false}
        onOpenUsage={onOpenUsage}
        onOpenTrajectory={onOpenTrajectory}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '打开会话控制，空闲 · 最近一轮完成' }))
    expect(await screen.findByRole('dialog')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '会话控制' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '运行详情' }))
    expect(screen.getByText('3 轮 · 1.5千 Token')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '执行轨迹' }))
    expect(onOpenTrajectory).toHaveBeenCalledOnce()
  })

  it('可从运行详情进入会话用量', async () => {
    getSessionRuntimeState.mockResolvedValue(CONSISTENT_RUNTIME)
    const onOpenUsage = vi.fn()

    renderWithQueryClient(
      <MobileSessionStatus
        sessionId="session-1"
        items={[{ kind: 'result', id: 'result-1', stopReason: 'end_turn', latencyMs: 2_000 }]}
        running={false}
        engineLabel="Codex"
        turnTokens={0}
        connState="ready"
        backgroundTasks={[]}
        usage={USAGE}
        usageLoading={false}
        onOpenUsage={onOpenUsage}
        onOpenTrajectory={vi.fn()}
      />,
    )

    fireEvent.click(await screen.findByRole('button', { name: '打开会话控制，空闲 · 最近一轮完成' }))
    fireEvent.click(await screen.findByRole('button', { name: '会话用量' }))
    expect(onOpenUsage).toHaveBeenCalledOnce()
  })
})
