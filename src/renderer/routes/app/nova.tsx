import { createFileRoute } from '@tanstack/react-router'

import NovaCenterPage from '@renderer/pages/novaCenter/NovaCenterPage'

export const Route = createFileRoute('/app/nova')({
  component: NovaCenterPage
})
