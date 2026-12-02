import { mkdtemp, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, it } from 'vitest'

import { studioProject, type NovelSource } from '@shared/ipc/schemas/studioCanvas'
import {
  addStoryboard,
  estimateNarrationSeconds,
  graphForTargets,
  makeStudioNode,
  newStudio,
  pickShotDuration,
  STUDIO_STYLE_PRESETS
} from '@shared/utils/studioGraph'

import { StudioFiles } from '../assets'
import { GraphRunner, StudioUnconfirmedSubmission } from '../graphRunner'
import { readStoryboard, storyboardRequest } from '../planStoryboard'
import { StudioRenderCache } from '../renderCache'
import { formatSrt, timelineArgs } from '../timeline'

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
  expect(
    readStoryboard(
      '好的，以下是分镜方案：\n```json\n' +
        JSON.stringify({
          title: '雾渡',
          castBible: null,
          bgmPrompt: null,
          shots: [
            { ...shot, characters: ['白衣女子', '纸灯'], negativePrompt: null, narration: null },
            { ...shot, summary: '灯火靠近桥头', negativePrompt: null }
          ]
        }) +
        '\n```\n希望满意！',
      source,
      request.limit
    ).shots[0].characters
  ).toBe('白衣女子、纸灯')
  expect(
    readStoryboard(
      JSON.stringify({ title: '自动分镜', shots: [shot, shot, shot] }),
      { text: '一段故事。', split: 'auto', maxShots: 2 },
      2
    ).shots
  ).toHaveLength(2)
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

it('wires optional narration speech per shot and a BGM music node for full-auto pipelines', () => {
  const graph = addStoryboard(newStudio(), source, plan, {
    ...settings,
    speech: 'fixture/speech',
    voice: 'alloy',
    music: 'google/lyria-2',
    musicPrompt: 'soft guzheng and mist ambient soundtrack'
  })
  const parsed = studioProject.parse(JSON.parse(JSON.stringify(graph)))
  const novel = parsed.nodes.find((node) => node.kind === 'novel')!
  const shots = parsed.nodes.filter((node) => node.kind === 'shot')
  const speeches = parsed.nodes.filter((node) => node.kind === 'speech')
  const musics = parsed.nodes.filter((node) => node.kind === 'music')
  expect(shots).toHaveLength(2)
  expect(speeches).toHaveLength(2)
  expect(speeches.map((n) => [n.model, n.voice, n.text])).toEqual([
    ['fixture/speech', 'alloy', '渡口起雾，女子提灯走上石桥'],
    ['fixture/speech', 'alloy', '灯火靠近桥头']
  ])
  expect(musics).toHaveLength(1)
  expect(musics[0].model).toBe('google/lyria-2')
  expect(musics[0].text).toBe('soft guzheng and mist ambient soundtrack')
  expect(parsed.edges.some((edge) => edge.source === novel.id && edge.target === musics[0].id)).toBe(true)
  for (const [index, shotNode] of shots.entries()) {
    expect(parsed.edges.some((edge) => edge.source === shotNode.id && edge.target === speeches[index].id)).toBe(true)
  }
})

