import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { http } from '@/lib/api'
import ProjectExplorer from './ProjectExplorer'
import { ProjectExplorerButton } from './ProjectExplorerButton'

vi.mock('@/lib/api', () => ({ http: vi.fn() }))
vi.mock('./ReviewCode', () => ({ ReviewCode: ({ before, after, mode }: { before: string; after: string; mode: string }) => <div data-testid="review-code" data-mode={mode}><pre>{before}</pre><pre>{after}</pre></div> }))
vi.mock('react-virtuoso', () => ({ Virtuoso: ({ data, itemContent, components }: { data: unknown[]; itemContent: (index: number, item: unknown) => React.ReactNode; components?: { Footer: () => React.ReactNode } }) => <div>{data.map((item, index) => <div key={index}>{itemContent(index, item)}</div>)}{components?.Footer && <components.Footer />}</div> }))
const sha = 'a'.repeat(40), second = 'b'.repeat(40)
const calls: URL[] = []
const tree = { ref: sha, entries: [{ path: 'Hello.java', name: 'Hello.java', type: 'blob' }], hasMore: false }
const deleted = { path: 'old.java', oldPath: null, status: 'D', x: '', y: '' }
beforeEach(() => {
  calls.length = 0
  vi.mocked(http).mockImplementation(async path => {
    const url = new URL(path, 'https://forge.test'); calls.push(url)
    if (url.pathname.endsWith('/info')) return { branch: 'main', head: sha }
    if (url.pathname.endsWith('/branches')) return [{ ref: 'refs/heads/main', name: 'main', head: sha, current: true, remote: false }, { ref: 'refs/heads/feature/demo', name: 'feature/demo', head: second, current: false, remote: false }, { ref: 'refs/remotes/origin/main', name: 'origin/main', head: sha, current: false, remote: true }]
    if (url.pathname.endsWith('/commit')) return { hash: sha, shortHash: 'aaaaaaa', subject: '删除旧实现', author: 'Ada', date: '2026-11-06T12:00:00Z', body: '完整提交说明' }
    if (url.pathname.endsWith('/tree')) return tree
    if (url.pathname.endsWith('/history')) return url.searchParams.get('ref') === second ? { ref: second, commits: [{ hash: second, shortHash: 'bbbbbbb', subject: '功能分支提交', author: 'Lin', date: '2026-11-06T12:00:00Z', body: '' }], hasMore: false } : { ref: sha, commits: [{ hash: sha, shortHash: 'aaaaaaa', subject: '删除旧实现', author: 'Ada', date: '2026-11-06T12:00:00Z', body: '' }], hasMore: url.searchParams.get('offset') === '0' }
    if (url.pathname.endsWith('/changes')) return { base: second, target: sha, files: [deleted] }
    if (url.pathname.endsWith('/branch-changes')) return { base: 'c'.repeat(40), target: url.searchParams.get('target'),
      files: [{ ...deleted, additions: 0, deletions: 1 }, { ...deleted, path: 'new.java', status: 'A', additions: 4, deletions: 0 }] }
    if (url.pathname.endsWith('/branch-difference')) return { path: url.searchParams.get('path'), before: '分支共同祖先的内容', after: '目标分支的内容', status: 'M', notice: '' }
    if (url.pathname.endsWith('/workspace') || url.pathname.endsWith('/workspace-compact')) return { base: sha, target: 'WORKTREE', files: [{ path: 'Hello.java', oldPath: null, status: 'M', x: 'M', y: 'M' }] }
    if (url.pathname.endsWith('/source')) return { path: 'Hello.java', before: '', after: 'class Hello {}', status: '', notice: '' }
    if (url.pathname.endsWith('/difference')) return { path: 'old.java', before: 'class Old {}', after: '', status: 'D', notice: '' }
    throw new Error(`unexpected query ${path}`)
  })
})
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals() })

