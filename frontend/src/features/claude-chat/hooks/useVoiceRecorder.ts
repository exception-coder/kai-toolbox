import { useCallback, useEffect, useRef, useState } from 'react'

/** 浏览器是否支持录音（getUserMedia + MediaRecorder）。 */
export function isRecordingSupported(): boolean {
  return typeof navigator !== 'undefined'
    && !!navigator.mediaDevices?.getUserMedia
    && typeof MediaRecorder !== 'undefined'
}

export interface UseVoiceRecorder {
  recording: boolean
  seconds: number
  supported: boolean
  /** 开始录音；失败（无权限等）抛错。onStream 在拿到麦克风流后回调一次，供可视化分析复用同一路流（不另开 getUserMedia）。 */
  start: (onStream?: (stream: MediaStream) => void, onPart?: (part: Promise<Blob>) => void) => Promise<void>
  /** 停止并返回录音 blob */
  stop: () => Promise<Blob>
  /** 取消录音，丢弃数据 */
  cancel: () => void
}

/**
 * 封装麦克风录音。stop() resolve 出整段音频 blob，交给后端 ffmpeg 统一转码，
 * 因此不强求特定 mimeType——各端（iOS Safari mp4/aac、Android webm/opus）原样上传即可。
 */
export function useVoiceRecorder(): UseVoiceRecorder {
  const [recording, setRecording] = useState(false)
  const [seconds, setSeconds] = useState(0)

  const recRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const streamRef = useRef<MediaStream | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const clearRotation = useRef<() => void>(() => {})
  const generationRef = useRef(0)
  const startingRef = useRef(false)

  const cleanup = useCallback(() => {
    clearRotation.current()
    generationRef.current++
    startingRef.current = false
    if (timerRef.current) {
      clearInterval(timerRef.current)
      timerRef.current = null
    }
    streamRef.current?.getTracks().forEach(t => t.stop())
    streamRef.current = null
    recRef.current = null
    chunksRef.current = []
    setRecording(false)
    setSeconds(0)
  }, [])

  useEffect(() => () => {
    const recorder = recRef.current
    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = null
      recorder.stop()
    }
    cleanup()
  }, [cleanup])

  const start = useCallback(async (onStream?: (stream: MediaStream) => void, onPart?: (part: Promise<Blob>) => void) => {
    if (recRef.current || startingRef.current) return
    startingRef.current = true
    const generation = generationRef.current
    let stream: MediaStream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch (error) {
      startingRef.current = false
      throw error
    }
    startingRef.current = false
    if (generation !== generationRef.current) {
      stream.getTracks().forEach(track => track.stop())
      return
    }
    streamRef.current = stream
    let rec: MediaRecorder
    try {
      onStream?.(stream)
      rec = new MediaRecorder(stream)
      rec.start()
    } catch (error) {
      cleanup()
      throw error
    }
    const attach = (recorder: MediaRecorder) => {
      const chunks: Blob[] = []
      chunksRef.current = chunks
      recorder.ondataavailable = e => {
        if (e.data.size > 0) chunks.push(e.data)
      }
      recRef.current = recorder
    }
    attach(rec)
    if (onPart) {
      let context: AudioContext | undefined
      let analyser: AnalyserNode | undefined
      try {
        context = new AudioContext()
        analyser = context.createAnalyser()
        context.createMediaStreamSource(stream).connect(analyser)
      } catch { analyser = undefined }
      const samples = new Float32Array(2048)
      let since = performance.now()
      let quiet = 0
      const timer = setInterval(() => {
        const elapsed = performance.now() - since
        if (elapsed < 30000 || rec.state !== 'recording') return
        analyser?.getFloatTimeDomainData(samples)
        quiet = analyser && samples.every(v => Math.abs(v) < 0.025) ? quiet + 1 : 0
        if (quiet < 2 && elapsed < 45000) return
        // Each part needs its own container header. Keep the same microphone stream.
        const previous = rec
        const chunks = chunksRef.current
        const next = new MediaRecorder(stream)
        try { next.start() } catch { return }
        attach(next)
        rec = next
        since = performance.now()
        quiet = 0
        onPart(new Promise(resolve => {
          previous.onstop = () => resolve(new Blob(chunks, { type: previous.mimeType || chunks[0]?.type }))
          previous.stop()
        }))
      }, 100)
      clearRotation.current = () => {
        clearInterval(timer)
        void context?.close().catch(() => {})
        clearRotation.current = () => {}
      }
    }
    setRecording(true)
    setSeconds(0)
    timerRef.current = setInterval(() => setSeconds(s => s + 1), 1000)
  }, [cleanup])

  const stop = useCallback(() => {
    return new Promise<Blob>((resolve, reject) => {
      const rec = recRef.current
      if (!rec) {
        reject(new Error('未在录音'))
        return
      }
      rec.onstop = () => {
        const type = rec.mimeType || chunksRef.current[0]?.type || 'audio/webm'
        const blob = new Blob(chunksRef.current, { type })
        cleanup()
        resolve(blob)
      }
      rec.stop()
    })
  }, [cleanup])

  const cancel = useCallback(() => {
    const rec = recRef.current
    if (rec && rec.state !== 'inactive') {
      rec.onstop = null
      try { rec.stop() } catch { /* ignore */ }
    }
    cleanup()
  }, [cleanup])

  return { recording, seconds, supported: isRecordingSupported(), start, stop, cancel }
}
