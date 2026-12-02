import { useMemo, useRef, useState, type PointerEvent } from 'react'

type Mode = 'focus' | 'split' | 'explore'
type Layout = { mode: Mode; percent: number }
const defaults: Layout = { mode: 'focus', percent: 65 }
const min = 45, max = 75
const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)))

function readLayout(key: string | null): Layout {
  try {
    const saved = key && JSON.parse(localStorage.getItem(key) ?? 'null')
    if (saved && ['focus', 'split', 'explore'].includes(saved.mode) && Number.isFinite(saved.percent)) {
      return { mode: saved.mode, percent: clamp(saved.percent) }
    }
  } catch { /* Storage can be disabled or contain an older preference. */ }
  return defaults
}

export function useConsultDesktopLayout(userId?: number | null) {
  const key = userId == null ? null : `forge:consult:layout:${userId}`
  const saved = useMemo(() => readLayout(key), [key])
  const [local, setLocal] = useState<{ key: string | null; layout: Layout } | null>(null)
  const layout = local?.key === key ? local.layout : saved
  const changeLayout = (patch: Partial<Layout>) => {
    const next = { ...layout, ...patch }
    setLocal({ key, layout: next })
    try { if (key) localStorage.setItem(key, JSON.stringify(next)) } catch { /* Current view remains usable. */ }
  }
  return { ...layout, changeLayout }
}

export function ConsultWorkspaceSplit({ percent, onChange }: { percent: number; onChange: (value: number) => void }) {
  const dragging = useRef<number | null>(null)
  const position = (event: PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.parentElement!.getBoundingClientRect()
    return rect.width ? clamp((event.clientX - rect.left) * 100 / rect.width) : percent
  }
  return <div className="fc-workspace-split" role="separator" aria-label="调整咨询与图谱宽度"
    aria-orientation="vertical" aria-valuenow={percent} aria-valuemin={min} aria-valuemax={max}
    aria-valuetext={`咨询区占 ${percent}%`} tabIndex={0}
    onPointerDown={event => {
      if (event.button !== 0 || dragging.current !== null) return
      event.currentTarget.setPointerCapture(event.pointerId)
      dragging.current = event.pointerId
    }}
    onPointerMove={event => {
      if (event.pointerId === dragging.current) event.currentTarget.parentElement!.style.setProperty('--fc-chat-width', position(event) + '%')
    }}
    onPointerUp={event => {
      if (event.pointerId !== dragging.current) return
      dragging.current = null
      const value = position(event)
      event.currentTarget.parentElement!.style.setProperty('--fc-chat-width', value + '%')
      onChange(value)
    }}
    onLostPointerCapture={event => {
      if (event.pointerId !== dragging.current) return
      dragging.current = null
      event.currentTarget.parentElement!.style.setProperty('--fc-chat-width', percent + '%')
    }}
    onKeyDown={event => {
      const value = { ArrowLeft: percent - 5, ArrowRight: percent + 5, Home: min, End: max }[event.key]
      if (value === undefined) return
      event.preventDefault()
      onChange(clamp(value))
    }}
    onDoubleClick={() => onChange(defaults.percent)}
  />
}
