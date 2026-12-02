import { useTranslation } from 'react-i18next'

import type { useNovaCatalog } from '@renderer/hooks/useNovaMedia'
import { ipcApi } from '@renderer/ipc'
import type {
  CanvasNode,
  StudioAsset,
  StudioEdge,
  StudioNodeState,
  StudioProject
} from '@shared/ipc/schemas/studioCanvas'
import { supportsNovaMediaType } from '@shared/types/workstationDefaults'
import { addSeedMatrix } from '@shared/utils/studioGraph'

import RegionPreview from './RegionPreview'
import { STUDIO_NODE_NAMES } from './studioNodeCatalog'

type CatalogModel = ReturnType<typeof useNovaCatalog>['models'][number]

interface Props {
  item: CanvasNode
  project: StudioProject
  jobsNodes: StudioNodeState[]
  storyMedia: Set<string>
  models: CatalogModel[]
  localFlows: string[]
  setLocalFlows: (flows: string[]) => void
  locked: boolean
  busy: boolean
  dirty: boolean
  zh: boolean
  change: (next: StudioProject) => void
  replace: (node: CanvasNode) => void
  command: (fn: () => Promise<unknown>) => Promise<void>
  report: (e: unknown) => void
  onClose: () => void
  onRunNodes: (targets?: string[], regenerate?: string, batchApprove?: boolean) => void
  onChooseAsset: (asset: StudioAsset) => void
}

