import { ChevronDown, ChevronUp, Images } from 'lucide-react'
import { type FC, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useCache } from '@data/hooks/useCache'
import { QuickPanelProvider } from '@renderer/components/QuickPanel'
import { ToolWorkbench } from '@renderer/components/ToolWorkbench/ToolWorkbench'

import Artboard from './components/Artboard'
import PaintingComposer from './components/PaintingComposer'
import PaintingStrip from './components/PaintingStrip'
import PaintingTemplateShowcase from './components/PaintingTemplateShowcase'
import { usePaintingDraftDefaults } from './hooks/usePaintingDraftDefaults'
import { usePaintingGenerationSubmit } from './hooks/usePaintingGenerationSubmit'
import { usePaintingHistory } from './hooks/usePaintingHistory'
import { usePaintingInitialDraft } from './hooks/usePaintingInitialDraft'
import { usePaintingList } from './hooks/usePaintingList'
import { usePaintingModelCatalog } from './hooks/usePaintingModelCatalog'
import { usePaintingModelSwitch } from './hooks/usePaintingModelSwitch'
import { usePaintingProviderOptions } from './hooks/usePaintingProviderOptions'
import { usePaintingResultSync } from './hooks/usePaintingResultSync'
import { usePaintingTemplateCatalog } from './hooks/usePaintingTemplateCatalog'
import { createDefaultPainting } from './model/paintingPipeline'
import type { PaintingData } from './model/types/paintingData'
import { cacheToPaintingGenerationState } from './model/utils/paintingGenerationParams'
import { paintingClasses } from './paintingPrimitives'

import '../create/CreativeMedia.css'

