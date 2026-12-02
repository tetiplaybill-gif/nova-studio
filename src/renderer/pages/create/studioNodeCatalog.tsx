import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { useTranslation } from 'react-i18next'

import type { CanvasNode, StudioNodeState } from '@shared/ipc/schemas/studioCanvas'
import { slots } from '@shared/utils/studioGraph'

import { AssetPreview } from './StudioTimeline'

export const STUDIO_NODE_NAMES: Record<CanvasNode['kind'], readonly [string, string]> = {
  text: ['提示词', 'Prompt'],
  novel: ['小说原文', 'Novel excerpt'],
  shot: ['分镜', 'Shot'],
  asset: ['磁盘素材', 'Disk asset'],
  style: ['风格', 'Style'],
  camera: ['镜头指令', 'Camera direction'],
  compose: ['合并提示词', 'Compose prompt'],
  video: ['生成视频', 'Generate video'],
  speech: ['合成语音', 'Synthesize speech'],
  route: ['切换输入', 'Switch input'],
  image: ['生成 / 编辑图片', 'Generate / edit image'],
  mask: ['区域遮罩', 'Region mask'],
  upscale: ['4K 重采样', '4K resample'],
  edges: ['轮廓提取', 'Edge map'],
  interpolate: ['60fps 补帧', '60fps interpolation'],
  enhance: ['AI 提示词润色', 'AI prompt enhancement'],
  compare: ['对比擦除', 'A/B wipe'],
  restyle: ['视频风格重绘', 'Video restyle'],
  lipSync: ['口型同步', 'Lip sync'],
  music: ['音乐 / BGM', 'Music / BGM'],
  localWorkflow: ['本地 ComfyUI 工作流', 'Local ComfyUI workflow'],
  sfx: ['本地音效合成', 'Local sound effect'],
  stems: ['本地人声分轨', 'Local vocal separation'],
  expand: ['扩图底板与遮罩', 'Outpaint base & mask']
}

export const STUDIO_SOCKET_NAMES = {
  prompt: '提示词',
  style: '风格',
  camera: '镜头',
  first: '首帧',
  last: '尾帧',
  input: '输入',
  other: '对照',
  mask: '遮罩',
  audio: '音频'
} as const

export type StudioFlowNode = Node<
  { item: CanvasNode; zh: boolean; state?: StudioNodeState; lod: boolean; output?: string; storyboard?: boolean },
  'studio'
>

export function StudioFlowBlock({ data, selected }: NodeProps<StudioFlowNode>) {
  const { t } = useTranslation()
  const { item, zh, state, lod, storyboard } = data
  const detail = storyboard ? item.text : item.asset?.name || item.model || item.text.slice(0, 42)
  return (
    <div
      className={'studio-block' + (selected ? ' is-selected' : '')}
      data-output={data.output}
      data-status={state?.state}>
      <strong>
        {item.kind === 'novel'
          ? t('nova_ui.storyboard.excerpt')
          : item.shot
            ? t('nova_ui.storyboard.shot', { number: item.shot.number })
            : STUDIO_NODE_NAMES[item.kind][zh ? 0 : 1]}
      </strong>
      {!lod && <small title={detail}>{storyboard ? detail : (state?.state ?? detail)}</small>}
      {Object.keys(slots[item.kind]).map((k, i) => (
        <div className="studio-port" key={k}>
          <Handle type="target" position={Position.Left} id={k} style={{ top: 55 + i * 19 }} />
          {!lod && (zh ? STUDIO_SOCKET_NAMES[k as keyof typeof STUDIO_SOCKET_NAMES] : k)}
        </div>
      ))}
      {(item.kind === 'expand' || item.kind === 'stems') && (
        <div className="studio-port" style={{ textAlign: 'right' }}>
          {item.kind === 'expand' ? (zh ? '扩图遮罩' : 'Border mask') : zh ? '伴奏' : 'Instrumental'}
          <Handle type="source" position={Position.Right} id="alternate" style={{ top: '86%' }} />
        </div>
      )}
      {!lod && storyboard && state && (
        <p className="studio-node-state" title={state.message}>
          {t('nova_ui.storyboard.' + (state.phase ?? state.state))}
        </p>
      )}
      {!lod && storyboard && state?.asset && (
        <div className="studio-node-media nodrag nopan">
          <AssetPreview asset={state.asset} />
        </div>
      )}
      <Handle type="source" position={Position.Right} id="out" title={data.output} />
    </div>
  )
}