it('reports a failed commit file list without calling it an empty commit, and retries the same commit', async () => {
  const standard = vi.mocked(http).getMockImplementation()!
  let failed = false
  vi.mocked(http).mockImplementation(async (path, init) => {
    if (path.includes('/changes?') && !failed) { failed = true; throw new Error('提交清单读取失败') }
    return standard(path, init)
  })
  show()
  fireEvent.click(await screen.findByRole('button', { name: /删除旧实现/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('提交清单读取失败')
  expect(screen.queryByText('此提交没有文件变更。')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '重试读取' }))
  expect(await screen.findByRole('button', { name: '删除 old.java' })).toBeInTheDocument()
})

it('opens the requested repository and commit tree directly, then reads only the selected historical file', async () => {
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <ProjectExplorer title="Linked" endpoint="/claude-chat/sessions/s/review" initialRepo="linked:team" initialCommit={sha}
      fetchRepos={async () => [{ name: '', label: 'Root', isRoot: true }, { name: 'linked:team', label: 'Linked', isRoot: false }]} onClose={vi.fn()} />
  </QueryClientProvider>)
  fireEvent.click(await screen.findByRole('button', { name: '删除 old.java' }))
  expect(await screen.findByText('class Old {}')).toBeInTheDocument()
  expect(screen.getByText(/已删除文件/)).toBeInTheDocument()
  const relevant = calls.filter(url => /\/(changes|difference)$/.test(url.pathname))
  expect(relevant.length).toBe(2)
  expect(relevant.every(url => url.searchParams.get('repo') === 'linked:team' && url.searchParams.get('commit') === sha)).toBe(true)
  expect(calls.some(url => /\/(source|workspace|workspace-compact)$/.test(url.pathname))).toBe(false)
})
it('opens the session workspace shortcut at the file list, including a linked repository fallback', async () => {
  render(<QueryClientProvider client={new QueryClient()}>
    <ProjectExplorer title="Session" endpoint="/claude-chat/sessions/s/review" initialView="workspace"
      fetchRepos={async () => [{ name: 'linked:team', label: 'Linked', isRoot: false }]} onClose={vi.fn()} />
  </QueryClientProvider>)
  expect(screen.getByRole('button', { name: '工作区变更' })).toHaveAttribute('aria-pressed', 'true')
  const list = screen.getByRole('region', { name: '文件清单' })
  expect(list).not.toHaveClass('pe-mobile-hidden')
  expect(within(list).getByRole('textbox', { name: '搜索变更文件' })).toBeInTheDocument()
  fireEvent.click(await within(list).findByRole('button', { name: /Hello.java/ }))
  await screen.findByTestId('review-code')
  expect(calls.filter(url => /\/(workspace-compact|difference)$/.test(url.pathname))
    .every(url => url.searchParams.get('repo') === 'linked:team')).toBe(true)
  expect(calls.some(url => url.pathname.endsWith('/history'))).toBe(false)
})

function show() {
  const close = vi.fn()
  render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })}><ProjectExplorer endpoint="/project-registry/current/review" title="Current" onClose={close} /></QueryClientProvider>)
  return close
}

it('keeps a deeply nested file heading separate from review actions on narrow screens', async () => {
  const path = 'frontend/src/components/git/explorer/nested/Feature.tsx'
  const standard = vi.mocked(http).getMockImplementation()!
  vi.mocked(http).mockImplementation(async (url, init) => url.includes('/changes?')
    ? { base: second, target: sha, files: [{ ...deleted, path }] } : standard(url, init))
  show()
  const historyTab = screen.getByRole('button', { name: '提交历史' })
  fireEvent.click(await screen.findByRole('button', { name: /删除旧实现/ }))
  fireEvent.click(await screen.findByRole('button', { name: '删除 Feature.tsx' }))
  const review = screen.getByRole('region', { name: '代码审阅' })
  const heading = within(review).getByTitle(path)
  expect(within(heading).getByText('Feature.tsx')).toHaveClass('truncate')
  expect(within(heading).getByText('frontend/src/components/git/explorer/nested')).toHaveClass('truncate')
  expect(historyTab.parentElement).toHaveClass('pe-mobile-hidden')
  fireEvent.click(within(review).getByRole('button', { name: '返回文件' }))
  expect(historyTab.parentElement).not.toHaveClass('pe-mobile-hidden')
})

