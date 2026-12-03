// Stream 100 ms PCM16 frames and flush the tail before requesting the final transcript.
class DictationProcessor extends AudioWorkletProcessor {
  frame = new ArrayBuffer(3200)
  view = new DataView(this.frame)
  offset = 0
  phase = 0
  sum = 0
  samples = 0
  stopped = false

  constructor() {
    super()
    this.port.onmessage = () => {
      this.stopped = true
      this.flush()
      this.port.postMessage('stopped')
    }
  }

  flush() {
    if (!this.offset) return
    const buffer = this.frame.slice(0, this.offset)
    this.port.postMessage(buffer, [buffer])
    this.offset = 0
  }

  process(inputs) {
    if (this.stopped) return false
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (const sample of channel) {
      this.sum += sample
      this.samples++
      this.phase += 16000
      while (this.phase >= sampleRate) {
        const average = Math.max(-1, Math.min(1, this.samples ? this.sum / this.samples : sample))
        this.view.setInt16(this.offset, Math.round(average < 0 ? average * 32768 : average * 32767), true)
        this.offset += 2
        if (this.offset === this.frame.byteLength) this.flush()
        this.phase -= sampleRate
        this.sum = this.samples = 0
      }
    }
    return true
  }
}

registerProcessor('forge-dictation', DictationProcessor)
