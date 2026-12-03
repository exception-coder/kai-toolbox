import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Loader2, Mic, Square, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useVoiceRecorder } from '../hooks/useVoiceRecorder'
import { useLiveDictation } from '../hooks/useLiveDictation'
import { MAX_DICTATION_SECONDS } from '../lib/dictationPcm'
import { codexDictationAvailable, sttAvailable, transcribe, transcribeCodexDictation } from '../api'

/**
 * 麦克风输入：点一下开始录音，再点停止并转写，转写文本经 onText 回填输入框。
 *
 * 录音/识别中的显示与悬浮窗迷你态的 {@link MiniVoiceBar} 保持一致：录音时展开成
 * 「✕ 取消 · 跳动绿点 + 秒数 · ■ 停止并转写」的胶囊条；识别中显示「识别中…」胶囊；
 * 业务咨询在录音期间显示听写预览。Codex 开发会话保留结束后转写。
 */
export function VoiceInputButton({ onText, disabled, className, idleTarget, onIdleActivate, onActiveChange, scope = 'coding', codexSessionId }: {
  onText: (t: string) => void; disabled?: boolean; className?: string
  idleTarget?: HTMLElement | null; onIdleActivate?: () => void
  onActiveChange?: (active: boolean) => void
  scope?: 'coding' | 'consultation' | 'work-assistants'
  codexSessionId?: string
}) {
  const rec = useVoiceRecorder()
  const consultation = scope === 'consultation'
  const native = consultation || codexSessionId !== undefined
  const [available, setAvailable] = useState<boolean | null>(null)
  const [streaming, setStreaming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [starting, setStarting] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const mounted = useRef(false)
  const operation = useRef<AbortController | null>(null)
  const stopping = useRef(false)
  const [availabilityError, setAvailabilityError] = useState<string | null>(null)
  const [availabilityRevision, setAvailabilityRevision] = useState(0)
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const live = useLiveDictation(codexSessionId, onText, setErr)
  const useStreaming = consultation && streaming && live.supported
  const supported = rec.supported
  const checkingMic = starting || live.phase === 'starting'
  const recording = rec.recording || live.phase === 'recording'
  const transcribing = busy || live.phase === 'finalizing'
  const active = checkingMic || recording || transcribing
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; operation.current?.abort() } }, [])
  useEffect(() => {
    onActiveChange?.(active)
    return () => onActiveChange?.(false)
  }, [active, onActiveChange])

  useEffect(() => {
    const controller = new AbortController()
    setAvailable(null)
    setStreaming(false)
    setAvailabilityError(null)
    const request = scope === 'consultation' && codexSessionId !== ''
      ? codexDictationAvailable({ consultationSessionId: codexSessionId }, controller.signal)
      : native ? (codexSessionId ? codexDictationAvailable(codexSessionId, controller.signal)
        : Promise.resolve({ available: false, message: '请先连接会话后使用语音输入' }))
      : sttAvailable(scope).then(value => ({ available: value, message: undefined }))
    request.then((value: { available: boolean; message?: string; streaming?: boolean }) => {
      if (!controller.signal.aborted) {
        setAvailable(value.available); setAvailabilityError(value.message ?? null)
        setStreaming(value.streaming === true)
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
    if (active || disabled || !supported || available !== true) return
    setErr(null)
    onIdleActivate?.()
    if (useStreaming) {
      await live.start()
      return
    }
    setStarting(true)
    try {
      await rec.start()
    } catch {
      if (mounted.current) setErr('无法访问麦克风，请在网站设置中允许后重试')
    } finally {
      if (mounted.current) setStarting(false)
    }
  }

  const stopAndTranscribe = async () => {
    if (stopping.current) return
    stopping.current = true
    const controller = new AbortController()
    operation.current = controller
    setErr(null)
    try {
      const blob = await rec.stop()
      if (!mounted.current) return
      setBusy(true)
      const text = native ? await transcribeCodexDictation(
        consultation ? { consultationSessionId: codexSessionId } : codexSessionId!, blob, controller.signal)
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
    try { await rec.stop() } catch { /* 丢弃录音 */ }
  }

  // 识别中：与迷你态一致的「识别中…」胶囊
  if (transcribing) {
    return (
      <div className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-[var(--color-background)] px-3 text-xs text-[var(--color-muted-foreground)]">
        <Loader2 className="size-4 animate-spin" /> {useStreaming ? '正在整理…' : '识别中…'}
      </div>
    )
  }

  // 录音中：与迷你态一致的胶囊条（取消 · 跳动点 + 秒数 · 停止并转写）
  if (recording || live.phase === 'starting') {
    return (
      <div className="min-w-0 max-w-full space-y-1">
      {consultation && live.preview && (
        <p role="status" className="max-h-20 w-[min(20rem,50vw)] overflow-y-auto wrap-anywhere whitespace-pre-wrap text-xs text-[var(--color-foreground)]">
          {live.preview}
        </p>
      )}
      <div className="flex h-9 shrink-0 items-center gap-1.5 rounded-full border border-[var(--color-primary)] bg-[var(--color-background)] px-1.5">
        <button
          type="button"
          onClick={useStreaming ? live.cancel : cancel}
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
        <span className="min-w-[2.2ch] text-xs tabular-nums text-[var(--color-muted-foreground)]">
          {checkingMic ? '连接听写…' : `${useStreaming ? live.seconds : rec.seconds}s${native ? ` / ${MAX_DICTATION_SECONDS}s` : ''}`}
        </span>
        <button
          type="button"
          onClick={useStreaming ? live.stop : stopAndTranscribe}
          disabled={live.phase === 'starting'}
          aria-label={useStreaming ? '结束并整理到输入框' : '停止并转写'}
          title={useStreaming ? '结束并整理到输入框' : '停止并转写到输入框'}
          className="flex size-6 items-center justify-center rounded-full bg-[var(--color-primary)] text-[var(--color-primary-foreground)] hover:opacity-90 disabled:opacity-40"
        >
          <Square className="size-3" />
        </button>
      </div>
      </div>
    )
  }

  const off = !supported || available === false
  const title = !supported ? (window.isSecureContext ? '当前浏览器不支持此录音方式，可使用系统键盘听写' : '请使用 HTTPS 或 localhost 后使用语音输入')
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
      {supported && <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={available === null}
        onClick={() => setAvailabilityRevision(value => value + 1)}>重新检查语音服务</Button>}
    </PopoverContent>
  </Popover> : button
  // 移动端只移动空闲入口；录音、识别及错误状态保留在 Composer，不随菜单关闭卸载。
  if (idleTarget === null && !err) return null
  return <>{idleTarget ? createPortal(entry, idleTarget) : entry}
    {err && <span role="alert" className="max-w-full break-words text-xs text-[var(--color-destructive)]">{err}</span>}
  </>
}
