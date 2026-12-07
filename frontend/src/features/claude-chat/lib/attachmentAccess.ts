import { withAuthToken } from '@/lib/auth'
import type { MsgAttachment } from '../types'

export function storedMessageAttachment(name: string, path: string, mime?: string | null): MsgAttachment {
  const ext = name.match(/\.(jpe?g|png|gif|webp|bmp|svg|ico)$/i)?.[1].toLowerCase()
  const imageMime = ext ? `image/${ext === 'jpg' ? 'jpeg' : ext}` : undefined
  const type = (!mime || mime === 'application/octet-stream') && imageMime ? imageMime : mime || undefined
  return { name, path, mime: type, url: type?.startsWith('image/')
    ? `/api/claude-chat/attachments/file?path=${encodeURIComponent(path)}` : undefined }
}

/** Attach credentials only when requesting a same-origin session attachment. */
export function attachmentRequestUrl(url: string): string {
  const discussionImage = /^\/api\/claude-chat\/shared-sessions\/[^/]+\/discussion\/\d+\/images\/att_[a-zA-Z0-9-]+$/.test(url)
  return url.startsWith('/api/claude-chat/attachments/file?') || discussionImage ? withAuthToken(url) : url
}
