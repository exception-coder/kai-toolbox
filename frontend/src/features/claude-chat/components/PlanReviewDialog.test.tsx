import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { PlanReviewDialog } from './PlanReviewDialog'
import * as api from '../lib/planReviewApi'

vi.mock('../lib/planReviewApi', async importOriginal => ({ ...await importOriginal<typeof api>(),
  listPlanReviews: vi.fn(), getPlanReview: vi.fn(), createPlanReview: vi.fn(), changePlanReview: vi.fn(),
  savePlanReviewDecisions: vi.fn() }))
vi.mock('./Markdown', () => ({ Markdown: ({ text }: { text: string }) => <p>{text}</p> }))
const batch: api.PlanReview = { id: 'batch', sessionId: 'session', sourceMessageId: 'message', material: '冻结的方案正文', focus: '权限边界', createdAt: 1,
  tasks: [{ engine: 'codex', attemptId: 'a', status: 'SUCCEEDED', result: '建议补充访问校验', error: null, model: 'actual-model' },
    { engine: 'claude', attemptId: 'b', status: 'FAILED', result: null, error: '认证失败', model: null }] }
beforeEach(() => {
  localStorage.clear()
  vi.mocked(api.listPlanReviews).mockResolvedValue([{ id: 'batch', sourceMessageId: 'message', createdAt: 1, preview: '冻结的方案正文', activeCount: 0, total: 2 }])
  vi.mocked(api.getPlanReview).mockResolvedValue(batch)
  vi.mocked(api.createPlanReview).mockResolvedValue(batch)
  vi.mocked(api.changePlanReview).mockResolvedValue(batch)
})
afterEach(() => { cleanup(); vi.resetAllMocks() })
function mount(initial = true, engines: typeof api.REVIEW_ENGINES[number][] = ['codex', 'claude']) {
  const onQuote = vi.fn(), onClose = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(<QueryClientProvider client={client}><PlanReviewDialog sessionId="session" initial={initial ? { id: 'message', text: '引用原文' } : undefined}
    engines={engines} onClose={onClose} onQuote={onQuote} returnFocus={vi.fn()} /></QueryClientProvider>)
  return { onQuote, onClose, client }
}

it('saves human decisions before quoting them into the development draft', async () => {
  const structured: api.PlanReview = {
    ...batch,
    request: { schemaVersion: '1.0', inputRevision: 'revision', options: [], dimensions: [] },
    summarizer: 'codex',
    comparison: {
      ...batch.tasks[0], attemptId: 'comparison',
      structuredResult: { summary: '保留独有发现', issues: [
        { id: 'I1', title: '访问校验', kind: 'unique', tradeoff: '需要补充权限场景', findingRefs: [], verification: '',
          options: [{ id: 'check', title: '补校验', description: '只处理读取接口' }] },
      ] },
    },
  }
  vi.mocked(api.createPlanReview).mockResolvedValue(structured)
  vi.mocked(api.getPlanReview).mockResolvedValue(structured)
  vi.mocked(api.savePlanReviewDecisions).mockImplementation(async (_session, _id, record) => {
    const saved = { ...structured, decisionRecord: record }
    vi.mocked(api.getPlanReview).mockResolvedValue(saved)
    return saved
  })
  const { onQuote } = mount(false)
  await screen.findByRole('option', { name: /冻结的方案正文/ })
  fireEvent.change(screen.getByLabelText('选择评审记录'), { target: { value: 'batch' } })
  fireEvent.click(await screen.findByText('访问校验', { selector: 'summary' }))
  fireEvent.change(await screen.findByRole('combobox', { name: '访问校验的决策' }), { target: { value: 'ACCEPT' } })
  fireEvent.change(screen.getByLabelText('采纳选项'), { target: { value: 'check' } })
  fireEvent.change(screen.getByLabelText('理由与范围'), { target: { value: '只处理读取接口' } })
  expect(onQuote).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '保存决策' }))
  fireEvent.click(await screen.findByRole('button', { name: '引用已确认决策到草稿' }))
  expect(api.savePlanReviewDecisions).toHaveBeenCalledWith('session', 'batch', {
    schemaVersion: '1.0', inputRevision: 'revision', comparisonId: 'comparison', revision: 1,
    decisions: [{ issueId: 'I1', outcome: 'ACCEPT', optionId: 'check', reason: '只处理读取接口' }],
  })
  expect(onQuote).toHaveBeenCalledWith(expect.stringContaining('只处理读取接口'))
})

