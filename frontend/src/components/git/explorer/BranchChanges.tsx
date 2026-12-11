import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { GitBranchRef } from '../types'
import { CommitChangeTree } from './CommitChangeTree'
import { ReviewCode } from './ReviewCode'
import { ReviewFileName } from './ReviewFileName'
import { reviewRequest, type ReviewChanges, type ReviewContent } from './api'

const preferredBases = ['refs/heads/main', 'refs/heads/master', 'refs/remotes/origin/main', 'refs/remotes/origin/master']

export function BranchChanges({ endpoint, repo }: { endpoint: string; repo: string }) {
  const prefix = ['project-explorer', endpoint, repo]
  const [baseRef, setBaseRef] = useState('')
  const [targetRef, setTargetRef] = useState('')
  const [selection, setSelection] = useState<{ path: string; base: string; target: string }>()
  const [showCode, setShowCode] = useState(false)
  const [mode, setMode] = useState<'unified' | 'split'>('unified')
  const back = useRef<HTMLButtonElement>(null)
  const trigger = useRef<HTMLElement | null>(null)
  const branches = useQuery({ queryKey: [...prefix, 'branches'], queryFn: ({ signal }) => reviewRequest<GitBranchRef[]>(endpoint, repo, 'branches', {}, signal),
    retry: false, refetchOnWindowFocus: false })
  const available = (branches.data ?? []).filter(branch => branch.head && branch.ref !== 'HEAD')
  const target = targetRef ? available.find(branch => branch.ref === targetRef) : available.find(branch => branch.current) ?? available[0]
  const base = baseRef ? available.find(branch => branch.ref === baseRef)
    : preferredBases.map(ref => available.find(branch => branch.ref === ref && branch.ref !== target?.ref)).find(Boolean)
      ?? available.find(branch => branch.ref !== target?.ref)
  const changes = useQuery({ queryKey: [...prefix, 'branch-changes', base?.head, target?.head], enabled: !!base && !!target && base.ref !== target.ref,
    queryFn: ({ signal }) => reviewRequest<ReviewChanges>(endpoint, repo, 'branch-changes', { base: base!.head, target: target!.head }, signal),
    retry: false, refetchOnWindowFocus: false })
  const snapshot = base?.ref !== target?.ref ? changes.data : undefined
  const selected = snapshot && selection?.base === snapshot.base && selection.target === snapshot.target ? selection : undefined
  const content = useQuery({ queryKey: [...prefix, 'branch-difference', selected], enabled: !!selected,
    queryFn: ({ signal }) => reviewRequest<ReviewContent>(endpoint, repo, 'branch-difference', selected!, signal),
    retry: false, refetchOnWindowFocus: false })
  const files = snapshot?.files ?? []
  const fileIndex = files.findIndex(file => file.path === selected?.path)
  const reading = !!selected && showCode

  function chooseBranch(set: (ref: string) => void, ref: string) {
    set(ref)
    setSelection(undefined)
    setShowCode(false)
  }

  function openFile(path: string, fromTree = false) {
    if (!snapshot) return
    if (fromTree) trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSelection({ path, base: snapshot.base, target: snapshot.target })
    setShowCode(true)
    if (fromTree) requestAnimationFrame(() => { if (back.current?.getClientRects().length) back.current.focus() })
  }

  function returnToFiles() {
    setShowCode(false)
    requestAnimationFrame(() => { if (trigger.current?.isConnected) trigger.current.focus() })
  }

  const error = branches.error ?? changes.error
  const additions = files.reduce((sum, file) => sum + (file.additions ?? 0), 0)
  const deletions = files.reduce((sum, file) => sum + (file.deletions ?? 0), 0)
  return <div className="flex min-h-0 flex-1 md:grid md:grid-cols-[minmax(280px,32%)_minmax(0,1fr)]">
    <section aria-label="分支文件清单" className={cn('pe-pane flex-1 md:border-r', reading && 'pe-mobile-hidden')}>
      <div className="shrink-0 space-y-3 border-b p-3">
        <div className="grid grid-cols-2 gap-2">
          <BranchSelect label="基准分支" branches={available} value={base?.ref ?? ''} onChange={ref => chooseBranch(setBaseRef, ref)} />
          <BranchSelect label="目标分支" branches={available} value={target?.ref ?? ''} onChange={ref => chooseBranch(setTargetRef, ref)} />
        </div>
        <p className="text-xs text-muted-foreground">使用本机已有的分支记录。范围为共同祖先到目标分支的已提交变更。</p>
        {error ? <ReadError error={error} retry={() => void (branches.isError ? branches.refetch() : changes.refetch())} />
          : branches.isFetching && !branches.data ? <p role="status" className="text-sm">正在读取分支…</p>
          : available.length < 2 ? <p role="status" className="text-sm">至少需要两个已有提交的分支。也可以在「提交历史」逐条预览。</p>
          : !base || !target ? <p role="status" className="text-sm">请选择要比较的两个分支。</p>
          : base.ref === target.ref ? <p role="status" className="text-sm">请选择不同的分支。</p>
          : changes.isFetching ? <p role="status" className="text-sm">正在比较分支…</p> : null}
        {snapshot && base?.ref !== target?.ref && <div className="space-y-2">
          <dl className="grid grid-cols-3 gap-2 text-xs tabular-nums">
            <div><dt>文件</dt><dd className="text-lg font-semibold">{files.length}</dd></div>
            <div><dt>新增行</dt><dd className="text-lg font-semibold pe-added">+{additions.toLocaleString()}</dd></div>
            <div><dt>删除行</dt><dd className="text-lg font-semibold pe-deleted">−{deletions.toLocaleString()}</dd></div>
          </dl>
          <p className="text-xs text-muted-foreground"><code>{snapshot.base.slice(0, 8)}</code> → <code>{snapshot.target.slice(0, 8)}</code>
            {files.some(file => file.additions == null) && ' · 部分文件没有行数统计'}</p>
        </div>}
      </div>
      {snapshot && !error && base?.ref !== target?.ref && <div className="min-h-0 flex-1">
        <CommitChangeTree key={`${snapshot.base}:${snapshot.target}`} comparison files={files} selected={selected?.path}
          loading={changes.isFetching} onSelect={file => openFile(file.path, true)} />
      </div>}
    </section>
    <section aria-label="分支文件差异" className={cn('pe-pane flex-1', !reading && 'pe-mobile-hidden')}>
      {!selected ? <p className="p-4 text-sm text-muted-foreground">选择变更文件，查看修改前后的代码。</p> : <>
        <header className="flex shrink-0 flex-col border-b px-3 md:flex-row md:items-center md:gap-2 md:py-2">
          <div className="flex min-w-0 items-center gap-2 md:flex-1">
            <Button ref={back} type="button" variant="ghost" size="icon" className="-ml-1 w-11 shrink-0 md:hidden" aria-label="返回文件" onClick={returnToFiles}><ArrowLeft /></Button>
            <ReviewFileName path={selected.path} />
          </div>
          <div className="flex shrink-0 gap-1">
            <Button size="sm" variant={mode === 'unified' ? 'secondary' : 'ghost'} aria-pressed={mode === 'unified'} onClick={() => setMode('unified')}>统一</Button>
            <Button size="sm" variant={mode === 'split' ? 'secondary' : 'ghost'} aria-pressed={mode === 'split'} onClick={() => setMode('split')}>左右</Button>
          </div>
        </header>
        {content.isFetching && <p className="p-4 text-sm" role="status">正在读取文件差异…</p>}
        {content.error && <ReadError error={content.error} retry={() => void content.refetch()} />}
        {content.data?.notice ? <p className="p-4 text-sm" role="status">{content.data.notice}</p> : content.data && <div className="min-h-0 flex-1">
          <ReviewCode key={selected.path} path={selected.path} before={content.data.before} after={content.data.after} mode={mode} />
        </div>}
        {fileIndex >= 0 && <footer className="mt-auto flex shrink-0 items-center justify-between border-t px-3 py-1 text-xs">
          <Button size="sm" variant="ghost" disabled={fileIndex === 0} onClick={() => openFile(files[fileIndex - 1].path)}>上一个文件</Button>
          <span className="tabular-nums text-muted-foreground">{fileIndex + 1} / {files.length}</span>
          <Button size="sm" variant="ghost" disabled={fileIndex === files.length - 1} onClick={() => openFile(files[fileIndex + 1].path)}>下一个文件</Button>
        </footer>}
      </>}
    </section>
  </div>
}

function BranchSelect({ label, branches, value, onChange }: { label: string; branches: GitBranchRef[]; value: string; onChange: (value: string) => void }) {
  return <label className="min-w-0 space-y-1 text-xs font-medium">
    <span>{label}</span>
    <select value={value} onChange={event => onChange(event.target.value)} className="min-h-11 w-full rounded-md border bg-background px-2 text-sm">
      <option value="" disabled>请选择分支</option>
      <optgroup label="本地分支">{branches.filter(branch => !branch.remote).map(branch => <option key={branch.ref} value={branch.ref}>{branch.name}</option>)}</optgroup>
      <optgroup label="远端跟踪分支">{branches.filter(branch => branch.remote).map(branch => <option key={branch.ref} value={branch.ref}>{branch.name}</option>)}</optgroup>
    </select>
  </label>
}

function ReadError({ error, retry }: { error: unknown; retry: () => void }) {
  return <div role="alert" className="space-y-2 p-3 text-sm"><p className="break-words">{error instanceof Error ? error.message : '暂时无法读取变更'}</p>
    <Button size="sm" variant="outline" onClick={retry}>重试读取</Button>
  </div>
}
