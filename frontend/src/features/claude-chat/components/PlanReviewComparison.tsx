import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { Decision, DecisionRecord, PlanReview, PlanReviewTask, ReviewResult } from '../lib/planReviewApi'
import { EngineIcon } from './EngineIcon'
import { engineName } from './chatStatus'

const outcomes = { ACCEPT: '采纳', REJECT: '拒绝', PARTIAL: '部分采纳', VERIFY: '待验证' } as const
const issueKinds = { difference: '差异意见', unique: '独有发现', agreement: '一致意见' } as const
const findingKinds = { fact: '材料事实', inference: '有依据的推断', hypothesis: '待验证假设', preference: '取舍偏好' } as const
const verdicts: Record<string, string> = {
  recommend: '推荐', conditional_recommend: '有条件推荐', not_recommend: '不推荐', insufficient_evidence: '证据不足',
}

export function StructuredReview({ result }: { result: ReviewResult }) {
  return <details className="space-y-2 text-sm">
    <summary className="min-h-11 cursor-pointer">{verdicts[result.verdict]} · 查看该引擎完整意见</summary>
    <p className="whitespace-pre-wrap">{result.summary}</p>
    {result.findings.length === 0 && <p>该引擎未报告具体问题。</p>}
    <ul className="space-y-3">
      {result.findings.map(finding => <li key={finding.id} className="space-y-1">
        <p className="font-medium">{finding.severity} · {findingKinds[finding.kind]} · {finding.description}</p>
        {finding.evidence.map((item, index) => <blockquote key={index} className="border-l pl-3">
          {item.source === 'material' ? '评审材料' : '关注点'}原文「{item.quote}」
        </blockquote>)}
        <p>影响 · {finding.impact}</p><p>建议 · {finding.recommendation}</p>
      </li>)}
    </ul>
    <ReviewBullets title="假设" items={result.assumptions} />
    <ReviewBullets title="待验证" items={result.uncertainties} />
    <ReviewBullets title="验收依据" items={result.acceptanceCriteria} />
  </details>
}

