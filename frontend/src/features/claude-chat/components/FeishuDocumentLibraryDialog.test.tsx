// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { http } from '@/lib/api'
import { copyTextToClipboard } from '../lib/clipboard'
import { FeishuDocumentLibraryDialog } from './FeishuDocumentLibraryDialog'

vi.mock('@/lib/api', () => ({ http: vi.fn(), authFetch: vi.fn() }))
vi.mock('../lib/clipboard', () => ({ copyTextToClipboard: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('copies the selected original link and adds the same URL to the draft on request', async () => {
  const original = 'https://tenant.feishu.cn/docx/document'
  vi.mocked(http)
    .mockResolvedValueOnce({ entries: [{ id: 'doc.ref', name: '开发者首页', directory: false, url: original }], nextPage: null })
    .mockResolvedValueOnce({ markdown: '正文', omittedBlocks: false })
  vi.mocked(copyTextToClipboard).mockResolvedValue(undefined)
  const addToDraft = vi.fn()
  render(<QueryClientProvider client={new QueryClient()}>
    <FeishuDocumentLibraryDialog userId={1} close={vi.fn()} returnFocus={vi.fn()} addToDraft={addToDraft} />
  </QueryClientProvider>)

  screen.getByText('飞书技术文档').closest('details')!.open = true
  fireEvent.click(await screen.findByRole('button', { name: '开发者首页' }))
  fireEvent.click(screen.getByRole('button', { name: '复制链接' }))
  expect(await screen.findByText('链接已复制')).toBeInTheDocument()
  expect(copyTextToClipboard).toHaveBeenCalledWith(original)
  expect(addToDraft).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '链接加入输入框' }))
  expect(addToDraft).toHaveBeenCalledWith(original)
})
