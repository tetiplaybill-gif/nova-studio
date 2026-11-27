import type { NovaMediaModel, NovaMediaModelType } from '@shared/ipc/schemas/novaMedia'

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
  return model.type === modelType[role] && (role !== 'vision' || model.inputModalities.includes('image'))
}

export function preferredForType(defaults: Record<string, string>, type: NovaMediaModelType) {
  const role = workstationRoles.find((role) => role !== 'code' && role !== 'vision' && modelType[role] === type)
  return role ? defaults[role] : undefined
}
