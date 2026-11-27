import type { ExtensionFactory } from '@earendil-works/pi-coding-agent'

import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

/** System-prompt section key; present only while the conversation is in Planning mode. */
export const PLANNING_SECTION = 'planning_mode'

export const PLANNING_PROMPT = [
  'The conversation is in Planning mode. Tools that would change files, run commands with side effects or install anything are blocked; reading and searching are allowed.',
  'Research the codebase first, then reply with an implementation plan in Markdown and stop:',
  '1. Goal: what will be true when the work is done.',
  '2. Proposed changes: each file to create or modify and what changes in it.',
  '3. Steps in order.',
  '4. Verification: the checks or commands you will run afterwards.',
  '5. Open questions, if any.',
  'Do not start implementing. The user approves the plan with Proceed, which leaves Planning mode, or replies with feedback for you to revise the plan.'
].join('\n')

/** Adds the Planning-mode brief each turn while the mode is `plan`, and removes it otherwise. */
export function createPiPlanningExtension(getMode: () => AgentPermissionMode | undefined): ExtensionFactory {
  return (pi) => {
    pi.on('before_agent_start', async (event) => {
      if (getMode() === 'plan') event.systemPromptOptions.sections[PLANNING_SECTION] = PLANNING_PROMPT
      else delete event.systemPromptOptions.sections[PLANNING_SECTION]
    })
  }
}
