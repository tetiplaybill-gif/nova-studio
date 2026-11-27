import { createFileRoute } from '@tanstack/react-router'

import MissionControl from '@renderer/pages/start/MissionControl'

export const Route = createFileRoute('/app/home')({
  component: MissionControl
})
