import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ForeConsultPage } from './ForeConsultPage'
import { listWorkspaces, listSystemPrefs, saveSystemPrefs, getBusinessConsultModelPolicy, saveBusinessConsultModelPolicy, type SystemPrefView, type WorkspaceList } from '../api'

vi.mock('@/lib/auth', () => ({ useAuth: () => ({ user: { roles: ['ADMIN'] } }) }))
vi.mock('@/components/ui/confirm-dialog', () => ({ useConfirm: () => vi.fn() }))
vi.mock('@/components/ui/prompt-dialog', () => ({ usePrompt: () => vi.fn() }))
vi.mock('@/features/claude-chat/public-api', async original => ({
  ...await original<typeof import('@/features/claude-chat/public-api')>(),
  useClaudeChatSocket: () => ({ items: [], sessionId: null }),
  listSessions: async () => [], fetchCodexModels: async () => [{ value: 'test-model', displayName: '测试模型' }],
  CodexSessionOptions: ({ onOptionsChange }: { onOptionsChange: (effort: string, speed: string) => void }) =>
    <button type="button" onClick={() => onOptionsChange('high', 'fast')}>选择高强度及快速档</button>,
}))
vi.mock('../api', async original => ({ ...await original<typeof import('../api')>(),
  listWorkspaces: vi.fn(async () => workspaces),
  listSystemPrefs: vi.fn(async () => []), saveSystemPrefs: vi.fn(async () => []),
  getTopology: async () => ({ links: [] }), listConsults: async () => [],
  listCodexHomes: async () => [], getBusinessConsultModelPolicy: vi.fn(async () => ({})),
  saveBusinessConsultModelPolicy: vi.fn(async () => ({
    model: 'test-model', displayName: '测试模型', codexHome: 'C:/test-codex', updatedAt: 1, reasoningEffort: 'high', speed: 'fast',
  })),
}))

const workspaces: WorkspaceList = { roots: [{ root: 'D:/workspace', exists: true, dirs: [
  { name: 'erp', path: 'D:/workspace/erp' },
  { name: 'hidden', path: 'D:/workspace/hidden' },
  { name: 'new-project', path: 'D:/workspace/new-project' },
] }] }
const preferences: SystemPrefView[] = [
  { systemName: 'erp', systemSourcePath: 'D:/workspace/erp', alias: 'ERP', visible: true, sortOrder: 2 },
  { systemName: 'hidden', systemSourcePath: null, alias: null, visible: false, sortOrder: 1 },
]
let client: QueryClient
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.mocked(listWorkspaces).mockResolvedValue(workspaces)
  vi.mocked(listSystemPrefs).mockResolvedValue(preferences)
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
  client.setQueryData(['workspaces'], workspaces)
})
afterEach(() => { cleanup(); client.clear(); vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.removeItem('toolbox.fore-consult.skin.v2') })
function mount() { render(<QueryClientProvider client={client}><ForeConsultPage /></QueryClientProvider>) }

it('saves global model and speed from the admin configuration', async () => {
  const policy = { model: 'test-model', displayName: '测试模型', codexHome: 'C:/test-codex', updatedAt: 1, reasoningEffort: 'low', speed: 'default' }
  client.setQueryData(['fore-consult-model-policy'], policy)
  vi.mocked(getBusinessConsultModelPolicy).mockResolvedValueOnce(policy)
  mount()
  fireEvent.click(screen.getByRole('button', { name: '更多咨询设置' }))
  const configuration = await screen.findByRole('button', { name: '配置' })
  await waitFor(() => expect(configuration).toBeEnabled())
  fireEvent.click(configuration)
  const sheet = screen.getByRole('dialog', { name: '业务咨询配置' })
  fireEvent.click(within(sheet).getByRole('button', { name: '选择高强度及快速档' }))
  const save = within(sheet).getByRole('button', { name: '保存全局模型配置' })
  await waitFor(() => expect(save).toBeEnabled())
  fireEvent.click(save)
  await waitFor(() => expect(saveBusinessConsultModelPolicy).toHaveBeenCalledWith('test-model', '测试模型', 'C:/test-codex', 'high', 'fast'))
  expect(await within(sheet).findByText(/业务默认已保存/)).toBeVisible()
})

