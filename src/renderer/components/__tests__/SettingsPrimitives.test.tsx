import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { SettingGroup, SettingRow, SettingsContentColumn } from '../SettingsPrimitives'

describe('settings scroll boundary', () => {
  it('keeps page spacing inside the content so the scrollbar reaches the boundary', () => {
    render(<SettingsContentColumn data-testid="settings-content">Content</SettingsContentColumn>)

    const root = screen.getByTestId('settings-content')
    // Padding ownership is the scrollbar-edge regression contract.
    expect(root.querySelector('[data-slot=scroll-area-content]')).toHaveClass('p-6')
    expect(root).not.toHaveClass('p-6')
    expect(root.querySelector('[data-slot=scroll-area-viewport]')).not.toHaveClass('p-6')
  })
})

describe('optical settings panels', () => {
  it('keeps a form draft mounted and editable when the fold is closed and opened again', () => {
    const { container } = render(
      <SettingGroup heading="Connection">
        <SettingRow label="Endpoint">
          <input aria-label="Endpoint" defaultValue="localhost" />
        </SettingRow>
      </SettingGroup>
    )
    const field = screen.getByRole('textbox', { name: 'Endpoint' })
    const fold = container.querySelector('details')!
    const trigger = container.querySelector('summary')!
    expect(fold.open).toBe(true)
    fireEvent.change(field, { target: { value: 'localhost:8080' } })
    fireEvent.click(trigger)
    expect(fold.open).toBe(false)
    fireEvent.click(trigger)
    expect(fold.open).toBe(true)
    expect(screen.getByRole('textbox', { name: 'Endpoint' })).toHaveValue('localhost:8080')
  })
})