function ReviewBullets({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null
  return <div><h4 className="font-medium">{title}</h4>
    <ul className="list-disc pl-5">{items.map((text, index) => <li key={index}>{text}</li>)}</ul></div>
}

function ReviewMatrix({ review }: { review: PlanReview }) {
  const request = review.request
  if (!request || !review.tasks.some(task => task.structuredResult)) return null
  return <details className="space-y-3">
    <summary className="min-h-11 cursor-pointer text-sm font-medium">各引擎评价对比</summary>
    <p className="text-xs text-[var(--color-muted-foreground)]">U 表示证据不足，N/A 表示不适用。评分用于定位差异。</p>
    {request.options.map(option => <div key={option.id} className="overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm">
        <caption className="pb-2 text-left font-medium">{option.id} · {option.title}</caption>
        <thead><tr><th scope="col" className="border-b p-2">维度</th>
          {review.tasks.map(task => <th key={task.engine} scope="col" className="min-w-24 border-b p-2">{engineName(task.engine)}</th>)}</tr></thead>
        <tbody>{request.dimensions.map(dimension => <tr key={dimension.id}>
          <th scope="row" title={dimension.criterion} className="min-w-28 border-b p-2">{dimension.title}</th>
          {review.tasks.map(task => {
            const rating = task.structuredResult?.evaluations.find(row => row.optionId === option.id && row.dimensionId === dimension.id)
            return <td key={task.engine} className="border-b p-2 align-top">
              {rating ? <details><summary className="cursor-pointer">{rating.rating}</summary>
                <p>{rating.basis}</p>{rating.evidence.map((item, index) => <p key={index}>「{item.quote}」</p>)}
              </details> : '未提交'}
            </td>
          })}
        </tr>)}</tbody>
      </table>
    </div>)}
  </details>
}

interface Props {
  review: PlanReview; busy: boolean; onRetry: (attemptId: string) => void
  onSave: (record: DecisionRecord) => void; onQuote: (text: string) => void
  onDirtyChange: (dirty: boolean) => void
}
export function PlanReviewComparison({ review, busy, onRetry, onSave, onQuote, onDirtyChange }: Props) {
  const [choices, setChoices] = useState(review.decisionRecord?.decisions ?? [])
  const request = review.request
  const comparison = review.comparison
  const reviewing = review.tasks.some(task => task.status === 'QUEUED' || task.status === 'RUNNING')
  const report = reviewing ? null : comparison?.structuredResult
  const saved = review.decisionRecord
  const dirty = JSON.stringify(choices) !== JSON.stringify(saved?.decisions ?? [])
  const findings = new Map<string, { engine: PlanReviewTask['engine']; finding: ReviewResult['findings'][number] }>(review.tasks.flatMap(task =>
    (task.structuredResult?.findings ?? []).map(finding => [`${task.engine}:${finding.id}`, { engine: task.engine, finding }] as const)))
  const summarizing = comparison?.status === 'QUEUED' || comparison?.status === 'RUNNING'
  const saveable = choices.length > 0 && choices.every(choice => {
    const issue = report?.issues.find(item => item.id === choice.issueId)
    return choice.reason.trim() && (!['ACCEPT', 'PARTIAL'].includes(choice.outcome) || !issue?.options.length || choice.optionId)
  })

  function update(issueId: string, changes: Partial<Decision>) {
    const existing = choices.find(item => item.issueId === issueId)
    const next = !changes.outcome && 'outcome' in changes
      ? choices.filter(item => item.issueId !== issueId)
      : existing
        ? choices.map(item => item.issueId === issueId ? { ...item, ...changes } : item)
        : [...choices, { issueId, outcome: 'ACCEPT' as const, optionId: '', reason: '', ...changes }]
    setChoices(next)
    onDirtyChange(JSON.stringify(next) !== JSON.stringify(saved?.decisions ?? []))
  }

  function quoteSaved() {
    if (!saved || !report || dirty) return
    const lines = saved.decisions.flatMap(choice => {
      if (choice.outcome === 'REJECT') return []
      const issue = report.issues.find(item => item.id === choice.issueId)
      if (!issue) return []
      const option = issue.options.find(item => item.id === choice.optionId)
      const scope = option ? ` · ${option.title} · ${option.description}` : ''
      return [`- ${outcomes[choice.outcome]} · ${issue.title}${scope}。人工确认内容：${choice.reason}`]
    })
    onQuote(`以下是人工确认的方案评审决策，请按采纳范围执行并定向验证；标为待验证的项目先补证据。其他议题尚无执行授权。\n评审批次 ${review.id} · 输入版本 ${saved.inputRevision} · 决策版本 ${saved.revision}\n\n${lines.join('\n')}`)
  }

  return <section className="space-y-3 border-b pb-4" aria-label="综合评审">
    <h2 className="text-sm font-semibold">综合评审</h2>
    {review.summarizer && <p className="text-xs text-[var(--color-muted-foreground)]">
      汇总引擎 {engineName(review.summarizer)}{comparison?.model ? ` · ${comparison.model}` : ''}
    </p>}
    {!comparison && <p className="text-sm">{review.summarizer
      ? reviewing ? '评审结束且有两份有效报告后开始汇总。' : '有效报告少于两份，可查看已有结果。'
      : '本批使用程序生成评价对比表。'}</p>}
    {summarizing && <p role="status" className="text-sm">正在汇总独立意见…</p>}
    {comparison && reviewing && <p className="text-sm">正在重试独立评审。新报告通过校验后会更新汇总。</p>}
    {comparison && !reviewing && !summarizing && !report && <div className="space-y-2">
      <p className="text-sm">{comparison.error || '汇总未完成，仍可查看原始意见和对比表。'}</p>
      <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => onRetry(comparison.attemptId)}>重试汇总</Button>
    </div>}
    {report && <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-muted)]/35 px-3 py-2.5 text-sm">
      <p className="mb-1 text-xs font-medium text-[var(--color-muted-foreground)]">主引擎综合结论</p>
      <p className="whitespace-pre-wrap leading-relaxed">{report.summary}</p>
    </div>}
    {review.tasks.some(task => task.structuredResult) && <div className="space-y-1.5">
      <h3 className="text-xs font-medium text-[var(--color-muted-foreground)]">各引擎评审结果速览</h3>
      <div className="overflow-x-auto rounded-lg border border-[var(--color-border)]">
        <table className="w-full border-collapse text-left text-xs sm:text-sm" aria-label="各引擎评审结果速览">
          <thead className="bg-[var(--color-muted)]/40 text-xs text-[var(--color-muted-foreground)]">
            <tr>
              <th scope="col" className="whitespace-nowrap border-b px-2.5 py-2 font-medium">引擎</th>
              <th scope="col" className="whitespace-nowrap border-b px-2.5 py-2 font-medium">总体结论</th>
              <th scope="col" className="min-w-44 border-b px-2.5 py-2 font-medium">核心观点与对当前方案的补充</th>
              <th scope="col" className="whitespace-nowrap border-b px-2.5 py-2 font-medium">发现</th>
            </tr>
          </thead>
          <tbody>
            {review.tasks.map(task => {
              const result = task.structuredResult
              const option = review.request?.options.find(item => item.id === result?.recommendedOption)
              return <tr key={task.engine} className="border-b last:border-b-0">
                <td className="whitespace-nowrap px-2.5 py-2 align-top font-medium">
                  <span className="inline-flex items-center gap-1.5">
                    <EngineIcon engine={task.engine} className="size-3.5 shrink-0" />
                    {engineName(task.engine)}
                  </span>
                </td>
                <td className="whitespace-nowrap px-2.5 py-2 align-top">
                  {result ? (verdicts[result.verdict] ?? result.verdict) : '未提交'}
                  {option ? <span className="block text-xs text-[var(--color-muted-foreground)]">{option.title}</span> : null}
                </td>
                <td className="px-2.5 py-2 align-top leading-relaxed">
                  {result ? (result.summary || '未填写总结') : (task.error || '等待结果')}
                </td>
                <td className="whitespace-nowrap px-2.5 py-2 align-top text-[var(--color-muted-foreground)]">
                  {result ? `${result.findings.length} 条` : '—'}
                </td>
              </tr>
            })}
          </tbody>
        </table>
      </div>
    </div>}
    {report && report.issues.length > 0 && <div className="space-y-1.5">
      <h3 className="text-xs font-medium text-[var(--color-muted-foreground)]">主引擎汇总 · 差异与补充对比表</h3>
      <div className="overflow-x-auto rounded-lg border border-[var(--color-border)]">
        <table className="w-full border-collapse text-left text-xs sm:text-sm" aria-label="主引擎汇总差异与补充对比表">
          <thead className="bg-[var(--color-muted)]/40 text-xs text-[var(--color-muted-foreground)]">
            <tr>
              <th scope="col" className="whitespace-nowrap border-b px-2.5 py-2 font-medium">类型</th>
              <th scope="col" className="min-w-28 border-b px-2.5 py-2 font-medium">议题</th>
              <th scope="col" className="whitespace-nowrap border-b px-2.5 py-2 font-medium">涉及引擎</th>
              <th scope="col" className="min-w-48 border-b px-2.5 py-2 font-medium">对当前方案的差异与补充建议</th>
              <th scope="col" className="whitespace-nowrap border-b px-2.5 py-2 font-medium">决策</th>
            </tr>
          </thead>
          <tbody>
            {(['difference', 'unique', 'agreement'] as const).flatMap(kind =>
              report.issues.filter(issue => issue.kind === kind).map(issue => {
                const choice = choices.find(item => item.issueId === issue.id)
                const engines = Array.from(new Set(issue.findingRefs
                  .map(ref => findings.get(ref)?.engine)
                  .filter((engine): engine is PlanReviewTask['engine'] => !!engine)))
                return <tr key={issue.id} className="border-b last:border-b-0">
                  <td className="whitespace-nowrap px-2.5 py-2 align-top font-medium">{issueKinds[issue.kind]}</td>
                  <td className="px-2.5 py-2 align-top font-medium">{issue.title}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 align-top text-[var(--color-muted-foreground)]">
                    {engines.length ? engines.map(engineName).join('、') : '综合归纳'}
                  </td>
                  <td className="space-y-1 px-2.5 py-2 align-top leading-relaxed">
                    <p className="whitespace-pre-wrap">{issue.tradeoff}</p>
                    {issue.options.length > 0 && <p className="text-xs text-[var(--color-muted-foreground)]">
                      建议：{issue.options.map(option => `${option.title}（${option.description}）`).join('；')}
                    </p>}
                    {issue.verification && <p className="text-xs text-[var(--color-muted-foreground)]">验证：{issue.verification}</p>}
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-2 align-top">
                    {choice ? outcomes[choice.outcome] : <span className="text-[var(--color-muted-foreground)]">待决定</span>}
                  </td>
                </tr>
              }),
            )}
          </tbody>
        </table>
      </div>
    </div>}
    {report && (['difference', 'unique', 'agreement'] as const).map(kind => {
      const issues = report.issues.filter(issue => issue.kind === kind)
      if (!issues.length) return null
      return <section key={kind} className="space-y-2">
        <h3 className="text-sm font-medium">{issueKinds[kind]} · {issues.length}</h3>
        {issues.map(issue => {
          const choice = choices.find(item => item.issueId === issue.id)
          const adopted = choice?.outcome === 'ACCEPT' || choice?.outcome === 'PARTIAL'
          return <details key={issue.id} className="space-y-2 border-t py-2 text-sm">
            <summary className="min-h-11 cursor-pointer font-medium">{issue.title}{choice ? ` · ${outcomes[choice.outcome]}` : ''}</summary>
            <p className="whitespace-pre-wrap">{issue.tradeoff}</p>
            {issue.verification && <p>验证 · {issue.verification}</p>}
            <ul className="space-y-2 border-l pl-3">{issue.findingRefs.map(ref => {
              const original = findings.get(ref)
              return original && <li key={ref}>
                <p className="font-medium">{engineName(original.engine)} · {findingKinds[original.finding.kind]}</p>
                <p>{original.finding.description}</p>
                {original.finding.evidence.map((item, index) => <p key={index}>原文「{item.quote}」</p>)}
              </li>
            })}</ul>
            {issue.options.map(option => <p key={option.id}><strong>{option.title}</strong> · {option.description}</p>)}
            <fieldset disabled={busy} className="space-y-2">
              <label className="block space-y-1">决策
                <select aria-label={`${issue.title}的决策`} className="min-h-11 w-full rounded border bg-transparent px-2" value={choice?.outcome ?? ''}
                  onChange={event => update(issue.id, { outcome: (event.target.value || undefined) as Decision['outcome'] | undefined, optionId: '' })}>
                  <option value="">未决定</option>
                  {(Object.keys(outcomes) as Decision['outcome'][]).map(value => <option key={value} value={value}>{outcomes[value]}</option>)}
                </select>
              </label>
              {adopted && issue.options.length > 0 && <label className="block space-y-1">采纳选项
                <select className="min-h-11 w-full rounded border bg-transparent px-2" value={choice.optionId}
                  onChange={event => update(issue.id, { optionId: event.target.value })}>
                  <option value="">选择选项</option>
                  {issue.options.map(option => <option key={option.id} value={option.id}>{option.title}</option>)}
                </select>
              </label>}
              {choice && <label className="block space-y-1">理由与范围
                <textarea className="min-h-16 w-full rounded border bg-transparent p-2" maxLength={1500} value={choice.reason}
                  onChange={event => update(issue.id, { reason: event.target.value })} />
              </label>}
            </fieldset>
          </details>
        })}
      </section>
    })}
    {report && report.issues.length === 0 && <p className="text-sm">有效报告中没有需要归并的具体发现。</p>}
    {request && comparison && report && report.issues.length > 0 && <div className="flex flex-wrap items-center gap-2">
      <Button type="button" className="min-h-11" disabled={busy || !dirty || !saveable}
        onClick={() => onSave({ schemaVersion: '1.0', inputRevision: request.inputRevision,
          comparisonId: comparison.attemptId, revision: (saved?.revision ?? 0) + 1, decisions: choices })}>保存决策</Button>
      {saved && <span className="text-xs text-[var(--color-muted-foreground)]">已保存 {saved.decisions.length} 项</span>}
      {saved?.decisions.some(choice => choice.outcome !== 'REJECT') && <Button type="button" variant="outline"
        className="min-h-11" disabled={busy || dirty} onClick={quoteSaved}>引用已确认决策到草稿</Button>}
    </div>}
    <ReviewMatrix review={review} />
  </section>
}