it('locks character cast, links shot-1 style reference, matches audio duration, ducks BGM, and formats SRT subtitles', () => {
  const richPlan = {
    ...plan,
    castBible: '白衣女子，黑色长发，手提红纸灯笼',
    bgmPrompt: 'poetic guzheng score',
    shots: [
      { ...shot, narration: '薄雾从江面升起，她提着纸灯走向石桥。' },
      { ...shot, summary: '灯火靠近桥头', narration: '远处的钟声在夜色里缓缓回荡，桥头隐约出现一道人影。' }
    ]
  }
  const durations = richPlan.shots.map((s) => pickShotDuration(estimateNarrationSeconds(s.narration), [5, 8, 10], 5))
  expect(durations[0]).toBe(5)
  expect(durations[1]).toBe(8)
  const preset = STUDIO_STYLE_PRESETS[0]
  const graph = addStoryboard(newStudio(), source, richPlan, {
    ...settings,
    speech: 'fixture/speech',
    voice: 'alloy',
    music: 'google/lyria-2',
    stylePrefix: preset.stylePrompt,
    lockCharacters: true,
    imageSupportsReference: true,
    shotDurations: durations
  })
  expect(graph.cast).toContain(preset.stylePrompt)
  expect(graph.cast).toContain('白衣女子')
  const images = graph.nodes.filter((n) => n.kind === 'image')
  const videos = graph.nodes.filter((n) => n.kind === 'video')
  const speeches = graph.nodes.filter((n) => n.kind === 'speech')
  expect(videos.map((v) => v.duration)).toEqual([5, 8])
  expect(speeches[0].text).toBe('薄雾从江面升起，她提着纸灯走向石桥。')
  const styleAnchor = graph.nodes.find((n) => n.kind === 'style')!
  expect(styleAnchor).toBeDefined()
  expect(graph.edges.some((e) => e.source === images[0].id && e.target === styleAnchor.id && e.slot === 'input')).toBe(
    true
  )
  expect(graph.edges.some((e) => e.source === styleAnchor.id && e.target === images[1].id && e.slot === 'style')).toBe(
    true
  )
  const srt = formatSrt([
    { start: 0, end: 4.5, text: '薄雾从江面升起。' },
    { start: 5, end: 10.25, text: '灯火靠近桥头。' }
  ])
  expect(srt).toContain('00:00:00,000 --> 00:00:04,500')
  expect(srt).toContain('00:00:05,000 --> 00:00:10,250')

  const vKey = '11111111-1111-4111-8111-111111111111.mp4'
  const voKey = '22222222-2222-4222-8222-222222222222.wav'
  const bgmKey = '33333333-3333-4333-8333-333333333333.wav'
  const rendered = timelineArgs(
    {
      ...newStudio(),
      clips: [
        {
          id: '44444444-4444-4444-8444-444444444444',
          asset: { key: vKey, name: 'v', type: 'video' },
          track: 'Video',
          start: 0,
          trim: 0,
          length: 5,
          speed: 1,
          fade: 0
        },
        {
          id: '55555555-5555-4555-8555-555555555555',
          asset: { key: voKey, name: 'vo', type: 'audio' },
          track: 'Voiceover',
          start: 0,
          trim: 0,
          length: 4,
          speed: 1,
          fade: 0
        },
        {
          id: '66666666-6666-4666-8666-666666666666',
          asset: { key: bgmKey, name: 'bgm', type: 'audio' },
          track: 'BGM',
          start: 0,
          trim: 0,
          length: 5,
          speed: 1,
          fade: 0.5
        }
      ]
    },
    new Map([
      [vKey, '/tmp/v.mp4'],
      [voKey, '/tmp/vo.wav'],
      [bgmKey, '/tmp/bgm.wav']
    ]),
    '/tmp/out.mp4',
    undefined,
    false,
    '/tmp/subs.srt'
  )
  const fc = rendered.args[rendered.args.indexOf('-filter_complex') + 1]
  expect(fc).toContain('volume=0.22')
  expect(fc).toContain('sidechaincompress=')
  expect(fc).toContain("subtitles='/tmp/subs.srt'")
  expect(fc).toContain('MarginV=28')

  const vertical = timelineArgs(
    {
      ...newStudio(),
      aspect: '9:16',
      clips: [
        {
          id: '77777777-7777-4777-8777-777777777777',
          asset: { key: vKey, name: 'v', type: 'video' },
          track: 'Video',
          start: 0,
          trim: 0,
          length: 5,
          speed: 1,
          fade: 0
        }
      ]
    },
    new Map([[vKey, '/tmp/v.mp4']]),
    '/tmp/out-vertical.mp4',
    undefined,
    false,
    '/tmp/subs.srt'
  )
  const vfc = vertical.args[vertical.args.indexOf('-filter_complex') + 1]
  expect(vfc).toContain('720x1280')
  expect(vfc).toContain('FontSize=16')
  expect(vfc).toContain('MarginV=64,MarginL=24,MarginR=24')
})
