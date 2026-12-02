import { useState } from 'react'

/** A missing file should leave its name visible in the conversation. */
export function ConsultAttachmentThumbnail({ name, src, onOpen, className }: {
  name: string; src: string; onOpen: (src: string) => void; className: string
}) {
  const [failedSrc, setFailedSrc] = useState<string>()
  if (failedSrc === src) return <span className="text-xs text-slate-600">{name} · 图片暂时无法读取</span>
  return <button type="button" aria-label={`预览 ${name}`} onClick={() => onOpen(src)}>
    <img src={src} alt={name} onError={() => setFailedSrc(src)}
      className={`${className} cursor-zoom-in rounded-lg border border-slate-200 object-cover transition-transform hover:scale-[1.03]`} />
  </button>
}
