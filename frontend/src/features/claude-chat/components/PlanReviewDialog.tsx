import { useEffect, useRef, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ApiError } from '@/lib/api'
import { useFullscreenPortalContainer } from '@/lib/fullscreen-portal'
import type { Engine } from '../types'
import { engineName } from './chatStatus'
import { Markdown } from './Markdown'
import { PlanReviewComparison, StructuredReview } from './PlanReviewComparison'
import { changePlanReview, createPlanReview, getPlanReview, listPlanReviews, planReviewRequestId,
  proposalSynthesisQuote, REVIEW_ENGINES, REVIEW_ENGINE_LIMITATIONS, retryPlanReviewComparison, reviewQuote, reviewUuid,
  savePlanReviewDecisions, type DecisionRecord, type PlanReview, type PlanReviewMode, type PlanReviewTask } from '../lib/planReviewApi'

interface Props {
  sessionId: string; initial?: { id: string; text: string }; initialMode?: PlanReviewMode; engines: Engine[]; currentEngine?: Engine
  onClose: () => void; onQuote: (text: string) => void; returnFocus: () => void
}
const labels: Record<PlanReviewTask['status'], string> = {
  QUEUED: '等待评审', RUNNING: '正在评审', SUCCEEDED: '评审完成', FAILED: '评审失败', CANCELLED: '已取消', INTERRUPTED: '结果未确认', INCOMPLETE: '结构化结果不完整',
}
const active = (task?: { status: string } | null) => task?.status === 'QUEUED' || task?.status === 'RUNNING'
type SubmitFeedback = { title: string; detail: string; action: 'engines' | 'history' | 'none' }
function submissionFeedback(failure: unknown, dispatched: boolean): SubmitFeedback {
  const message = failure instanceof Error ? failure.message : '请求未正常返回。'
  if (!dispatched) return { title: '评审未启动', detail: `未能准备提交，请保留材料并检查浏览器存储权限。${message}`, action: 'none' }
  if (failure instanceof ApiError && [400, 401, 403, 404, 422].includes(failure.status)) {
    if (message.includes('请选择 1 至 4 个受支持的评审引擎')) return {
      title: '评审未启动', detail: '当前服务尚未支持所选新增引擎。可先选择 Claude、Codex、Pi 或 Copilot；新增引擎需管理员加载新版本后使用。', action: 'engines',
    }
    return { title: '评审未启动', detail: message, action: /引擎/.test(message) ? 'engines' : 'none' }
  }
  return { title: '提交结果待确认', detail: '未收到明确的提交结果，请先查看历史记录，避免重复调用。材料已保留。', action: 'history' }
}

