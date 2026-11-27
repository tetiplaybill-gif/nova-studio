import { isChangedLine, reviewHunks } from '@shared/utils/gitHunks'

export class InseparableEndOfFile extends Error {}

function fileLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}
function patchSide(lines: string[], prefix: string) {
  return lines.map((line) => prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n')).join('')
}

// Apply only selected +/- rows against the immutable index blob the reviewer saw.
// The full preimage lets git verify the expected content when locking the real index.
export function selectedPatch(
  file: string,
  original: string,
  base: string,
  hasIndex: boolean,
  reverse: boolean,
  ids: number[]
) {
  const remaining = new Set(ids)
  if (!remaining.size || remaining.size !== ids.length) return null
  const before = fileLines(base),
    after: string[] = []
  let cursor = 0,
    allSelected = true
  for (const hunk of reviewHunks(original)) {
    const start = (reverse ? hunk.newStart : hunk.oldStart) - 1
    if (start < cursor || start > before.length) return null
    for (; cursor < start; cursor++) after.push(before[cursor])
    for (const [i, line] of hunk.lines.entries()) {
      if (line.startsWith('\\')) continue
      const content = line.slice(1) + (hunk.lines[i + 1]?.startsWith('\\') ? '' : '\n')
      const added = line.startsWith(reverse ? '-' : '+')
      const changed = isChangedLine(line)
      const selected = changed && remaining.delete(hunk.first + i)
      if (changed && !selected) allSelected = false
      if (!added && before[cursor++] !== content) return null
      if (added ? selected : !selected) after.push(content)
    }
  }
  if (remaining.size) return null
  for (; cursor < before.length; cursor++) after.push(before[cursor])
  // Keeping a former EOF line next to a selected addition requires an actual line break.
  if (after.some((line, i) => i < after.length - 1 && !line.endsWith('\n'))) throw new InseparableEndOfFile()
  const metadata = original.split('\n@@ ')[0]
  const deletes = allSelected && (reverse ? /^new file mode /m : /^deleted file mode /m).test(metadata)
  const mode = /^(?:new|deleted) file mode (100644|100755)$/m.exec(metadata)?.[1]
  if ((!hasIndex || deletes) && !mode) return null
  const a = JSON.stringify('a/' + file),
    b = JSON.stringify('b/' + file)
  const op = !hasIndex ? 'new file mode ' + mode + '\n' : deletes ? 'deleted file mode ' + mode + '\n' : ''
  if (base === after.join('') && !op) return null
  const headers = [
    `diff --git ${a} ${b}`,
    `${op}--- ${hasIndex ? a : '/dev/null'}`,
    `+++ ${deletes ? '/dev/null' : b}`,
    `@@ -${before.length ? 1 : 0},${before.length} +${after.length ? 1 : 0},${after.length} @@`
  ]
  return headers.join('\n') + '\n' + patchSide(before, '-') + patchSide(after, '+')
}
