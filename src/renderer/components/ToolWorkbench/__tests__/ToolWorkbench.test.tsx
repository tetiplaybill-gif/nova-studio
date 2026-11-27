import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Images } from 'lucide-react'
import { useState } from 'react'
import { expect, it } from 'vitest'

import { ToolWorkbench } from '@renderer/components/ToolWorkbench/ToolWorkbench'

it('closes the inspector to keyboard and screen readers and retains both drafts when reopened', async () => {
  const user = userEvent.setup()
  render(
    <ToolWorkbench
      title="Canvas"
      icon={Images}
      inspector={{
        title: 'Settings',
        content: <input aria-label="Frame name" />
      }}>
      <textarea aria-label="Script" />
    </ToolWorkbench>
  )
  const toggle = screen.getByRole('button', { name: 'Settings' })
  const stage = screen.getByRole('textbox', { name: 'Script' })
  await user.type(stage, 'Scene one')
  await user.type(screen.getByRole('textbox', { name: 'Frame name' }), 'Opening')
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(document.getElementById(toggle.getAttribute('aria-controls')!)).toHaveAttribute('inert')
  expect(screen.queryByRole('textbox', { name: 'Frame name' })).not.toBeInTheDocument()
  expect(stage).toHaveValue('Scene one')
  await user.click(toggle)
  expect(screen.getByRole('textbox', { name: 'Frame name' })).toHaveValue('Opening')
})

function Canvas() {
  const [open, setOpen] = useState(true)
  return (
    <ToolWorkbench
      title="Canvas"
      icon={Images}
      inspector={{
        title: 'History',
        placement: 'start',
        disclosure: { open, onOpenChange: setOpen },
        content: <input aria-label="Search history" />
      }}>
      <button type="button" onClick={() => setOpen(true)}>
        Open history
      </button>
    </ToolWorkbench>
  )
}

it('places leading navigation before the document and lets the document reopen it', async () => {
  const user = userEvent.setup()
  render(<Canvas />)
  const inspector = screen.getByRole('complementary', { name: 'History' })
  const documentAction = screen.getByRole('button', { name: 'Open history' })
  expect(inspector.compareDocumentPosition(documentAction) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  await user.type(screen.getByRole('textbox', { name: 'Search history' }), 'Opening')
  const toggle = screen.getByRole('button', { name: /^History$/ })
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await user.click(documentAction)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByRole('textbox', { name: 'Search history' })).toHaveValue('Opening')
})