export default function StudioNodeInspector({
  item,
  project,
  jobsNodes,
  storyMedia,
  models,
  localFlows,
  setLocalFlows,
  locked,
  busy,
  dirty,
  zh,
  change,
  replace,
  command,
  report,
  onClose,
  onRunNodes,
  onChooseAsset
}: Props) {
  const { t } = useTranslation()
  const label = (cn: string, en: string) => (zh ? cn : en)
  const storyLabel = (key: string) => t('nova_ui.storyboard.' + key)
  const nodeStatus = jobsNodes.find((n) => n.id === item.id)
  const preview = nodeStatus?.asset ?? item.asset

  const matches = (m: CatalogModel) =>
    item.kind === 'music'
      ? !!m.outputModalities?.includes('audio') && m.id.startsWith('google/lyria-')
      : item.kind === 'restyle'
        ? supportsNovaMediaType(m, 'video') && m.inputModalities.includes('video') && /video-edit|aleph/i.test(m.id)
        : item.kind === 'lipSync'
          ? supportsNovaMediaType(m, 'video') && /avatar/i.test(m.id)
          : (item.kind === 'video' || item.kind === 'image' || item.kind === 'speech') &&
            supportsNovaMediaType(m, item.kind) &&
            (item.videoMode !== 'frames' || !!m.video?.frames.includes('first_frame'))

  const inputAsset = (slot: StudioEdge['slot']) => {
    const edge = project.edges.find((e) => e.target === item.id && e.slot === slot)
    const result = jobsNodes.find((n) => n.id === edge?.source)
    if (edge?.sourcePort === 'alternate') return result?.extras?.[0]
    return result?.asset ?? project.nodes.find((n) => n.id === edge?.source)?.asset
  }

  const original = inputAsset('input')
  const model = models.find((m) => m.id === item.model && matches(m))

  return (
    <div className="studio-inspector">
      <header>
        <b>{STUDIO_NODE_NAMES[item.kind][zh ? 0 : 1]}</b>
        <button onClick={onClose} aria-label={label('关闭', 'Close')}>
          ×
        </button>
      </header>
      {item.kind !== 'asset' && item.kind !== 'route' && item.kind !== 'novel' && item.kind !== 'shot' && (
        <label>
          {item.kind === 'image' && storyMedia.has(item.id)
            ? storyLabel('image_prompt')
            : item.kind === 'video' && storyMedia.has(item.id)
              ? storyLabel('video_prompt')
              : label('内容', 'Content')}
          <textarea
            disabled={locked}
            maxLength={4000}
            value={item.text}
            onChange={(e) => replace({ ...item, text: e.target.value })}
          />
        </label>
      )}
      {item.novel && (
        <label>
          {storyLabel('excerpt')}
          <textarea readOnly value={item.novel.text} />
        </label>
      )}
      {item.shot && (
        <div className="studio-shot-detail">
          <strong>{item.shot.summary}</strong>
          <p>{item.shot.scene}</p>
          {item.shot.characters && <p>{item.shot.characters}</p>}
          <p>{item.shot.camera}</p>
        </div>
      )}
      {item.kind === 'image' && (item.negativePrompt !== undefined || storyMedia.has(item.id)) && (
        <label>
          {storyLabel('negative_prompt')}
          <textarea
            disabled={locked}
            maxLength={480}
            value={item.negativePrompt ?? ''}
            onChange={(event) => replace({ ...item, negativePrompt: event.target.value })}
          />
        </label>
      )}
      {['speech', 'video', 'image', 'lipSync', 'restyle', 'music'].includes(item.kind) && (
        <label>
          {label('模型', 'Model')}
          <select
            disabled={locked}
            value={item.model}
            onChange={(e) => {
              const m = models.find((entry) => entry.id === e.target.value)
              replace({
                ...item,
                model: e.target.value,
                voice: m?.voices[0] ?? '',
                duration: m?.video?.durations[0] ?? 5,
                seed: null
              })
            }}>
            <option value="">{label('选择模型', 'Choose model')}</option>
            {models.filter(matches).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {(item.kind === 'route' || item.kind === 'sfx' || item.kind === 'camera') && (
        <label>
          {item.kind === 'route' ? label('输出来源', 'Output source') : label('预设', 'Preset')}
          <select
            disabled={locked}
            value={item.kind === 'camera' ? item.text : item.voice || (item.kind === 'sfx' ? 'chime' : 'A')}
            onChange={(e) =>
              replace({
                ...item,
                ...(item.kind === 'camera' ? { text: e.target.value } : { voice: e.target.value })
              })
            }>
            {(item.kind === 'route'
              ? ['A', 'B']
              : item.kind === 'sfx'
                ? ['chime', 'click', 'sweep', 'impact']
                : [
                    '',
                    'Pan left',
                    'Pan right',
                    'Tilt up',
                    'Tilt down',
                    'Zoom in',
                    'Zoom out',
                    'Orbit clockwise',
                    'Orbit counterclockwise'
                  ]
            ).map((v) => (
              <option key={v} value={v}>
                {v || label('自定义', 'Custom')}
              </option>
            ))}
          </select>
        </label>
      )}
      {(item.kind === 'localWorkflow' || (item.kind === 'video' && model?.video?.seed)) && (
        <button
          disabled={locked}
          onClick={() => {
            try {
              change(addSeedMatrix(project, item.id))
            } catch (e) {
              report(e)
            }
          }}>
          {label('创建 4 个种子变体', 'Create 4 seed variants')}
        </button>
      )}
      {item.kind === 'expand' && (
        <label>
          {label('边缘扩展', 'Border expansion')} {Math.round((item.padding ?? 0.25) * 100)}%
          <input
            type="range"
            min=".05"
            max=".5"
            step=".05"
            disabled={locked}
            value={item.padding ?? 0.25}
            onChange={(e) => replace({ ...item, padding: e.target.valueAsNumber })}
          />
        </label>
      )}
      {item.kind === 'localWorkflow' && (
        <>
          <button
            disabled={busy || locked}
            onClick={() => void command(async () => setLocalFlows(await ipcApi.request('studio.local_workflows')))}>
            {label('读取本地工作流', 'Discover local workflows')}
          </button>
          <label>
            {label('工作流', 'Workflow')}
            <select value={item.model} disabled={locked} onChange={(e) => replace({ ...item, model: e.target.value })}>
              <option value="">{label('选择已安装工作流', 'Choose installed workflow')}</option>
              {[...new Set([item.model, ...localFlows])].filter(Boolean).map((f) => (
                <option key={f}>{f}</option>
              ))}
            </select>
          </label>
        </>
      )}
      {model?.video && item.kind === 'video' && (
        <label>
          {label('时长（秒）', 'Duration (s)')}
          <select
            value={item.duration}
            disabled={locked}
            onChange={(e) => replace({ ...item, duration: +e.target.value })}>
            {model.video.durations.map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
      )}
      {model?.video?.seed && (
        <label>
          {label('固定种子', 'Fixed seed')}
          <input
            disabled={locked}
            type="number"
            min="0"
            max="4294967295"
            value={item.seed ?? ''}
            onChange={(e) => replace({ ...item, seed: e.target.value === '' ? null : e.target.valueAsNumber })}
          />
        </label>
      )}
      {item.kind === 'speech' && model && (
        <label>
          {label('声音', 'Voice')}
          <select value={item.voice} disabled={locked} onChange={(e) => replace({ ...item, voice: e.target.value })}>
            {model.voices.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      )}
      {original && (item.kind === 'compare' || item.kind === 'mask') && (
        <RegionPreview
          item={item}
          source={original}
          other={inputAsset('other') ?? undefined}
          change={replace}
          disabled={locked}
        />
      )}
      {(item.kind === 'compare' || item.kind === 'mask') && (
        <fieldset>
          <legend>{item.kind === 'mask' ? label('遮罩选区', 'Mask region') : label('擦除分界', 'Wipe')}</legend>
          {(item.kind === 'mask' ? (['x', 'y', 'w', 'h'] as const) : (['x'] as const)).map((k) => {
            const r =
              item.region ??
              (item.kind === 'mask' ? { x: 0.25, y: 0.25, w: 0.5, h: 0.5 } : { x: 0.5, y: 0, w: 1, h: 1 })
            return (
              <label key={k}>
                {k.toUpperCase()} · {Math.round(r[k] * 100)}%
                <input
                  type="range"
                  min={k === 'w' || k === 'h' ? 0.01 : 0}
                  max={1}
                  step={0.01}
                  value={r[k]}
                  disabled={locked}
                  onChange={(e) => replace({ ...item, region: { ...r, [k]: e.target.valueAsNumber } })}
                />
              </label>
            )
          })}
        </fieldset>
      )}
      {(item.kind === 'interpolate' || item.kind === 'sfx') && (
        <label>
          {label('处理时长上限（秒）', 'Process up to (s)')}
          <input
            type="number"
            min={1}
            max={600}
            value={item.duration}
            onChange={(e) => {
              const v = e.target.valueAsNumber
              if (v >= 1 && v <= (item.kind === 'sfx' ? 12 : 600)) replace({ ...item, duration: v })
            }}
          />
        </label>
      )}
      {(item.kind === 'image' || item.kind === 'video') && (
        <div className="studio-node-actions">
          <button
            type="button"
            disabled={locked || busy || dirty || !item.model || nodeStatus?.retryable === false}
            onClick={() => onRunNodes([item.id])}>
            {nodeStatus?.state === 'failed' || nodeStatus?.state === 'paused'
              ? t('common.retry')
              : storyLabel('run_node')}
          </button>
          {nodeStatus?.asset && (
            <button
              type="button"
              disabled={locked || busy || dirty || !item.model || nodeStatus.retryable === false}
              onClick={() => onRunNodes([item.id], item.id)}>
              {storyLabel('regenerate')}
            </button>
          )}
          {preview && (
            <button type="button" onClick={() => onChooseAsset(preview)}>
              {t('common.preview')}
            </button>
          )}
        </div>
      )}
      {nodeStatus && (
        <output>
          {storyMedia.has(item.id) ? storyLabel(nodeStatus.phase ?? nodeStatus.state) : nodeStatus.state}{' '}
          {nodeStatus.message}
        </output>
      )}
      <button
        disabled={locked}
        onClick={() => {
          change({
            ...project,
            nodes: project.nodes.filter((n) => n.id !== item.id),
            edges: project.edges.filter((e) => e.target !== item.id && e.source !== item.id)
          })
          onClose()
        }}>
        {label('移除节点', 'Remove node')}
      </button>
    </div>
  )
}
