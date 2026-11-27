import { mkdtemp, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { expect, it, vi } from 'vitest'

import { addSeedMatrix, addScript, newStudio } from '@shared/utils/studioGraph'

import { StudioFiles } from '../assets'
import { streamWaveToDisk } from '../audioStream'
import { GraphRunner } from '../graphRunner'
import { localComfyEndpoint, validateLocalPrompt } from '../localWorkflow'
import { StudioRenderCache } from '../renderCache'
import { synthesizeEffect } from '../soundEffects'
vi.mock('@main/data/services/ProviderService', () => ({ providerService: { list: () => [] } }))
vi.mock('@logger', () => ({ loggerService: { withContext: () => ({ warn: vi.fn() }) } }))
it('restricts local workflows to installed image operators and loopback destinations', () => {
  const prompt = (classes: string[]) =>
    JSON.stringify({ prompt: Object.fromEntries(classes.map((type, i) => [i, { class_type: type, inputs: {} }])) })
  expect(localComfyEndpoint('http://localhost:8188/')).toBe('http://localhost:8188')
  expect(() => localComfyEndpoint('https://remote.example')).toThrow()
  expect(validateLocalPrompt(prompt(['LoadImage', 'DWPreprocessor', 'SaveImage']), true)).toContain('DWPreprocessor')
  expect(validateLocalPrompt(prompt(['LoadImage', 'DepthAnythingV2Preprocessor', 'SaveImage']), true)).toContain(
    'DepthAnythingV2Preprocessor'
  )
  expect(() => validateLocalPrompt(prompt(['LoadImage', 'ExternalAPINode', 'SaveImage']), true)).toThrow()
  expect(() => validateLocalPrompt(prompt(['LoadImage', 'SaveImage']), 2)).toThrow('no image input')
  expect(validateLocalPrompt(prompt(['LoadImage', 'LoadImage', 'SaveImage']), 2)).toContain('LoadImage')
  expect(() => validateLocalPrompt(prompt(['CheckpointLoaderSimple', 'SaveImage']), true)).toThrow('no image input')
  expect(() =>
    validateLocalPrompt(
      JSON.stringify({
        prompt: { '1': { class_type: 'LoadImage', inputs: { image: '../outside' } }, '2': { class_type: 'SaveImage' } }
      }),
      true
    )
  ).toThrow()
})
it('keeps canvas documents separate while media remains shared and rejects linked documents', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-canvas-projects-')),
    a = new StudioFiles(root, path.join(root, 'one', '.nova')),
    b = new StudioFiles(root, path.join(root, 'two', '.nova'))
  await a.save({ ...newStudio(), cast: 'first project' }, '')
  expect((await b.load()).project).toBeNull()
  await b.save({ ...newStudio(), cast: 'second project' }, '')
  expect((await a.load()).project?.cast).toBe('first project')
  const source = path.join(root, 'frame.png')
  await writeFile(source, 'sample')
  const input = await a.import(source)
  expect(await b.resolve(input)).toBe(await a.resolve(input))
  const shortcut = path.join(root, 'linked')
  await symlink(path.join(root, 'one', '.nova'), shortcut)
  await expect(new StudioFiles(root, shortcut).load()).rejects.toThrow('real directory')
})
it('requires a complete WAV stream and joins base64 split between arbitrary characters', async () => {
  const out = await mkdtemp(path.join(os.tmpdir(), 'nova-wave-test-')),
    data = Buffer.alloc(65)
  data.write('RIFF')
  data.write('WAVE', 8)
  const b64 = data.toString('base64')
  const event = (s: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { audio: { data: s } } }] }) + '\n\n'
  const sse = event(b64.slice(0, 3)) + event(b64.slice(3, 17)) + event(b64.slice(17))
  const response = (s: string) => new Response(s, { headers: { 'content-type': 'text/event-stream' } })
  const good = path.join(out, 'good.wav')
  await streamWaveToDisk(response(sse + 'data: [DONE]\n\n'), good)
  expect(await readFile(good)).toEqual(data)
  await expect(streamWaveToDisk(response(sse), path.join(out, 'bad.wav'))).rejects.toThrow('Incomplete')
})

it('writes deterministic nonempty PCM sound effects and expands seeds with connected prompts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-effects-'))
  for (const preset of ['chime', 'click', 'sweep', 'impact']) {
    const file = path.join(root, preset + '.wav')
    await synthesizeEffect(file, preset, 0.25, 3)
    const b = await readFile(file)
    expect(b.length).toBe(44 + (48000 / 4) * 2)
    expect(b.subarray(44).some((v) => v !== 0)).toBe(true)
  }
  const one = addScript(newStudio(), 'Evening'),
    matrix = addSeedMatrix(one, one.nodes[1].id)
  expect(matrix.nodes.filter((n) => n.kind === 'video').map((n) => n.seed)).toEqual([0, 1, 2, 3])
  expect(matrix.edges).toHaveLength(4)
})

it('restores successful results after restart, rechecks missing/changed asset contents and never caches failed runs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-durable-render-')),
    files = new StudioFiles(root),
    folder = path.join(root, 'cache')
  const source = path.join(root, 'source.png')
  await writeFile(source, 'input-A')
  const input = await files.import(source)
  const graph = addScript(newStudio(), 'daylight')
  graph.nodes[0] = { ...graph.nodes[0], kind: 'asset', asset: input }
  graph.edges[0] = { ...graph.edges[0], slot: 'first' }
  let calls = 0,
    fail = false
  const run = async () => {
    const engine = new GraphRunner(new StudioRenderCache(folder, files))
    await engine.run(graph, async (node) => {
      if (node.kind === 'asset') return { text: '', asset: input }
      calls++
      if (fail) throw Error('rejected')
      return { text: '', asset: await files.output('png', 'render', (p) => writeFile(p, 'pixels' + calls)) }
    })
    return engine.nodes
  }
  const first = await run()
  expect(calls).toBe(1)
  expect((await run())[1].state).toBe('cached')
  await unlink(await files.resolve(first[1].asset!))
  expect((await run())[1].state).toBe('done')
  expect(calls).toBe(2)
  await writeFile(await files.resolve(input), 'input-B')
  expect((await run())[1].state).toBe('done')
  expect(calls).toBe(3)
  graph.nodes[1].text = 'different'
  fail = true
  expect((await run())[1].state).toBe('failed')
  fail = false
  expect((await run())[1].state).toBe('done')
  expect(calls).toBe(5)
})
it('records an exclusive dispatch before paid work and preserves a video receipt for recovery', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nova-dispatch-')),
    files = new StudioFiles(root),
    cache = new StudioRenderCache(path.join(root, 'cache'), files)
  const key = 'a'.repeat(64),
    id = crypto.randomUUID()
  await cache.dispatch(key, id)
  await expect(cache.dispatch(key, null)).rejects.toMatchObject({ code: 'EEXIST' })
  await cache.save(key, { text: 'done' })
  expect((await new StudioRenderCache(path.join(root, 'cache'), files).pending(key))?.job).toBe(id)
  expect(await cache.read(key)).toEqual({ text: 'done' })
})
