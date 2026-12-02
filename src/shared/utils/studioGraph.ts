import type {
  CanvasNode,
  NovelSource,
  StoryboardPlan,
  StudioEdge,
  StudioPort,
  StudioProject,
  TimelineClip,
  StudioSuggestion
} from '../ipc/schemas/studioCanvas'

export const newStudio = (): StudioProject => ({
  version: 1,
  nodes: [],
  edges: [],
  clips: [],
  cast: '',
  aspect: '16:9',
  format: 'mp4'
})
export function makeStudioNode(kind: CanvasNode['kind'], x: number, y: number): CanvasNode {
  return { id: crypto.randomUUID(), kind, x, y, text: '', model: '', duration: 5, voice: '', asset: null, seed: null }
}
export const slots: Record<CanvasNode['kind'], Partial<Record<StudioEdge['slot'], StudioPort | 'any'>>> = {
  text: {},
  novel: {},
  shot: { prompt: 'text' },
  asset: {},
  style: { input: 'image' },
  camera: {},
  compose: { prompt: 'text', style: 'style', camera: 'camera' },
  video: { prompt: 'text', style: 'style', camera: 'camera', first: 'image', last: 'image' },
  speech: { prompt: 'text' },
  route: { input: 'any', other: 'any' },
  image: { prompt: 'text', style: 'style', input: 'image', mask: 'mask' },
  mask: { input: 'image' },
  upscale: { input: 'image' },
  edges: { input: 'image' },
  interpolate: { input: 'video' },
  enhance: { prompt: 'text' },
  compare: { input: 'image', other: 'image' },
  restyle: { input: 'video', prompt: 'text', style: 'style' },
  lipSync: { first: 'image', audio: 'audio' },
  music: { prompt: 'text' },
  localWorkflow: { prompt: 'text', input: 'image', mask: 'mask' },
  sfx: {},
  stems: { input: 'audio' },
  expand: { input: 'image' }
}
export function outputType(
  node: CanvasNode,
  graph: StudioProject,
  visited = new Set<string>()
): StudioPort | undefined {
  if (node.kind === 'asset') return node.asset?.type
  if (node.kind === 'route') {
    if (visited.has(node.id)) return undefined
    visited.add(node.id)
    const input = graph.edges.find(
      (edge) => edge.target === node.id && edge.slot === (node.voice === 'B' ? 'other' : 'input')
    )
    const source = graph.nodes.find((n) => n.id === input?.source)
    if (input?.sourcePort === 'alternate')
      return source?.kind === 'expand' ? 'mask' : source?.kind === 'stems' ? 'audio' : undefined
    return source ? outputType(source, graph, visited) : undefined
  }
  if (node.kind === 'mask') return 'mask'
  if (['upscale', 'image', 'edges', 'compare', 'localWorkflow', 'expand'].includes(node.kind)) return 'image'
  if (['interpolate', 'restyle', 'lipSync'].includes(node.kind)) return 'video'
  if (node.kind === 'video' || node.kind === 'camera' || node.kind === 'style') return node.kind
  if (['speech', 'music', 'sfx', 'stems'].includes(node.kind)) return 'audio'
  return 'text'
}
export function orderGraph(graph: StudioProject): CanvasNode[] {
  const index = new Map(graph.nodes.map((n) => [n.id, n]))
  const used = new Set<string>()
  const pending = new Map(graph.nodes.map((n) => [n.id, 0]))
  if (index.size !== graph.nodes.length) throw Error('Duplicate node')
  for (const e of graph.edges) {
    const source = index.get(e.source),
      target = index.get(e.target)
    if (!source || !target) throw Error('Missing node')
    const accept = slots[target.kind][e.slot],
      type =
        e.sourcePort === 'alternate'
          ? source.kind === 'expand'
            ? 'mask'
            : source.kind === 'stems'
              ? 'audio'
              : undefined
          : outputType(source, graph)
    if (!accept || !type || (accept !== 'any' && accept !== type)) throw Error('Incompatible ports')
    const key = e.target + ':' + e.slot
    if (used.has(key)) throw Error('Input already connected')
    used.add(key)
    pending.set(target.id, pending.get(target.id)! + 1)
  }
  const ordered = graph.nodes.filter((n) => pending.get(n.id) === 0)
  for (let i = 0; i < ordered.length; i++)
    for (const e of graph.edges)
      if (e.source === ordered[i].id) {
        pending.set(e.target, pending.get(e.target)! - 1)
        if (!pending.get(e.target)) ordered.push(index.get(e.target)!)
      }
  if (ordered.length !== graph.nodes.length) throw Error('Canvas contains a cycle')
  return ordered
}
export function splitClip(clip: TimelineClip, at: number): TimelineClip[] {
  if (at < 0.1 || clip.length - at < 0.1) throw Error('Split outside clip')
  const mid = clip.speed + (((clip.endSpeed ?? clip.speed) - clip.speed) * at) / clip.length
  return [
    { ...clip, length: at, ...(clip.endSpeed !== undefined && { endSpeed: mid }) },
    {
      ...clip,
      id: crypto.randomUUID(),
      start: clip.start + at,
      trim: clip.trim + (at * (clip.speed + mid)) / 2,
      speed: mid,
      length: clip.length - at
    }
  ]
}
export function addScript(graph: StudioProject, script: string): StudioProject {
  const shots = script
    .split(/\n+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (!shots.length || shots.some((s) => s.length > 4000) || graph.nodes.length + shots.length * 2 > 128)
    throw Error('Script exceeds canvas limits')
  const nodes = [...graph.nodes],
    edges = [...graph.edges]
  const base = Math.max(0, ...nodes.map((n) => n.y + 160))
  for (const [i, shot] of shots.entries()) {
    const prompt = { ...makeStudioNode('text', 40, base + i * 150), text: shot }
    const video = makeStudioNode('video', 420, base + i * 150)
    nodes.push(prompt, video)
    edges.push({ source: prompt.id, target: video.id, slot: 'prompt' })
  }
  return { ...graph, nodes, edges }
}

export function storyboardParagraphs(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

export interface StudioStylePreset {
  id: string
  zh: string
  en: string
  stylePrompt: string
  bgmPrompt: string
}

export const STUDIO_STYLE_PRESETS: readonly StudioStylePreset[] = [
  {
    id: 'anime',
    zh: '日漫二次元',
    en: 'Anime',
    stylePrompt:
      'Japanese anime feature film aesthetic, luminous cel shading, expressive character eyes, rich atmospheric lighting, Makoto Shinkai sky palette, consistent character design',
    bgmPrompt:
      'Emotional Japanese anime orchestral piano and strings soundtrack, uplifting and cinematic, instrumental only'
  },
  {
    id: 'cinema',
    zh: '电影写实',
    en: 'Cinematic',
    stylePrompt:
      'Live-action 35mm cinema cinematography, dramatic natural chiaroscuro lighting, shallow depth of field, realistic textures, consistent wardrobe and facial features',
    bgmPrompt:
      'Epic atmospheric Hollywood film score, warm strings and subtle brass, cinematic tension, instrumental only'
  },
  {
    id: 'ink',
    zh: '水墨国风',
    en: 'Chinese Ink',
    stylePrompt:
      'Traditional Chinese ink-wash and gongbi painting aesthetic, misty peaks, flowing silk robes, refined brushwork, jade and gold accents, consistent character appearance',
    bgmPrompt:
      'Traditional Chinese guzheng, dizi bamboo flute, and soft cinematic strings, poetic and serene, instrumental only'
  },
  {
    id: 'pixar3d',
    zh: '3D 动画',
    en: '3D Animation',
    stylePrompt:
      'Stylized 3D animated film aesthetic, soft subsurface scattering, warm volumetric lighting, expressive character proportions, consistent outfits across shots',
    bgmPrompt:
      'Whimsical heartwarming 3D animated movie orchestral score, playful woodwinds and bright strings, instrumental only'
  },
  {
    id: 'cyber',
    zh: '赛博霓虹',
    en: 'Cyberpunk',
    stylePrompt:
      'Cyberpunk neo-noir rain-slicked metropolis, volumetric cyan and magenta neon reflections, futuristic techwear, cinematic anamorphic lens flare, consistent character design',
    bgmPrompt:
      'Atmospheric cyberpunk synthwave electronic soundtrack, deep analog bass and shimmering pads, instrumental only'
  }
] as const

/** Estimates natural TTS speaking seconds for Chinese or English narration text. */
export function estimateNarrationSeconds(text: string): number {
  const clean = text.trim()
  if (!clean) return 0
  const cjk = (clean.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
  const latinWords = (clean.match(/[A-Za-z0-9]+/g) ?? []).length
  return Math.max(1.5, cjk / 4.2 + latinWords / 2.4 + 0.6)
}

/** Picks the shortest supported video duration that comfortably covers narration length. */
export function pickShotDuration(narrationSeconds: number, supported: readonly number[], fallback: number): number {
  if (!supported.length) return fallback
  const sorted = [...supported].sort((a, b) => a - b)
  if (narrationSeconds <= 0) return sorted.includes(fallback) ? fallback : sorted[0]
  return sorted.find((d) => d >= narrationSeconds) ?? sorted[sorted.length - 1]
}

export function addStoryboard(
  graph: StudioProject,
  source: NovelSource,
  plan: StoryboardPlan,
  settings: {
    image: string
    video: string
    duration: number
    mode: 'frames' | 'text'
    speech?: string
    voice?: string
    music?: string
    musicPrompt?: string
    stylePrefix?: string
    lockCharacters?: boolean
    imageSupportsReference?: boolean
    shotDurations?: number[]
  }
): StudioProject {
  const hasSpeech = !!settings.speech
  const hasMusic = !!settings.music
  const linkStyleRef = !!settings.lockCharacters && !!settings.imageSupportsReference && plan.shots.length > 1
  const rowStep = hasSpeech ? 400 : 320
  const nodesPerShot = hasSpeech ? 4 : 3
  const base = Math.max(0, ...graph.nodes.map((node) => node.y + rowStep))
  const edgesPerShot = (settings.mode === 'frames' ? 4 : 3) + (hasSpeech ? 1 : 0) + (linkStyleRef ? 1 : 0)
  const extraNodes = 1 + (hasMusic ? 1 : 0) + (linkStyleRef ? 1 : 0)
  const extraEdges = (hasMusic ? 1 : 0) + (linkStyleRef ? 1 : 0)
  if (
    graph.nodes.length + extraNodes + plan.shots.length * nodesPerShot > 128 ||
    graph.edges.length + extraEdges + plan.shots.length * edgesPerShot > 512 ||
    base + (plan.shots.length - 1) * rowStep > 100000
  ) {
    throw Error('Storyboard exceeds canvas limits')
  }
  const novel = { ...makeStudioNode('novel', 40, base), text: plan.title, novel: source }
  const nodes = [...graph.nodes, novel]
  const edges = [...graph.edges]
  if (hasMusic) {
    const defaultBgmPrompt = `Cinematic instrumental background score for "${plan.title}", atmospheric, emotional, seamless soundtrack without vocals.`
    const bgm = {
      ...makeStudioNode('music', 40, base + 220),
      model: settings.music!,
      text: settings.musicPrompt?.trim() || plan.bgmPrompt?.trim() || defaultBgmPrompt
    }
    nodes.push(bgm)
    edges.push({ source: novel.id, target: bgm.id, slot: 'prompt' })
  }
  const styleAnchor = linkStyleRef
    ? {
        ...makeStudioNode('style', 660, base + 240),
        text: [settings.stylePrefix?.trim(), plan.castBible?.trim()].filter(Boolean).join('\n').slice(0, 2000)
      }
    : undefined
  if (styleAnchor) nodes.push(styleAnchor)
  for (const [index, entry] of plan.shots.entries()) {
    const y = base + index * rowStep
    const { imagePrompt, negativePrompt, videoPrompt, ...shot } = entry
    const scene = { ...makeStudioNode('shot', 350, y), text: shot.summary, shot: { ...shot, number: index + 1 } }
    const image = { ...makeStudioNode('image', 660, y), model: settings.image, text: imagePrompt, negativePrompt }
    const shotDuration = settings.shotDurations?.[index] ?? settings.duration
    const video = {
      ...makeStudioNode('video', 970, y),
      model: settings.video,
      duration: shotDuration,
      text: videoPrompt,
      videoMode: settings.mode
    }
    nodes.push(scene, image, video)
    edges.push(
      { source: novel.id, target: scene.id, slot: 'prompt' },
      { source: scene.id, target: image.id, slot: 'prompt' },
      { source: scene.id, target: video.id, slot: 'prompt' }
    )
    if (settings.mode === 'frames') edges.push({ source: image.id, target: video.id, slot: 'first' })
    if (index === 0 && styleAnchor) {
      edges.push({ source: image.id, target: styleAnchor.id, slot: 'input' })
    } else if (index > 0 && styleAnchor) {
      edges.push({ source: styleAnchor.id, target: image.id, slot: 'style' })
    }
    if (hasSpeech) {
      const spoken = entry.narration?.trim() || shot.summary
      const speech = {
        ...makeStudioNode('speech', 660, y + 170),
        model: settings.speech!,
        voice: settings.voice ?? '',
        text: spoken
      }
      nodes.push(speech)
      edges.push({ source: scene.id, target: speech.id, slot: 'prompt' })
    }
  }
  let nextCast = graph.cast
  if (settings.lockCharacters || settings.stylePrefix?.trim()) {
    const recurringChars = Array.from(new Set(plan.shots.map((s) => s.characters.trim()).filter(Boolean))).join('; ')
    const parts = [settings.stylePrefix?.trim(), plan.castBible?.trim() || recurringChars, graph.cast.trim()].filter(
      Boolean
    )
    if (parts.length) {
      nextCast = Array.from(new Set(parts)).join('\n').slice(0, 2000)
    }
  }
  const result = { ...graph, nodes, edges, cast: nextCast }
  orderGraph(result)
  return result
}

export function graphForTargets(graph: StudioProject, targets?: string[]): StudioProject {
  if (!targets) return graph
  const selected = new Set(targets)
  const ordered = orderGraph(graph)
  const nodes = new Set(ordered.map((node) => node.id))
  if (targets.some((target) => !nodes.has(target))) throw Error('Unknown canvas node')
  for (const node of ordered.toReversed()) {
    if (!selected.has(node.id)) continue
    for (const edge of graph.edges) if (edge.target === node.id) selected.add(edge.source)
  }
  return {
    ...graph,
    nodes: ordered.filter((node) => selected.has(node.id)),
    edges: graph.edges.filter((edge) => selected.has(edge.target))
  }
}

export function applySuggestion(graph: StudioProject, suggestion: StudioSuggestion): StudioProject {
  const edits = new Map(suggestion.edits.map((e) => [e.id, e.text]))
  if (
    edits.size !== suggestion.edits.length ||
    [...edits.keys()].some((id) => !graph.nodes.some((n) => n.id === id && n.kind !== 'asset'))
  )
    throw Error('Unknown or duplicate edit')
  const result = {
    ...graph,
    nodes: graph.nodes.map((n) => (edits.has(n.id) ? { ...n, text: edits.get(n.id)! } : n)),
    edges: [...graph.edges, ...suggestion.connections]
  }
  if (result.edges.length > 512) throw Error('Connection limit exceeded')
  orderGraph(result)
  return result
}

export function addSeedMatrix(graph: StudioProject, id: string): StudioProject {
  const original = graph.nodes.find((n) => n.id === id)
  if (!original || !['video', 'localWorkflow'].includes(original.kind) || graph.nodes.length > 125)
    throw Error('Select a seeded generation node with room for three variants')
  const start = original.seed ?? 0,
    nodes = graph.nodes.map((n) => (n.id === id ? { ...n, seed: start } : n)),
    edges = [...graph.edges]
  for (let i = 1; i <= 3; i++) {
    const next = { ...original, id: crypto.randomUUID(), x: original.x + 230 * i, seed: (start + i) >>> 0 }
    nodes.push(next)
    edges.push(...graph.edges.filter((e) => e.target === id).map((e) => ({ ...e, target: next.id })))
  }
  if (edges.length > 512) throw Error('Connection limit exceeded')
  return { ...graph, nodes, edges }
}
