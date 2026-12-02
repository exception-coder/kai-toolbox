import type { ChatItem } from '@/features/claude-chat/public-api'

export type AuditState = 'running' | 'pass' | 'idle' | 'warn'

export interface AuditEvidence {
  toolName: string
  input: string
  output: string
  isError: boolean
}

export interface ConsultTurnAudit {
  assistantId: string
  domain: { state: AuditState; evidence: AuditEvidence[] }
  sources: AuditEvidence[]
  knowledge: AuditEvidence[]
  bug: { state: AuditState; label: string }
  database: { state: AuditState; label: string; evidence: AuditEvidence[] }
}

const BUG_BLOCK_RE = /<<<BUG_REPORT>>>\s*([\s\S]*?)\s*<<<END_BUG_REPORT>>>/
const DOMAIN_TOOL_RE = /(?:^|__|[-_/])(domain-knowledge|cross-topology)(?:__|[-_/]|$)/i
const DATABASE_TOOL_RE = /(?:^|__|[-_/])(?:erp|srm)_db(?:__|[-_/]|$)/i
const SOURCE_TOOL_RE = /(?:^|__|\/)source_(?:read|search|git_history)$/
const KNOWLEDGE_TOOL_RE = /(?:^|__|\/)knowledge_query$/
const RESOURCE_QUERY_RE = /(?:^|__|\/)consult_resource_query$/
const TEST_ENV_RE = /(?:来自|来源于|取自|就是|属于|在)\s*(?:测试|test|uat)\s*(?:环境|库|系统)?|测试环境(?:的|里|中)?(?:截图|数据|单据|记录)/i
const RECORD_CLUE_RE = /截图|单据号|订单号|流水号|申请单|审批单|款号|编号|记录|这条数据|这张图/i

/** 在回答旁显示资料位置，避免将原始源码、SQL 或查询行复制到业务回复中。 */
function referenceOf(item: Extract<ChatItem, { kind: 'tool' }>): AuditEvidence {
  const input = (item.input && typeof item.input === 'object' ? item.input : {}) as Record<string, unknown>
  const args = (input.arguments && typeof input.arguments === 'object' ? input.arguments : input) as Record<string, unknown>
  const line = typeof args.startLine === 'number' ? ` · 第 ${args.startLine} 行` : ''
  const path = typeof args.path === 'string' && !/^(?:[\\/]|[a-z]+:)/i.test(args.path) ? args.path.split(/[?#]/, 1)[0] : null
  const reference = [input.project, input.bindingId, args.module, path ? path + line : null]
    .filter((value): value is string => typeof value === 'string' && value.length > 0).join(' · ')
  return { toolName: item.toolName, input: reference, isError: !!item.isError,
    output: !item.isError && item.output ? '已收到工具返回' : '' }
}

function hasValidBugBlock(answer: string): 'valid' | 'invalid' | 'none' {
  const match = answer.match(BUG_BLOCK_RE)
  if (!match) return 'none'
  try {
    const parsed = JSON.parse(match[1].trim()) as { title?: unknown }
    return typeof parsed.title === 'string' && parsed.title.trim() ? 'valid' : 'invalid'
  } catch {
    return 'invalid'
  }
}

export function buildConsultTurnAudits(items: ChatItem[], running: boolean): Map<string, ConsultTurnAudit> {
  const audits = new Map<string, ConsultTurnAudit>()
  let question = ''
  let tools: Extract<ChatItem, { kind: 'tool' }>[] = []

  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    if (item.kind === 'result' || item.kind === 'error') {
      question = ''
      tools = []
      continue
    }
    if (item.kind === 'user') {
      question = item.displayText ?? item.text
      tools = []
      continue
    }
    if (item.kind === 'tool') {
      tools.push(item)
      continue
    }
    if (item.kind !== 'assistant' || !item.text.trim()) continue

    const isLastUnfinished = running && !items.slice(index + 1).some((next) => next.kind === 'user')
    const domainEvidence = tools.filter((tool) => DOMAIN_TOOL_RE.test(tool.toolName)).map(referenceOf)
    const resourceQueries = tools.filter(tool => RESOURCE_QUERY_RE.test(tool.toolName)).map(referenceOf)
    const legacyQueries = tools.filter(tool => DATABASE_TOOL_RE.test(tool.toolName)).map(referenceOf)
    const databaseEvidence = [...legacyQueries, ...resourceQueries]
    const bugBlock = hasValidBugBlock(item.text)
    const testDeclared = TEST_ENV_RE.test(question)
    const recordClue = RECORD_CLUE_RE.test(question)
    const databaseViolation = legacyQueries.length > 0 && recordClue && !testDeclared

    audits.set(item.id, {
      assistantId: item.id,
      sources: tools.filter(tool => SOURCE_TOOL_RE.test(tool.toolName)).map(referenceOf),
      knowledge: tools.filter(tool => KNOWLEDGE_TOOL_RE.test(tool.toolName)).map(referenceOf),
      domain: {
        state: isLastUnfinished ? 'running' : domainEvidence.length ? 'pass' : 'idle',
        evidence: domainEvidence,
      },
      bug: isLastUnfinished
        ? { state: 'running', label: 'BUG 评估中' }
        : bugBlock === 'valid'
          ? { state: 'warn', label: '确认缺陷' }
          : bugBlock === 'invalid'
            ? { state: 'warn', label: 'BUG 标记格式错误' }
            : { state: 'pass', label: '已评估 · 非缺陷' },
      database: {
        state: databaseViolation ? 'warn' : databaseEvidence.length ? 'pass' : 'idle',
        label: databaseViolation
          ? '疑似违反测试库红线'
          : resourceQueries.length ? '只读库查询'
          : databaseEvidence.length
            ? testDeclared ? '测试库查询 · 已声明来源' : '测试库查询 · 无生产数据线索'
            : '未查询测试库',
        evidence: databaseEvidence,
      },
    })
  }

  return audits
}
