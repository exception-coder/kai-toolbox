import { useEffect, useMemo, useRef, useState } from 'react'
import DOMPurify from 'dompurify'
import { Marked, Renderer } from 'marked'
import { authFetch } from '@/lib/api'

const renderer = new Renderer()
renderer.html = () => ''
renderer.image = ({ href, text }) => `<span data-document-image="${encodeURIComponent(href)}" data-image-label="${encodeURIComponent(text)}"></span>`
const parser = new Marked({ renderer })

function renderDocument(markdown: string) {
  const body = document.createElement('div')
  body.append(DOMPurify.sanitize(parser.parse(markdown, { async: false }), {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['a', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote',
      'pre', 'code', 'strong', 'em', 'del', 'hr', 'br', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span'],
    ALLOWED_ATTR: ['href', 'title', 'data-document-image', 'data-image-label'],
  }))
  const outline = [...body.querySelectorAll('h1,h2,h3,h4,h5,h6')].flatMap((heading, index) => {
    const label = heading.textContent?.trim()
    if (!label) return []
    const id = `feishu-section-${index}`
    heading.id = id
    heading.setAttribute('tabindex', '-1')
    return [{ id, label, level: Number(heading.tagName.slice(1)) }]
  })
  return { html: body.innerHTML, outline }
}

export function FeishuDocumentBody({ markdown, source, id }: {
  markdown: string
  source: 'local' | 'cloud'
  id: string
}) {
  const bodyRef = useRef<HTMLDivElement>(null)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const { html, outline } = useMemo(() => renderDocument(markdown), [markdown])
  const markup = useMemo(() => ({ __html: html }), [html])

  useEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const abort = new AbortController()
    const objectUrls: string[] = []
    const load = async (element: HTMLElement) => {
      try {
        const href = decodeURIComponent(element.dataset.documentImage ?? '')
        const label = decodeURIComponent(element.dataset.imageLabel ?? '') || '文档图片'
        const marker = '#feishu-image-'
        const asset = source === 'cloud' ? (href.startsWith(marker) ? href.slice(marker.length) : '') : href
        if (!asset || (source === 'local' && /^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(asset))) throw new Error('Invalid image')
        const result = await authFetch('/claude-chat/feishu-library/image?' + new URLSearchParams({ source, id, asset }), { signal: abort.signal })
        if (!result.ok) throw new Error('Image unavailable')
        const blob = await result.blob()
        if (abort.signal.aborted) return
        const url = URL.createObjectURL(blob)
        objectUrls.push(url)
        const image = document.createElement('img')
        image.alt = label
        image.src = url
        element.replaceChildren(image)
      } catch {
        if (!abort.signal.aborted) element.textContent = '图片暂不可用，可刷新后重试'
      }
    }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        observer?.unobserve(entry.target)
        void load(entry.target as HTMLElement)
      }
    }, { rootMargin: '200px' })
    for (const element of body.querySelectorAll<HTMLElement>('[data-document-image]')) {
      element.textContent = '正在读取图片…'
      if (observer) observer.observe(element)
      else void load(element)
    }
    return () => {
      abort.abort()
      observer?.disconnect()
      objectUrls.forEach(url => URL.revokeObjectURL(url))
    }
  }, [markup, source, id])

  const minLevel = Math.min(...outline.map(section => section.level))
  return <>
    {outline.length > 0 && <div className="mb-5">
      <button type="button" aria-expanded={outlineOpen} onClick={() => setOutlineOpen(value => !value)}
        className="min-h-11 rounded border px-3 text-sm font-medium">文档大纲 · {outline.length} 节</button>
      {outlineOpen && <nav aria-label="文档大纲" className="mt-2 max-h-60 overflow-auto border-l pl-2">
        {outline.map(section => <button key={section.id} type="button"
          className="block min-h-10 w-full break-words pr-2 text-left text-sm hover:bg-[var(--color-muted)]"
          style={{ paddingInlineStart: Math.min(3, section.level - minLevel) * 12 + 8 }}
          onClick={() => {
            const heading = bodyRef.current?.querySelector<HTMLElement>(`#${section.id}`)
            heading?.focus({ preventScroll: true })
            heading?.scrollIntoView({ block: 'start' })
          }}>{section.label}</button>)}
      </nav>}
    </div>}
    <div ref={bodyRef} className="feishu-document-body markdown-body min-w-0 break-words text-sm leading-relaxed"
      dangerouslySetInnerHTML={markup}
      onClick={event => {
        const link = event.target instanceof Element ? event.target.closest('a') : null
        if (!link) return
        event.preventDefault()
        const href = link.getAttribute('href')
        if (href && /^https?:\/\//i.test(href)) window.open(href, '_blank', 'noopener,noreferrer')
      }} />
  </>
}
