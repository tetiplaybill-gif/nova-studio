import { lazy, Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { LazyCodeEditor } from '@renderer/components/LazyCodeEditor'
import { useFileEditSession } from '@renderer/hooks/useFileEditSession'
import { getLanguageByFilePath } from '@renderer/utils/codeLanguage'
import type { AbsoluteFilePath } from '@shared/types/file'
import { createFilePathHandle } from '@shared/utils/file'

import { ProjectSuggestions } from './ProjectSuggestions'
const Preview = lazy(() => import('@renderer/components/CodeBlockView/HtmlArtifactPreviewSurface'))

export default function ProjectEditor({
  path,
  owner,
  version
}: {
  path: AbsoluteFilePath
  owner: string
  version: number
}) {
  const { i18n } = useTranslation(),
    zh = i18n.language.startsWith('zh')
  const s = useFileEditSession(createFilePathHandle(path), owner)
  const [preview, setPreview] = useState(false)
  const { notifyExternalChange } = s
  useEffect(() => {
    notifyExternalChange()
  }, [notifyExternalChange, version])
  const name = path.split(/[\\/]/).pop() ?? path
  if (s.status !== 'ready')
    return (
      <p role="status">
        {s.status === 'loading'
          ? zh
            ? '正在打开文件…'
            : 'Opening file…'
          : zh
            ? '此文件无法在文本编辑器中打开。'
            : 'This file cannot be opened in the text editor.'}
      </p>
    )
  return (
    <section aria-label={zh ? '项目编辑器' : 'Project editor'} data-file-edit>
      <div className="nova-repo-controls">
        <b>{name}</b>
        <span role="status">
          {s.conflict
            ? zh
              ? '磁盘版本已变更，草稿已保留。'
              : 'The disk version changed. Your draft is retained.'
            : s.readOnly
              ? zh
                ? '只读'
                : 'Read only'
              : s.saveError
                ? zh
                  ? '保存失败，草稿已保留。'
                  : 'Save failed. Your draft is retained.'
                : s.isDirty || s.isSaving
                  ? zh
                    ? '正在保存…'
                    : 'Saving…'
                  : zh
                    ? '已同步到磁盘'
                    : 'Saved to disk'}
        </span>
      </div>
      <div className="nova-project-editor">
        <LazyCodeEditor
          language={getLanguageByFilePath(name)}
          key={s.sessionId + ':' + s.documentEpoch}
          height="230px"
          expanded={false}
          editable={!s.readOnly}
          onSave={() => void s.flush().catch(() => {})}
          value={s.draft}
          readOnly={s.readOnly}
          onChange={s.setDraft}
        />
      </div>
      <ProjectSuggestions draft={s.draft} locked={s.readOnly || !!s.conflict} apply={s.setDraft} />
      {/\.html?$/i.test(name) && (
        <>
          <Button onClick={() => setPreview((v) => !v)}>
            {preview ? (zh ? '关闭预览' : 'Close preview') : zh ? '运行交互预览' : 'Run interactive preview'}
          </Button>
          {preview && (
            <div style={{ height: 320 }}>
              <Suspense fallback={null}>
                <Preview html={s.draft} title={name} authorized />
              </Suspense>
            </div>
          )}
        </>
      )}
    </section>
  )
}
