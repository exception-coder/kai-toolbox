import { beforeEach, expect, it, vi } from 'vitest'
import { http } from '@/lib/api'
import { checkConsultFiles, oversizedConsultPaste } from './consultAttachmentPolicy'
vi.mock('@/lib/api', () => ({ http: vi.fn() }))
beforeEach(() => vi.resetAllMocks())

it('uses fresh server limits before staging files and retains acceptable files in a mixed batch', async () => {
  const small = new File(['small'], 'small.html')
  const large = new File(['large data'], 'large.html')
  vi.mocked(http).mockResolvedValueOnce({ effectiveUploadBytes: 6 }).mockResolvedValueOnce({ effectiveUploadBytes: 20 })
  const first = await checkConsultFiles([small, large])
  expect(first.files).toEqual([small]); expect(first.notice).toContain('large.html')
  expect((await checkConsultFiles([large])).files).toEqual([large])
  expect(http).toHaveBeenCalledTimes(2)
})

it('does not stage files when the policy cannot be obtained', async () => {
  vi.mocked(http).mockRejectedValue(new Error('offline'))
  await expect(checkConsultFiles([new File(['a'], 'a.txt')])).rejects.toThrow('offline')
})

it('stages paste contents as a Markdown file only when they exceed the question budget', () => {
  const markdown = '# 标题\n' + '字'.repeat(3994)
  const clipboard = { getData: (type: string) => type === 'text/markdown' ? markdown : '' } as DataTransfer
  expect(oversizedConsultPaste(clipboard, '')).toBeNull()
  const file = oversizedConsultPaste(clipboard, '请核对')
  expect(file?.name).toBe('粘贴的文本.md')
  expect(file?.type).toBe('text/markdown')
  expect(file?.size).toBe(new TextEncoder().encode(markdown).length)
})
