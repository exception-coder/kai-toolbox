import { Layers } from 'lucide-react'
import type { ClaudeChatSessionView } from '../types'
import { EngineIcon } from './EngineIcon'
import { engineDisplayName } from './chatStatus'

export function SessionEngineIcons({ session }: {
  session: Pick<ClaudeChatSessionView, 'engine' | 'providerKind' | 'live' | 'multiEngine' | 'successfulEngines'>
}) {
  const engine = session.engine ?? 'claude'
  if (!session.multiEngine) {
    return (
      <span aria-hidden="true" title={engineDisplayName(engine, session.providerKind)} className="-order-2 inline-flex shrink-0">
        <EngineIcon engine={engine} thirdParty={session.providerKind === 'thirdParty'} className="size-3.5" muted={!session.live} />
      </span>
    )
  }

  const successfulEngines = session.successfulEngines ?? []
  const description = successfulEngines.length > 0
    ? `已成功运行：${successfulEngines.map(id => engineDisplayName(id)).join('、')}`
    : '暂无可核实的引擎成功记录'

  return (
    <span role="img" aria-label={description} title={description} className="-order-2 inline-flex shrink-0">
      {successfulEngines.length === 0 && <Layers aria-hidden="true" className="size-3.5 text-[var(--color-muted-foreground)]" />}
      <span aria-hidden="true" className="inline-flex -space-x-1">
        {successfulEngines.map(id => (
          <span key={id} className="relative inline-flex rounded-full bg-[var(--color-background)] p-0.5 ring-1 ring-[var(--color-border)]">
            <EngineIcon engine={id} className="size-3.5" />
          </span>
        ))}
      </span>
    </span>
  )
}
