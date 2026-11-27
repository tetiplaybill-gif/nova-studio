export type EditHunk = { before: string; after: string; start: number }
export function resolveEdits(source: string, response: string): EditHunk[] {
  if (!source || source.length > 120000 || response.length > 180000) throw Error('size')
  const data: unknown = JSON.parse(
    response
      .trim()
      .replace(/^\x60\x60\x60(?:json)?\s*\n?/i, '')
      .replace(/\n?\x60\x60\x60$/, '')
  )
  if (!Array.isArray(data) || !data.length || data.length > 48) throw Error('format')
  const crlf = source.includes('\r\n') && !source.replaceAll('\r\n', '').includes('\n')
  const normalize = (s: string) => (crlf ? s.replace(/\r?\n/g, '\r\n') : s)
  const hunks: EditHunk[] = data
    .map((item: unknown) => {
      if (
        !item ||
        typeof item !== 'object' ||
        !('before' in item) ||
        !('after' in item) ||
        typeof item.before !== 'string' ||
        typeof item.after !== 'string'
      )
        throw Error('format')
      const before = normalize(item.before),
        after = normalize(item.after)
      if (!before || before === after || before.includes('\0') || after.includes('\0')) throw Error('invalid range')
      const start = source.indexOf(before)
      if (start < 0 || source.indexOf(before, start + 1) !== -1) throw Error('ambiguous range')
      return { before, after, start }
    })
    .sort((a, b) => a.start - b.start)
  for (let i = 1; i < hunks.length; i++)
    if (hunks[i].start < hunks[i - 1].start + hunks[i - 1].before.length) throw Error('overlap')
  return hunks
}
export function materializeEdits(source: string, hunks: EditHunk[], accepted: ReadonlySet<number>): string {
  let result = source
  for (let i = hunks.length - 1; i >= 0; i--) {
    if (!accepted.has(i)) continue
    const h = hunks[i]
    result = result.slice(0, h.start) + h.after + result.slice(h.start + h.before.length)
  }
  return result
}