it('moves candidate projects and saves administrator order with aliases and visibility intact', async () => {
  vi.mocked(listSystemPrefs).mockResolvedValue([...preferences.map(pref => ({ ...pref, visible: true })),
    { systemName: 'new-project', systemSourcePath: 'D:/workspace/new-project', alias: null, visible: true, sortOrder: 0 }])
  mount()
  fireEvent.click(screen.getByRole('button', { name: '系统图谱' }))
  fireEvent.click(screen.getByRole('button', { name: '更多咨询设置' }))
  await screen.findByRole('button', { name: 'ERP' })
  fireEvent.click(screen.getByRole('button', { name: '配置' }))
  const orderedNames = () => within(screen.getByRole('list', { name: '候选系统排序' }))
    .getAllByRole('textbox').map(input => input.getAttribute('placeholder'))
  expect(orderedNames()).toEqual(['new-project', 'hidden', 'erp'])
  expect(screen.getByRole('button', { name: '上移 new-project' })).toBeDisabled()
  expect(screen.getByRole('button', { name: '下移 ERP' })).toBeDisabled()
  const move = screen.getByRole('button', { name: '上移 ERP' })
  move.focus()
  fireEvent.click(move)
  expect(move).toHaveFocus()
  expect(orderedNames()).toEqual(['new-project', 'erp', 'hidden'])
  vi.mocked(listSystemPrefs).mockResolvedValue([
    { systemName: 'new-project', systemSourcePath: 'D:/workspace/new-project', alias: null, visible: true, sortOrder: 0 },
    { ...preferences[0], sortOrder: 1 }, { ...preferences[1], visible: true, sortOrder: 2 },
  ])
  fireEvent.click(screen.getByRole('button', { name: '保存系统显示' }))
  await waitFor(() => expect(saveSystemPrefs).toHaveBeenCalledOnce())
  expect(vi.mocked(saveSystemPrefs).mock.calls[0][0]).toEqual([
    { systemName: 'new-project', systemSourcePath: 'D:/workspace/new-project', alias: null, visible: true, sortOrder: 0 },
    { systemName: 'erp', systemSourcePath: 'D:/workspace/erp', alias: 'ERP', visible: true, sortOrder: 1 },
    { systemName: 'hidden', systemSourcePath: 'D:/workspace/hidden', alias: null, visible: true, sortOrder: 2 },
  ])
  await waitFor(() => expect(screen.queryByRole('list', { name: '候选系统排序' })).not.toBeInTheDocument())
  fireEvent.click(screen.getByRole('button', { name: '配置' }))
  expect(orderedNames()).toEqual(['new-project', 'erp', 'hidden'])
})

it('keeps the reordered candidates after a save failure so the administrator can retry', async () => {
  vi.mocked(listSystemPrefs).mockResolvedValue([...preferences.map(pref => ({ ...pref, visible: true })),
    { systemName: 'new-project', systemSourcePath: 'D:/workspace/new-project', alias: null, visible: true, sortOrder: 0 }])
  vi.mocked(saveSystemPrefs).mockRejectedValueOnce(new Error('暂时不可用')).mockResolvedValueOnce([])
  mount()
  fireEvent.click(screen.getByRole('button', { name: '系统图谱' }))
  fireEvent.click(screen.getByRole('button', { name: '更多咨询设置' }))
  await screen.findByRole('button', { name: 'ERP' })
  fireEvent.click(screen.getByRole('button', { name: '配置' }))
  fireEvent.click(screen.getByRole('button', { name: '上移 ERP' }))
  fireEvent.click(screen.getByRole('button', { name: '保存系统显示' }))
  expect(await screen.findByText('保存失败，当前顺序已保留，可重试。')).toBeVisible()
  expect(within(screen.getByRole('list', { name: '候选系统排序' })).getAllByRole('textbox')
    .map(input => input.getAttribute('placeholder'))).toEqual(['new-project', 'erp', 'hidden'])
  fireEvent.click(screen.getByRole('button', { name: '保存系统显示' }))
  await waitFor(() => expect(saveSystemPrefs).toHaveBeenCalledTimes(2))
  expect(vi.mocked(saveSystemPrefs).mock.calls[1][0]).toEqual(vi.mocked(saveSystemPrefs).mock.calls[0][0])
})

