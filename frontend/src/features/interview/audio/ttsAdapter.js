// Phase 1 TTS adapter seam: browser speechSynthesis speaking backend
// `sentence` SSE frames, one utterance at a time (queued FIFO).
//
// Kokoro-82M lands later behind this same surface (speak/stop/heardText/
// isSpeaking/setMuted/onSpeakingChange) — callers never know which engine
// is underneath. heardText() is the barge-in ledger: completed sentences
// plus the consumed prefix of the sentence currently playing, derived
// from utterance boundary events (best-effort; empty on browsers that
// don't fire them).

const cleanText = (text) =>
  String(text || '')
    .replace(/[*_`#\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export class SpeechSynthesisTTS {
  constructor() {
    this.queue = []
    this.speaking = false
    this.muted = false
    this.current = null // { text, charIndex }
    this.completed = []
    this.generation = 0
    this.onSpeakingChange = null
    this.voice = null
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      const pick = () => {
        const voices = window.speechSynthesis.getVoices()
        this.voice =
          voices.find((v) => v.lang === 'en-US' && v.name.includes('Google')) ||
          voices.find((v) => v.lang.startsWith('en')) ||
          voices[0] ||
          null
      }
      pick()
      if ('onvoiceschanged' in window.speechSynthesis) {
        window.speechSynthesis.onvoiceschanged = pick
      }
    }
  }

  static isSupported() {
    return typeof window !== 'undefined' && !!window.speechSynthesis
  }

  isSpeaking() {
    return this.speaking
  }

  setMuted(muted) {
    this.muted = !!muted
    if (this.muted && this.speaking) this.stop()
  }

  /** Start a fresh heard-text ledger (call at each turn start). */
  resetTurn() {
    this.completed = []
    this.current = null
  }

  speakSentence(text) {
    const clean = cleanText(text)
    if (!clean || this.muted || !SpeechSynthesisTTS.isSupported()) return
    this.queue.push(clean)
    this.pump()
  }

  pump() {
    if (this.speaking || this.queue.length === 0 || this.muted) return
    if (!SpeechSynthesisTTS.isSupported()) return
    const text = this.queue.shift()
    const generation = this.generation
    const utterance = new SpeechSynthesisUtterance(text)
    utterance.rate = 1.0
    if (this.voice) utterance.voice = this.voice
    this.current = { text, charIndex: 0 }
    this.speaking = true
    this.onSpeakingChange?.(true)

    const finish = () => {
      if (generation !== this.generation) return
      if (this.current) this.completed.push(this.current.text)
      this.current = null
      this.speaking = false
      this.onSpeakingChange?.(false)
      this.pump()
    }
    utterance.onboundary = (event) => {
      if (
        generation === this.generation &&
        this.current &&
        typeof event.charIndex === 'number'
      ) {
        this.current.charIndex = event.charIndex
      }
    }
    utterance.onend = finish
    utterance.onerror = finish
    window.speechSynthesis.speak(utterance)
  }

  heardText() {
    const parts = [...this.completed]
    if (this.current) {
      const heard = this.current.text.slice(0, this.current.charIndex).trim()
      if (heard) parts.push(heard)
    }
    return parts.join(' ').trim()
  }

  stop() {
    this.generation += 1
    this.queue = []
    this.speaking = false
    this.current = null
    this.onSpeakingChange?.(false)
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      window.speechSynthesis.cancel()
    }
  }
}

export default SpeechSynthesisTTS