export function PlanReviewDialog({ sessionId, initial, initialMode = 'REVIEW', engines, currentEngine, onClose, onQuote, returnFocus }: Props) {
  const portal = useFullscreenPortalContainer()
  const queries = useQueryClient()
  const available = REVIEW_ENGINES.filter(engine => engines.includes(engine) && !REVIEW_ENGINE_LIMITATIONS[engine])
  const [mode, setMode] = useState<PlanReviewMode>(initialMode)
  const defaultReviewers = (() => {
    const others = currentEngine ? available.filter(engine => engine !== currentEngine) : available
    if (others.length >= 2) return others.slice(0, 2)
    return [...others, ...available.filter(engine => !others.includes(engine))].slice(0, 2)
  })()
  const [selected, setSelected] = useState<Engine[]>(defaultReviewers)
  const [summarizer, setSummarizer] = useState<Engine | ''>(
    currentEngine && available.includes(currentEngine) ? currentEngine : (available[0] ?? ''),
  )
  const [material, setMaterial] = useState(initial?.text ?? '')
  const [focus, setFocus] = useState('')
  const draftBaseline = useRef({ material: initial?.text ?? '', focus: '' })
  const [composing, setComposing] = useState(!!initial || initialMode === 'PROPOSAL')
  const [reviewId, setReviewId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [submitFeedback, setSubmitFeedback] = useState<SubmitFeedback | null>(null)
  const [closeRequested, setCloseRequested] = useState(false)
  const [decisionDirty, setDecisionDirty] = useState(false)
  const retryIds = useRef(new Map<string, string>())
  const contentRef = useRef<HTMLDivElement>(null)
  const enginesRef = useRef<HTMLFieldSetElement>(null)
  useEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0
  }, [composing, reviewId])
  const history = useQuery({ queryKey: ['plan-reviews', sessionId], queryFn: ({ signal }) => listPlanReviews(sessionId, signal),
    refetchInterval: 3000, retry: false })
  const detail = useQuery({ queryKey: ['plan-review', sessionId, reviewId], enabled: !!reviewId,
    queryFn: ({ signal }) => getPlanReview(sessionId, reviewId!, signal), retry: false,
    refetchInterval: query => query.state.data?.tasks.some(active) || active(query.state.data?.comparison) ? 2000 : false })

  async function submit() {
    if (busyRef.current || !material.trim() || !selected.length) return
    if (selected.some(engine => !available.includes(engine)) || summarizer && !available.includes(summarizer)) {
      setSubmitFeedback({ title: '评审未启动', detail: '所选引擎的可用状态已变化，请重新选择。', action: 'engines' })
      setSelected(selected.filter(engine => available.includes(engine)))
      if (summarizer && !available.includes(summarizer)) setSummarizer('')
      return
    }
    busyRef.current = true; setBusy(true); setError(null); setSubmitFeedback(null)
    let dispatched = false
    try {
      const input = mode === 'PROPOSAL'
        ? {
          sourceMessageId: initial?.id ?? '', material: material.trim(), focus: focus.trim(), engines: selected,
          mode: 'PROPOSAL' as const, summarizer: selected.length > 1 && summarizer ? summarizer : undefined,
        }
        : {
          sourceMessageId: initial?.id ?? '', material: material.trim(), focus: focus.trim(), engines: selected,
          contractVersion: '1.0' as const, summarizer: selected.length > 1 && summarizer ? summarizer : undefined,
        }
      const requestId = planReviewRequestId(sessionId, input)
      dispatched = true
      const result = await createPlanReview(sessionId, { ...input, requestId })
      draftBaseline.current = { material, focus }
      queries.setQueryData(['plan-review', sessionId, result.id], result)
      setReviewId(result.id); setComposing(false)
      void history.refetch()
    } catch (failure) {
      setSubmitFeedback(submissionFeedback(failure, dispatched))
    } finally { busyRef.current = false; setBusy(false) }
  }

  async function change(task: PlanReviewTask, action: 'retry' | 'cancel') {
    if (!reviewId || busyRef.current) return
    busyRef.current = true; setBusy(true); setError(null)
    try {
      const key = `${reviewId}:${task.engine}:${task.attemptId}`
      let requestId = retryIds.current.get(key)
      if (action === 'retry' && !requestId) { requestId = reviewUuid(); retryIds.current.set(key, requestId) }
      const result = await changePlanReview(sessionId, reviewId, task.engine, action, requestId)
      queries.setQueryData(['plan-review', sessionId, reviewId], result)
      void history.refetch()
    } catch (failure) { setError(failure instanceof Error ? failure.message : '操作失败，请刷新核对状态') }
    finally { busyRef.current = false; setBusy(false) }
  }

  async function updateComparison(operation: (id: string) => Promise<PlanReview>) {
    if (!reviewId || busyRef.current) return
    busyRef.current = true; setBusy(true); setError(null)
    try {
      const result = await operation(reviewId)
      queries.setQueryData(['plan-review', sessionId, reviewId], result)
      setDecisionDirty(false)
      void history.refetch()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '操作失败，请刷新核对状态')
      void detail.refetch()
    } finally { busyRef.current = false; setBusy(false) }
  }

  function retryComparison(attemptId: string) {
    const key = `comparison:${reviewId}:${attemptId}`
    const id = retryIds.current.get(key) ?? reviewUuid()
    retryIds.current.set(key, id)
    void updateComparison(review => retryPlanReviewComparison(sessionId, review, attemptId, id))
  }

  function requestClose() {
    if (busy) return
    if (decisionDirty || material !== draftBaseline.current.material || focus !== draftBaseline.current.focus) setCloseRequested(true)
    else onClose()
  }

  return <Dialog.Root open onOpenChange={open => { if (!open) requestClose() }}><Dialog.Portal container={portal}>
    <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/40" />
    <Dialog.Content className="fixed inset-2 z-[81] flex min-h-0 min-w-0 flex-col overflow-hidden rounded-lg border bg-[var(--color-background)] outline-none sm:inset-y-8 sm:left-1/2 sm:w-[min(56rem,calc(100vw-3rem))] sm:-translate-x-1/2"
      onCloseAutoFocus={event => { event.preventDefault(); returnFocus() }}>
      <header className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
        <div className="min-w-0 flex-1"><Dialog.Title className="text-base font-semibold">{mode === 'PROPOSAL' && composing ? '多引擎独立出方案' : '多引擎方案评审'}</Dialog.Title>
          <Dialog.Description className="text-xs text-[var(--color-muted-foreground)]">{mode === 'PROPOSAL' && composing
            ? '多引擎并行独立设计方案 · 主引擎对比汇总融合 · 不改代码'
            : '独立评审引用文字 · 不改代码 · 不切换当前引擎'}</Dialog.Description></div>
        <Dialog.Close asChild><Button variant="ghost" className="min-h-11 min-w-11" aria-label="关闭方案评审" disabled={busy}><X className="size-4" /></Button></Dialog.Close>
      </header>
      <div className="shrink-0 space-y-2 border-b px-4 py-2">
        <div className="flex flex-wrap gap-2">
          <Button className="min-h-11" variant={composing && mode === 'REVIEW' ? 'secondary' : 'ghost'} disabled={busy || decisionDirty} onClick={() => { setMode('REVIEW'); setComposing(true) }}>引用材料评审</Button>
          <Button className="min-h-11" variant={composing && mode === 'PROPOSAL' ? 'secondary' : 'ghost'} disabled={busy || decisionDirty} onClick={() => { setMode('PROPOSAL'); setComposing(true) }}>独立出方案</Button>
          <Button className="min-h-11" variant={!composing ? 'secondary' : 'ghost'} disabled={busy} onClick={() => setComposing(false)}>历史评审{history.data ? `（${history.data.length}）` : ''}</Button>
        </div>
        {busy && !composing && <p role="status" className="text-sm">正在提交操作，请稍候…</p>}
        {error && <p role="alert" className="max-h-24 overflow-y-auto break-words text-sm text-[var(--color-destructive)]">{error}</p>}
      </div>
      <div ref={contentRef} role="region" aria-label="评审内容" className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {closeRequested && <div role="alert" className="space-y-2 border-b pb-3 text-sm"><p>{decisionDirty ? '决策尚未保存，关闭后会丢失本次编辑。' : '引用材料或关注点尚未提交，关闭后会丢失本次编辑。'}</p>
          <div className="flex gap-2"><Button variant="outline" className="min-h-11" onClick={() => setCloseRequested(false)}>继续编辑</Button>
            <Button variant="ghost" className="min-h-11" onClick={onClose}>放弃编辑并关闭</Button></div></div>}
        {history.isError && <div role="alert" className="text-sm"><p>评审列表读取失败：{history.error.message}</p><Button variant="outline" onClick={() => void history.refetch()}>重试读取</Button></div>}
        {composing ? <div className="space-y-4">
          <label className="block space-y-1 text-sm"><span>{mode === 'PROPOSAL' ? '需求描述与背景' : '引用的方案材料'}</span>
            <textarea aria-label={mode === 'PROPOSAL' ? '需求描述与背景' : '引用的方案材料'} className="min-h-48 w-full rounded-md border bg-transparent p-3" maxLength={100000} value={material} disabled={busy} onChange={e => setMaterial(e.target.value)} placeholder={mode === 'PROPOSAL' ? '描述你的业务目标、现状背景与预期效果…' : undefined} />
            <span className="block text-xs text-[var(--color-muted-foreground)]">{mode === 'PROPOSAL' ? '各引擎彼此隔离、各自从零独立设计方案，完成后由主引擎对比并融合汇总。' : '可删减或粘贴方案原文。不会自动读取完整会话、附件或项目文件。'}{material.length}/100000 字符</span></label>
          <label className="block space-y-1 text-sm"><span>{mode === 'PROPOSAL' ? '约束条件与偏好（可选）' : '重点关注（可选）'}</span>
            <textarea aria-label={mode === 'PROPOSAL' ? '约束条件与偏好' : '重点关注'} className="min-h-20 w-full rounded-md border bg-transparent p-3" maxLength={4000} value={focus} disabled={busy} onChange={e => setFocus(e.target.value)} placeholder={mode === 'PROPOSAL' ? '例如：技术栈限制、兼容性要求、最小改动范围' : '例如：权限边界、遗漏场景、实现成本'} /></label>
          <fieldset ref={enginesRef} disabled={busy} tabIndex={-1}><legend className="mb-1 text-sm">{mode === 'PROPOSAL' ? '选择独立出方案的引擎' : '选择评审引擎'}</legend>
            <div className="grid grid-cols-2 gap-x-3 gap-y-1">{REVIEW_ENGINES.map(engine => <label key={engine} className="flex min-h-11 min-w-0 items-start gap-2 py-2 text-sm">
              <input className="mt-1 shrink-0" type="checkbox" checked={selected.includes(engine)} disabled={!available.includes(engine)} onChange={e => setSelected(current => e.target.checked ? [...current, engine] : current.filter(item => item !== engine))} />
              <span className="min-w-0 break-words">{engineName(engine)}{!available.includes(engine) && (
                <span className="block text-xs text-[var(--color-muted-foreground)]">
                  {engines.includes(engine) && '普通对话已就绪。'}{REVIEW_ENGINE_LIMITATIONS[engine] || '运行检测未就绪，请在引擎设置中检查安装与登录'}
                </span>
              )}</span>
            </label>)}</div>
          </fieldset>
          {selected.length > 1 && <label className="block space-y-1 text-sm">
            <span>汇总引擎</span>
            <select value={summarizer} disabled={busy} className="min-h-11 w-full rounded-md border bg-[var(--color-background)] px-2"
              onChange={e => setSummarizer(e.target.value as Engine | '')}>
              <option value="">仅生成对比表</option>
              {available.map(engine => <option key={engine} value={engine}>{engineName(engine)}{engine === currentEngine ? '（当前主引擎）' : ''}</option>)}
            </select>
          </label>}
          <p className="text-xs text-[var(--color-muted-foreground)]">默认勾选其他可用引擎独立评审，各引擎单独消耗额度。{selected.length > 1 && summarizer && '两份有效结果齐备且评审结束后，由汇总引擎（默认当前主引擎）额外调用一次生成差异与补充对比表。'}</p>
        </div> : <>
          <label className="block space-y-1 text-sm"><span>本会话最近 50 次评审</span><select aria-label="选择评审记录" className="min-h-11 w-full min-w-0 rounded-md border bg-[var(--color-background)] px-2" value={reviewId ?? ''} disabled={busy || decisionDirty || history.isError} onChange={e => setReviewId(e.target.value || null)}>
            <option value="">选择评审记录</option>{!history.isError && history.data?.map(item => <option key={item.id} value={item.id}>{new Date(item.createdAt).toLocaleString()} · {item.preview.replace(/\s+/g, ' ')}{item.activeCount ? ` · ${item.activeCount} 项进行中` : ''}</option>)}</select></label>
          {history.isPending && <p role="status">正在读取评审记录…</p>}
          {!history.isError && history.data?.length === 0 && <p className="text-sm text-[var(--color-muted-foreground)]">暂无评审。可从方案回复点击「多引擎评审」，或在此粘贴方案原文。</p>}
          {reviewId && detail.isPending && <p role="status">正在读取评审结果…</p>}
          {detail.isError && <div role="alert"><p>结果读取失败：{detail.error.message}</p><Button variant="outline" onClick={() => void detail.refetch()}>重新读取结果</Button></div>}
          {!history.isError && !detail.isError && detail.data && <>
            <div role="status" className="space-y-1 border-b pb-3">
              <h2 className="text-sm font-semibold">评审进度</h2>
              <p className="text-sm">{detail.data.tasks.filter(t => t.status === 'SUCCEEDED').length} / {detail.data.tasks.length} 项成功 · {detail.data.tasks.filter(active).length} 项进行中 · {detail.data.tasks.filter(t => !active(t) && t.status !== 'SUCCEEDED').length} 项未完成</p>
              <p className="text-xs text-[var(--color-muted-foreground)]">状态自动更新，关闭窗口后可从历史评审返回。</p>
            </div>
            <details className="border-b pb-3"><summary className="min-h-11 cursor-pointer text-sm">查看本次引用材料与关注点</summary><pre className="whitespace-pre-wrap break-words text-sm">{detail.data.material}</pre><p className="mt-3 text-sm">关注点：{detail.data.focus || '通用方案评审'}</p></details>
            {detail.data.mode === 'PROPOSAL' && <section aria-label="主引擎方案对比汇总" className="space-y-3 border-b pb-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold">主引擎对比与融合汇总</h2>
                {detail.data.summarizer && <span className="text-xs text-[var(--color-muted-foreground)]">汇总引擎 {engineName(detail.data.summarizer)}{detail.data.comparison?.model ? ` · ${detail.data.comparison.model}` : ''}</span>}
              </div>
              {!detail.data.comparison && <p className="text-sm text-[var(--color-muted-foreground)]">
                {detail.data.summarizer
                  ? (detail.data.tasks.some(active) ? '等待各引擎独立方案全部完成（至少 2 份有效方案）后自动由主引擎对比汇总…' : '有效方案少于两份，可直接查看下方各引擎独立方案。')
                  : '未选择汇总引擎，可直接对比下方各引擎独立方案。'}
              </p>}
              {detail.data.comparison && active(detail.data.comparison) && <p role="status" className="text-sm">主引擎正在对比各独立方案并生成融合汇总…</p>}
              {detail.data.comparison && !active(detail.data.comparison) && detail.data.comparison.status !== 'SUCCEEDED' && <div className="space-y-2">
                <p className="text-sm text-[var(--color-destructive)]">{detail.data.comparison.error || '汇总未完成，可重试或直接查看各引擎独立方案。'}</p>
                <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => retryComparison(detail.data!.comparison!.attemptId)}>重试汇总</Button>
              </div>}
              {detail.data.comparison?.status === 'SUCCEEDED' && detail.data.comparison.result && <>
                <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-muted)]/20 p-3">
                  <Markdown text={detail.data.comparison.result} className="min-w-0 break-words" />
                </div>
                <Button type="button" className="min-h-11" disabled={busy} onClick={() => { onQuote(proposalSynthesisQuote(detail.data!)); onClose() }}>引用主引擎汇总方案到草稿</Button>
              </>}
            </section>}
            {detail.data.request && <PlanReviewComparison
              key={`${detail.data.id}:${detail.data.comparison?.attemptId}:${detail.data.decisionRecord?.revision}`}
              review={detail.data} busy={busy} onRetry={retryComparison} onDirtyChange={setDecisionDirty}
              onSave={(record: DecisionRecord) => void updateComparison(id => savePlanReviewDecisions(sessionId, id, record))}
              onQuote={text => { onQuote(text); onClose() }} />}
            <p className="text-xs text-[var(--color-muted-foreground)]">仅依据以上材料；意见未经项目验证。关闭窗口后任务继续，可从「会话与分享 → 多引擎方案评审」返回。</p>
            {detail.data.tasks.map(task => <section key={task.engine} className="min-w-0 space-y-3 border-b pb-4">
              <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold">{engineName(task.engine)} · {labels[task.status]}</h3>
                {(task.status === 'QUEUED' || task.status === 'RUNNING') ? <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => void change(task, 'cancel')}>取消 {engineName(task.engine)}</Button>
                  : task.status !== 'SUCCEEDED' && <Button variant="outline" className="min-h-11" disabled={busy || decisionDirty || !!detail.data?.decisionRecord || active(detail.data?.comparison)} onClick={() => void change(task, 'retry')}>重试 {engineName(task.engine)}</Button>}</div>
              <p className="text-xs text-[var(--color-muted-foreground)]">模型：{task.model || '原生默认（尚未报告具体型号）'}</p>
              {task.error && <p className="text-sm">{task.error}</p>}
              {task.structuredResult && <StructuredReview result={task.structuredResult} />}
              {task.status === 'INCOMPLETE' && task.result && <details><summary>查看未通过校验的原文</summary><pre className="whitespace-pre-wrap break-words">{task.result}</pre></details>}
              {task.status === 'SUCCEEDED' && !task.structuredResult && task.result && <><Markdown text={task.result} className="min-w-0 break-words" />
                <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => { onQuote(reviewQuote(detail.data!, task)); onClose() }}>引用 {engineName(task.engine)} 建议到草稿</Button></>}
            </section>)}
          </>}
        </>}
      </div>
      {composing && <footer className="shrink-0 space-y-2 border-t px-4 py-3">
        {submitFeedback && <div role="alert" className="max-h-[25vh] space-y-1 overflow-y-auto text-sm">
          <p className="font-semibold text-[var(--color-destructive)]">{submitFeedback.title}</p>
          <p>{submitFeedback.detail}</p>
          {submitFeedback.action === 'engines' && <Button variant="outline" className="min-h-11" onClick={() => { enginesRef.current?.scrollIntoView?.({ block: 'start' }); enginesRef.current?.focus({ preventScroll: true }) }}>调整评审引擎</Button>}
          {submitFeedback.action === 'history' && <Button variant="outline" className="min-h-11" onClick={() => { setComposing(false); void history.refetch() }}>查看历史确认结果</Button>}
        </div>}
        {busy && <p role="status" className="text-sm">正在创建评审，成功后将自动显示进度…</p>}
        <Button className="min-h-11 w-full sm:w-auto" disabled={busy || !material.trim() || material.length > 100000 || !selected.length || history.isError} onClick={() => void submit()}>{busy ? '正在提交…' : mode === 'PROPOSAL' ? `开始独立出方案（${selected.length} 个引擎）` : `开始评审（${selected.length} 个引擎）`}</Button>
      </footer>}
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>
}
