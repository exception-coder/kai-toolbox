import { Layers } from 'lucide-react'

export function SessionMultiEngineBadge({ multiEngine }: { multiEngine?: boolean }) {
  if (!multiEngine) return null

  return (
    <span
      title="可在同一会话中切换引擎"
      className="inline-flex shrink-0 items-center gap-0.5 rounded bg-[var(--color-primary)]/10 px-1 py-0.5 text-[10px] font-medium text-[var(--color-primary)]"
    >
      <Layers aria-hidden="true" className="size-3" />多引擎
    </span>
  )
}
