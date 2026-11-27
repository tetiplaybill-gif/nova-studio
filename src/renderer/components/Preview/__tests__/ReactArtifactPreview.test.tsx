import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import ReactArtifactPreview from '../ReactArtifactPreview'
const compile = vi.hoisted(() => vi.fn())
vi.mock('../reactArtifactRuntime', () => ({ compileReactArtifact: compile }))
vi.mock('@renderer/components/CodeBlockView/HtmlArtifactPreviewSurface', () => ({
  default: (p: { html: string; authorized: boolean }) => <span>{p.authorized && p.html}</span>
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (x: string) => x }) }))
it('waits for explicit permission for every revision and suppresses a late compilation', async () => {
  let finish!: (s: string) => void
  compile
    .mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve
        })
    )
    .mockResolvedValue('compiled beta')
  const view = render(<ReactArtifactPreview>alpha</ReactArtifactPreview>)
  expect(compile).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('chat.artifact.run_react'))
  view.rerender(<ReactArtifactPreview>beta</ReactArtifactPreview>)
  finish('stale')
  await waitFor(() => expect(screen.queryByText('stale')).toBeNull())
  fireEvent.click(screen.getByText('chat.artifact.run_react'))
  expect(await screen.findByText('compiled beta')).toBeVisible()
  view.rerender(<ReactArtifactPreview isStreaming>gamma</ReactArtifactPreview>)
  expect(screen.getByRole('button')).toBeDisabled()
  expect(screen.queryByText('compiled beta')).toBeNull()
})
