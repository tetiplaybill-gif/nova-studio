import { createComfyuiTransport } from '@main/ai/provider/custom/comfyui/comfyuiTransport'
import { listWorkflows } from '@main/ai/provider/custom/comfyui/comfyuiWorkflowDiscovery'
import { providerService } from '@main/data/services/ProviderService'

// Local image workflows can read their installed weights. No command, network/API or arbitrary file-output nodes.
const nodeTypes = new Set([
  'LoadImage',
  'CheckpointLoaderSimple',
  'VAELoader',
  'VAEDecode',
  'VAEEncode',
  'VAEEncodeForInpaint',
  'InpaintModelConditioning',
  'SetLatentNoiseMask',
  'ImagePadForOutpaint',
  'LoraLoader',
  'LoraLoaderModelOnly',
  'CLIPTextEncode',
  'CLIPSetLastLayer',
  'EmptyLatentImage',
  'KSampler',
  'KSamplerAdvanced',
  'SaveImage',
  'PreviewImage',
  'DepthAnythingV2Preprocessor',
  'DepthAnythingPreprocessor',
  'MiDaS-DepthMapPreprocessor',
  'Zoe-DepthMapPreprocessor',
  'DWPreprocessor',
  'OpenposePreprocessor',
  'Canny',
  'CannyEdgePreprocessor',
  'ControlNetLoader',
  'ControlNetApplyAdvanced',
  'ControlNetApply',
  'ImageScale',
  'ImageScaleBy',
  'ImageCrop',
  'ImageToMask',
  'MaskToImage',
  'InvertMask',
  'GrowMask',
  'FeatherMask',
  'InvertImage',
  'ImageInvert',
  'RepeatLatentBatch',
  'LatentUpscale',
  'CLIPLoader',
  'DualCLIPLoader',
  'UNETLoader',
  'ModelSamplingFlux',
  'FluxGuidance',
  'EmptySD3LatentImage',
  'ConditioningZeroOut'
])
export function validateLocalPrompt(raw: string, hasImage: boolean | number) {
  const body = JSON.parse(raw) as {
    prompt?: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>
    extra_data?: unknown
  }
  const nodes = Object.values(body.prompt ?? {})
  if (nodes.length === 0 || nodes.length > 160 || body.extra_data) throw Error('Unsupported local workflow')
  const kinds = new Set<string>()
  for (const node of nodes) {
    if (typeof node.class_type !== 'string' || !nodeTypes.has(node.class_type))
      throw Error('Unavailable local node: ' + String(node.class_type))
    kinds.add(node.class_type)
    for (const [key, val] of Object.entries(node.inputs ?? {}))
      if (
        typeof val === 'string' &&
        key !== 'text' &&
        (/(?:^|[\\/])\.\.(?:$|[\\/])|^[\\/]|^[a-z]:/i.test(val) || val.includes('://'))
      )
        throw Error('Workflow contains an external path')
  }
  if (Number(hasImage) > nodes.filter((n) => n.class_type === 'LoadImage').length)
    throw Error('Workflow has no image input')
  if (!kinds.has('SaveImage') && !kinds.has('PreviewImage')) throw Error('Workflow has no image output')
  return Array.from(kinds).sort()
}
export function localComfyEndpoint(raw: string) {
  const u = new URL(raw)
  if (
    !['http:', 'https:'].includes(u.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  )
    throw Error('Select a loopback ComfyUI server')
  return u.href.replace(/\/$/, '')
}
function base() {
  const provider = providerService
    .list({ enabled: true })
    .find((p) => p.id === 'comfyui' || p.presetProviderId === 'comfyui')
  return localComfyEndpoint(provider?.endpointConfigs?.['openai-image-generation']?.baseUrl ?? 'http://127.0.0.1:8188')
}
function localFetch(
  root: string,
  hasImage: boolean | number,
  approve?: (types: string[]) => Promise<boolean>
): typeof fetch {
  return async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request.toString())
    if (url.origin !== new URL(root).origin) throw Error('Unexpected ComfyUI destination')
    if (url.pathname.endsWith('/prompt') && init?.method === 'POST') {
      if (!approve || typeof init.body !== 'string') throw Error('Unexpected local workflow submission')
      const kinds = validateLocalPrompt(init.body, hasImage)
      if (!(await approve(kinds))) throw Error('Local workflow cancelled')
    }
    const result = await fetch(request, { ...init, redirect: 'error' })
    if (!result.body) return result
    let sum = 0
    const cap = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctrl) {
        sum += chunk.length
        if (sum > 48 * 1024 * 1024) throw Error('Local workflow response too large')
        ctrl.enqueue(chunk)
      }
    })
    return new Response(result.body.pipeThrough(cap), {
      status: result.status,
      statusText: result.statusText,
      headers: result.headers
    })
  }
}
export async function localWorkflows() {
  const url = base()
  return (await listWorkflows(url, AbortSignal.timeout(6000), { fetch: localFetch(url, false) }))
    .filter(
      (name) => name.length > 0 && name.length <= 200 && !name.split(/[\\/]/).some((s) => s === '.' || s === '..')
    )
    .slice(0, 300)
}
export async function runLocalWorkflow(
  name: string,
  prompt: string,
  seed: number | null,
  sources: { mediaType: string; bytes: Uint8Array<ArrayBuffer> }[],
  signal: AbortSignal,
  approve: (kinds: string[]) => Promise<boolean>
) {
  const url = base()
  if (!(await localWorkflows()).includes(name)) throw Error('Select a saved local workflow')
  const transport = createComfyuiTransport({ baseURL: url, fetch: localFetch(url, sources.length, approve) })
  const result = await transport.submit({
    modelId: name,
    prompt,
    n: 1,
    size: undefined,
    seed: seed ?? undefined,
    mask: undefined,
    files: sources.map((source) => ({ type: 'file', mediaType: source.mediaType, data: source.bytes })),
    providerParams: {},
    signal
  })
  const cancel = () => {
    if (result.taskId) void transport.cancel(result.taskId).catch(() => {})
  }
  if (signal.aborted) cancel()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const urls = result.imageUrls ?? (result.taskId ? await transport.poll(result.taskId, { signal }) : [])
    const image = urls[0],
      match = image && /^data:image\/(png|jpeg|webp);base64,(.+)$/s.exec(image)
    if (!match || match[2].length > 34 * 1024 * 1024) throw Error('Local workflow did not return a supported image')
    return Buffer.from(match[2], 'base64')
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