it('shows the complete engine catalog with explicit availability and review restrictions', () => {
  mount()
  expect(screen.queryByRole('checkbox', { name: /TraeCode/ })).not.toBeInTheDocument()
  expect(screen.getAllByRole('checkbox')).toHaveLength(10)
  expect(screen.getByRole('checkbox', { name: /DeepSeek Harness/ })).toBeDisabled()
  expect(screen.getByRole('checkbox', { name: /ZCode/ })).toBeDisabled()
  expect(screen.getByRole('checkbox', { name: /Antigravity/ })).toBeDisabled()
  expect(screen.queryByText(/普通对话已就绪/)).not.toBeInTheDocument()
})

it('submits all nine supported engines without the previous four-engine limit', async () => {
  mount(true, [...api.REVIEW_ENGINES])
  expect(screen.getByRole('checkbox', { name: /Antigravity.*普通对话已就绪.*禁用全部工具/ })).toBeDisabled()
  for (const checkbox of screen.getAllByRole('checkbox') as HTMLInputElement[]) {
    if (!checkbox.disabled && !checkbox.checked) fireEvent.click(checkbox)
  }
  fireEvent.click(screen.getByRole('button', { name: '开始评审（9 个引擎）' }))
  await waitFor(() => expect(api.createPlanReview).toHaveBeenCalledTimes(1))
  expect(vi.mocked(api.createPlanReview).mock.calls[0][1].engines).toHaveLength(9)
})

it('confirms material and selected engines before dispatch, duplicate clicks do not create another batch', async () => {
  mount()
  const content = screen.getByRole('region', { name: '评审内容' })
  content.scrollTop = 800
  fireEvent.change(screen.getByLabelText('引用的方案材料'), { target: { value: '确认后的方案' } })
  fireEvent.change(screen.getByLabelText('重点关注'), { target: { value: '权限边界' } })
  const button = screen.getByRole('button', { name: '开始评审（2 个引擎）' })
  fireEvent.click(button); fireEvent.click(button)
  await waitFor(() => expect(api.createPlanReview).toHaveBeenCalledTimes(1))
  expect(vi.mocked(api.createPlanReview).mock.calls[0][1]).toMatchObject({ material: '确认后的方案', focus: '权限边界',
    engines: ['claude', 'codex'], contractVersion: '1.0' })
  expect(await screen.findByText('建议补充访问校验')).toBeTruthy()
  expect(await screen.findByRole('heading', { name: '评审进度' })).toBeTruthy()
  expect(await screen.findByText('1 / 2 项成功 · 0 项进行中 · 1 项未完成')).toBeTruthy()
  expect(content.scrollTop).toBe(0)
})

it('keeps rejection and history navigation visible outside the long mobile form without losing material', async () => {
  vi.mocked(api.createPlanReview).mockRejectedValue(new ApiError(400, null, '请选择 1 至 4 个受支持的评审引擎。'))
  mount()
  const content = screen.getByRole('region', { name: '评审内容' })
  content.scrollTop = 800
  fireEvent.change(screen.getByLabelText('引用的方案材料'), { target: { value: '保留我的方案' } })
  fireEvent.click(screen.getByRole('button', { name: '开始评审（2 个引擎）' }))
  const error = await screen.findByRole('alert')
  expect(error.textContent).toContain('评审未启动')
  expect(error.textContent).toContain('当前服务尚未支持所选新增引擎')
  expect(content.contains(error)).toBe(false)
  expect(content.contains(screen.getByRole('button', { name: '开始评审（2 个引擎）' }))).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: '调整评审引擎' }))
  expect(screen.getByRole('group', { name: '选择评审引擎' })).toHaveFocus()
  const history = screen.getByRole('button', { name: /历史评审/ })
  expect(content.contains(history)).toBe(false)
  expect((screen.getByLabelText('引用的方案材料') as HTMLTextAreaElement).value).toBe('保留我的方案')
  expect(api.createPlanReview).toHaveBeenCalledTimes(1)
  fireEvent.click(history)
  expect(await screen.findByLabelText('选择评审记录')).toBeTruthy()
  expect(content.scrollTop).toBe(0)
})

