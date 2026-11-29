// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { authFetch } from '@/lib/api'
import { FeishuDocumentBody } from './FeishuDocumentBody'

vi.mock('@/lib/api', () => ({ authFetch: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('generates an outline using headings and jumps to the selected section', () => {
  render(<FeishuDocumentBody source="local" id="doc.md" markdown={'# 概览\n\n## 安装\n\n### 验证'} />)
  fireEvent.click(screen.getByRole('button', { name: '文档大纲 · 3 节' }))
  const heading = screen.getByRole('heading', { name: '验证' })
  const scroll = vi.fn()
  heading.scrollIntoView = scroll
  fireEvent.click(screen.getByRole('button', { name: '验证' }))
  expect(document.activeElement).toBe(heading)
  expect(scroll).toHaveBeenCalledWith({ block: 'start' })
})

it('reads inline media through authenticated Forge requests and skips remote image URLs', async () => {
  vi.mocked(authFetch).mockResolvedValue(new Response(null, { status: 403 }))
  render(<FeishuDocumentBody source="cloud" id="doc.reference"
    markdown={'![原位图片](#feishu-image-media.reference)\n\n![外链](https://example.test/untrusted.png)'} />)
  await waitFor(() => expect(screen.getAllByText('图片暂不可用，可刷新后重试')).toHaveLength(2))
  expect(authFetch).toHaveBeenCalledTimes(1)
  expect(authFetch).toHaveBeenCalledWith(
    '/claude-chat/feishu-library/image?source=cloud&id=doc.reference&asset=media.reference',
    { signal: expect.any(AbortSignal) },
  )
})