const PaintingPage: FC = () => {
  const { t } = useTranslation()
  const { templates: promptPresets } = usePaintingTemplateCatalog()
  const providerOptions = usePaintingProviderOptions()
  const draftDefaults = usePaintingDraftDefaults(providerOptions)

  const [currentPainting, setCurrentPainting] = useState<PaintingData>(() => createDefaultPainting(draftDefaults))
  // After generate, collapse the prompt dock so the artboard keeps the space
  // long prompts used to steal (#20739). Blank drafts stay expanded for typing.
  const [promptDockCollapsed, setPromptDockCollapsed] = useState(false)

  const patchPainting = useCallback((updates: Partial<PaintingData>) => {
    setCurrentPainting((current) => ({ ...current, ...updates }))
  }, [])

  const history = usePaintingHistory()

  usePaintingInitialDraft({
    currentPainting,
    draftDefaults,
    setCurrentPainting
  })

  // Backfill a background generation's output files when they only reached
  // refreshed history (its completion couldn't update the no-longer-visible
  // draft), so the Artboard reveal doesn't strand on a permanent skeleton.
  usePaintingResultSync({ currentPainting, historyItems: history.items, setCurrentPainting })

  // Rehydrate the running spinner after a page switch: the cache mirror of
  // generation state survives unmount, so re-mounting picks it back up.
  const [cachedGeneration] = useCache(`painting.generation.${currentPainting.id}`)
  const liveGenerationState = useMemo(() => cacheToPaintingGenerationState(cachedGeneration), [cachedGeneration])

  const modelCatalog = usePaintingModelCatalog({
    providerOptions,
    painting: currentPainting
  })

  // Restored receipts need cached terminal states to stop the artboard waiting.
  // Model-less receipts and drafts still use the first enabled catalog model.
  const composerPainting = useMemo<PaintingData>(() => {
    const painting = cachedGeneration ? { ...currentPainting, ...liveGenerationState } : currentPainting
    if (painting.model) return painting
    const fallback = modelCatalog.currentModelOptions.find((option) => option.isEnabled !== false)?.value
    return fallback ? { ...painting, model: String(fallback) } : painting
  }, [cachedGeneration, currentPainting, liveGenerationState, modelCatalog.currentModelOptions])

  const {
    generating,
    submitting,
    preparing,
    submit,
    cancel: cancelGeneration
  } = usePaintingGenerationSubmit({
    painting: composerPainting,
    onPaintingChange: setCurrentPainting,
    ensureCurrentCatalog: modelCatalog.ensureCurrentCatalog
  })

  const showTemplateShowcase =
    !currentPainting.persistedAt &&
    currentPainting.files.length === 0 &&
    !submitting &&
    !generating &&
    !currentPainting.generationStatus &&
    !liveGenerationState.generationStatus

  const switchModel = usePaintingModelSwitch({
    painting: currentPainting,
    onPaintingChange: patchPainting,
    ensureProviderCatalog: modelCatalog.ensureProviderCatalog
  })

  const list = usePaintingList({
    painting: currentPainting,
    setCurrentPainting,
    draftDefaults,
    historyItems: history.items,
    cancelGeneration
  })

  // Preparation may still replace/write the record. Once generation is running,
  // it only persists output files and New can save editable fields independently.
  const busy = list.saving || preparing

  const onCancel = useCallback(() => cancelGeneration(currentPainting.id), [cancelGeneration, currentPainting.id])
  const saveCurrentRef = useRef(list.saveCurrent)
  saveCurrentRef.current = list.saveCurrent
  const hasGeneratedImages = composerPainting.files.length > 0
  const canCollapsePromptDock = hasGeneratedImages && !showTemplateShowcase

  useEffect(() => {
    return () => {
      void saveCurrentRef.current()
    }
  }, [])

  // Collapse when a painting gains output files (fresh generate or select with
  // images). Expand again while generating so Cancel stays reachable, and for
  // blank drafts that still need the full composer.
  useEffect(() => {
    if (generating || showTemplateShowcase || !hasGeneratedImages) {
      setPromptDockCollapsed(false)
      return
    }
    setPromptDockCollapsed(true)
  }, [composerPainting.id, generating, hasGeneratedImages, showTemplateShowcase])

  return (
    <div className={paintingClasses.content} inert={busy} aria-busy={busy}>
      <ToolWorkbench
        surface="paintings.view"
        title={t('paintings.title')}
        icon={Images}
        inspector={{
          title: t('history.records.shortTitle'),
          placement: 'start',
          content: (
            <PaintingStrip
              selectedPaintingId={currentPainting.id}
              runningPaintingId={generating ? currentPainting.id : undefined}
              items={history.items}
              hasMore={history.hasMore}
              loadMore={history.loadMore}
              onDeletePainting={list.remove}
              onSelectPainting={list.select}
              onAddPainting={list.add}
              adding={busy}
            />
          )
        }}>
        <div className="creative-image-room" data-composer-stage="">
          <section className="creative-image-stage" aria-label={t('common.preview')}>
            <header className="creative-media-head">
              <span>{t('common.preview')}</span>
            </header>
            <div className="creative-image-viewer">
              {showTemplateShowcase && promptPresets.length > 0 ? (
                <section data-testid="painting-template-stage" className="creative-image-templates">
                  <PaintingTemplateShowcase
                    paintingId={composerPainting.id}
                    prompt={composerPainting.prompt}
                    templates={promptPresets}
                    onSelect={(prompt) => patchPainting({ prompt })}
                  />
                </section>
              ) : (
                <Artboard painting={composerPainting} isLoading={generating} />
              )}
            </div>
          </section>
          <aside className="creative-image-settings" aria-label={t('common.settings')}>
            <header className="creative-media-head">
              <span>{t('common.settings')}</span>
            </header>
            {canCollapsePromptDock && promptDockCollapsed ? (
              <div className="creative-image-expand" data-testid="painting-prompt-dock-collapsed">
                <button
                  type="button"
                  className={paintingClasses.promptDockToggle}
                  aria-expanded={false}
                  aria-label={t('paintings.prompt_dock.expand')}
                  onClick={() => setPromptDockCollapsed(false)}>
                  <ChevronUp className="size-3.5" aria-hidden />
                  {t('paintings.prompt_dock.expand')}
                </button>
              </div>
            ) : (
              <div className="creative-image-composer" data-composer-dock-surface="" data-testid="painting-prompt-dock">
                {canCollapsePromptDock && (
                  <div className="mx-auto mb-1 flex w-full max-w-5xl justify-center">
                    <button
                      type="button"
                      className={paintingClasses.promptDockToggle}
                      aria-expanded={true}
                      aria-label={t('paintings.prompt_dock.minimize')}
                      onClick={() => setPromptDockCollapsed(true)}>
                      <ChevronDown className="size-3.5" aria-hidden />
                      {t('paintings.prompt_dock.minimize')}
                    </button>
                  </div>
                )}
                <div className="mx-auto w-full max-w-5xl">
                  <QuickPanelProvider>
                    <PaintingComposer
                      painting={composerPainting}
                      generating={generating}
                      submitting={submitting}
                      onPromptChange={(prompt) => patchPainting({ prompt })}
                      onGenerate={submit}
                      onCancel={onCancel}
                      onModelSelect={switchModel}
                      onConfigChange={patchPainting}
                      onGenerateRandomSeed={(key) =>
                        patchPainting({
                          params: {
                            ...currentPainting.params,
                            [key]: String(Math.floor(Math.random() * 1_000_000))
                          }
                        })
                      }
                    />
                  </QuickPanelProvider>
                </div>
              </div>
            )}
          </aside>
        </div>
      </ToolWorkbench>
    </div>
  )
}

export default PaintingPage
