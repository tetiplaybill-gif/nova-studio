import { Folder, FileText } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'

export function RepositoryFiles({ id, version, edit }: { id: string; version: number; edit: (file: string) => void }) {
  const zh = useTranslation().i18n.language.startsWith('zh')
  type Cursor = { name: string; directory: boolean }
  const [pages, setPages] = useState<Cursor[]>([])
  const [dir, setDir] = useState(''),
    [listing, set] = useState<{ entries: { name: string; directory: boolean }[]; truncated: boolean } | null>(null),
    [error, fail] = useState(false)
  const open = (path: string) => {
    setPages([])
    setDir(path)
  }
  const after = pages.at(-1)
  useEffect(() => {
    let live = true
    fail(false)
    set(null)
    ipcApi
      .request('workstation.files', { id, dir, after })
      .then((v) => {
        if (live) set(v)
      })
      .catch(() => {
        if (live) fail(true)
      })
    return () => {
      live = false
    }
  }, [id, dir, version, after])
  return (
    <section>
      <div className="nova-repo-controls">
        <Button disabled={!dir} onClick={() => open(dir.split('/').slice(0, -1).join('/'))}>
          {zh ? '上一级' : 'Parent folder'}
        </Button>
        <code>{dir || '/'}</code>
      </div>
      {error && <p role="alert">{zh ? '无法读取目录' : 'Could not read directory'}</p>}
      <div className="nova-project-list">
        {listing?.entries.map((entry) => {
          const file = [dir, entry.name].filter(Boolean).join('/')
          return (
            <Button variant="ghost" key={file} onClick={() => (entry.directory ? open(file) : edit(file))}>
              {entry.directory ? <Folder size={15} /> : <FileText size={15} />} {entry.name}
            </Button>
          )
        })}
      </div>
      {pages.length > 0 && (
        <Button onClick={() => setPages((p) => p.slice(0, -1))}>{zh ? '上一页' : 'Previous page'}</Button>
      )}
      {listing?.truncated && (
        <Button
          onClick={() => {
            const last = listing.entries.at(-1)
            if (last) setPages((p) => [...p, last])
          }}>
          {zh ? '下一页' : 'Next page'}
        </Button>
      )}
    </section>
  )
}
