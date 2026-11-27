import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

import { NOVA_PROVIDER_ID } from '@shared/data/presets/nova'

import { ProjectSuggestions } from '../ProjectSuggestions'
const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en-US' } }) }))
vi.mock('@data/hooks/usePreference', () => ({ usePreference: () => [{ code: 'exact-code-model' }] }))
vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({
    models: [{ providerId: NOVA_PROVIDER_ID, id: 'configured-db-id', apiModelId: 'exact-code-model' }]
  })
}))
vi.mock('@renderer/utils/model', () => ({ readDefaultModel: vi.fn() }))
beforeEach(() => request.mockReset())
it('requests only the configured model then lets the user accept one edit and reject the other', async () => {
  request.mockResolvedValue({ text: '[{"before":"red","after":"green"},{"before":"cold","after":"warm"}]' })
  const apply = vi.fn(),
    props = { draft: 'red and cold', locked: false, apply }
  const view = render(<ProjectSuggestions {...props} />)
  fireEvent.click(screen.getByText('AI edit suggestions'))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'change colours' } })
  fireEvent.click(screen.getByText('Generate edits'))
  const accept = await screen.findAllByText('Accept edit')
  expect(request).toHaveBeenCalledWith(
    'ai.text.generate',
    expect.objectContaining({ uniqueModelId: 'configured-db-id', disableTools: true })
  )
  expect(apply).not.toHaveBeenCalled()
  fireEvent.click(accept[0])
  expect(apply).toHaveBeenCalledWith('green and cold')
  view.rerender(<ProjectSuggestions {...props} draft="green and cold" />)
  fireEvent.click(screen.getByText('Reject edit'))
  expect(apply).toHaveBeenCalledTimes(1)
})
it('invalidates a pending proposal after external changes', async () => {
  request.mockResolvedValue({ text: '[{"before":"old","after":"new"}]' })
  const apply = vi.fn()
  const view = render(<ProjectSuggestions draft="old" locked={false} apply={apply} />)
  fireEvent.click(screen.getByText('AI edit suggestions'))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'edit' } })
  fireEvent.click(screen.getByText('Generate edits'))
  await screen.findByText('Accept edit')
  view.rerender(<ProjectSuggestions draft="external" locked={false} apply={apply} />)
  expect(screen.getByRole('alert')).toHaveTextContent('file changed')
  expect(screen.getByText('Accept edit')).toBeDisabled()
  expect(apply).not.toHaveBeenCalled()
})
