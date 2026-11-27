import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Checkbox } from '@cherrystudio/ui'
import { isChangedLine, reviewHunks } from '@shared/utils/gitHunks'

const pageSize = 80
export function IndexSelection({
  text,
  unstage,
  busy,
  onApply
}: {
  text: string
  unstage: boolean
  busy: boolean
  onApply: (lines: number[]) => void
}) {
  const { i18n } = useTranslation(),
    zh = i18n.language.startsWith('zh')
  const [active, open] = useState(false),
    [chosen, choose] = useState(new Set<number>()),
    [index, setIndex] = useState(0),
    [page, setPage] = useState(0)
  const hunks = useMemo(() => (active ? reviewHunks(text) : []), [active, text])
  const hunk = hunks[index]
  function toggle(ids: number[], add: boolean) {
    choose((current) => {
      const next = new Set(current)
      for (const id of ids) {
        if (add) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }
  if (!active || !hunk)
    return (
      <>
        <pre tabIndex={0}>{text}</pre>
        <Button size="sm" variant="outline" disabled={busy} onClick={() => open(true)}>
          {zh ? '选择差异块或行' : 'Select hunks or lines'}
        </Button>
      </>
    )
  const ids = hunk.lines.flatMap((row, i) => (isChangedLine(row) ? [hunk.first + i] : []))
  const count = ids.filter((id) => chosen.has(id)).length
  let oldLine = hunk.oldStart,
    newLine = hunk.newStart
  const rows = hunk.lines.map((line, i) => {
    const marker = line[0]
    return {
      id: hunk.first + i,
      line,
      old: marker === ' ' || marker === '-' ? oldLine++ : null,
      next: marker === ' ' || marker === '+' ? newLine++ : null
    }
  })
  return (
    <div className="nova-index-selection">
      <div className="nova-repo-controls">
        <select
          aria-label={zh ? '差异块' : 'Diff hunk'}
          value={index}
          onChange={(e) => {
            setIndex(Number(e.target.value))
            setPage(0)
          }}>
          {hunks.map((item, i) => (
            <option key={item.first} value={i}>
              {zh ? '差异块' : 'Hunk'} {i + 1} · −{item.oldStart} +{item.newStart}
            </option>
          ))}
        </select>
        <label>
          <Checkbox
            aria-label={zh ? '选择整个差异块' : 'Select entire hunk'}
            disabled={busy}
            checked={count === ids.length ? true : count ? 'indeterminate' : false}
            onCheckedChange={(value) => toggle(ids, value === true)}
          />
          {zh ? '整个差异块' : 'Entire hunk'}
        </label>
        <Button size="sm" variant="ghost" onClick={() => open(false)}>
          {zh ? '查看完整差异' : 'View full diff'}
        </Button>
      </div>
      <div className="nova-index-lines">
        {rows.slice(page * pageSize, (page + 1) * pageSize).map((row) => (
          <label key={row.id} className="nova-index-line" data-kind={row.line[0]}>
            <span>
              {isChangedLine(row.line) && (
                <Checkbox
                  size="sm"
                  aria-label={
                    (row.old === null ? (zh ? '新增行' : 'Added line') : zh ? '删除行' : 'Removed line') +
                    ' ' +
                    (row.old ?? row.next)
                  }
                  disabled={busy}
                  checked={chosen.has(row.id)}
                  onCheckedChange={(value) => toggle([row.id], value === true)}
                />
              )}
            </span>
            <small>{row.old}</small>
            <small>{row.next}</small>
            <code>{row.line}</code>
          </label>
        ))}
      </div>
      <div className="nova-repo-controls">
        {rows.length > pageSize && (
          <>
            <Button size="sm" disabled={!page} onClick={() => setPage(page - 1)}>
              {zh ? '上一页' : 'Previous'}
            </Button>
            <span>
              {page + 1} / {Math.ceil(rows.length / pageSize)}
            </span>
            <Button size="sm" disabled={(page + 1) * pageSize >= rows.length} onClick={() => setPage(page + 1)}>
              {zh ? '下一页' : 'Next'}
            </Button>
          </>
        )}
        <Button disabled={busy || !chosen.size} onClick={() => onApply([...chosen])}>
          {unstage ? (zh ? '撤销暂存所选行' : 'Unstage selected lines') : zh ? '暂存所选行' : 'Stage selected lines'} (
          {chosen.size})
        </Button>
      </div>
    </div>
  )
}
