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

export function addStoryboard(
  graph: StudioProject,
  source: NovelSource,
  plan: StoryboardPlan,
  settings: { image: string; video: string; duration: number; mode: 'frames' | 'text' }
): StudioProject {
  const base = Math.max(0, ...graph.nodes.map((node) => node.y + 320))
  const edgesPerShot = settings.mode === 'frames' ? 4 : 3
  if (
    graph.nodes.length + 1 + plan.shots.length * 3 > 128 ||
    graph.edges.length + plan.shots.length * edgesPerShot > 512 ||
    base + (plan.shots.length - 1) * 320 > 100000
  ) {
    throw Error('Storyboard exceeds canvas limits')
  }
  const novel = { ...makeStudioNode('novel', 40, base), text: plan.title, novel: source }
  const nodes = [...graph.nodes, novel]
  const edges = [...graph.edges]
  for (const [index, entry] of plan.shots.entries()) {
    const y = base + index * 320
    const { imagePrompt, negativePrompt, videoPrompt, ...shot } = entry
    const scene = { ...makeStudioNode('shot', 350, y), text: shot.summary, shot: { ...shot, number: index + 1 } }
    const image = { ...makeStudioNode('image', 660, y), model: settings.image, text: imagePrompt, negativePrompt }
    const video = {
      ...makeStudioNode('video', 970, y),
      model: settings.video,
      duration: settings.duration,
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
  }
  const result = { ...graph, nodes, edges }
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
