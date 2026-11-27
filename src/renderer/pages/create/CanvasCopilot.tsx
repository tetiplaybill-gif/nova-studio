import { useState } from 'react'

import { ipcApi } from '@renderer/ipc'
import type { StudioProject, StudioSuggestion } from '@shared/ipc/schemas/studioCanvas'
import { applySuggestion } from '@shared/utils/studioGraph'
export default function CanvasCopilot({
  project,
  scope,
  active,
  zh,
  change
}: {
  project: StudioProject
  scope: string
  active?: string
  zh: boolean
  change: (p: StudioProject) => void
}) {
  const [open, setOpen] = useState(false),
    [text, setText] = useState(''),
    [pending, setPending] = useState(false),
    [error, setError] = useState(''),
    [result, setResult] = useState<{ value: StudioSuggestion; source: string }>()
  const t = (a: string, b: string) => (zh ? a : b)
  const context = JSON.stringify(project)
  async function ask() {
    if (pending || !text.trim()) return
    setPending(true)
    setError('')
    setResult(undefined)
    try {
      const value = await ipcApi.request('studio.copilot', { project, instruction: text, active, scope })
      if (value) setResult({ value, source: context })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setPending(false)
    }
  }
  return (
    <div className="studio-copilot">
      <button onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {t('创作助手', 'Canvas copilot')}
      </button>
      {open && (
        <div role="region" aria-label={t('创作助手', 'Canvas copilot')} className="studio-copilot-drawer">
          <label>
            {t('修改提示词或连接节点', 'Edit prompts or connect nodes')}
            <textarea maxLength={1200} value={text} onChange={(e) => setText(e.target.value)} />
          </label>
          <button disabled={pending || !text.trim()} onClick={() => void ask()}>
            {pending ? t('生成中', 'Working') : t('预览建议', 'Preview changes')}
          </button>
          {error && <p role="alert">{error}</p>}
          {result && (
            <>
              <p>{result.value.message}</p>
              {result.value.edits.map((e) => (
                <p key={e.id}>
                  {project.nodes.find((n) => n.id === e.id)?.kind} → {e.text}
                </p>
              ))}
              {result.value.connections.map((e) => (
                <p key={e.target + e.slot}>
                  {project.nodes.find((n) => n.id === e.source)?.kind} →{' '}
                  {project.nodes.find((n) => n.id === e.target)?.kind} · {e.slot}
                </p>
              ))}
              <button
                disabled={context !== result.source}
                onClick={() => {
                  try {
                    change(applySuggestion(project, result.value))
                    setResult(undefined)
                  } catch (e) {
                    setError(String(e))
                  }
                }}>
                {t('应用建议', 'Apply changes')}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
