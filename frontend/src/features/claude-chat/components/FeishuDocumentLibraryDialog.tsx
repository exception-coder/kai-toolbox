import { useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { ArrowLeft, Copy, ExternalLink, FileText, Folder, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { http } from '@/lib/api'
import { useFullscreenPortalContainer } from '@/lib/fullscreen-portal'
import { copyTextToClipboard } from '../lib/clipboard'
import { FeishuDocumentBody } from './FeishuDocumentBody'
import '../styles/feishu-document.css'

const library = '/claude-chat/feishu-library'
type Source = 'cloud' | 'local'
type Entry = { id: string; name: string; directory: boolean; url?: string }
type Selection = Entry & { source: Source }
type Page = { entries: Entry[]; nextPage: string | null }
type Document = { markdown: string; omittedBlocks: boolean; localPath?: string }

function originalDocumentUrl(entry: Selection): string | undefined {
  if (entry.source !== 'cloud' || !entry.url) return
  try {
    const url = new URL(entry.url)
    if (url.protocol === 'https:' && /(^|\.)feishu\.cn$/i.test(url.hostname) && !url.username && !url.password) {
      return url.href
    }
  } catch { /* The document can still be read when the upstream URL is invalid. */ }
}

function CloudDocumentActions({ url, addToDraft }: { url: string; addToDraft?: (text: string) => void }) {
  const [feedback, setFeedback] = useState<'copied' | 'error' | null>(null)
  async function copyLink() {
    try {
      await copyTextToClipboard(url)
      setFeedback('copied')
    } catch {
      setFeedback('error')
    }
  }
  return <>
    <div className="mb-3 flex flex-wrap items-center gap-1">
      <Button variant="outline" className="min-h-11 gap-1.5" onClick={() => void copyLink()}>
        <Copy aria-hidden className="size-4" />复制链接
      </Button>
      {addToDraft && <Button variant="ghost" className="min-h-11 gap-1.5" onClick={() => addToDraft(url)}>
        <Plus aria-hidden className="size-4" />链接加入输入框
      </Button>}
      <Button asChild variant="ghost" className="min-h-11 gap-1.5">
        <a href={url} target="_blank" rel="noopener noreferrer"><ExternalLink aria-hidden className="size-4" />在飞书打开</a>
      </Button>
    </div>
    {feedback && <p role="status" className="mb-3 break-all text-sm text-[var(--color-muted-foreground)]">
      {feedback === 'copied' ? '链接已复制' : `复制失败，可手动选取链接：${url}`}
    </p>}
  </>
}

export function useFeishuDocumentLibrary(userId?: number) {
  return useQuery({
    queryKey: ['feishu-library-available', userId],
    queryFn: ({ signal }) => http<boolean>(library + '/available', { signal }),
    enabled: userId != null,
    retry: false,
    staleTime: 60_000,
  }).data === true && userId != null
}

function FolderContents({ source, parent, select, userId }: {
  source: Source
  parent: string
  select: (entry: Selection) => void
  userId: number
}) {
  const folder = useInfiniteQuery({
    queryKey: ['feishu-library-entries', userId, source, parent],
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => http<Page>(library + '/entries?' +
      new URLSearchParams({ source, parent, cursor: pageParam }), { signal }),
    getNextPageParam: page => page.nextPage ?? undefined,
    retry: false,
    gcTime: 0,
  })
  const entries = folder.data?.pages.flatMap(page => page.entries) ?? []
  return <div className="border-l pl-2">
    {folder.isPending && <p role="status" className="px-2 py-2 text-sm">正在读取目录…</p>}
    {folder.isError && <Button variant="ghost" onClick={() => void folder.refetch()}>读取失败 · 重试</Button>}
    {folder.isSuccess && entries.length === 0 && !folder.hasNextPage && <p className="px-2 py-2 text-sm text-[var(--color-muted-foreground)]">暂无可预览的文档</p>}
    <ul>
      {entries.map(entry => <li key={entry.id}>
        {entry.directory ? <LibraryFolder source={source} id={entry.id} name={entry.name} select={select} userId={userId} />
          : <Button variant="ghost" className="min-h-11 w-full justify-start gap-2 px-2" onClick={() => select({ ...entry, source })}>
            <FileText aria-hidden className="size-4 shrink-0" /><span className="truncate" title={entry.name}>{entry.name}</span>
          </Button>}
      </li>)}
    </ul>
    {folder.hasNextPage && <Button variant="ghost" disabled={folder.isFetching} onClick={() => void folder.fetchNextPage()}>加载更多</Button>}
  </div>
}

function LibraryFolder({ source, id, name, select, userId }: {
  source: Source
  id: string
  name: string
  select: (entry: Selection) => void
  userId: number
}) {
  const [expanded, setExpanded] = useState(false)
  return <details onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer rounded px-2 py-3 text-sm hover:bg-[var(--color-muted)]">
      <Folder aria-hidden className="mr-2 inline size-4 align-text-bottom" />{name}
    </summary>
    {expanded && <FolderContents source={source} parent={id} select={select} userId={userId} />}
  </details>
}

function DocumentPreview({ entry, userId, addToDraft }: {
  entry: Selection
  userId: number
  addToDraft?: (path: string) => void
}) {
  const preview = useQuery({
    queryKey: ['feishu-library-document', userId, entry.source, entry.id],
    queryFn: ({ signal }) => http<Document>(library + '/document?' +
      new URLSearchParams({ source: entry.source, id: entry.id }), { signal }),
    retry: false,
    gcTime: 0,
  })
  const [showSource, setShowSource] = useState(false)
  if (preview.isPending) return <p role="status">正在读取文档…</p>
  if (preview.isError) return <div role="alert">
    <p>读取失败，请核对文档权限或连接配置。</p>
    <Button variant="outline" onClick={() => void preview.refetch()}>重试</Button>
  </div>
  const { markdown, omittedBlocks, localPath } = preview.data
  return <>
    <div className="mb-4 flex flex-wrap items-center gap-2">
      <Button variant="outline" aria-pressed={showSource} onClick={() => setShowSource(value => !value)}>{showSource ? '看正文' : '看源码'}</Button>
      <Button variant="ghost" disabled={preview.isFetching} onClick={() => void preview.refetch()}>刷新</Button>
      {addToDraft && localPath && <Button variant="ghost" onClick={() => addToDraft(localPath)}>加入输入框</Button>}
    </div>
    {omittedBlocks && <p className="mb-4 text-sm text-[var(--color-muted-foreground)]">部分飞书组件请在原文查看。</p>}
    {!markdown.trim() ? <p>暂无可预览正文。</p> : showSource
      ? <pre className="whitespace-pre-wrap break-words">{entry.source === 'cloud' ? markdown.replace(/#feishu-image-[A-Za-z0-9_.-]+/g, '#飞书图片') : markdown}</pre>
      : <FeishuDocumentBody key={preview.dataUpdatedAt} markdown={markdown} source={entry.source} id={entry.id} />}
  </>
}

export function FeishuDocumentLibraryDialog({ userId, close, returnFocus, addToDraft }: {
  userId: number
  close: () => void
  returnFocus: () => void
  addToDraft?: (path: string) => void
}) {
  const portal = useFullscreenPortalContainer()
  const [selected, select] = useState<Selection | null>(null)
  const originalUrl = selected ? originalDocumentUrl(selected) : undefined
  return <Dialog.Root open onOpenChange={open => { if (!open) close() }}>
    <Dialog.Portal container={portal}>
      <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/40" />
      <Dialog.Content className="feishu-document-drawer fixed inset-y-0 right-0 z-[81] flex w-full min-w-0 flex-col overflow-hidden border bg-[var(--color-background)] outline-none md:w-[min(860px,92vw)]"
        onCloseAutoFocus={event => { event.preventDefault(); returnFocus() }}>
        <header className="flex items-center gap-2 border-b px-3 py-2">
          {selected && <Button variant="ghost" className="md:hidden" aria-label="返回文档目录" onClick={() => select(null)}><ArrowLeft className="size-4" /></Button>}
          <Dialog.Title className="min-w-0 flex-1 truncate text-base font-semibold">飞书文档</Dialog.Title>
          <Dialog.Description className="sr-only">浏览我的飞书文档和本地阅读稿</Dialog.Description>
          <Dialog.Close asChild><Button variant="ghost" aria-label="关闭飞书文档"><X className="size-4" /></Button></Dialog.Close>
        </header>
        <div className="flex min-h-0 flex-1">
          <nav aria-label="飞书文档目录" className={`${selected ? 'hidden md:block' : 'block'} w-full shrink-0 overflow-auto p-3 md:w-64 md:border-r`}>
            <LibraryFolder source="cloud" id="" name="飞书技术文档" select={select} userId={userId} />
            <LibraryFolder source="local" id="" name="本地阅读稿" select={select} userId={userId} />
          </nav>
          {selected && <section className="min-w-0 flex-1 overflow-auto p-4">
            <h2 className="mb-3 break-words text-lg font-semibold">{selected.name}</h2>
            {originalUrl && <CloudDocumentActions key={selected.id} url={originalUrl} addToDraft={addToDraft} />}
            <DocumentPreview key={selected.source + ':' + selected.id} entry={selected} userId={userId} addToDraft={addToDraft} />
          </section>}
          {!selected && <p className="hidden p-4 text-sm text-[var(--color-muted-foreground)] md:block">从目录选择一份文档。</p>}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
