import type { NovaMediaModel } from '@shared/ipc/schemas/novaMedia'
import type { ProjectAnalysis } from '@shared/ipc/schemas/workstation'
import type { ModelRecommendation, WorkspaceModelRole } from '@shared/types/workstation'
import { supportsNovaMediaType } from '@shared/types/workstationDefaults'

interface Facts {
  context?: number
  fast?: boolean
  tools?: boolean
}
export function recommendModels(
  project: ProjectAnalysis,
  catalog: readonly NovaMediaModel[],
  facts: ReadonlyMap<string, Facts>,
  defaults: Readonly<Record<string, string>> = {}
): ModelRecommendation[] {
  const result: ModelRecommendation[] = []
  for (const role of ['chat', 'code', 'image', 'video', 'audio'] as const) {
    const evidence = role === 'chat' ? project.files.document : project.files[role]
    if (role !== 'chat' && !evidence) continue
    const type = role === 'code' ? 'chat' : role === 'audio' ? 'speech' : role
    const unit = (
      { chat: 'prompt', code: 'prompt', image: 'image', video: 'second', audio: 'character' } satisfies Record<
        WorkspaceModelRole,
        string
      >
    )[role]
    const fit = (model: NovaMediaModel) => {
      const data = facts.get(model.id)
      return (
        (role === 'code' && (model.supportsTools ?? data?.tools) ? 8 : 0) +
        (role === 'chat' && project.files.image && model.inputModalities.includes('image') ? 4 : 0)
      )
    }
    const price = (model: NovaMediaModel) => {
      const value = model.pricing[unit]
      return Number.isFinite(value) && value >= 0 ? value : undefined
    }
    const options = catalog
      .filter((model) => supportsNovaMediaType(model, type))
      .sort(
        (a, b) =>
          fit(b) - fit(a) ||
          ((role === 'code' || role === 'chat') && project.visited > 150
            ? (b.contextWindow ?? facts.get(b.id)?.context ?? 0) - (a.contextWindow ?? facts.get(a.id)?.context ?? 0)
            : 0) ||
          (role === 'chat' && project.visited <= 150
            ? Number(facts.get(b.id)?.fast === true) - Number(facts.get(a.id)?.fast === true)
            : 0) ||
          (price(a) ?? Infinity) - (price(b) ?? Infinity) ||
          a.id.localeCompare(b.id)
      )
    const preferred =
      role === 'audio'
        ? defaults.tts
        : role === 'chat' && project.files.image
          ? (defaults.vision ?? defaults.chat)
          : defaults[role]
    const best =
      options.find(
        (model) =>
          model.id === preferred &&
          !(
            role === 'chat' &&
            project.files.image &&
            preferred === defaults.vision &&
            !model.inputModalities.includes('image')
          )
      ) ?? options[0]
    if (best)
      result.push({
        role,
        modelId: best.id,
        name: best.name,
        evidence,
        price: price(best),
        unit,
        ...facts.get(best.id),
        context: best.contextWindow ?? facts.get(best.id)?.context,
        tools: best.supportsTools ?? facts.get(best.id)?.tools
      })
  }
  return result
}
