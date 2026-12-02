import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'

vi.mock('@/lib/auth', () => ({
  emitSessionExpired: vi.fn(),
  ensureFreshToken: vi.fn().mockResolvedValue(undefined),
  withAuthToken: (path: string) => path,
}))

import { confirmQueueAndContinue, dispatchQueuedMessage, listQueuedMessages, stopQueuedMessage, pauseQueuedMessage } from './api'

afterEach(() => { vi.unstubAllGlobals(); localStorage.clear() })

const commands = [
  { name: '终止询问', run: () => stopQueuedMessage('session/one', 'message/one'), path: '/api/claude-chat/sessions/session%2Fone/queue/message%2Fone/stop' },
  { name: '暂停核对', run: () => pauseQueuedMessage('session/one', 'message/one'), path: '/api/claude-chat/sessions/session%2Fone/queue/message%2Fone/pause' },
  { name: '确认继续', run: () => confirmQueueAndContinue('session/one', 'message/one'), path: '/api/claude-chat/sessions/session%2Fone/queue/confirm', body: JSON.stringify({ expectedMessageId: 'message/one' }) },
  { name: '立即发送', run: () => dispatchQueuedMessage('session/one', 'message/one'), path: '/api/claude-chat/sessions/session%2Fone/queue/message%2Fone/dispatch' },
]

describe('队列命令 HTTP 返回约定', () => {
  it.each(commands)('$name：202 空响应表示已受理，不误报 JSON 解析失败或重复发请求', async ({ run, path, body }) => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(run()).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ method: 'POST', ...(body ? { body } : {}) }))
  })

  it.each(commands)('$name：真实拒绝仍保留错误状态与原因', async ({ run }) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ message: '当前用户不能访问该会话' }), {
      status: 403, headers: { 'Content-Type': 'application/json' },
    })))
    await expect(run()).rejects.toMatchObject({ status: 403, message: '当前用户不能访问该会话' } satisfies Partial<ApiError>)
  })

  it('共享附件仅显示摘要，有可读路径的原会话图片可恢复预览', async () => {
    const attachments = [
      { name: '共享截图.png', path: null, mime: 'image/png' },
      { name: '原会话截图.png', path: '/session/shot.png', mime: 'image/png' },
    ]
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json([{ attachments }])))
    const [message] = await listQueuedMessages('session')
    expect(message.attachments).toEqual([
      { ...attachments[0], path: '', url: undefined },
      { ...attachments[1], url: '/api/claude-chat/attachments/file?path=%2Fsession%2Fshot.png' },
    ])
  })

  it('需要 JSON 的队列查询遇到空响应仍报错，不全局吞掉无效返回', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })))
    await expect(listQueuedMessages('session')).rejects.toBeInstanceOf(SyntaxError)
  })
})
