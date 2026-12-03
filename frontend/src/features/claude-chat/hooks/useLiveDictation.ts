import { useEffect, useRef, useState } from 'react'
import { ensureFreshToken, getToken } from '@/lib/auth'
import { MAX_DICTATION_SECONDS } from '../lib/dictationPcm'

const workletUrl = new URL('../lib/dictationWorklet.js', import.meta.url)
const MAX_BYTES = 32000 * MAX_DICTATION_SECONDS

interface Recording {
  close: () => void
  stop: () => void
}

/** A temporary consultation recording never enters the conversation transport. */
export function useLiveDictation(sessionId: string | undefined,
  onResult: (text: string) => void, onError: (message: string) => void) {
  const [phase, setPhase] = useState<'idle' | 'starting' | 'recording' | 'finalizing'>('idle')
  const [preview, setPreview] = useState('')
  const [seconds, setSeconds] = useState(0)
  const current = useRef<Recording | null>(null)
  const callbacks = useRef({ onResult, onError })
  callbacks.current = { onResult, onError }
  useEffect(() => {
    const cancelWhenHidden = () => {
      if (!document.hidden || !current.current) return
      current.current.close()
      setPhase('idle')
      setPreview('')
    }
    document.addEventListener('visibilitychange', cancelWhenHidden)
    return () => {
      current.current?.close()
      document.removeEventListener('visibilitychange', cancelWhenHidden)
    }
  }, [])

  const start = async () => {
    if (current.current) return
    setPhase('starting')
    setPreview('')
    setSeconds(0)
    let context: AudioContext | undefined
    let media: MediaStream | undefined
    let worker: AudioWorkletNode | undefined
    let socket: WebSocket | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopping = false
    let bytes = 0
    let latestText = ''

    const releaseMedia = () => {
      worker?.disconnect()
      worker?.port.close()
      media?.getTracks().forEach(track => track.stop())
      if (context && context.state !== 'closed') void context.close().catch(() => {})
      context = undefined
    }
    const operation: Recording = {
      close() {
        if (current.current !== operation) return
        current.current = null
        clearTimeout(timer)
        releaseMedia()
        socket?.close()
      },
      stop() {
        if (current.current !== operation || stopping) return
        stopping = true
        setPhase('finalizing')
        worker?.port.postMessage('stop')
        clearTimeout(timer)
        timer = setTimeout(sendStop, 300)
      },
    }
    const finish = (text: string, error?: string) => {
      if (current.current !== operation) return
      operation.close()
      setPhase('idle')
      setPreview('')
      const draft = text.trim()
      if (draft) callbacks.current.onResult(draft)
      if (error) callbacks.current.onError(draft ? error + '，已保留识别出的文字' : error)
    }
    const fail = (message: string) => finish(latestText, message)
    let stopSent = false
    function sendStop() {
      if (current.current !== operation || stopSent) return
      stopSent = true
      clearTimeout(timer)
      releaseMedia()
      if (socket?.readyState !== WebSocket.OPEN) {
        fail('听写连接已断开，请重新录音')
        return
      }
      socket.send('stop')
      timer = setTimeout(() => fail('整理超时，请重新录音'), 50_000)
    }

    current.current = operation
    try {
      // Resume while the click still carries a user gesture, including on mobile Safari.
      context = new AudioContext()
      void context.resume().catch(() => {})
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true } })
      if (current.current !== operation) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      media = stream
      await context.audioWorklet.addModule(workletUrl)
      await ensureFreshToken()
      if (current.current !== operation) return
      const token = getToken()
      if (!token) return fail('登录已过期，请重新登录后使用听写')
      const url = new URL('/api/fore-consult/dictation/ws', window.location.href)
      url.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      url.searchParams.set('access_token', token)
      if (sessionId) url.searchParams.set('sessionId', sessionId)
      const connection = new WebSocket(url)
      socket = connection
      timer = setTimeout(() => fail('连接听写服务超时，请重新录音'), 20_000)
      connection.onmessage = ({ data }) => {
        if (current.current !== operation) return
        const event: { event: string; text?: string } = JSON.parse(data)
        if (event.event === 'ready' && context && !worker) {
          clearTimeout(timer)
          try {
            const source = context.createMediaStreamSource(stream)
            worker = new AudioWorkletNode(context, 'forge-dictation', { numberOfOutputs: 0, channelCount: 1 })
            worker.port.onmessage = ({ data: frame }) => {
              if (current.current !== operation || stopSent) return
              if (frame === 'stopped') return sendStop()
              if (!(frame instanceof ArrayBuffer)) return
              if (connection.readyState !== WebSocket.OPEN || connection.bufferedAmount > 256 * 1024) {
                fail('听写连接不稳定，请重新录音')
                return
              }
              const allowed = Math.min(frame.byteLength, MAX_BYTES - bytes)
              if (allowed > 0) connection.send(allowed === frame.byteLength ? frame : frame.slice(0, allowed))
              bytes += allowed
              setSeconds(Math.floor(bytes / 32000))
              if (bytes >= MAX_BYTES) operation.stop()
            }
            worker.onprocessorerror = () => fail('麦克风音频处理失败，请重新录音')
            source.connect(worker)
            stream.getAudioTracks().forEach(track => track.addEventListener('ended', operation.stop, { once: true }))
            setPhase('recording')
          } catch {
            fail('当前浏览器无法处理实时录音，请检查麦克风或使用键盘听写')
          }
        } else if (event.event === 'preview' && typeof event.text === 'string') {
          latestText = event.text
          setPreview(event.text)
        } else if (event.event === 'final' && event.text) {
          finish(event.text)
        } else if (event.event === 'error') {
          fail(event.text || '听写服务暂不可用，请重新录音')
        }
      }
      connection.onclose = () => fail('听写连接已断开，请重新录音')
      connection.onerror = () => fail('无法连接听写服务，请重新录音')
    } catch {
      fail(media ? '当前浏览器无法处理实时录音，请使用系统键盘听写' : '无法访问麦克风，请在网站设置中允许后重试')
    }
  }

  return {
    phase, preview, seconds, start,
    supported: typeof AudioWorkletNode !== 'undefined',
    stop: () => current.current?.stop(),
    cancel: () => { current.current?.close(); setPhase('idle'); setPreview('') },
  }
}
