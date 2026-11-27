import { parsePatch } from 'diff'

// IDs refer to lines in one reviewed diff; context and EOF markers consume positions too.
export function reviewHunks(patch: string) {
  const [file, ...others] = parsePatch(patch)
  if (!file || others.length) return []
  let first = 0
  return file.hunks.map((hunk) => {
    const start = first
    first += hunk.lines.length
    return { ...hunk, first: start }
  })
}
export function isChangedLine(line: string) {
  return line.startsWith('+') || line.startsWith('-')
}
