import { createFileRoute, redirect } from '@tanstack/react-router'

export const Route = createFileRoute('/voice')({
  beforeLoad: () => {
    throw redirect({ to: '/app/audio', replace: true })
  }
})
