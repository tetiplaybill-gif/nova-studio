import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import WorkstationDefaults from '../WorkstationDefaults'

const { save } = vi.hoisted(() => ({ save: vi.fn().mockResolvedValue(undefined) }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@data/hooks/usePreference', () => ({ usePreference: () => [{ code: 'retired', tts: 'voice' }, save] }))
vi.mock('@renderer/hooks/useNovaMedia', () => ({
  useNovaCatalog: () => ({
    models: [
      { id: 'text', name: 'Text', type: 'chat', inputModalities: ['text'] },
      { id: 'vision', name: 'Vision', type: 'chat', inputModalities: ['text', 'image'] },
      { id: 'voice', name: 'Voice', type: 'speech', inputModalities: ['text'] }
    ],
    loading: false,
    error: null
  })
}))
vi.mock('@renderer/services/toast', () => ({ toast: { error: vi.fn() } }))
it('keeps unavailable IDs visible, filters vision capabilities and saves the selected role without discarding others', async () => {
  render(<WorkstationDefaults />)
  const code = screen.getByLabelText('settings.models.workstation.code') as HTMLSelectElement
  const vision = screen.getByLabelText('settings.models.workstation.vision') as HTMLSelectElement
  expect(code.value).toBe('retired')
  expect(code.selectedOptions[0].disabled).toBe(true)
  expect(Array.from(vision.options).map((o) => o.value)).toEqual(['', 'vision'])
  fireEvent.change(code, { target: { value: 'text' } })
  await waitFor(() => expect(save).toHaveBeenCalledWith({ code: 'text', tts: 'voice' }))
})
