import { createHash, randomUUID } from 'node:crypto'

import type {
  CanvasNode,
  StudioAsset,
  StudioEdge,
  StudioNodeState,
  StudioProject
} from '@shared/ipc/schemas/studioCanvas'
import { graphForTargets, orderGraph } from '@shared/utils/studioGraph'

import type { StudioRenderCache } from './renderCache'

export type StudioValue = { text: string; asset?: StudioAsset; extras?: StudioAsset[] }
export type StudioInputs = Partial<Record<StudioEdge['slot'], StudioValue>>
export type RunExecutor = (
  node: CanvasNode,
  inputs: StudioInputs,
  signal: AbortSignal,
  fingerprint: string,
  phase: (value: StudioNodeState['phase']) => void
) => Promise<StudioValue>
function sortedKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}
export class StudioUnconfirmedSubmission extends Error {}

export class GraphRunner {
  constructor(readonly disk?: StudioRenderCache) {}
  private cache = new Map<string, StudioValue>()
  private controller?: AbortController
  private runVersion = 0
  nodes: StudioNodeState[] = []
  running = false
  paused = false
  pause() {
    this.paused = true
    this.controller?.abort()
  }
  clear() {
    this.pause()
    this.cache.clear()
  }
  async restore(graph: StudioProject) {
    if (!this.disk || this.running) return
    const version = this.runVersion
    const records = await Promise.all(graph.nodes.map((node) => this.disk!.readNode(node.id)))
    if (!this.running && version === this.runVersion) this.nodes = records.filter((record) => record !== undefined)
  }
  async run(
    graph: StudioProject,
    execute: RunExecutor,
    requested = 2,
    options: { targets?: string[]; regenerate?: string } = {}
  ) {
    const concurrency = Number.isFinite(requested) ? Math.min(4, Math.max(1, Math.trunc(requested))) : 2
    if (this.running) throw Error('Canvas is running')
    const ordered = orderGraph(graphForTargets(graph, options.targets))
    if (!ordered.length) throw Error('Canvas is empty')
    if (options.regenerate && !ordered.some((node) => node.id === options.regenerate))
      throw Error('Unknown regeneration target')
    this.runVersion++
    this.running = true
    this.paused = false
    const controller = new AbortController()
    this.controller = controller
    const values = new Map<string, StudioValue>()
    const waiting = new Set(ordered)
    const active = new Set<Promise<void>>()
    try {
      const previous = new Map(this.nodes.map((record) => [record.id, record]))
      if (this.disk) {
        const persisted = await Promise.all(graph.nodes.map((node) => this.disk!.readNode(node.id)))
        for (const record of persisted) if (record) previous.set(record.id, record)
      }
      const queued = new Map(
        ordered.map((node): [string, StudioNodeState] => {
          const old = previous.get(node.id)
          return [node.id, { ...old, id: node.id, state: 'queued', phase: undefined, message: '' }]
        })
      )
      this.nodes = graph.nodes.flatMap((node) => {
        const record = queued.get(node.id) ?? previous.get(node.id)
        return record ? [record] : []
      })
      if (this.disk) await Promise.all([...queued.values()].map((record) => this.disk!.saveNode(record)))
      const launch = async (node: CanvasNode) => {
        const state = queued.get(node.id)!
        const inputs: StudioInputs = {}
        const edges = graph.edges.filter((e) => e.target === node.id).sort((a, b) => a.slot.localeCompare(b.slot))
        for (const e of edges) {
          const value = values.get(e.source)
          inputs[e.slot] = e.sourcePort === 'alternate' ? { text: '', asset: value?.extras?.[0] } : value
        }
        try {
          state.state = 'running'
          const media = [
            node.asset,
            ...Object.values(inputs).flatMap((value) => [value?.asset, ...(value?.extras ?? [])])
          ].filter((a): a is StudioAsset => !!a)
          const content = this.disk ? await Promise.all(media.map((a) => this.disk!.digest(a))) : []
          const settings: Partial<CanvasNode> = { ...node }
          delete settings.x
          delete settings.y
          const take = options.regenerate === node.id ? randomUUID() : state.take
          const fingerprint = createHash('sha256')
            .update(
              JSON.stringify(
                [
                  'nova-studio-canvas-3',
                  settings,
                  ['video', 'image'].includes(node.kind) ? graph.cast : null,
                  inputs,
                  content,
                  ...(take ? [take] : [])
                ],
                sortedKeys
              )
            )
            .digest('hex')
          const lastKey = state.fingerprint
          if (
            this.disk &&
            lastKey &&
            lastKey !== fingerprint &&
            (await this.disk.pending(lastKey)) &&
            !(await this.disk.read(lastKey))
          )
            throw new StudioUnconfirmedSubmission(
              'Check the previous NOVA request before starting a different generation.'
            )
          state.fingerprint = fingerprint
          state.take = take
          state.retryable = undefined
          await this.disk?.saveNode(state)
          // Saved ComfyUI workflows can change outside Studio, including their local model weights.
          const reusable = node.kind !== 'localWorkflow'
          const cached = reusable
            ? this.disk
              ? await this.disk.read(fingerprint)
              : this.cache.get(fingerprint)
            : undefined
          const value =
            cached ??
            (await execute(node, inputs, controller.signal, fingerprint, (phase) => {
              state.phase = phase
            }))
          if (!cached && reusable) {
            if (this.disk) await this.disk.save(fingerprint, value)
            else {
              this.cache.set(fingerprint, value)
              if (this.cache.size > 512) this.cache.delete(this.cache.keys().next().value!)
            }
          }
          values.set(node.id, value)
          state.state = cached ? 'cached' : 'done'
          state.asset = value.asset
          state.extras = value.extras
          state.message = value.asset?.name ?? value.text.slice(0, 160)
        } catch (error) {
          state.state = controller.signal.aborted ? 'paused' : 'failed'
          state.retryable = error instanceof StudioUnconfirmedSubmission ? false : undefined
          state.message = error instanceof Error ? error.message : 'Job failed'
        } finally {
          state.phase = undefined
          try {
            await this.disk?.saveNode(state)
          } catch {
            state.state = 'failed'
            state.retryable = false
            state.message = 'The canvas could not save this result. Check the disk before trying again.'
          }
        }
      }
      while (waiting.size || active.size) {
        if (!this.paused)
          for (const node of waiting) {
            if (active.size >= concurrency) break
            const dependencies = graph.edges.filter((e) => e.target === node.id)
            if (
              dependencies.some((e) =>
                this.nodes.some((s) => s.id === e.source && (s.state === 'failed' || s.state === 'paused'))
              )
            ) {
              const item = this.nodes.find((s) => s.id === node.id)!
              item.state = 'failed'
              item.message = 'Upstream node failed'
              await this.disk?.saveNode(item)
              waiting.delete(node)
              continue
            }
            if (!dependencies.every((e) => values.has(e.source))) continue
            waiting.delete(node)
            const task = launch(node).finally(() => active.delete(task))
            active.add(task)
          }
        if (active.size) await Promise.race(active)
        else if (this.paused) break
      }
    } finally {
      for (const item of this.nodes) if (item.state === 'queued') item.state = 'paused'
      this.running = false
      this.controller = undefined
    }
  }
}