it('does not claim a network interruption means no review started and offers history recovery', async () => {
  vi.mocked(api.createPlanReview).mockRejectedValue(new TypeError('Failed to fetch'))
  mount()
  fireEvent.click(screen.getByRole('button', { name: '开始评审（2 个引擎）' }))
  expect((await screen.findByRole('alert')).textContent).toContain('提交结果待确认')
  expect(screen.queryByText('评审未启动')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '查看历史确认结果' }))
  expect(await screen.findByLabelText('选择评审记录')).toBeTruthy()
  expect(api.createPlanReview).toHaveBeenCalledTimes(1)
})

it('history survives reopening, retries only failed engine and quotes into draft without executing', async () => {
  const { onQuote, onClose } = mount(false)
  await screen.findByRole('option', { name: /冻结的方案正文/ })
  fireEvent.change(screen.getByLabelText('选择评审记录'), { target: { value: 'batch' } })
  fireEvent.click(await screen.findByRole('button', { name: /重试 Claude/ }))
  await waitFor(() => expect(api.changePlanReview).toHaveBeenCalledWith('session', 'batch', 'claude', 'retry', expect.any(String)))
  fireEvent.click(await screen.findByRole('button', { name: /引用 Codex 建议到草稿/ }))
  await waitFor(() => expect(onQuote).toHaveBeenCalledTimes(1))
  expect(onQuote.mock.calls[0][0]).toContain('冻结的方案正文')
  expect(onQuote.mock.calls[0][0]).toContain('actual-model')
  expect(onClose).toHaveBeenCalledTimes(1)
  expect(api.createPlanReview).not.toHaveBeenCalled()
})

it('failed result refresh hides cached suggestions until access is recovered', async () => {
  const { client } = mount(false)
  await screen.findByRole('option', { name: /冻结的方案正文/ })
  fireEvent.change(screen.getByLabelText('选择评审记录'), { target: { value: 'batch' } })
  await screen.findByText('建议补充访问校验')
  vi.mocked(api.getPlanReview).mockRejectedValue(new Error('403'))
  await client.invalidateQueries({ queryKey: ['plan-review', 'session', 'batch'] })
  await screen.findByText(/结果读取失败/)
  expect(screen.queryByText('建议补充访问校验')).toBeNull()
})

it('request identity is stable across retry and changes when confirmed material changes', () => {
  const input = { sourceMessageId: 'message', material: '方案', focus: '', engines: ['codex' as const] }
  const first = api.planReviewRequestId('session', input)
  expect(api.planReviewRequestId('session', input)).toEqual(first)
  expect(api.planReviewRequestId('session', { ...input, material: '新方案' })).not.toEqual(first)
  expect(localStorage.getItem('forge:plan-review-request:session')).not.toContain('新方案')
})

