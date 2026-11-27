export type { ProjectAnalysis, GitWorkspaceState } from '../ipc/schemas/workstation'
export interface BrandTheme {
  canvas: string
  surface: string
  ink: string
  accent: string
  motion: 'system' | 'reduced'
}
export type WorkspaceModelRole = 'chat' | 'code' | 'image' | 'video' | 'audio'
export interface ModelRecommendation {
  role: WorkspaceModelRole
  modelId: string
  name: string
  evidence: number
  price?: number
  unit: string
  context?: number
  fast?: boolean
  tools?: boolean
}
export interface PluginManifest {
  id: string
  version: string
  runtime: 'mcp-stdio' | 'mcp-sse' | 'nova'
  scopes: ('filesystem' | 'network' | 'git' | 'terminal')[]
  tools: string[]
}
export type { CanvasNode, StudioPort as PortType, TimelineClip } from '../ipc/schemas/studioCanvas'
export interface AppSettings {
  version: 1
  defaultModels: Partial<Record<WorkspaceModelRole | 'vision' | 'stt' | 'embedding', string>>
  workerLimit: number
  canvasLodThreshold: number
  theme: BrandTheme
  shortcutPreset: 'default' | 'vscode' | 'figma'
}
