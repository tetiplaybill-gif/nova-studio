import type { NovaMediaModel, NovaMediaModelType } from '@shared/ipc/schemas/novaMedia'

const endpoints: Record<NovaMediaModelType, string> = {
  chat: '/v1/chat/completions',
  image: '/v1/images',
  video: '/v1/videos',
  speech: '/v1/audio/speech',
  transcription: '/v1/audio/transcriptions',
  embeddings: '/v1/embeddings',
  rerank: '/v1/rerank',
  decisions: '/v1/decisions',
  extractions: '/v1/extractions'
}

/** One model can serve several endpoints. Old saved catalogues may only have its primary type. */
export function supportsNovaMediaType(model: NovaMediaModel, type: NovaMediaModelType): boolean {
  if (type === 'chat' && model.outputModalities?.length && !model.outputModalities.includes('text')) return false
  return model.endpoints?.length ? model.endpoints.includes(endpoints[type]) : model.type === type
}

/** Prefer the configured model when this account can call it and display its price before submission. */
export function defaultNovaTextModel(models: NovaMediaModel[], preferred: string) {
  const available = models.filter(
    (m) =>
      supportsNovaMediaType(m, 'chat') &&
      m.inputModalities.includes('text') &&
      m.pricing.prompt !== undefined &&
      m.pricing.completion !== undefined
  )
  return available.find((m) => m.id === preferred) ?? available[0]
}

export const workstationRoles = ['chat', 'code', 'vision', 'image', 'video', 'tts', 'stt', 'embedding'] as const
export type WorkstationRole = (typeof workstationRoles)[number]
const modelType: Record<WorkstationRole, NovaMediaModelType> = {
  chat: 'chat',
  code: 'chat',
  vision: 'chat',
  image: 'image',
  video: 'video',
  tts: 'speech',
  stt: 'transcription',
  embedding: 'embeddings'
}
export function supportsWorkstationRole(model: NovaMediaModel, role: WorkstationRole) {
  return supportsNovaMediaType(model, modelType[role]) && (role !== 'vision' || model.inputModalities.includes('image'))
}

export function preferredForType(defaults: Record<string, string>, type: NovaMediaModelType) {
  const role = workstationRoles.find((role) => role !== 'code' && role !== 'vision' && modelType[role] === type)
  return role ? defaults[role] : undefined
}
