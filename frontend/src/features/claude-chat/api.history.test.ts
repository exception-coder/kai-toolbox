import { afterEach, expect, it, vi } from 'vitest'
import { http } from '@/lib/api'
import { loadMessages } from './api'

vi.mock('@/lib/api', () => ({ http: vi.fn() }))
vi.mock('@/lib/vibeEntryDiagnostics', () => ({ reportVibeEntry: vi.fn() }))
afterEach(() => vi.resetAllMocks())

it('reads a registered session before its native handle is available', async () => {
  vi.mocked(http).mockResolvedValue({ items: [], nextBefore: null })
  await loadMessages(null, '', null, 30, 'logical')
  expect(vi.mocked(http).mock.calls[0][0]).toBe('/claude-chat/history/sessions/logical/messages?pagination=cursor&limit=30&sessionId=logical')
  await expect(loadMessages(null, '', null)).rejects.toThrow('会话 ID')
  expect(http).toHaveBeenCalledTimes(1)
})

it('opts into byte cursors and passes opaque continuation without converting it into an index', async () => {
  vi.mocked(http).mockResolvedValue({ items: [], nextBefore: null, nextCursor: 'opaque-cursor' })
  expect((await loadMessages('native', 'D:/project', null, 30, 'logical')).nextBefore).toBe('opaque-cursor')
  expect(vi.mocked(http).mock.calls[0][0]).toContain('pagination=cursor')
  expect(vi.mocked(http).mock.calls[0][0]).toContain('sessionId=logical')
  await loadMessages('native', 'D:/project', 'opaque-cursor', 30, 'logical')
  expect(vi.mocked(http).mock.calls[1][0]).toContain('cursor=opaque-cursor')
  expect(vi.mocked(http).mock.calls[1][0]).not.toContain('before=')
})

it('continues supporting old server and non-Codex integer pages', async () => {
  vi.mocked(http).mockResolvedValue({ items: [], nextBefore: 30 })
  expect((await loadMessages('native', '', null)).nextBefore).toBe(30)
  await loadMessages('native', '', 30)
  expect(vi.mocked(http).mock.calls[1][0]).toContain('before=30')
})

it('hydrates journal and native attachments without persisting preview credentials', async () => {
  vi.mocked(http).mockResolvedValue({ items: [
    { kind: 'user', id: '1', text: '检查图片', attachments: [
      { name: 'image', path: 'folder/first', mime: 'image/jpeg' },
      { name: 'list.csv', path: 'folder/list.csv', mime: 'text/csv' },
    ] },
    { kind: 'user', id: '2', text: '补图\n\n[附件] 用户上传了以下文件：\n- 同名.png → folder/2.png' },
  ] })
  const { items } = await loadMessages('native', '', null, 30, 'logical')
  expect(items[0]).toMatchObject({ attachments: [
    { path: 'folder/first', url: '/api/claude-chat/attachments/file?path=folder%2Ffirst' },
    { name: 'list.csv', path: 'folder/list.csv', url: undefined },
  ] })
  expect(items[1]).toMatchObject({ text: '补图', attachments: [
    { name: '同名.png', path: 'folder/2.png', url: '/api/claude-chat/attachments/file?path=folder%2F2.png' },
  ] })
})
