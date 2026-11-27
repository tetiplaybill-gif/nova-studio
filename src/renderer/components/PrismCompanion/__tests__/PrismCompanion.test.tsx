// @vitest-environment jsdom
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

import { CompanionSprite, PrismCompanion } from '../PrismCompanion'
import { SPRITES } from '../sprites'

describe('PrismCompanion', () => {
  beforeEach(() => MockUsePreferenceUtils.resetMocks())

  it('keeps every sprite on its 12 × 12 grid with a colour for each pixel', () => {
    for (const sprite of Object.values(SPRITES)) {
      expect(sprite.rows).toHaveLength(12)
      for (const row of sprite.rows) {
        expect(row).toHaveLength(12)
        for (const key of row) if (key !== '-') expect(sprite.palette[key]).toBeTruthy()
      }
    }
  })

  it('draws one square per filled pixel', () => {
    const { container } = render(<CompanionSprite id="spark" />)
    const filled = SPRITES.spark.rows.join('').replaceAll('-', '').length
    expect(container.querySelectorAll('rect')).toHaveLength(filled)
  })

  it('is hidden when turned off and only animates while busy or after a click', () => {
    MockUsePreferenceUtils.setPreferenceValue('workstation.companion', 'off')
    const { container, rerender } = render(<PrismCompanion busy={false} />)
    expect(container).toBeEmptyDOMElement()

    MockUsePreferenceUtils.setPreferenceValue('workstation.companion', 'comet')
    rerender(<PrismCompanion busy={false} />)
    const button = screen.getByRole('button', { name: 'settings.workstation.companionComet' })
    expect(button).not.toHaveAttribute('data-busy')
    expect(button).not.toHaveAttribute('data-hop')

    rerender(<PrismCompanion busy />)
    expect(button).toHaveAttribute('data-busy', 'true')
    fireEvent.click(button)
    expect(button).toHaveAttribute('data-hop', 'a')
  })
})
