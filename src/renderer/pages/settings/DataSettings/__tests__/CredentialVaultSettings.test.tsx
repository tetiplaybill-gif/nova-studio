import '@testing-library/jest-dom/vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import CredentialVaultSettings from '../CredentialVaultSettings'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (s: string) => s.split('.').at(-1) }) }))
describe('credential vault control panel', () => {
  beforeEach(() => {
    request.mockReset()
  })
  it('requires matching confirmed passwords, saves via native file picker, clears them, and refreshes status', async () => {
    let enabled = false
    request.mockImplementation(async (route: string) => {
      if (route.endsWith('status')) return { enabled, available: true }
      enabled = true
      return 'completed'
    })
    render(<CredentialVaultSettings />)
    expect(await screen.findByText('legacy')).toBeInTheDocument()
    const apply = screen.getByRole('button', { name: 'choose' })
    fireEvent.change(screen.getByLabelText('pass'), { target: { value: 'synthetic-confirmation' } })
    expect(apply).toBeDisabled()
    fireEvent.change(screen.getByLabelText('confirm'), { target: { value: 'synthetic-confirmation' } })
    fireEvent.click(apply)
    await waitFor(() => expect(screen.getByText('enabled')).toBeInTheDocument())
    expect(request).toHaveBeenCalledWith('workstation.vault_recovery', {
      operation: 'protect',
      passphrase: 'synthetic-confirmation'
    })
    expect(screen.getByLabelText('pass')).toHaveValue('')
  })
  it('allows pre-import on a new device without activating protection and clears the password on cancellation', async () => {
    request.mockImplementation(async (route: string) =>
      route.endsWith('status') ? { enabled: false, available: true } : 'cancelled'
    )
    render(<CredentialVaultSettings />)
    await screen.findByText('legacy')
    fireEvent.change(screen.getByLabelText('action'), { target: { value: 'import' } })
    expect(screen.queryByLabelText('confirm')).toBeNull()
    fireEvent.change(screen.getByLabelText('pass'), { target: { value: 'synthetic-recovery' } })
    fireEvent.click(screen.getByRole('button', { name: 'choose' }))
    expect(await screen.findByText('cancelled')).toBeInTheDocument()
    expect(screen.getByText('legacy')).toBeInTheDocument()
    expect(screen.getByLabelText('pass')).toHaveValue('')
  })
})
