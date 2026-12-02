export interface GraphPoint { x: number; y: number }
export interface GraphView extends GraphPoint { scale: number }

/** Side ports keep lines away from the label area below each circle. Opposing nodes bypass Forge. */
export function mobileGraphEdge(a: GraphPoint, b: GraphPoint): string {
  const { p0, p1, p2, p3 } = edgeControlPoints(a, b)
  return `M ${p0.x} ${p0.y} C ${p1.x} ${p1.y} ${p2.x} ${p2.y} ${p3.x} ${p3.y}`
}

/** Exact cubic Bezier midpoint (t = 0.5) so relation labels sit cleanly on desktop edges. */
export function mobileGraphEdgeMidpoint(a: GraphPoint, b: GraphPoint): GraphPoint {
  const { p0, p1, p2, p3 } = edgeControlPoints(a, b)
  return {
    x: 0.125 * p0.x + 0.375 * p1.x + 0.375 * p2.x + 0.125 * p3.x,
    y: 0.125 * p0.y + 0.375 * p1.y + 0.375 * p2.y + 0.125 * p3.y,
  }
}

function edgeControlPoints(a: GraphPoint, b: GraphPoint) {
  const dx = b.x - a.x, dy = b.y - a.y
  const opposite = Math.hypot((a.x + b.x) / 2, (a.y + b.y) / 2) < 75
  if (opposite && Math.abs(dx) > Math.abs(dy)) {
    const y = Math.min(a.y, b.y) - 90
    return {
      p0: { x: a.x, y: a.y - 32 },
      p1: { x: a.x, y },
      p2: { x: b.x, y },
      p3: { x: b.x, y: b.y - 36 },
    }
  }
  const startSide = opposite ? (dy > 0 ? -1 : 1) : (dx > 0 ? 1 : -1)
  const endSide = opposite ? startSide : -startSide
  return {
    p0: { x: a.x + startSide * 32, y: a.y },
    p1: { x: a.x + startSide * 120, y: a.y },
    p2: { x: b.x + endSide * 120, y: b.y },
    p3: { x: b.x + endSide * 36, y: b.y },
  }
}

/** Desktop quadratic curve: radiates cleanly from node edges, splits bidirectional pairs, and curves around Forge. */
export function desktopGraphEdge(a: GraphPoint, b: GraphPoint, bidirectional: boolean): { path: string; mid: GraphPoint } {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const dist = Math.hypot(dx, dy) || 1
  const ux = dx / dist
  const uy = dy / dist
  const pad = 42
  const p0 = { x: a.x + ux * pad, y: a.y + uy * pad }
  const p1 = { x: b.x - ux * (pad + 4), y: b.y - uy * (pad + 4) }

  // Unit normal perpendicular to a -> b
  const nx = -uy
  const ny = ux
  const mx = (p0.x + p1.x) / 2
  const my = (p0.y + p1.y) / 2
  const nearCenter = Math.hypot(mx, my) < 70

  let bend: number
  if (bidirectional) {
    bend = nearCenter ? 54 : 36
  } else if (nearCenter) {
    bend = 64
  } else {
    // Curve gently outward away from the central Forge core
    const outward = mx * nx + my * ny >= 0 ? 1 : -1
    bend = outward * 24
  }

  const cx = mx + nx * bend
  const cy = my + ny * bend
  return {
    path: `M ${p0.x} ${p0.y} Q ${cx} ${cy} ${p1.x} ${p1.y}`,
    mid: {
      x: 0.25 * p0.x + 0.5 * cx + 0.25 * p1.x,
      y: 0.25 * p0.y + 0.5 * cy + 0.25 * p1.y,
    },
  }
}

/** Logical pixels: node circles and labels have room of their own, independent of phone aspect ratio. */
export function mobileGraphLayout(names: string[], desktop = false) {
  const positions = new Map<string, GraphPoint>()
  let offset = 0
  let ring = 0
  while (offset < names.length) {
    const count = Math.min(names.length - offset, 6 + ring * 4)
    const radius = (desktop ? 168 : 118) + ring * (desktop ? 136 : 112)
    for (let index = 0; index < count; index++) {
      const angle = -Math.PI / 2 + index * Math.PI * 2 / count
      positions.set(names[offset + index], { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius })
    }
    offset += count
    ring++
  }
  const points = [{ x: 0, y: 0 }, ...positions.values()]
  const padX = desktop ? 76 : 54
  const bounds = {
    left: Math.min(...points.map(p => p.x)) - padX,
    right: Math.max(...points.map(p => p.x)) + padX,
    top: Math.min(...points.map(p => p.y)) - (desktop ? 52 : 36),
    bottom: Math.max(...points.map(p => p.y)) + (desktop ? 92 : 76),
  }
  return { positions, bounds }
}

export function fitMobileGraph(bounds: ReturnType<typeof mobileGraphLayout>['bounds'], width: number, height: number, maxScale = 1): GraphView {
  const scale = Math.min(maxScale, Math.max(1, width - 40) / (bounds.right - bounds.left), Math.max(1, height - 40) / (bounds.bottom - bounds.top))
  return { scale, x: width / 2 - (bounds.left + bounds.right) / 2 * scale, y: height / 2 - (bounds.top + bounds.bottom) / 2 * scale }
}

/** Keep the world point under the gesture midpoint fixed while zooming. */
export function zoomMobileGraph(view: GraphView, from: GraphPoint, to: GraphPoint, ratio: number): GraphView {
  const scale = Math.max(0.25, Math.min(3, view.scale * ratio))
  return { scale, x: to.x - (from.x - view.x) * scale / view.scale, y: to.y - (from.y - view.y) * scale / view.scale }
}
