import { createRef, useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { ConsultUpgradeNotice } from './ConsultUpgradeNotice'
import { CONSULT_UPGRADE_NOTES } from '../data/upgradeNotes'

afterEach(cleanup)

it('opens updates on demand, retains the draft, and returns focus to navigation', async () => {
  function Workspace() {
    const [open, setOpen] = useState(false)
    const trigger = createRef<HTMLButtonElement>()
    return <><button ref={trigger} onClick={() => setOpen(true)}>更多</button><textarea aria-label="提问草稿" defaultValue="继续查订单" />
      <ConsultUpgradeNotice open={open} onOpenChange={setOpen} fallbackFocusRef={trigger} /></>
  }
  render(<Workspace />)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  const trigger = screen.getByRole('button', { name: '更多' })
  fireEvent.click(trigger)
  const drawer = await screen.findByRole('dialog', { name: '近期升级' })
  expect(within(drawer).getAllByRole('listitem')).toHaveLength(CONSULT_UPGRADE_NOTES.length)
  fireEvent.keyDown(drawer, { key: 'Escape' })
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(screen.getByRole('textbox')).toHaveValue('继续查订单')
})

it('sorts complete history without changing the original order', () => {
  const notes = ['2026-11-01', '2026-12-01'].map(date => ({ id: date, date, title: date, summary: '说明' }))
  const view = render(<ConsultUpgradeNotice notices={notes} open onOpenChange={() => {}} />)
  expect(screen.getAllByRole('listitem').map(item => within(item).getByRole('heading').textContent)).toEqual(['2026-12-01', '2026-11-01'])
  expect(notes[0].date).toBe('2026-11-01')
  view.rerender(<ConsultUpgradeNotice notices={[]} open onOpenChange={() => {}} />)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
