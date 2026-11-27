import { application } from '@application'
import { cloneProviders, cloneList, cloneModels, cloneSpeak, cloneCreate } from '@main/services/nova/elevenLabsVoices'
import { novaAccountService } from '@main/services/nova/NovaAccountService'
import type { novaRequestSchemas } from '@shared/ipc/schemas/nova'
import type { novaMediaRequestSchemas } from '@shared/ipc/schemas/novaMedia'
import type { IpcHandlersFor } from '@shared/ipc/types'

const media = () => application.get('NovaMediaService')

export const novaHandlers: IpcHandlersFor<typeof novaRequestSchemas> = {
  'nova.status': () => novaAccountService.status(),
  'nova.sign_in': ({ email, password, otp }) => novaAccountService.signIn(email, password, otp),
  'nova.create_key': () => novaAccountService.createKey(),
  'nova.summary': () => novaAccountService.summary(),
  'nova.sign_out': () => novaAccountService.signOut(),
  'nova.portal': (request) => novaAccountService.portal(request)
}

export const novaMediaHandlers: IpcHandlersFor<typeof novaMediaRequestSchemas> = {
  'nova.media.catalog_health': () => media().catalogHealth(),
  'nova.media.catalog': ({ refresh }) => media().catalog(refresh),
  'nova.media.enhance_prompt': ({ prompt, kind }) => media().enhancePrompt(prompt, kind),
  'nova.media.reveal': async ({ path }) => media().reveal(path),
  'nova.media.save_as': ({ path, suggestedName }) => media().saveAs(path, suggestedName),
  'nova.media.save_image': ({ dataUrl, suggestedName }) => media().saveImage(dataUrl, suggestedName),
  'nova.media.disk_url': async ({ path }, { senderId }) => {
    const manager = application.get('WindowManager')
    if (!senderId || !['main', 'subWindow'].includes(manager.getWindowType(senderId) ?? '')) return null
    const sender = manager.getWindow(senderId)?.webContents
    return sender ? application.get('MediaProtocolService').diskUrl(path, sender) : null
  },
  'nova.media.read_file': ({ path }) => media().readFile(path),
  'nova.video.list': async () => media().listVideos(),
  'nova.video.create': (input) => media().createVideos(input),
  'nova.video.retry': ({ id }) => media().retryVideo(id),
  'nova.video.update': async ({ id, favorite }) => media().updateVideo(id, favorite),
  'nova.video.delete': ({ ids }) => media().deleteVideos(ids),
  'nova.video.input_image': ({ path }) => media().inputImage(path),
  'nova.voice.clone.providers': async () => cloneProviders(),
  'nova.voice.clone.list': cloneList,
  'nova.voice.clone.models': cloneModels,
  'nova.voice.clone.create': cloneCreate,
  'nova.voice.clone.speak': async (input) => media().saveClonedSpeech(input, await cloneSpeak(input)),
  'nova.speech.list': async () => media().listSpeech(),
  'nova.speech.synthesize': (input) => media().synthesize(input),
  'nova.speech.delete': ({ ids }) => media().deleteSpeech(ids),
  'nova.transcription.list': async () => media().listTranscripts(),
  'nova.transcription.run': (input) => media().transcribe(input),
  'nova.transcription.delete': ({ ids }) => media().deleteTranscripts(ids),
  'nova.voice.settings': async () => media().voiceSettings(),
  'nova.voice.update_settings': (changes) => media().updateVoiceSettings(changes),
  'nova.extraction.run': (input) => media().extract(input),
  'nova.decision.run': (input) => media().decide(input)
}
