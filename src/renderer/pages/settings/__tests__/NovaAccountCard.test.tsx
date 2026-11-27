import '@testing-library/jest-dom/vitest'
import { act, render, renderHook, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { notifyNovaAccountChanged, useNovaCatalog } from '@renderer/hooks/useNovaMedia'

import NovaAccountCard from '../NovaAccountCard'

const { provider, requestMock } = vi.hoisted(() => ({
  provider: { id: 'nova', apiKeys: [] as Array<{ id: string; label?: string; isEnabled: boolean }> },
  requestMock: vi.fn()
}))

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: (...args: unknown[]) => requestMock(...args) } }))
vi.mock('@renderer/hooks/useProvider', () => ({ useProviderById: () => ({ provider: { ...provider } }) }))

const account = { email: 'buyer@example.com', name: 'Buyer', balanceUsd: 12.5, group: 'Retail', keyActive: true }

describe('NovaAccountCard', () => {
  beforeEach(() => {
    provider.apiKeys = []
    requestMock.mockReset()
  })

  it('shows the account as soon as the user signs in, without leaving Settings', async () => {
    requestMock.mockResolvedValue(null)
    const view = render(<NovaAccountCard />)
    expect(await screen.findByText('nova_ui.settings.signed_out')).toBeInTheDocument()

    requestMock.mockResolvedValue(account)
    provider.apiKeys = [{ id: 'k1', label: 'NOVA Studio', isEnabled: true }]
    view.rerender(<NovaAccountCard />)

    expect(await screen.findByText('Buyer')).toBeInTheDocument()
  })

  it('goes back to signed out when the user signs out', async () => {
    provider.apiKeys = [{ id: 'k1', label: 'NOVA Studio', isEnabled: true }]
    requestMock.mockResolvedValue(account)
    const view = render(<NovaAccountCard />)
    expect(await screen.findByText('Buyer')).toBeInTheDocument()

    requestMock.mockResolvedValue(null)
    provider.apiKeys = []
    view.rerender(<NovaAccountCard />)

    expect(await screen.findByText('nova_ui.settings.signed_out')).toBeInTheDocument()
  })

  it('keeps the customer identity visible when the balance endpoint cannot be reached', async () => {
    requestMock.mockImplementation(async (route: string) => {
      if (route === 'nova.status') return { signedIn: true, email: account.email, name: account.name }
      throw new Error('offline')
    })
    render(<NovaAccountCard />)

    expect(await screen.findByText('Buyer')).toBeInTheDocument()
    expect(screen.getByText('settings.provider.nova.error.unavailable')).toBeInTheDocument()
  })

  it('shows a newly signed-in customer whose key still needs to be provisioned', async () => {
    requestMock.mockResolvedValue(null)
    render(<NovaAccountCard />)
    expect(await screen.findByText('nova_ui.settings.signed_out')).toBeInTheDocument()

    requestMock.mockResolvedValue({ ...account, keyActive: false })
    act(() => notifyNovaAccountChanged())

    expect(await screen.findByText('Buyer')).toBeInTheDocument()
    expect(screen.getByText('nova_ui.settings.connect')).toBeInTheDocument()
  })
})

it('updates an open media picker after NOVA connects and clears it on sign-out', async () => {
  const model = { id: 'gpt-test', name: 'Text model', type: 'chat' }
  requestMock.mockReset()
  requestMock.mockResolvedValue({ ok: false, error: 'no_key' })
  const { result } = renderHook(() => useNovaCatalog('chat'))
  await waitFor(() => expect(result.current.error?.error).toBe('no_key'))
  expect(result.current.models).toEqual([])

  requestMock.mockResolvedValue({ ok: true, data: [model] })
  act(() => notifyNovaAccountChanged())
  await waitFor(() => expect(result.current.models.map((entry) => entry.id)).toEqual(['gpt-test']))
  expect(result.current.error).toBeNull()

  requestMock.mockResolvedValue({ ok: false, error: 'no_key' })
  act(() => notifyNovaAccountChanged())
  expect(result.current.models).toEqual([])
  await waitFor(() => expect(result.current.error?.error).toBe('no_key'))
})
