import type { Modality, Model, ModelCapability, ReasoningEffort } from '@shared/data/types/model'
import { ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY } from '@shared/data/types/model'

const NOVA_TYPE_SHAPES: Record<string, Pick<Partial<Model>, 'capabilities' | 'endpointTypes'>> = {
  image: { capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION], endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION] },
  embeddings: { capabilities: [MODEL_CAPABILITY.EMBEDDING], endpointTypes: [ENDPOINT_TYPE.OPENAI_EMBEDDINGS] },
  rerank: { capabilities: [MODEL_CAPABILITY.RERANK] },
  speech: { capabilities: [MODEL_CAPABILITY.AUDIO_GENERATION], endpointTypes: [ENDPOINT_TYPE.OPENAI_TEXT_TO_SPEECH] },
  transcription: {
    capabilities: [MODEL_CAPABILITY.AUDIO_TRANSCRIPT],
    endpointTypes: [ENDPOINT_TYPE.OPENAI_AUDIO_TRANSCRIPTION]
  },
  video: { capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION], endpointTypes: [ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION] }
}

const mediaEndpoints: Record<string, string> = {
  '/v1/images': 'image',
  '/v1/videos': 'video',
  '/v1/embeddings': 'embeddings',
  '/v1/rerank': 'rerank',
  '/v1/audio/speech': 'speech',
  '/v1/audio/transcriptions': 'transcription'
}
const modalities = new Set<string>(Object.values(MODALITY))
const efforts: ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
interface NovaContract {
  reasoning?: Model['reasoning']
  tools?: boolean
  structured?: boolean
  contextWindow?: number
  maxOutputTokens?: number
}
const contractByModel = new Map<string, NovaContract>()
const positiveLimit = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {}

function readModalities(value: unknown): Modality[] | undefined {
  if (!Array.isArray(value)) return undefined
  return [
    ...new Set(value.map((x) => (x === 'embeddings' ? 'vector' : x)).filter((x): x is Modality => modalities.has(x)))
  ]
}

function readReasoning(raw: unknown): Model['reasoning'] {
  const info = record(raw)
  const levels = info.supported_efforts
  if (levels !== null && !Array.isArray(levels)) return undefined
  const values = efforts.filter(
    (e) => (levels === null || levels.includes(e)) && (e !== 'none' || info.mandatory !== true)
  )
  if (!values.length) return undefined
  const defaultEffort = values.find((e) => e === info.default_effort)
  return { selectableEfforts: values, controls: [{ kind: 'effort', values }], ...(defaultEffort && { defaultEffort }) }
}

// Only the model's public contract is shared with chat/Code. Account entitlements,
// authorized endpoints and customer pricing stay in the key-specific catalogue.
export function rememberNovaContract(row: Record<string, unknown>) {
  if (typeof row.id !== 'string') return false
  const next: NovaContract = {
    reasoning: readReasoning(row.reasoning),
    contextWindow: positiveLimit(row.context_length),
    maxOutputTokens: positiveLimit(record(row.top_provider).max_completion_tokens)
  }
  if (Array.isArray(row.supported_parameters)) {
    next.tools = row.supported_parameters.includes('tools')
    next.structured = row.supported_parameters.includes('structured_outputs')
  }
  if (JSON.stringify(contractByModel.get(row.id) ?? {}) === JSON.stringify(next)) return false
  contractByModel.set(row.id, next)
  return true
}