it('reads the bound project without accepting a new root, and exposes resizable columns', async () => {
  show()
  fireEvent.click(screen.getByRole('button', { name: '项目目录' }))
  const files = screen.getByRole('region', { name: '文件清单' })
  fireEvent.click(await within(files).findByRole('button', { name: 'Hello.java' }))
  expect(await screen.findByText('class Hello {}')).toBeInTheDocument()
  expect(screen.getByTestId('review-code')).toHaveAttribute('data-mode', 'source')
  expect(calls.every(url => url.pathname.startsWith('/project-registry/current/review/'))).toBe(true)
  expect(calls.every(url => !url.searchParams.has('root') && !url.searchParams.has('cwd'))).toBe(true)
  const divider = screen.getByRole('separator', { name: '调整导航栏宽度' })
  fireEvent.keyDown(divider, { key: 'ArrowRight' })
  expect(divider).toHaveAttribute('aria-valuenow', '256')
})

it('keeps historical deletes readable, supports split, and pins history pagination', async () => {
  show()
  fireEvent.click(screen.getByRole('button', { name: '提交历史' }))
  fireEvent.change(await screen.findByRole('textbox', { name: '搜索已加载提交' }), { target: { value: 'Ada' } })
  fireEvent.click(await screen.findByRole('button', { name: /删除旧实现/ }))
  fireEvent.click(await screen.findByRole('button', { name: /删除.*old.java/ }))
  expect(await screen.findByText('class Old {}')).toBeInTheDocument()
  fireEvent.click(await screen.findByText('提交说明'))
  expect(screen.getByText('完整提交说明')).toBeInTheDocument()
  expect(screen.getByText(/已删除文件/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '左右' }))
  expect(screen.getByTestId('review-code')).toHaveAttribute('data-mode', 'split')
  fireEvent.click(screen.getByRole('button', { name: '加载更多提交' }))
  await waitFor(() => expect(calls.some(url => url.pathname.endsWith('/history') && url.searchParams.get('offset') === '1' && url.searchParams.get('ref') === sha)).toBe(true))
})

