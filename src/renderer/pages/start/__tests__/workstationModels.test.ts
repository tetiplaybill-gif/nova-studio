import { expect, it } from 'vitest'

import type { NovaMediaModel } from '@shared/ipc/schemas/novaMedia'

import { recommendModels } from '../workstationModels'
const model = (id: string, type: NovaMediaModel['type'], pricing: Record<string, number>): NovaMediaModel => ({
  id,
  type,
  name: id,
  pricing,
  endpoints: [],
  inputModalities: [],
  voices: [],
  video: null
})
it('uses actual modality, keeps unknown prices distinct from zero, and favors tool-capable code models', () => {
  const catalog = [
    model('unknown', 'chat', {}),
    model('small', 'chat', { prompt: 0 }),
    model('tools', 'chat', { prompt: 0.01 }),
    model('film', 'video', { second: 0.1 })
  ]
  const result = recommendModels(
    {
      id: 'p',
      name: 'p',
      root: '/p',
      partial: false,
      visited: 40,
      files: { document: 0, code: 5, image: 0, audio: 1, video: 2 }
    },
    catalog,
    new Map([['tools', { tools: true }]])
  )
  expect(result.map((r) => [r.role, r.modelId, r.price])).toEqual([
    ['chat', 'small', 0],
    ['code', 'tools', 0.01],
    ['video', 'film', 0.1]
  ])
})

it('honors a compatible workspace model and recovers when a saved model disappears or changes modality', () => {
  const project = {
    id: 'p',
    name: 'p',
    root: '/p',
    partial: false,
    visited: 3,
    files: { document: 2, code: 1, image: 1, audio: 0, video: 0 }
  }
  const catalog = [
    model('fast', 'chat', { prompt: 0 }),
    model('custom', 'chat', { prompt: 0.2 }),
    model('paint', 'image', { image: 1 })
  ]
  const result = recommendModels(project, catalog, new Map(), { code: 'custom', vision: 'paint', image: 'removed' })
  expect(result.map((r) => [r.role, r.modelId])).toEqual([
    ['chat', 'fast'],
    ['code', 'custom'],
    ['image', 'paint']
  ])
})