it('switches the current page skin without changing the project selection policy or saving configuration', async () => {
  mount()
  fireEvent.click(screen.getByRole('button', { name: '系统图谱' }))
  fireEvent.click(screen.getByRole('button', { name: '更多咨询设置' }))
  const project = await screen.findByRole('button', { name: 'ERP' })
  expect(project.closest('.fc-space')).toHaveAttribute('data-consult-skin', 'forge')
  fireEvent.click(screen.getByRole('button', { name: 'Forge 风格' }))
  expect(project.closest('.fc-space')).toHaveAttribute('data-consult-skin', 'glass')
  expect(screen.getByRole('button', { name: 'ERP' })).toBe(project)
  expect(screen.queryByRole('button', { name: 'new-project' })).not.toBeInTheDocument()
  expect(saveSystemPrefs).not.toHaveBeenCalled()
})

it('only renders marked systems after discovery and leaves new roots unselected when saving configuration', async () => {
  mount()
  fireEvent.click(screen.getByRole('button', { name: '系统图谱' }))
  fireEvent.click(screen.getByRole('button', { name: '更多咨询设置' }))
  await screen.findByRole('button', { name: 'ERP' })
  expect(screen.queryByRole('button', { name: 'new-project' })).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'hidden' })).not.toBeInTheDocument()
  const discovered = { roots: [...workspaces.roots, { root: 'D:/new-root', exists: true, dirs: [{ name: 'new-root-project', path: 'D:/new-root/new-root-project' }] }] }
  vi.mocked(listWorkspaces).mockResolvedValue(discovered)
  await act(async () => { client.setQueryData<WorkspaceList>(['workspaces'], discovered); await new Promise(resolve => setTimeout(resolve, 0)) })
  expect(screen.queryByRole('button', { name: 'new-root-project' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '配置' }))
  const newRow = (await screen.findByPlaceholderText('new-root-project')).closest('li')!
  expect(within(newRow).getByRole('button', { name: '显示' })).toBeInTheDocument()
  expect(within(screen.getByPlaceholderText('erp').closest('li')!).getByRole('button', { name: '隐藏' })).toBeInTheDocument()
  fireEvent.click(within(newRow).getByRole('button', { name: '显示' }))
  vi.mocked(listSystemPrefs).mockResolvedValue([...preferences, {
    systemName: 'new-root-project', systemSourcePath: 'D:/new-root/new-root-project', alias: null, visible: true, sortOrder: 3,
  }])
  fireEvent.click(screen.getByRole('button', { name: '保存系统显示' }))
  await waitFor(() => expect(saveSystemPrefs).toHaveBeenCalledOnce())
  const saved = vi.mocked(saveSystemPrefs).mock.calls[0][0]
  expect(saved.find(item => item.systemName === 'erp')).toMatchObject({ alias: 'ERP', visible: true })
  expect(saved.find(item => item.systemName === 'hidden')).toMatchObject({ visible: false })
  expect(saved.find(item => item.systemName === 'new-project')).toMatchObject({ visible: false })
  expect(saved.find(item => item.systemName === 'new-root-project')).toMatchObject({ visible: true })
  expect(await screen.findByRole('button', { name: 'new-root-project' })).toBeVisible()
})

it('does not flash discovered projects before preferences load and offers configuration when none are selected', async () => {
  let resolve!: (value: SystemPrefView[]) => void
  vi.mocked(listSystemPrefs).mockReturnValueOnce(new Promise(done => { resolve = done }))
  mount()
  fireEvent.click(screen.getByRole('button', { name: '系统图谱' }))
  fireEvent.click(screen.getByRole('button', { name: '更多咨询设置' }))
  expect(screen.queryByRole('button', { name: 'erp' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '配置' })).toBeDisabled()
  await act(async () => resolve([]))
  expect(await screen.findByText('尚未选择显示的业务系统')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '打开配置调整显示范围' }))
  expect(screen.getAllByRole('button', { name: '显示' })).toHaveLength(3)
  expect(saveSystemPrefs).not.toHaveBeenCalled()
})

it('keeps discovered projects hidden on preference failure and retries without saving', async () => {
  vi.mocked(listSystemPrefs).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(preferences)
  mount()
  fireEvent.click(screen.getByRole('button', { name: '系统图谱' }))
  fireEvent.click(screen.getByRole('button', { name: '更多咨询设置' }))
  expect(await screen.findByText('系统显示配置加载失败')).toBeVisible()
  expect(screen.getByRole('button', { name: '配置' })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'new-project' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
  expect(await screen.findByRole('button', { name: 'ERP' })).toBeVisible()
  expect(saveSystemPrefs).not.toHaveBeenCalled()
})
