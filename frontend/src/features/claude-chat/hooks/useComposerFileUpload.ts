import { useEffect, useRef, useState } from 'react'
import { uploadAttachment } from '../api'
import { reserveDraftAttachmentSlots, useDraftAttachments, useDraftAttachmentUploads } from '../lib/attachmentDraftPref'

/** 各输入视图共用原上传接口与会话草稿，先预留名额，再逐个上传。 */
export function useComposerFileUpload({ sessionId, disabled, limit, draftKey = sessionId, imageOnly = false }: {
  sessionId?: string | null; disabled: boolean; limit: number; draftKey?: string | null; imageOnly?: boolean
}) {
  const [, setAttachments] = useDraftAttachments(draftKey)
  const [, setUploading] = useDraftAttachmentUploads(draftKey)
  const [error, setError] = useState<string | null>(null)
  const activeDraft = useRef(draftKey)
  activeDraft.current = draftKey
  useEffect(() => { setError(null) }, [draftKey])

  async function uploadFiles(files: FileList | readonly File[] | null) {
    if (!files?.length) return
    if (!sessionId || !draftKey || disabled) { setError('当前会话暂不可上传附件，请恢复会话后重试'); return }
    const selected = Array.from(files).filter(file => !imageOnly
      || /^image\/(png|jpeg|gif|webp)$/i.test(file.type) || !file.type && /\.(png|jpe?g|gif|webp)$/i.test(file.name))
    const count = reserveDraftAttachmentSlots(draftKey, selected.length, limit)
    const notices = [
      selected.length < files.length && '仅支持 PNG、JPEG、GIF 和 WebP 图片',
      count < selected.length && `每条消息最多 ${limit} 个附件，超出部分未上传，请移除附件或分批发送`,
    ].filter(Boolean)
    setError(notices.length ? notices.join('。') : null)
    for (const file of selected.slice(0, count)) {
      try {
        const attachment = await uploadAttachment(sessionId, file)
        const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined
        setAttachments(current => [...current, { ...attachment, previewUrl }])
      } catch (failure) {
        if (activeDraft.current === draftKey) setError(current => [current,
          `${file.name}：${failure instanceof Error ? failure.message : '附件上传失败'}`].filter(Boolean).join('；'))
      } finally {
        setUploading(current => current - 1)
      }
    }
  }

  return { uploadFiles, error, clearError: () => setError(null) }
}
