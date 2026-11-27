import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import GroundedAnswer, { makeSourcePacket } from '../GroundedAnswer'
import type { RecallResultItem } from '../types'
const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request } }))
vi.mock('@renderer/hooks/useModel', () => ({
  useDefaultModel: () => ({ defaultModel: { id: 'chosen', name: 'Example' } })
}))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
const item: RecallResultItem = {
  id: '1',
  sourceName: '/private/folder/doc.pdf',
  chunkIndex: 1,
  tokenCount: 10,
  score: 1,
  scoreKind: 'relevance',
  rank: 1,
  content: 'example',
  plainText: 'example'
}
it('bounds the snippets, strips directory names and opens only citations from the retrieved set', async () => {
  expect(
    makeSourcePacket(Array.from({ length: 20 }, () => ({ ...item, plainText: 'a'.repeat(9000) }))).map((s) => [
      s.document,
      s.excerpt.length
    ])
  ).toEqual(Array(6).fill(['doc.pdf', 1500]))
  request.mockResolvedValue({ text: 'A claim [1]. Invalid [40].' })
  const onCitation = vi.fn()
  render(<GroundedAnswer items={[item]} question="What?" onCitation={onCitation} />)
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'knowledge.recall.send_question' }))
  await waitFor(() => expect(screen.getByText('[?]')).toBeInTheDocument())
  fireEvent.click(screen.getByRole('button', { name: '[1]' }))
  expect(onCitation).toHaveBeenCalledWith(0)
  expect(request.mock.calls[0][1]).toMatchObject({ uniqueModelId: 'chosen', disableTools: true })
  expect(request.mock.calls[0][1].prompt).not.toContain('/private/')
})
