import { PcmCapture } from '@renderer/services/voice'

import { acquireMicrophone } from './microphoneLease'
import { VoiceTurnDetector } from './voiceActivity'

export type VoicePhase =
  | 'off'
  | 'opening'
  | 'listening'
  | 'hearing'
  | 'transcribing'
  | 'thinking'
  | 'synthesizing'
  | 'playing'
export type SpokenMessage = { role: 'user' | 'assistant'; content: string }

interface VoiceActions {
  transcribe(audio: Uint8Array<ArrayBuffer>): Promise<string>
  reply(messages: SpokenMessage[], signal: AbortSignal): Promise<string>
  speech(text: string): Promise<string>
  phase(phase: VoicePhase): void
  message(message: SpokenMessage): void
  error(error: unknown): void
  analyser(analyser: AnalyserNode | null): void
}

export class LiveVoiceSession {
  private readonly session = new AbortController()
  private turn?: AbortController
  private capture?: PcmCapture
  private player?: HTMLAudioElement
  private history: SpokenMessage[] = []

  constructor(private readonly actions: VoiceActions) {}

  async start() {
    this.actions.phase('opening')
    try {
      await acquireMicrophone(this.session.signal, () => this.stop())
      this.session.signal.throwIfAborted()
      const detector = new VoiceTurnDetector()
      this.capture = new PcmCapture(
        async ({ samples }) => {
          detector.push(
            samples,
            () => {
              this.cancelTurn()
              this.actions.phase('hearing')
            },
            (audio) => {
              void this.respond(audio)
            }
          )
        },
        (error) => {
          this.actions.error(error)
          this.stop()
        },
        () => this.stop()
      )
      await this.capture.start(navigator.mediaDevices, null, true)
      this.session.signal.throwIfAborted()
      this.actions.analyser(this.capture.analyser)
      this.actions.phase('listening')
    } catch (error) {
      if (!this.session.signal.aborted) this.actions.error(error)
      this.stop()
    }
  }

  private async respond(audio: Uint8Array<ArrayBuffer>) {
    if (this.session.signal.aborted) return
    const turn = new AbortController()
    this.turn = turn
    const check = () => turn.signal.throwIfAborted()
    try {
      this.actions.phase('transcribing')
      const user = (await this.actions.transcribe(audio)).trim()
      check()
      if (!user) {
        this.actions.phase('listening')
        return
      }
      const message = { role: 'user' as const, content: user }
      this.actions.message(message)
      this.actions.phase('thinking')
      const reply = (await this.actions.reply([...this.history, message], turn.signal)).trim()
      check()
      if (!reply) {
        this.actions.phase('listening')
        return
      }
      const assistant = { role: 'assistant' as const, content: reply }
      this.actions.message(assistant)
      this.history = [...this.history, message, assistant].slice(-12)
      this.actions.phase('synthesizing')
      const url = await this.actions.speech(reply.slice(0, 5000))
      check()
      const player = new Audio(url)
      this.player = player
      player.onended = () => {
        if (!turn.signal.aborted) this.actions.phase('listening')
      }
      player.onerror = () => {
        if (!turn.signal.aborted) {
          this.actions.error(new Error('Audio playback failed'))
          this.stop()
        }
      }
      this.actions.phase('playing')
      await player.play()
    } catch (error) {
      if (!turn.signal.aborted) {
        this.actions.error(error)
        this.stop()
      }
    }
  }

  private cancelTurn() {
    this.turn?.abort()
    this.turn = undefined
    if (this.player) {
      this.player.onended = this.player.onerror = null
      this.player.pause()
      this.player.removeAttribute('src')
      this.player.load()
      this.player = undefined
    }
  }

  stop() {
    if (this.session.signal.aborted) return
    this.session.abort()
    this.cancelTurn()
    void this.capture?.cancel().catch(() => undefined)
    this.actions.analyser(null)
    this.actions.phase('off')
  }
}
