import { describe, expect, it } from 'vitest'

import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import { createPiPlanningExtension, PLANNING_PROMPT, PLANNING_SECTION } from '../planningExtension'

type Handler = (event: { systemPromptOptions: { sections: Record<string, string> } }) => Promise<void>

function load(getMode: () => AgentPermissionMode | undefined) {
  let handler: Handler | undefined
  const pi = { on: (name: string, fn: Handler) => name === 'before_agent_start' && (handler = fn) }
  createPiPlanningExtension(getMode)(pi as never)
  return handler!
}

describe('Pi planning extension', () => {
  it('adds the Planning brief while the mode is plan and removes it afterwards', async () => {
    let mode: AgentPermissionMode = 'plan'
    const handler = load(() => mode)
    const event = { systemPromptOptions: { sections: { agent_identity: 'me' } as Record<string, string> } }
    await handler(event)
    expect(event.systemPromptOptions.sections[PLANNING_SECTION]).toBe(PLANNING_PROMPT)
    mode = 'default'
    await handler(event)
    expect(event.systemPromptOptions.sections).toEqual({ agent_identity: 'me' })
  })
})
