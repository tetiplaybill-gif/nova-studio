import { beforeEach, expect, it, vi } from 'vitest'

import { acquireMicrophone } from '../microphoneLease'

const service = vi.hoisted(() => ({
  initialize: vi.fn(),
  startRecording: vi.fn(),
  discardSession: vi.fn(),
  subscribeCommands: vi.fn(),
  subscribeInterruptions: vi.fn()
}))
vi.mock('@renderer/services/voice', () => ({ voiceService: service }))

beforeEach(() => {
  vi.resetAllMocks()
  service.initialize.mockResolvedValue(undefined)
  service.discardSession.mockResolvedValue(undefined)
  service.subscribeInterruptions.mockReturnValue(vi.fn())
  service.subscribeCommands.mockReturnValue(vi.fn())
})

it('discards its admitted session exactly once even if the caller releases after abort', async () => {
  const controller = new AbortController()
  const id = crypto.randomUUID()
  service.startRecording.mockReturnValue({ result: Promise.resolve() })
  const release = await acquireMicrophone(controller.signal, vi.fn(), id)
  expect(service.startRecording).toHaveBeenCalledWith({ sessionId: id, source: 'dictation' })
  controller.abort()
  release()
  expect(service.discardSession).toHaveBeenCalledExactlyOnceWith(id)
})

it('never discards an ungranted microphone session and detaches listeners on a permission refusal', async () => {
  const off = vi.fn()
  service.subscribeCommands.mockReturnValue(off)
  service.startRecording.mockReturnValue({ result: Promise.reject(new Error('denied')) })
  await expect(acquireMicrophone(new AbortController().signal, vi.fn())).rejects.toThrow('denied')
  expect(service.discardSession).not.toHaveBeenCalled()
  expect(off).toHaveBeenCalledOnce()
})

it('releases an admitted session if the caller aborted while permission was pending', async () => {
  const controller = new AbortController()
  const id = crypto.randomUUID()
  service.startRecording.mockImplementation(() => {
    controller.abort()
    return { result: Promise.resolve() }
  })
  await expect(acquireMicrophone(controller.signal, vi.fn(), id)).rejects.toThrow()
  expect(service.discardSession).toHaveBeenCalledExactlyOnceWith(id)
})