it('keeps edited quote when closing until the user explicitly discards it', async () => {
  const { onClose } = mount()
  fireEvent.change(screen.getByLabelText('引用的方案材料'), { target: { value: '尚未提交的修改' } })
  fireEvent.click(screen.getByRole('button', { name: '关闭方案评审' }))
  expect(onClose).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole('button', { name: '继续编辑' }))
  expect((screen.getByLabelText('引用的方案材料') as HTMLTextAreaElement).value).toBe('尚未提交的修改')
  fireEvent.click(screen.getByRole('button', { name: '关闭方案评审' }))
  fireEvent.click(await screen.findByRole('button', { name: '放弃编辑并关闭' }))
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('defaults to reviewing with other engines while keeping the current engine as summarizer and renders visible comparison tables', async () => {
  const structured: api.PlanReview = {
    ...batch,
    tasks: [
      {
        ...batch.tasks[0], engine: 'claude', status: 'SUCCEEDED',
        structuredResult: {
          summary: '建议补齐幂等校验', verdict: 'conditional_recommend', recommendedOption: 'O1',
          findings: [{ id: 'F1', severity: 'P1', kind: 'fact', description: '缺少幂等键', impact: '重复提交', recommendation: '加幂等键', evidence: [] }],
          assumptions: [], uncertainties: [], acceptanceCriteria: [], evaluations: [],
        },
      },
      {
        ...batch.tasks[1], engine: 'deepseekHarness', status: 'SUCCEEDED', error: null,
        structuredResult: {
          summary: '整体可行，建议增加超时兜底', verdict: 'recommend', recommendedOption: 'O1',
          findings: [], assumptions: [], uncertainties: [], acceptanceCriteria: [], evaluations: [],
        },
      },
    ],
    request: { schemaVersion: '1.0', inputRevision: 'r1', options: [{ id: 'O1', title: '方案一' }], dimensions: [] },
    summarizer: 'codex',
    comparison: {
      ...batch.tasks[0], engine: 'codex', attemptId: 'cmp',
      structuredResult: {
        summary: '主引擎综合结论：方案整体可行，优先补齐幂等校验。',
        issues: [{
          id: 'I1', title: '补齐幂等键', kind: 'difference', tradeoff: '避免重试产生重复记录',
          findingRefs: ['claude:F1'], verification: '重复提交测试',
          options: [{ id: 'opt1', title: '加唯一索引', description: '数据库层兜底' }],
        }],
      },
    },
  }
  vi.mocked(api.getPlanReview).mockResolvedValue(structured)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  render(<QueryClientProvider client={client}><PlanReviewDialog sessionId="session" initial={{ id: 'm1', text: '当前方案' }}
    engines={['codex', 'claude', 'deepseekHarness']} currentEngine="codex"
    onClose={vi.fn()} onQuote={vi.fn()} returnFocus={vi.fn()} /></QueryClientProvider>)

  expect((screen.getByRole('checkbox', { name: /Claude/ }) as HTMLInputElement).checked).toBe(true)
  expect((screen.getByRole('checkbox', { name: /DeepSeek Harness/ }) as HTMLInputElement).checked).toBe(true)
  expect((screen.getByRole('checkbox', { name: /Codex/ }) as HTMLInputElement).checked).toBe(false)
  expect((screen.getByLabelText('汇总引擎') as HTMLSelectElement).value).toBe('codex')

  fireEvent.click(screen.getByRole('button', { name: /历史评审/ }))
  await screen.findByRole('option', { name: /冻结的方案正文/ })
  fireEvent.change(screen.getByLabelText('选择评审记录'), { target: { value: 'batch' } })
  expect(await screen.findByRole('table', { name: '各引擎评审结果速览' })).toBeVisible()
  expect(await screen.findByRole('table', { name: '主引擎汇总差异与补充对比表' })).toBeVisible()
  expect(screen.getByText('主引擎综合结论：方案整体可行，优先补齐幂等校验。')).toBeVisible()
})

it('supports independent multi-engine proposal mode and quotes the main engine synthesis into the draft', async () => {
  const proposalBatch: api.PlanReview = {
    ...batch,
    mode: 'PROPOSAL',
    summarizer: 'codex',
    tasks: [
      { engine: 'claude', attemptId: 'p1', status: 'SUCCEEDED', result: 'Claude 独立方案', error: null, model: 'claude-4' },
      { engine: 'deepseekHarness', attemptId: 'p2', status: 'SUCCEEDED', result: 'DeepSeek 独立方案', error: null, model: 'deepseek-v4' },
    ],
    comparison: {
      engine: 'codex', attemptId: 'cmp-p', status: 'SUCCEEDED',
      result: '主引擎对比融合方案：推荐结合两家优势。', error: null, model: 'gpt-5',
    },
  }
  vi.mocked(api.createPlanReview).mockResolvedValue(proposalBatch)
  vi.mocked(api.getPlanReview).mockResolvedValue(proposalBatch)
  const onQuote = vi.fn(), onClose = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><PlanReviewDialog sessionId="session" initialMode="PROPOSAL"
    initial={{ id: '', text: '请设计一个轻量任务编排器' }}
    engines={['codex', 'claude', 'deepseekHarness']} currentEngine="codex"
    onClose={onClose} onQuote={onQuote} returnFocus={vi.fn()} /></QueryClientProvider>)

  fireEvent.click(screen.getByRole('button', { name: '开始独立出方案（2 个引擎）' }))
  await waitFor(() => expect(api.createPlanReview).toHaveBeenCalledTimes(1))
  expect(vi.mocked(api.createPlanReview).mock.calls[0][1]).toMatchObject({
    mode: 'PROPOSAL', material: '请设计一个轻量任务编排器', summarizer: 'codex',
  })
  const quoteBtn = await screen.findByRole('button', { name: '引用主引擎汇总方案到草稿' })
  expect(screen.getByText('主引擎对比融合方案：推荐结合两家优势。')).toBeVisible()
  fireEvent.click(quoteBtn)
  expect(onQuote).toHaveBeenCalledWith(expect.stringContaining('主引擎对比融合方案：推荐结合两家优势。'))
  expect(onClose).toHaveBeenCalledTimes(1)
})
