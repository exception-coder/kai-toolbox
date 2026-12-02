import type { ClaudeChatSessionView, Engine, EngineCatalogView } from '../types'
import { isKnownEngine, KNOWN_ENGINE_IDS } from './engineCatalog'

/** subscription=可查询服务商订阅窗口；metered=API 按量计费；unsupported=引擎无已核验额度接口；unbound=尚无会话账号。 */
export type QuotaBilling = 'subscription' | 'metered' | 'unsupported' | 'unbound'

export interface QuotaAccountRow {
  key: string
  billing: QuotaBilling
  engine: Engine
  label: string
  account: string
  sessionId?: string
  current: boolean
  sessionCount: number
  queryable: boolean
  reason?: string
}

const LABELS: Record<Engine, string> = {
  claude: 'Claude Code', codex: 'Codex', qwen: 'Qwen Code', opencode: 'OpenCode',
  pi: 'Pi', copilot: 'GitHub Copilot', trae: 'Trae', zcode: 'ZCode', hermes: 'Hermes Agent', antigravity: 'Antigravity', deepseekHarness: 'DeepSeek Harness',
}

/** 配置来源去重，不宣称不同目录必然是不同身份，更不合计跨账号百分比。 */
export function subscriptionQuotaRows(
  sessions: readonly ClaudeChatSessionView[], currentId?: string, catalog?: EngineCatalogView,
  availableCodexHomes?: readonly string[],
): QuotaAccountRow[] {
  const availableHomes = availableCodexHomes && new Set(availableCodexHomes.map(normalizeHome))
  const scannedParents = new Set(availableHomes ? [...availableHomes].map(home => home.slice(0, home.lastIndexOf('/'))) : [])
  const eligibleSessions = sessions.filter(session => {
    if (session.engine !== 'codex' || session.providerKind === 'thirdParty' || !session.codexHome?.trim() || !availableHomes) return true
    const home = normalizeHome(session.codexHome)
    const parent = home.slice(0, home.lastIndexOf('/'))
    // 发现接口只扫描本机用户目录；不推断其他路径已经被删除。
    return !scannedParents.has(parent) || availableHomes.has(home)
  })
  const engines = [...new Set<Engine>([
    ...(catalog?.engines.map(entry => entry.id).filter(isKnownEngine) ?? KNOWN_ENGINE_IDS),
    ...eligibleSessions.map(session => session.engine ?? 'claude'),
  ])]
  const rows: QuotaAccountRow[] = []
  for (const engine of engines) {
    const label = catalog?.engines.find(entry => entry.id === engine)?.displayName ?? LABELS[engine]
    const matching = eligibleSessions.filter(session => (session.engine ?? 'claude') === engine)
      .sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId) || b.lastSeenAt - a.lastSeenAt)
    const accounts = new Map<string, QuotaAccountRow>()
    for (const session of matching) {
      const thirdParty = session.providerKind === 'thirdParty'
      const home = engine === 'codex' ? session.codexHome?.trim() || '' : ''
      const normalized = normalizeHome(home)
      const gateway = thirdParty ? gatewaySource(session.providerBaseUrl) : undefined
      const key = thirdParty ? `${engine}:api:${gateway?.key ?? session.id}` : `${engine}:official:${normalized}`
      const existing = accounts.get(key)
      if (existing) { existing.sessionCount++; continue }
      const supported = engine === 'claude' || engine === 'codex'
      accounts.set(key, {
        key, billing: thirdParty ? 'metered' : supported ? 'subscription' : 'unsupported', engine, label,
        account: thirdParty ? gateway?.label ?? 'API 账号' : home.split(/[\\/]/).filter(Boolean).at(-1) || '默认官方账号',
        sessionId: session.id, current: session.id === currentId, sessionCount: 1,
        queryable: !thirdParty && supported,
        reason: thirdParty ? 'API 计费不提供订阅窗口' : !supported ? '此引擎尚无已核验的对应额度接口' : undefined,
      })
    }
    if (!accounts.size) rows.push({ key: `${engine}:none`, billing: 'unbound', engine, label, account: '未绑定会话账号', current: false, sessionCount: 0, queryable: false, reason: '请先为该引擎建立会话' })
    else rows.push(...accounts.values())
  }
  return rows.sort((a, b) => Number(b.current) - Number(a.current))
}

function gatewaySource(value?: string | null) {
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return undefined
    return { key: url.origin + url.pathname.replace(/\/+$/, ''), label: url.host }
  } catch { return undefined }
}

function normalizeHome(home: string): string {
  const source = home.trim().replaceAll('\\', '/').replace(/\/+$/, '')
  return /^[a-z]:\//i.test(source) ? source.toLowerCase() : source
}
