// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const request = vi.hoisted(() => vi.fn())
const openWebsite = vi.hoisted(() => vi.fn(async () => {}))
const openSettings = vi.hoisted(() => vi.fn())

vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.mock('@renderer/services/website', () => ({ openExternalWebsite: openWebsite }))
vi.mock('@renderer/services/mainWindowNavigation', () => ({ openSettingsTab: openSettings }))
vi.mock('@renderer/services/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } })
}))

import NovaCenterPage from '../NovaCenterPage'

const KEY_ID = '01JX0000000000000000000001'
const OTHER_ID = '01JX0000000000000000000009'

beforeEach(() => {
  request.mockReset()
  openWebsite.mockClear()
  openSettings.mockClear()
})

describe('NovaCenterPage', () => {
  it('offers sign-in and still shows the site notice when signed out', async () => {
    request.mockResolvedValue({ ok: true, data: { signedIn: false, site: { announcement: 'Maintenance tonight' } } })
    render(<NovaCenterPage />)

    expect(await screen.findByText('Maintenance tonight')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: 'nova_center.sign_in' })[0])
    expect(openSettings).toHaveBeenCalledWith('/settings/profile')
    expect(request).toHaveBeenCalledWith('nova.portal', { op: 'overview' })
  })

  it('shows balances and sends top-up to the website checkout', async () => {
    request.mockResolvedValue({
      ok: true,
      data: {
        signedIn: true,
        site: {},
        user: { email: 'buyer@example.com', balance_minor: 1250 },
        api: { wallet: { available_micro: 3_500_000, held_micro: 0 }, keys: [] }
      }
    })
    render(<NovaCenterPage />)

    expect(await screen.findByText('$3.50')).toBeInTheDocument()
    expect(screen.getByText('$12.50')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /nova_center.top_up/ })[0])
    expect(openWebsite).toHaveBeenCalledWith('https://cdkai.cc/console#funds')
  })

  it('never offers to revoke this device’s key and confirms before revoking another', async () => {
    request.mockImplementation(async (_route: string, input: { op: string }) =>
      input.op === 'key.revoke'
        ? { ok: true, data: { status: 'revoked' } }
        : {
            ok: true,
            data: {
              signedIn: true,
              site: {},
              user: {},
              api: {
                wallet: {},
                keys: [
                  { id: KEY_ID, name: 'NOVA Studio · Mac', prefix: 'sk-nova-ab', current: true },
                  { id: OTHER_ID, name: 'CI', prefix: 'sk-nova-cd', current: false }
                ]
              }
            }
          }
    )
    render(<NovaCenterPage />)
    fireEvent.click(await screen.findByRole('button', { name: 'nova_center.section.keys' }))

    const studioRow = (await screen.findByText('NOVA Studio · Mac')).closest('tr')!
    expect(within(studioRow).queryByRole('button', { name: 'nova_center.keys.revoke' })).toBeNull()

    const otherRow = screen.getByText('CI').closest('tr')!
    fireEvent.click(within(otherRow).getByRole('button', { name: 'nova_center.keys.revoke' }))
    expect(request).not.toHaveBeenCalledWith('nova.portal', { op: 'key.revoke', id: OTHER_ID })
    fireEvent.click(within(otherRow).getByRole('button', { name: 'nova_center.keys.confirm_revoke' }))
    await waitFor(() => expect(request).toHaveBeenCalledWith('nova.portal', { op: 'key.revoke', id: OTHER_ID }))
  })
})
