/** Canvas node kinds and timeline tracks shared by the studio schema and renderer. */
export const studioKinds = [
  'text',
  'novel',
  'shot',
  'asset',
  'style',
  'camera',
  'compose',
  'video',
  'speech',
  'route',
  'image',
  'mask',
  'upscale',
  'edges',
  'interpolate',
  'enhance',
  'compare',
  'restyle',
  'lipSync',
  'music',
  'localWorkflow',
  'sfx',
  'stems',
  'expand'
] as const
export const trackNames = ['Video', 'B-Roll', 'Voiceover', 'BGM'] as const
