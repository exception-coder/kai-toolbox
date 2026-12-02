import { afterEach, describe, expect, it, vi } from 'vitest'
import { NativeVoiceConnection, voiceAvailability, voiceErrorMessage, voiceErrorRetryHint } from './nativeVoice'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('native voice media lifecycle', () => {
  it('explains insecure origins and microphone permission denial', () => {
    vi.stubGlobal('isSecureContext', false)
    expect(voiceAvailability()).toContain('HTTPS')
    expect(voiceErrorMessage(new DOMException('denied', 'NotAllowedError'))).toContain('麦克风权限')
  })

  it('explains upstream voice 404 without exposing request details or engine names', () => {
    const message = voiceErrorMessage(new Error('unexpected status 404 Not Found: {"detail":"Not Found"}, url: https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas, request id: example'))
    expect(message).toContain('实时语音服务当前暂不可用')
    expect(message).toContain('继续使用文字')
    expect(message).not.toContain('Codex')
    expect(message).not.toContain('https://')
    expect(message).not.toContain('request id')
  })

  it('explains a native writer conflict without suggesting text bypasses the same lock', () => {
    const message = voiceErrorMessage(new Error('thread native-thread-id already has an active writer'))
    expect(message).toContain('占用')
    expect(message).toContain('释放')
    expect(message).not.toContain('Codex')
    expect(message).not.toContain('native-thread-id')
    expect(message).not.toContain('继续使用文字')
    expect(voiceErrorRetryHint(message, false)).toBe('。')
    expect(voiceErrorRetryHint(message, true)).toBe('。')
    expect(voiceErrorMessage(new Error('Codex 原生会话被占用，待发送队列已暂停'))).toBe(message)
  })

  it('retains explicit retry guidance for recoverable media errors', () => {
    expect(voiceErrorRetryHint('麦克风权限被拒绝', false)).toContain('语音对话')
    expect(voiceErrorRetryHint('语音网络连接已断开', true)).toContain('恢复语音')
    expect(voiceErrorRetryHint('上游返回 404', true)).toBe('。')
  })

  it('stops tracks acquired after cancellation without creating a peer', async () => {
    vi.stubGlobal('isSecureContext', true)
    const peer = vi.fn()
    vi.stubGlobal('RTCPeerConnection', peer)
    const stop = vi.fn()
    let grant!: (stream: MediaStream) => void
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => new Promise<MediaStream>(resolve => { grant = resolve }) } })
    const connection = new NativeVoiceConnection(vi.fn(), vi.fn())
    const pending = connection.offer()
    connection.close()
    grant({ getTracks: () => [{ stop }] } as unknown as MediaStream)
    expect(await pending).toBeNull()
    expect(stop).toHaveBeenCalledTimes(1)
    expect(peer).not.toHaveBeenCalled()
  })

  it('negotiates, mutes and releases local tracks, peer and playback exactly once', async () => {
    vi.stubGlobal('isSecureContext', true)
    const track = { enabled: true, stop: vi.fn() }
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] }
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(stream) } })
    const peer = { addTrack: vi.fn(), createDataChannel: vi.fn(), close: vi.fn(),
      createOffer: vi.fn().mockResolvedValue({ type: 'offer', sdp: 'offer' }),
      setLocalDescription: vi.fn(), localDescription: { sdp: 'offer' }, setRemoteDescription: vi.fn(),
      connectionState: 'new', onconnectionstatechange: null as (() => void) | null, ontrack: null }
    vi.stubGlobal('RTCPeerConnection', vi.fn(function () { return peer }))
    const audio = { autoplay: false, pause: vi.fn(), srcObject: stream }
    vi.stubGlobal('Audio', vi.fn(function () { return audio }))
    const connected = vi.fn()
    const connection = new NativeVoiceConnection(connected, vi.fn())
    expect(await connection.offer()).toBe('offer')
    await connection.answer('answer')
    expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: 'answer', sdp: 'answer' })
    peer.connectionState = 'connected'
    peer.onconnectionstatechange?.()
    expect(connected).toHaveBeenCalledOnce()
    connection.mute(true)
    expect(track.enabled).toBe(false)
    connection.close(); connection.close()
    expect(track.stop).toHaveBeenCalledOnce()
    expect(peer.close).toHaveBeenCalledOnce()
    expect(audio.srcObject).toBeNull()
  })
})
