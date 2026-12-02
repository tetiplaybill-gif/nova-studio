import { describe, expect, it } from 'vitest'

import type { Model } from '@shared/data/types/model'

import { applyNovaContract, novaModelShape, rememberNovaContract } from '../novaModelCatalog'

describe('novaModelShape', () => {
  it('gives each NOVA model type the capability and endpoint the app routes by', () => {
    expect(novaModelShape({ type: 'image', endpoints: ['/v1/images'] })).toEqual({
      capabilities: ['image-generation'],
      endpointTypes: ['openai-image-generation']
    })
    expect(novaModelShape({ type: 'embeddings' })).toEqual({
      capabilities: ['embedding'],
      endpointTypes: ['openai-embeddings']
    })
    expect(novaModelShape({ type: 'rerank' })).toEqual({ capabilities: ['rerank'] })
    expect(novaModelShape({ type: 'speech' })?.endpointTypes).toEqual(['openai-text-to-speech'])
    expect(novaModelShape({ type: 'transcription' })?.endpointTypes).toEqual(['openai-audio-transcription'])
    expect(novaModelShape({ type: 'video' })?.endpointTypes).toEqual(['openai-video-generation'])
  })

  it('keeps chat models as chat, marks chat models that also draw, and skips API-only types', () => {
    expect(novaModelShape({ type: 'chat', endpoints: ['/v1/chat/completions'] })).toEqual({})
    expect(novaModelShape({})).toEqual({})
    expect(novaModelShape({ type: 'chat', endpoints: ['/v1/chat/completions', '/v1/images'] })).toEqual({
      capabilities: ['image-generation'],
      endpointTypes: ['openai-chat-completions', 'openai-image-generation']
    })
    expect(novaModelShape({ type: 'decisions' })).toBeNull()
    expect(novaModelShape({ type: 'extractions' })).toBeNull()
  })
  it('uses authorized endpoints and provider-declared tools, modalities and limits', () => {
    const mixed = {
      type: 'chat',
      endpoints: ['/v1/chat/completions', '/v1/videos'],
      supported_parameters: ['tools', 'structured_outputs'],
      architecture: { input_modalities: ['text', 'image', 'file'], output_modalities: ['text', 'video'] },
      context_length: 10000,
      top_provider: { max_completion_tokens: 2000 }
    }
    expect(novaModelShape(mixed)).toMatchObject({
      endpointTypes: ['openai-chat-completions', 'openai-video-generation'],
      capabilities: expect.arrayContaining([
        'video-generation',
        'function-call',
        'structured-output',
        'image-recognition',
        'file-input'
      ]),
      contextWindow: 10000,
      maxOutputTokens: 2000
    })
    expect(novaModelShape({ ...mixed, endpoints: ['/v1/videos'] })?.endpointTypes).toEqual(['openai-video-generation'])
    expect(novaModelShape({ ...mixed, prepaid_available: false })).toBeNull()
    expect(novaModelShape({ type: 'chat', endpoints: ['/v1/batches'] })).toBeNull()
  })

  it('only exposes efforts explicitly accepted by the gateway and drops stale preferences', () => {
    const m = { providerId: 'nova', apiModelId: 'test/mixed', userDefaultReasoningEffort: 'ultra' } as Model
    expect(applyNovaContract(m).reasoning).toBeUndefined()
    rememberNovaContract({
      id: m.apiModelId,
      reasoning: { supported_efforts: ['none', 'low', 'high'], mandatory: true, default_effort: 'low' }
    })
    expect(applyNovaContract(m)).toMatchObject({
      userDefaultReasoningEffort: undefined,
      reasoning: { selectableEfforts: ['low', 'high'], defaultEffort: 'low' }
    })
    expect(novaModelShape({ reasoning: { supported_efforts: null } })?.reasoning?.selectableEfforts).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ])
    rememberNovaContract({ id: m.apiModelId })
    expect(applyNovaContract(m).reasoning).toBeUndefined()
  })
  it('refreshes existing model records without changing their IDs or overriding a lower user limit', () => {
    const m = {
      providerId: 'nova',
      apiModelId: 'fixture/current',
      capabilities: ['structured-output'],
      contextWindow: 4096,
      maxOutputTokens: 6000
    } as Model
    rememberNovaContract({
      id: m.apiModelId,
      supported_parameters: ['tools'],
      context_length: 100000,
      top_provider: { max_completion_tokens: 2048 }
    })
    expect(applyNovaContract(m)).toMatchObject({
      apiModelId: m.apiModelId,
      capabilities: ['function-call'],
      contextWindow: 4096,
      maxOutputTokens: 2048
    })
    rememberNovaContract({ id: m.apiModelId, supported_parameters: [] })
    expect(applyNovaContract(m).capabilities).toEqual([])
  })
})
