import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, Mic, Square, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useVoiceRecorder } from '../hooks/useVoiceRecorder'

import { codexDictationAvailable, sttAvailable, transcribe, transcribeCodexDictation } from '../api'

/**
 * 麦克风输入：点一下开始录音，再点停止并转写，转写文本经 onText 回填输入框。
 *
 * 录音/识别中的显示与悬浮窗迷你态的 {@link MiniVoiceBar} 保持一致：录音时展开成
 * 「✕ 取消 · 跳动绿点 + 秒数 · ■ 停止并转写」的胶囊条；识别中显示「识别中…」胶囊；
 * 空闲态为麦克风按钮。业务咨询和 Codex 开发会话使用原生听写。
 */
export function VoiceInputButton({ onText, disabled, className, idleTarget, onIdleActivate, onActiveChange, scope = 'coding', codexSessionId }: {
  onText: (t: string) => void; disabled?: boolean; className?: string
  idleTarget?: HTMLElement | null; onIdleActivate?: () => void
  onActiveChange?: (active: boolean) => void
  scope?: 'coding' | 'consultation' | 'work-assistants'
  codexSessionId?: string
}) {
  const rec = useVoiceRecorder()
  const native = scope === 'consultation' || codexSessionId !== undefined
  const segmented = scope === 'coding' && !!codexSessionId
  const parts = useRef<{ audio?: Blob; text?: string }[]>([])
  const queue = useRef(Promise.resolve())
  const [progress, setProgress] = useState('')
  const [failed, setFailed] = useState(0)
  const reset = () => {
    operation.current?.abort()
    parts.current = []
    queue.current = Promise.resolve()
    setErr(null)
    setFailed(0)
    setProgress('')
  }
  const enqueue = (audio: Promise<Blob>, signal: AbortSignal, index = parts.current.length) => {
    const part = parts.current[index] = {} as { audio?: Blob; text?: string }
    queue.current = queue.current.then(async () => {
      if (signal.aborted) return
      part.audio = await audio
      if (signal.aborted) return
      try {
        part.text = part.audio.size ? await transcribeCodexDictation(codexSessionId!, part.audio, signal) : ''
        delete part.audio
      } catch (error) {
        if (!signal.aborted && error instanceof Error && error.message.includes("账号")) setErr(error.message)
        // Retain only failed audio until retry or explicit discard.
      }
      if (!signal.aborted) setProgress(`${parts.current.filter(p => p.text !== undefined).length}/${parts.current.length}`)
    })
  }
  const deliver = () => {
    const text = parts.current.map(p => p.text).filter(Boolean).join(' ')
    reset()
    if (text) onText(text)
    else setErr('未识别到语音')
  }

  const [available, setAvailable] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [starting, setStarting] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const mounted = useRef(false)
  const operation = useRef<AbortController | null>(null)
  const stopping = useRef(false)
  const [availabilityError, setAvailabilityError] = useState<string | null>(null)
  const [availabilityRevision, setAvailabilityRevision] = useState(0)
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; operation.current?.abort() } }, [])
  useEffect(() => {
    onActiveChange?.(starting || rec.recording || busy || failed > 0)
    return () => onActiveChange?.(false)
  }, [starting, rec.recording, busy, failed, onActiveChange])

  useEffect(() => {
    const controller = new AbortController()
    setAvailable(null)
    setAvailabilityError(null)
    const request = scope === 'consultation' && codexSessionId !== ''
      ? codexDictationAvailable({ consultationSessionId: codexSessionId }, controller.signal)
      : native ? (codexSessionId ? codexDictationAvailable(codexSessionId, controller.signal)
        : Promise.resolve({ available: false, message: '请先连接会话后使用语音输入' }))
      : sttAvailable(scope).then(value => ({ available: value, message: undefined }))
    request.then(value => {
      if (!controller.signal.aborted) {
        setAvailable(value.available); setAvailabilityError(value.message ?? null)
        if (value.available) setRecoveryOpen(false)
      }
    }).catch(error => {
      if (!controller.signal.aborted) {
        setAvailable(false)
        setAvailabilityError(error instanceof Error ? error.message : '听写服务未连接')
      }
    })
    return () => controller.abort()
  }, [scope, codexSessionId, availabilityRevision])

  const start = async () => {
    if (starting || disabled || !rec.supported || available !== true) return
    setStarting(true)
    setErr(null)
    onIdleActivate?.()
    try {
      if (segmented) {
        reset()
        const controller = new AbortController()
        operation.current = controller
        await rec.start(undefined, part => enqueue(part, controller.signal))
      } else await rec.start()
    } catch {
      if (mounted.current) setErr('无法访问麦克风，请在网站设置中允许后重试')
    } finally {
      if (mounted.current) setStarting(false)
    }
  }

  const stopAndTranscribe = async (retry = false) => {
    if (stopping.current) return
    stopping.current = true
    const controller = operation.current ?? new AbortController()
    operation.current = controller
    setErr(null)
    try {
      if (segmented) {
        setBusy(true)
        if (retry) {
          parts.current.forEach((part, i) => {
            if (part.audio) enqueue(Promise.resolve(part.audio), controller.signal, i)
          })
        } else {
          const blob = await rec.stop()
          if (controller.signal.aborted) return
          enqueue(Promise.resolve(blob), controller.signal)
        }
        await queue.current
        if (controller.signal.aborted) return
        const missing = parts.current.filter(p => p.audio).length
        if (missing) setFailed(missing)
        else deliver()
        return
      }
      const blob = await rec.stop()
      if (!mounted.current) return
      setBusy(true)
      const text = native ? await transcribeCodexDictation(
        scope === 'consultation' ? { consultationSessionId: codexSessionId } : codexSessionId!, blob, controller.signal)
        : await transcribe(blob, 'auto', scope)
      if (text && mounted.current && !controller.signal.aborted) onText(text)
    } catch (e) {
      if (mounted.current && !controller.signal.aborted) setErr(e instanceof Error ? e.message : '转写失败')
    } finally {
      if (mounted.current) setBusy(false)
      stopping.current = false
      if (operation.current === controller) operation.current = null
    }
  }

  const cancel = async () => {
    setErr(null)
    reset()
    try { await rec.stop() } catch { /* 丢弃录音 */ }
  }

  // 识别中：与迷你态一致的「识别中…」胶囊
  if (busy) {
    return (
      <div className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[var(--color-background)] px-3 text-xs text-[var(--color-muted-foreground)]">
        <Loader2 className="size-4 animate-spin" /> 识别中… {progress}
      </div>
    )
  }

  if (failed) return <div className="flex flex-wrap items-center gap-2 text-xs">
    <span role="alert">{err && err + " · "}{failed} 段未识别，录音暂存本页</span>
    <Button type="button" size="sm" disabled={disabled} onClick={() => void stopAndTranscribe(true)}>重试</Button>
    {parts.current.some(p => p.text) && <button type="button" disabled={disabled} onClick={deliver}>仅保留文字并放弃失败段</button>}
    <button type="button" onClick={reset}>放弃录音</button>
  </div>

  // 录音中：与迷你态一致的胶囊条（取消 · 跳动点 + 秒数 · 停止并转写）
  if (rec.recording) {
    return (
      <div className="flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--color-primary)] bg-[var(--color-background)] px-1.5">
        <button
          type="button"
          onClick={cancel}
          aria-label="取消录音"
          title="取消录音"
          className="flex size-6 items-center justify-center rounded-full text-[var(--color-muted-foreground)] hover:text-[var(--color-foreground)]"
        >
          <X className="size-3.5" />
        </button>
        <span className="flex items-center gap-1 px-0.5">
          {[0, 1, 2, 3, 4].map(i => (
            <span key={i} className="size-1 rounded-full bg-[var(--color-primary)] animate-pulse" style={{ animationDelay: `${i * 110}ms` }} />
          ))}
        </span>
        <span className="min-w-[2.2ch] text-xs tabular-nums text-[var(--color-muted-foreground)]">{rec.seconds}s{progress && ` · ${progress}`}</span>
        <button
          type="button"
          onClick={() => void stopAndTranscribe()}
          aria-label="停止并转写"
          title="停止并转写到输入框"
          className="flex size-6 items-center justify-center rounded-full bg-[var(--color-primary)] text-[var(--color-primary-foreground)] hover:opacity-90"
        >
          <Square className="size-3" />
        </button>
      </div>
    )
  }

  const off = !rec.supported || available === false
  const title = !rec.supported ? (window.isSecureContext ? '当前浏览器不支持录音' : '请使用 HTTPS 或 localhost 后使用语音输入')
    : available === null ? '正在检查语音服务…'
    : available === false ? (native ? availabilityError || '语音输入暂不可用，请检查当前账号' : '语音服务未启动，语音输入暂不可用')
    : err ? err
    : '语音输入'
  const recoverable = (off || recoveryOpen) && !disabled

  const button = (
    <Button
      type="button"
      variant="ghost"
      size={idleTarget ? 'sm' : 'icon'}
      className={idleTarget ? 'min-h-11 w-full gap-2 text-xs' : className}
      onClick={recoverable ? undefined : start}
      disabled={disabled || starting || (!recoverable && (off || available === null))}
      title={title}
      aria-label={recoverable ? '语音输入状态与恢复' : title}
    >
      {starting ? <Loader2 className="size-5 animate-spin" /> : <Mic className="size-5" />}
      {idleTarget && <span>语音输入</span>}
    </Button>
  )
  const entry = recoverable ? <Popover open={recoveryOpen} onOpenChange={setRecoveryOpen}>
    <PopoverTrigger asChild>{button}</PopoverTrigger>
    <PopoverContent side="top" collisionPadding={12} className="w-[min(20rem,calc(100vw-24px))] space-y-2 p-3 text-sm">
      <p role="status" className="wrap-anywhere">{title}</p>
      {rec.supported && <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={available === null}
        onClick={() => setAvailabilityRevision(value => value + 1)}>重新检查语音服务</Button>}
    </PopoverContent>
  </Popover> : button
  // 移动端只移动空闲入口；录音、识别及错误状态保留在 Composer，不随菜单关闭卸载。
  if (idleTarget === null && !err) return null
  return <>{idleTarget ? createPortal(entry, idleTarget) : entry}
    {err && <span role="alert" className="max-w-full break-words text-xs text-[var(--color-destructive)]">{err}</span>}
  </>
}
