import { expect, it } from 'vitest'

import { resolveEdits, materializeEdits } from '../proposedEdits'
it('preserves Windows line endings and applies accepted edits at original positions', () => {
  const base = 'one\r\ntwo\r\nthree\r\n'
  const edits = resolveEdits(
    base,
    JSON.stringify([
      { before: 'three', after: 'last' },
      { before: 'one\ntwo', after: 'a\nb\nc' }
    ])
  )
  expect(materializeEdits(base, edits, new Set([1]))).toBe('one\r\ntwo\r\nlast\r\n')
  expect(materializeEdits(base, edits, new Set([1, 0]))).toBe('a\r\nb\r\nc\r\nlast\r\n')
})
it('rejects ambiguous, overlapping, missing, empty and non-JSON edits', () => {
  for (const changes of [
    [{ before: 'a', after: 'b' }],
    [
      { before: 'abc', after: 'b' },
      { before: 'bc', after: 'x' }
    ],
    [{ before: 'absent', after: 'b' }],
    []
  ]) {
    expect(() => resolveEdits('abca', JSON.stringify(changes))).toThrow()
  }
  expect(() => resolveEdits('ab', '')).toThrow()
})
