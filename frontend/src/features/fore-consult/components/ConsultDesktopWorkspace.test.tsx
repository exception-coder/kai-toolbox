import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ConsultDesktopHeader, ConsultDayReminder, isPreviousConsultDay, readContinuationReference } from './ConsultDesktopWorkspace'

afterEach(() => { cleanup(); vi.useRealTimers() })

it('uses Beijing calendar midnight, not elapsed 24 hours or UTC', () => {
  expect(isPreviousConsultDay(Date.parse('2026-10-18T15:59:00Z'), Date.parse('2026-10-18T16:01:00Z'))).toBe(true)
  expect(isPreviousConsultDay(Date.parse('2026-10-18T17:00:00Z'), Date.parse('2026-10-19T01:00:00Z'))).toBe(false)
  expect(isPreviousConsultDay(0)).toBe(false)
})

it('notices midnight and allows unchanged continuation without starting or archiving', () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-10-18T15:59:30Z'))
  const onNew = vi.fn(), onExtend = vi.fn()
  render(<ConsultDayReminder session={{ sessionId: 'one', createdAt: Date.now() }} disabled={false} onNew={onNew} onExtend={onExtend} />)
  expect(screen.queryByRole('complementary')).toBeNull()
  act(() => vi.advanceTimersByTime(60_000))
  expect(screen.getByRole('complementary', { name: '跨天咨询提醒' })).toBeVisible()
  fireEvent.click(screen.getByText(/跨天咨询选项/))
  fireEvent.click(screen.getByRole('button', { name: '带上旧内容新建' })); expect(onExtend).toHaveBeenCalledOnce()
  fireEvent.click(screen.getByRole('button', { name: '继续当前对话' }))
  expect(screen.queryByRole('complementary')).toBeNull(); expect(onNew).not.toHaveBeenCalled()
})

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