export function applyNovaContract(model: Model): Model {
  if (model.providerId !== 'nova') return model
  const actual = contractByModel.get(model.apiModelId ?? '')
  const reasoning = actual?.reasoning
  const preference = model.userDefaultReasoningEffort
  const userDefaultReasoningEffort =
    preference && reasoning?.selectableEfforts.includes(preference) ? preference : undefined
  const resolved = {
    ...model,
    reasoning:
      reasoning && userDefaultReasoningEffort ? { ...reasoning, defaultEffort: userDefaultReasoningEffort } : reasoning,
    userDefaultReasoningEffort
  }
  if (actual?.tools !== undefined) {
    const capabilities = new Set(model.capabilities)
    if (actual.tools) capabilities.add(MODEL_CAPABILITY.FUNCTION_CALL)
    else capabilities.delete(MODEL_CAPABILITY.FUNCTION_CALL)
    if (actual.structured) capabilities.add(MODEL_CAPABILITY.STRUCTURED_OUTPUT)
    else capabilities.delete(MODEL_CAPABILITY.STRUCTURED_OUTPUT)
    resolved.capabilities = [...capabilities]
  }
  // User limits can be lower than the provider's ceiling.
  if (actual?.contextWindow)
    resolved.contextWindow = Math.min(positiveLimit(model.contextWindow) ?? actual.contextWindow, actual.contextWindow)
  if (actual?.maxOutputTokens)
    resolved.maxOutputTokens = Math.min(
      positiveLimit(model.maxOutputTokens) ?? actual.maxOutputTokens,
      actual.maxOutputTokens
    )
  return resolved
}

export function novaModelShape(item: Record<string, unknown>): Partial<Model> | null {
  if (item.prepaid_available === false) return null
  const primary = typeof item.type === 'string' ? item.type : 'chat'
  const endpoints = Array.isArray(item.endpoints) ? item.endpoints : null
  const architecture = record(item.architecture)
  const input = readModalities(architecture.input_modalities)
  const output = readModalities(architecture.output_modalities)
  const chat = endpoints
    ? endpoints.includes('/v1/chat/completions') &&
      item.prepaid_chat_available !== false &&
      (!output || output.includes('text'))
    : primary === 'chat'
  const types = endpoints
    ? Object.entries(mediaEndpoints)
        .filter(([path]) => endpoints.includes(path))
        .map(([, type]) => type)
    : NOVA_TYPE_SHAPES[primary]
      ? [primary]
      : []
  if (!chat && !types.length) return null
  const shape: Partial<Model> = {}
  const capabilities = new Set<ModelCapability>()
  const endpointTypes = types.flatMap((type) => NOVA_TYPE_SHAPES[type].endpointTypes ?? [])
  if (chat && endpointTypes.length) endpointTypes.unshift(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
  if (endpointTypes.length) shape.endpointTypes = endpointTypes
  for (const type of types) for (const cap of NOVA_TYPE_SHAPES[type].capabilities ?? []) capabilities.add(cap)
  if (input) shape.inputModalities = input
  if (output) shape.outputModalities = output
  if (input?.includes('image')) capabilities.add(MODEL_CAPABILITY.IMAGE_RECOGNITION)
  if (input?.includes('audio')) capabilities.add(MODEL_CAPABILITY.AUDIO_RECOGNITION)
  if (input?.includes('video')) capabilities.add(MODEL_CAPABILITY.VIDEO_RECOGNITION)
  if (Array.isArray(architecture.input_modalities) && architecture.input_modalities.includes('file'))
    capabilities.add(MODEL_CAPABILITY.FILE_INPUT)
  if (Array.isArray(item.supported_parameters)) {
    if (item.supported_parameters.includes('tools')) capabilities.add(MODEL_CAPABILITY.FUNCTION_CALL)
    if (item.supported_parameters.includes('structured_outputs')) capabilities.add(MODEL_CAPABILITY.STRUCTURED_OUTPUT)
  }
  const reasoning = readReasoning(item.reasoning)
  if (reasoning) shape.reasoning = reasoning
  if (reasoning || item.supports_reasoning === true) capabilities.add(MODEL_CAPABILITY.REASONING)
  if (capabilities.size || Array.isArray(item.supported_parameters)) shape.capabilities = [...capabilities]
  const maxOutput = record(item.top_provider).max_completion_tokens
  if (typeof maxOutput === 'number' && Number.isSafeInteger(maxOutput) && maxOutput > 0)
    shape.maxOutputTokens = maxOutput
  if (typeof item.context_length === 'number' && Number.isSafeInteger(item.context_length) && item.context_length > 0)
    shape.contextWindow = item.context_length
  return shape
}
