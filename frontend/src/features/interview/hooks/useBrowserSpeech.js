// Browser SpeechRecognition wrapper (port of Cadence src/audio/stt.ts):
// continuous + interim results with onend auto-restart, bounded by an
// error-restart budget. Final transcript fires onFinal when recording stops.

const FATAL_ERRORS = new Set([
  'not-allowed',
  'audio-capture',
  'service-not-allowed',
])

export class BrowserSTT {
  constructor() {
    this.rec = null
    this.listening = false
    this.stopping = false
    this.finalText = ''
    this.lastError = ''
    this.errorRestarts = 0
    this.callbacks = null
  }

  static isSupported() {
    return (
      typeof window !== 'undefined' &&
      !!(window.SpeechRecognition || window.webkitSpeechRecognition)
    )
  }

  get isListening() {
    return this.listening
  }

  start(callbacks) {
    const Ctor =
      typeof window !== 'undefined'
        ? window.SpeechRecognition || window.webkitSpeechRecognition
        : null
    if (!Ctor) {
      callbacks.onError(
        "Voice input isn't supported in this browser — use the text input.",
      )
      callbacks.onListeningChange(false)
      return
    }
    if (this.listening) return
    this.callbacks = callbacks
    const rec = new Ctor()
    rec.lang = 'en-US'
    rec.interimResults = true
    rec.continuous = true
    this.stopping = false
    this.finalText = ''
    this.lastError = ''
    this.errorRestarts = 0

    rec.onresult = (ev) => {
      this.lastError = ''
      let pending = ''
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const result = ev.results[i]
        if (result.isFinal) this.finalText += result[0].transcript
        else pending += result[0].transcript
      }
      callbacks.onInterim(pending)
    }

    rec.onerror = (ev) => {
      this.lastError = ev.error
      if (FATAL_ERRORS.has(ev.error)) {
        this.stopping = true
        callbacks.onError('Microphone unavailable — use the text input.')
      }
    }

    rec.onend = () => {
      if (!this.stopping && this.listening) {
        const errored = this.lastError !== ''
        this.lastError = ''
        if (errored) {
          this.errorRestarts += 1
          if (this.errorRestarts >= 3) {
            this.listening = false
            this.rec = null
            callbacks.onListeningChange(false)
            callbacks.onInterim('')
            callbacks.onError(
              "Voice recognition isn't responding on this browser — use the text input.",
            )
            return
          }
        } else {
          this.errorRestarts = 0
        }
        try {
          rec.start()
        } catch {
          /* start() races are harmless — the next onend retries */
        }
        return
      }
      this.listening = false
      this.rec = null
      callbacks.onListeningChange(false)
      callbacks.onInterim('')
      const text = this.finalText.trim()
      this.finalText = ''
      if (text) callbacks.onFinal(text)
    }

    this.rec = rec
    this.listening = true
    callbacks.onListeningChange(true)
    try {
      rec.start()
    } catch {
      /* the auto-restart path retries on the next onend */
    }
  }

  stop() {
    if (!this.listening) return
    this.stopping = true
    try {
      this.rec?.stop()
    } catch {
      /* ignore */
    }
  }

  abort() {
    this.stopping = true
    this.finalText = ''
    try {
      this.rec?.abort()
    } catch {
      /* ignore */
    }
  }
}

export default BrowserSTT
