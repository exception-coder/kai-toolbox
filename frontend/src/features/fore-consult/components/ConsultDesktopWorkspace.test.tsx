import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ConsultDesktopHeader, readContinuationReference } from './ConsultDesktopWorkspace'

afterEach(() => { cleanup(); vi.useRealTimers() })

it('reads only a well-shaped durable source reference', () => {
  expect(readContinuationReference('{bad')).toBeNull()
  expect(readContinuationReference('{"continuation":{"sourceSessionId":1}}')).toBeNull()
  expect(readContinuationReference(JSON.stringify({ continuation: { sourceSessionId: 'old', sourceTitle: '库存', excerptTurnCount: 3 } })))
    .toEqual({ sourceSessionId: 'old', sourceTitle: '库存', excerptTurnCount: 3 })
})

it('keeps primary actions in the header and exposes the selected graph state', () => {
  const props = { disabled: false, graphOpen: false, toolsOpen: false, onNew: vi.fn(), onHistory: vi.fn(), onGraph: vi.fn(), onTools: vi.fn() }
  const view = render(<ConsultDesktopHeader {...props} />)
  expect(screen.getAllByRole('button')).toHaveLength(4)
  fireEvent.click(screen.getByRole('button', { name: '新建咨询' }))
  fireEvent.click(screen.getByRole('button', { name: '历史咨询' }))
  fireEvent.click(screen.getByRole('button', { name: '系统图谱', pressed: false }))
  fireEvent.click(screen.getByRole('button', { name: '更多咨询设置', expanded: false }))
  for (const callback of [props.onNew, props.onHistory, props.onGraph, props.onTools]) expect(callback).toHaveBeenCalledOnce()
  view.rerender(<ConsultDesktopHeader {...props} graphOpen toolsOpen />)
  expect(screen.getByRole('button', { name: '系统图谱', pressed: true })).toBeVisible()
  expect(screen.getByRole('button', { name: '更多咨询设置', expanded: true })).toBeVisible()
})

it('keeps the recent-session toggle focused and distinct from full history', () => {
  const props = { disabled: false, graphOpen: false, toolsOpen: false, onNew: vi.fn(), onHistory: vi.fn(), onGraph: vi.fn(), onTools: vi.fn(), onTimelineToggle: vi.fn() }
  const view = render(<ConsultDesktopHeader {...props} timelineOpen />)
  const toggle = screen.getByRole('button', { name: '最近会话侧栏', expanded: true })
  expect(toggle).toHaveAttribute('aria-controls', 'fc-consult-timeline')
  toggle.focus()
  fireEvent.click(toggle)
  expect(props.onTimelineToggle).toHaveBeenCalledOnce()
  view.rerender(<ConsultDesktopHeader {...props} timelineOpen={false} />)
  expect(screen.getByRole('button', { name: '最近会话侧栏', expanded: false })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: '历史咨询' }))
  expect(props.onHistory).toHaveBeenCalledOnce()
})