it('keeps index and unstaged requests distinct and permits navigation after a read failure', async () => {
  show()
  fireEvent.click(screen.getByRole('button', { name: '工作区变更' }))
  fireEvent.change(screen.getByRole('combobox', { name: '工作区比较层' }), { target: { value: 'index' } })
  await waitFor(() => expect(calls.some(url => url.pathname.endsWith('/workspace-compact') && url.searchParams.get('layer') === 'index')).toBe(true))
  fireEvent.change(screen.getByRole('combobox', { name: '工作区比较层' }), { target: { value: 'worktree' } })
  await waitFor(() => expect(calls.some(url => url.pathname.endsWith('/workspace-compact') && url.searchParams.get('layer') === 'worktree')).toBe(true))
  vi.mocked(http).mockRejectedValueOnce(new Error('文件读取失败'))
  fireEvent.click(await within(screen.getByRole('region', { name: '文件清单' })).findByRole('button', { name: /Hello.java/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('文件读取失败')
  expect(screen.getByRole('button', { name: '重试读取' })).toBeEnabled()
  expect(screen.getByRole('button', { name: '关闭项目浏览器' })).toBeEnabled()
})

it('opens and closes in place, restoring the project action focus', async () => {
  render(<QueryClientProvider client={new QueryClient()}><ProjectExplorerButton id="bound" title="Bound" /></QueryClientProvider>)
  const trigger = screen.getByRole('button', { name: '代码与 Git：Bound' })
  trigger.focus(); fireEvent.click(trigger)
  await screen.findByRole('dialog', { name: 'Bound · 项目浏览器' })
  fireEvent.click(screen.getByRole('button', { name: '关闭项目浏览器' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  await waitFor(() => expect(trigger).toHaveFocus())
})

it('opens branch comparison from the registered project and pins the file diff to the returned snapshot', async () => {
  render(<QueryClientProvider client={new QueryClient()}><ProjectExplorerButton id="bound" title="Bound" /></QueryClientProvider>)
  fireEvent.click(screen.getByRole('button', { name: '代码与 Git：Bound' }))
  expect(await screen.findByRole('button', { name: '分支变更' })).toHaveAttribute('aria-pressed', 'true')
  const target = screen.getByRole('combobox', { name: '目标分支' })
  await waitFor(() => expect(target).toHaveValue('refs/heads/main'))
  fireEvent.change(target, { target: { value: 'refs/heads/feature/demo' } })
  const files = screen.getByRole('region', { name: '分支文件清单' })
  const file = await within(files).findByRole('button', { name: '新增 new.java' })
  expect(file).toHaveTextContent('+4')
  fireEvent.click(file)
  expect(await screen.findByText('目标分支的内容')).toBeVisible()
  const diff = calls.find(url => url.pathname.endsWith('/branch-difference'))!
  expect(diff.pathname).toContain('/project-registry/bound/review/')
  expect(diff.searchParams.get('base')).toBe('c'.repeat(40))
  expect(diff.searchParams.get('target')).toBe(second)
  expect(diff.searchParams.get('path')).toBe('new.java')
  fireEvent.click(screen.getByRole('button', { name: '返回文件' }))
  expect(target).toHaveValue('refs/heads/feature/demo')
  expect(within(files).getByRole('button', { name: '新增 new.java' })).toBeInTheDocument()
  expect(calls.some(url => url.pathname.endsWith('/history'))).toBe(false)
})

it('does not replace a newer file selection with an older pending response', async () => {
  let finish!: (value: unknown) => void
  const standard = vi.mocked(http).getMockImplementation()!
  vi.mocked(http).mockImplementation(async (path, init) => {
    if (path.includes('/tree?')) return { ...tree, entries: [...tree.entries, { path: 'Other.java', name: 'Other.java', type: 'blob' }] }
    if (path.includes('/source?') && path.includes('Hello.java')) return new Promise(resolve => { finish = resolve })
    if (path.includes('/source?')) return { path: 'Other.java', before: '', after: 'class Other {}', status: '', notice: '' }
    return standard(path, init)
  })
  show()
  fireEvent.click(screen.getByRole('button', { name: '项目目录' }))
  const files = screen.getByRole('region', { name: '文件清单' })
  fireEvent.click(await within(files).findByRole('button', { name: 'Hello.java' }))
  await waitFor(() => expect(finish).toBeDefined())
  fireEvent.click(within(files).getByRole('button', { name: 'Other.java' }))
  expect(await screen.findByText('class Other {}')).toBeInTheDocument()
  await act(async () => finish({ path: 'Hello.java', before: '', after: 'old response', status: '', notice: '' }))
  expect(screen.queryByText('old response')).not.toBeInTheDocument()
})

it('navigates branches by their pinned commit without changing the actual workspace', async () => {
  show()
  expect(await screen.findByRole('button', { name: /删除旧实现/ })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /删除旧实现/ }))
  expect(await screen.findByRole('button', { name: /删除.*old.java/ })).toBeInTheDocument()
  const selector = screen.getByRole('combobox', { name: '筛选分支' })
  await waitFor(() => expect(within(selector).getByRole('option', { name: 'feature/demo' })).toBeInTheDocument())
  fireEvent.change(selector, { target: { value: 'refs/heads/feature/demo' } })
  expect(await screen.findByRole('button', { name: /功能分支提交/ })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /删除.*old.java/ })).not.toBeInTheDocument()
  expect(calls.some(url => url.pathname.endsWith('/history') && url.searchParams.get('ref') === second)).toBe(true)
  expect(calls.every(url => !url.pathname.includes('switch') && !url.pathname.includes('checkout'))).toBe(true)
})


it('groups tracked changes and lazily browses untracked directories without changing Git', async () => {
  const standard = vi.mocked(http).getMockImplementation()!
  vi.mocked(http).mockImplementation(async (path, init) => {
    const url = new URL(path, 'https://forge.test')
    if (url.pathname.endsWith('/workspace-compact')) {
      calls.push(url)
      return { base: sha, target: 'WORKTREE', files: [
        { path: 'src/new.java', oldPath: null, status: 'A', x: 'A', y: ' ' },
        { path: 'src/renamed.java', oldPath: 'src/old.java', status: 'R', x: 'R', y: ' ' },
        { path: 'drafts/', oldPath: null, status: 'A', x: '?', y: '?' },
      ] }
    }
    if (url.pathname.endsWith('/workspace-directory')) {
      calls.push(url)
      return url.searchParams.get('offset') === '150' ? { ref: '', entries: [{ path: 'drafts/extra.md', name: 'extra.md', type: 'blob' }], hasMore: false } : { ref: '', entries: [{ path: 'drafts/notes.md', name: 'notes.md', type: 'blob' }], hasMore: true }
    }
    return standard(path, init)
  })
  show()
  fireEvent.click(screen.getByRole('button', { name: '工作区变更' }))
  const files = screen.getByRole('region', { name: '文件清单' })
  expect(await within(files).findByText('已跟踪变更')).toBeInTheDocument()
  expect(within(files).getByText('未跟踪文件')).toBeInTheDocument()
  expect(within(files).getByText('new.java')).toBeInTheDocument()
  expect(within(files).getByText('renamed.java').closest('button')).toHaveAttribute('title', 'src/old.java → src/renamed.java')
  expect(within(files).queryByText('drafts')).not.toBeInTheDocument()
  expect(calls.some(url => url.pathname.endsWith('/workspace-directory'))).toBe(false)
  fireEvent.click(within(files).getByRole('button', { name: /未跟踪文件/ }))
  fireEvent.click(within(files).getByRole('button', { name: '展开 drafts' }))
  expect(await within(files).findByRole('button', { name: /notes.md/ })).toBeInTheDocument()
  fireEvent.click(within(files).getByRole('button', { name: '下一页' }))
  expect(await within(files).findByRole('button', { name: /extra.md/ })).toBeInTheDocument()
  fireEvent.click(within(files).getByRole('button', { name: '上一页' }))
  fireEvent.click(await within(files).findByRole('button', { name: /notes.md/ }))
  await waitFor(() => expect(calls.some(url => url.pathname.endsWith('/difference') && url.searchParams.get('path') === 'drafts/notes.md')).toBe(true))
  expect(calls.some(url => url.pathname.endsWith('/workspace-directory') && url.searchParams.get('path') === 'drafts')).toBe(true)
  expect(calls.every(url => !url.pathname.includes('checkout') && !url.pathname.includes('commit-write'))).toBe(true)
})


it('searches unexpanded untracked paths using the complete Git status', async () => {
  const standard = vi.mocked(http).getMockImplementation()!
  vi.mocked(http).mockImplementation(async (path, init) => {
    const url = new URL(path, 'https://forge.test')
    if (url.pathname.endsWith('/workspace')) {
      calls.push(url)
      return { base: sha, target: 'WORKTREE', files: [
        { path: 'drafts/nested/needle.md', oldPath: null, status: 'A', x: '?', y: '?' },
        { path: 'src/unrelated.java', oldPath: null, status: 'M', x: ' ', y: 'M' },
      ] }
    }
    return standard(path, init)
  })
  show()
  fireEvent.click(screen.getByRole('button', { name: '工作区变更' }))
  fireEvent.change(screen.getByRole('textbox', { name: '搜索变更文件' }), { target: { value: 'needle' } })
  expect(await screen.findByRole('button', { name: /needle.md/ }, { timeout: 10000 })).toBeInTheDocument()
  expect(screen.queryByText('unrelated.java')).not.toBeInTheDocument()
  expect(calls.some(url => url.pathname.endsWith('/workspace'))).toBe(true)
})


it('keeps the workspace usable with an older backend', async () => {
  const standard = vi.mocked(http).getMockImplementation()!
  vi.mocked(http).mockImplementation(async (path, init) => {
    if (path.includes('/workspace-compact?')) throw Object.assign(new Error('not found'), { status: 404 })
    return standard(path, init)
  })
  show()
  fireEvent.click(screen.getByRole('button', { name: '工作区变更' }))
  expect(await screen.findByText('后端为旧版本，当前使用完整列表兼容模式。')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /Hello.java/ })).toBeInTheDocument()
  expect(calls.some(url => url.pathname.endsWith('/workspace'))).toBe(true)
})


it('does not downgrade authorization errors to the older workspace endpoint', async () => {
  const standard = vi.mocked(http).getMockImplementation()!
  vi.mocked(http).mockImplementation(async (path, init) => {
    if (path.includes('/workspace-compact?')) throw Object.assign(new Error('无权查看'), { status: 403 })
    return standard(path, init)
  })
  show()
  fireEvent.click(screen.getByRole('button', { name: '工作区变更' }))
  expect((await screen.findAllByRole('alert'))[0]).toHaveTextContent('无权查看')
  expect(calls.some(url => url.pathname.endsWith('/workspace'))).toBe(false)
})
