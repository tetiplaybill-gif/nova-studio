import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, it } from 'vitest'

import { studioProject, type NovelSource } from '@shared/ipc/schemas/studioCanvas'
import { addStoryboard, graphForTargets, makeStudioNode, newStudio } from '@shared/utils/studioGraph'

import { StudioFiles } from '../assets'
import { GraphRunner, StudioUnconfirmedSubmission } from '../graphRunner'
import { readStoryboard, storyboardRequest } from '../planStoryboard'
import { StudioRenderCache } from '../renderCache'

const source: NovelSource = { text: '雾从江上升起。\n她举灯向桥头走去。', split: 'paragraph', maxShots: 2 }
const shot = {
  summary: '渡口起雾，女子提灯走上石桥',
  scene: '薄雾笼罩木渡口',
  characters: '白衣女子，手执纸灯',
  camera: '从水面低角度缓慢推近',
  imagePrompt: '蓝色暮光下的一盏纸灯',
  negativePrompt: '文字和水印',
  videoPrompt: '镜头跟着纸灯穿过雾气'
}
const plan = { title: '雾渡', shots: [shot, { ...shot, summary: '灯火靠近桥头' }] }
const settings = { image: 'fixture/image', video: 'fixture/video', duration: 5, mode: 'frames' } as const

it('keeps the original novel and rejects malformed, truncated or wrong-count model output', () => {
  const request = storyboardRequest(source, 'zh')
  expect(JSON.parse(request.input).paragraphs).toEqual(['雾从江上升起。', '她举灯向桥头走去。'])
  expect(readStoryboard('```json\n' + JSON.stringify(plan) + '\n```', source, request.limit)).toEqual(plan)
  expect(() => readStoryboard(JSON.stringify({ ...plan, shots: [shot] }), source, 2)).toThrow('valid storyboard')
  expect(() => readStoryboard('{"shots":[', source, 2)).toThrow('valid storyboard')
  expect(() => storyboardRequest({ ...source, maxShots: 1 }, 'zh')).toThrow('paragraphs')
  const full = { ...newStudio(), nodes: Array.from({ length: 127 }, (_, i) => makeStudioNode('text', i, 0)) }
  expect(() => addStoryboard(full, source, plan, settings)).toThrow('canvas limits')
  const graph = addStoryboard(newStudio(), source, plan, settings)
  expect(studioProject.parse(JSON.parse(JSON.stringify(graph))).nodes[0].novel).toEqual(source)
  expect(studioProject.parse(newStudio()).nodes).toEqual([])
})

it('runs only requested dependencies, keeps assets when reopened and regenerates only the selected node', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nova-storyboard-chain-'))
  const files = new StudioFiles(dir)
  const cache = new StudioRenderCache(path.join(dir, 'cache'), files)
  const graph = addStoryboard(newStudio(), source, plan, settings)
  const [, , image, video] = graph.nodes
  expect(graphForTargets(graph, [video.id]).nodes.map((node) => node.kind)).toEqual(['novel', 'shot', 'image', 'video'])
  const calls: string[] = []
  async function execute(...[node, inputs]: Parameters<Parameters<GraphRunner['run']>[1]>) {
    if (node.kind !== 'image' && node.kind !== 'video') return { text: '' }
    calls.push(node.kind)
    if (node.kind === 'image')
      return { text: '', asset: await files.output('png', 'frame', (out) => writeFile(out, 'frame-' + calls.length)) }
    const frame = inputs.first?.asset
    if (!frame) throw Error('Missing image dependency')
    return { text: '', asset: await files.output('mp4', 'clip', (out) => writeFile(out, frame.key)) }
  }

  const first = new GraphRunner(cache)
  await first.run(graph, execute, 2, { targets: [video.id] })
  expect(calls).toEqual(['image', 'video'])
  const frame = first.nodes.find((state) => state.id === image.id)?.asset
  const clip = first.nodes.find((state) => state.id === video.id)?.asset
  expect(frame?.type).toBe('image')
  expect(clip?.type).toBe('video')
  const opened = new GraphRunner(cache)
  graph.nodes[2].x = 300
  await opened.restore(graph)
  expect(opened.nodes.find((state) => state.id === video.id)?.asset).toEqual(clip)
  await opened.run(graph, execute, 2, { targets: [video.id] })
  expect(calls).toEqual(['image', 'video'])
  await opened.run(graph, execute, 2, { targets: [image.id], regenerate: image.id })
  expect(opened.nodes.find((state) => state.id === image.id)?.asset?.key).not.toBe(frame?.key)
  expect(opened.nodes.find((state) => state.id === video.id)?.asset).toEqual(clip)
  await new GraphRunner(cache).run(graph, execute, 2, { targets: [video.id] })
  expect(calls).toEqual(['image', 'video', 'image', 'video'])
  const deleted = {
    ...graph,
    nodes: graph.nodes.filter((node) => node.id !== image.id),
    edges: graph.edges.filter((edge) => edge.source !== image.id && edge.target !== image.id)
  }
  await opened.restore(deleted)
  expect(opened.nodes.some((record) => record.id === image.id)).toBe(false)
  expect((await cache.listAssets()).map((asset) => asset.key)).toContain(frame?.key)
  const textOnly = addStoryboard(newStudio(), source, plan, { ...settings, mode: 'text' })
  expect(graphForTargets(textOnly, [textOnly.nodes[3].id]).nodes.map((node) => node.kind)).toEqual([
    'novel',
    'shot',
    'video'
  ])
})

it('blocks downstream work after failure, retries a known rejection, and does not repeat uncertain work after editing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nova-storyboard-retry-'))
  const files = new StudioFiles(dir)
  const cache = new StudioRenderCache(path.join(dir, 'cache'), files)
  const graph = addStoryboard(newStudio(), source, plan, settings)
  const [, , image, video] = graph.nodes
  const engine = new GraphRunner(cache)
  const calls: string[] = []
  let expectReject = true
  async function execute(...[node, , , key]: Parameters<Parameters<GraphRunner['run']>[1]>) {
    if (node.kind !== 'image' && node.kind !== 'video') return { text: '' }
    calls.push(node.kind)
    if (expectReject) throw Error('Rate limited')
    await cache.dispatch(key, null)
    throw new StudioUnconfirmedSubmission('Submit status unknown')
  }
  await engine.run(graph, execute, 2, { targets: [video.id] })
  expect(calls).toEqual(['image'])
  expect(engine.nodes.find((state) => state.id === video.id)?.message).toBe('Upstream node failed')
  expectReject = false
  await engine.run(graph, execute, 2, { targets: [video.id] })
  expect(calls).toEqual(['image', 'image'])
  const reopened = new GraphRunner(cache)
  graph.nodes[2].text = 'Edited prompt'
  await reopened.run(graph, execute, 2, { targets: [image.id], regenerate: image.id })
  expect(calls).toEqual(['image', 'image'])
  expect(reopened.nodes.find((state) => state.id === image.id)?.retryable).toBe(false)
})
