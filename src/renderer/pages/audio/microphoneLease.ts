import { voiceService } from '@renderer/services/voice'

/** The main process grants capture only while this window owns a recording session. */
export async function acquireMicrophone(signal: AbortSignal, interrupted: () => void, sessionId = crypto.randomUUID()) {
  signal.throwIfAborted()
  await voiceService.initialize()
  signal.throwIfAborted()
  const unsubscribeInterruptions = voiceService.subscribeInterruptions(interrupted)
  const unsubscribeCommands = voiceService.subscribeCommands((event) => {
    if (event.sessionId === sessionId && event.command === 'stop') interrupted()
  })
  let admitted = false
  let released = false
  const release = () => {
    if (released) return
    released = true
    signal.removeEventListener('abort', release)
    unsubscribeCommands()
    unsubscribeInterruptions()
    if (admitted) void voiceService.discardSession(sessionId).catch(() => undefined)
  }
  try {
    await voiceService.startRecording({ sessionId, source: 'dictation' }).result
    admitted = true
    signal.throwIfAborted()
    signal.addEventListener('abort', release, { once: true })
    return release
  } catch (error) {
    release()
    throw error
  }
}
