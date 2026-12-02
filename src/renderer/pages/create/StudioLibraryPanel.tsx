import { Clapperboard, Files, FolderInput, Image, ListTree, Plus, Volume2, Waypoints } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { CanvasNode, StudioAsset, StudioProject } from '@shared/ipc/schemas/studioCanvas'
import { studioKinds } from '@shared/types/studioCanvas'

import { STUDIO_NODE_NAMES } from './studioNodeCatalog'

interface LibraryEntry {
  kind: 'video' | 'speech'
  id: string
  index: number
  name: string
}

interface CanvasTemplate {
  id: string
  title: string
  prefix: string
  suffix: string
}

interface Props {
  project: StudioProject
  libraryTab: 'media' | 'nodes'
  setLibraryTab: (tab: 'media' | 'nodes') => void
  library: LibraryEntry[]
  assets: StudioAsset[]
  activeAsset?: StudioAsset
  kind: CanvasNode['kind']
  setKind: (kind: CanvasNode['kind']) => void
  templates: CanvasTemplate[]
  selection?: string
  locked: boolean
  dirty: boolean
  busy: boolean
  zh: boolean
  command: (fn: () => Promise<unknown>) => Promise<void>
  onImportMedia: () => void
  onAddNode: (kind: CanvasNode['kind'], asset?: StudioAsset, template?: CanvasNode['template']) => void
  onChooseAsset: (asset: StudioAsset) => void
  onPinStartFrame?: (asset: StudioAsset) => void
  onSelectNode: (id: string) => void
}

export default function StudioLibraryPanel({
  project,
  libraryTab,
  setLibraryTab,
  library,
  assets,
  activeAsset,
  kind,
  setKind,
  templates,
  selection,
  locked,
  dirty,
  busy,
  zh,
  command,
  onImportMedia,
  onAddNode,
  onChooseAsset,
  onPinStartFrame,
  onSelectNode
}: Props) {
  const { t } = useTranslation()
  const label = (cn: string, en: string) => (zh ? cn : en)

  return (
    <aside className="studio-library" aria-label={t('library.title')}>
      <header className="studio-panel-heading">
        <span>
          <Files size={15} aria-hidden />
          {t('library.title')}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          type="button"
          disabled={locked || busy}
          title={label('导入素材', 'Import media')}
          aria-label={label('导入素材', 'Import media')}
          onClick={onImportMedia}>
          <FolderInput size={15} aria-hidden />
        </Button>
      </header>
      <div className="studio-library-tabs" role="group" aria-label={t('library.title')}>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={libraryTab === 'media'}
          onClick={() => setLibraryTab('media')}>
          {label('素材', 'Media')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={libraryTab === 'nodes'}
          onClick={() => setLibraryTab('nodes')}>
          <ListTree size={14} aria-hidden />
          {label('节点', 'Nodes')}
        </Button>
      </div>
      <div className="studio-library-scroll">
        <div className="studio-library-items" hidden={libraryTab !== 'media'}>
          {library.length > 0 && (
            <select
              disabled={locked || busy}
              aria-label={label('生成历史素材', 'Generated media library')}
              value=""
              onChange={(e) => {
                const src = library[Number(e.target.value)]
                if (src)
                  void command(async () => {
                    const a = await ipcApi.request('studio.use_library', {
                      kind: src.kind,
                      id: src.id,
                      index: src.index
                    })
                    onAddNode('asset', a)
                  })
              }}>
              <option value="">{label('生成历史素材', 'Generated media library')}</option>
              {library.map((s, i) => (
                <option key={s.kind + s.id + ':' + s.index} value={i}>
                  {s.name}
                </option>
              ))}
            </select>
          )}
          {assets.map((entry) => {
            const MediaIcon = entry.type === 'audio' ? Volume2 : entry.type === 'video' ? Clapperboard : Image
            return (
              <div className="studio-library-asset-row" key={entry.key}>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  draggable={!locked && !dirty}
                  onDragStart={(event) => {
                    event.dataTransfer.setData('text/x-nova-asset', entry.key)
                    event.dataTransfer.effectAllowed = 'copy'
                  }}
                  title={entry.name}
                  aria-pressed={activeAsset?.key === entry.key}
                  onClick={() => onChooseAsset(entry)}>
                  <MediaIcon size={15} aria-hidden />
                  <span>{entry.name}</span>
                </Button>
                {entry.type === 'image' && onPinStartFrame && (
                  <button
                    type="button"
                    className="studio-library-pin"
                    title={label('设为首帧生视频', 'Use as start frame')}
                    onClick={() => onPinStartFrame(entry)}>
                    {label('首帧', 'Frame')}
                  </button>
                )}
              </div>
            )
          })}
        </div>
        <div className="studio-library-items" hidden={libraryTab !== 'nodes'}>
          <select
            aria-label={label('节点类型', 'Node type')}
            value={kind}
            onChange={(e) => setKind(e.target.value as CanvasNode['kind'])}>
            {studioKinds
              .filter((x) => x !== 'asset')
              .map((x) => (
                <option key={x} value={x}>
                  {STUDIO_NODE_NAMES[x][zh ? 0 : 1]}
                </option>
              ))}
          </select>
          <button disabled={locked} onClick={() => onAddNode(kind)}>
            <Plus size={14} aria-hidden="true" />
            {label('添加节点', 'Add node')}
          </button>
          {templates.length > 0 && (
            <select
              aria-label={label('扩展模板', 'Extension templates')}
              disabled={locked}
              value=""
              onChange={(e) => {
                const tpl = templates.find((entry) => entry.id === e.target.value)
                if (tpl) onAddNode('compose', undefined, { prefix: tpl.prefix, suffix: tpl.suffix })
              }}>
              <option value="">{label('扩展模板', 'Extension templates')}</option>
              {templates.map((tpl) => (
                <option value={tpl.id} key={tpl.id}>
                  {tpl.title}
                </option>
              ))}
            </select>
          )}
          {project.nodes.map((node) => (
            <Button
              variant="ghost"
              size="sm"
              type="button"
              key={node.id}
              aria-pressed={node.id === selection}
              title={node.asset?.name || node.text || STUDIO_NODE_NAMES[node.kind][zh ? 0 : 1]}
              onClick={() => onSelectNode(node.id)}>
              <Waypoints size={14} aria-hidden />
              <span>{node.asset?.name || STUDIO_NODE_NAMES[node.kind][zh ? 0 : 1]}</span>
            </Button>
          ))}
        </div>
      </div>
    </aside>
  )
}
