import { createFileRoute } from '@tanstack/react-router'

import AudioPage, { VOICE_TABS, type VoiceTab } from '@renderer/pages/audio/AudioPage'

export const Route = createFileRoute('/app/audio')({
  validateSearch: (raw: Record<string, unknown>): { tab?: VoiceTab } => ({
    tab: VOICE_TABS.includes(raw.tab as VoiceTab) ? (raw.tab as VoiceTab) : undefined
  }),
  component: VoiceRoute
})

function VoiceRoute() {
  const { tab = 'conversation' } = Route.useSearch()
  const navigate = Route.useNavigate()
  return <AudioPage tab={tab} onTabChange={(next) => void navigate({ search: { tab: next }, replace: true })} />
}
