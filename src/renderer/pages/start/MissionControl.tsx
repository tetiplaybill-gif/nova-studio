import { ArrowUp, BookOpen, ChevronDown, Clapperboard, Code2, MessageSquare, Plus, Wallet, X } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { CherryCloudModelSelector } from '@renderer/components/cherryCloud/CherryCloudModelSelector'
import { writeChatDraftCache } from '@renderer/components/composer/variants/chat/chatDraftCache'
import { PrismSparkle } from '@renderer/components/PrismSparkle/PrismSparkle'
import { useIsActiveTab, useTabs } from '@renderer/hooks/tab'
import { useKnowledgeBases } from '@renderer/hooks/useKnowledgeBase'
import { useDefaultModel } from '@renderer/hooks/useModel'
import { formatUsd, useNovaSummary } from '@renderer/hooks/useNovaMedia'
import { useTopicMutations } from '@renderer/hooks/useTopic'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { NOVA_PROVIDER_ID } from '@shared/data/presets/nova'
import type { Model } from '@shared/data/types/model'
import { conversationRouteUrl } from '@shared/utils/conversationRoute'
import { isNonChatModel } from '@shared/utils/model'

import './PrismHome.css'

export default function MissionControl() {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [reduceBrandMotion] = usePreference('workstation.reduce_motion')
  const systemReduce = useReducedMotion()
  const reduce = systemReduce || reduceBrandMotion
  const { openTab } = useTabs()
  const { createTopic } = useTopicMutations()
  const { summary, status } = useNovaSummary()
  const greetingName = summary?.name?.trim() ?? ''
  const accountLabel = summary?.keyActive
    ? t('nova_ui.settings.balance', { amount: formatUsd(summary.balanceUsd) })
    : status?.signedIn === false
      ? t('nova_ui.home.sign_in')
      : t('nova_ui.settings.connect')
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const isActive = useIsActiveTab()
  const [documentVisible, setVisible] = useState(!document.hidden)
  const visible = documentVisible && isActive
  const [contextOpen, setContextOpen] = useState(false)
  const [knowledgeIds, setKnowledgeIds] = useState<string[]>([])
  const [selectedModel, setSelectedModel] = useState<Model>()
  const { defaultModel } = useDefaultModel({ enabled: visible })
  const {
    bases,
    isLoading: knowledgeLoading,
    error: knowledgeError
  } = useKnowledgeBases({
    enabled: visible && (contextOpen || knowledgeIds.length > 0)
  })
  const selectedKnowledge = bases.filter((base) => knowledgeIds.includes(base.id))
  const draftModel = selectedModel ?? defaultModel
  useEffect(() => {
    const update = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  const [draft, setDraft] = useState('')
  const launching = useRef(false)
  async function launch(id: number, prompt?: string) {
    if (launching.current) return
    launching.current = true
    setBusy(true)
    setError(false)
    try {
      if (id === 0) {
        const topic = await createTopic({})
        if (prompt !== undefined) {
          writeChatDraftCache(topic.id, {
            text: prompt,
            tokens: [],
            files: [],
            knowledgeBaseIds: selectedKnowledge.map((base) => base.id),
            mentionedModelIds: selectedModel ? [selectedModel.id] : [],
            modelMultiSelectMode: false
          })
          setDraft('')
          setKnowledgeIds([])
          setSelectedModel(undefined)
        }
        openTab(conversationRouteUrl({ conversationType: 'assistant', conversationId: topic.id }))
      }
    } catch {
      setError(true)
    } finally {
      launching.current = false
      setBusy(false)
    }
  }
  return (
    <main className="obs-home" data-reduce-motion={reduce || undefined}>
      <div className="obs-home-scroll">
        <section
          className="obs-welcome"
          aria-labelledby="obs-home-title"
          onPointerMove={(event) => {
            if (!visible || reduce || event.pointerType !== 'mouse') return
            const bounds = event.currentTarget.getBoundingClientRect()
            event.currentTarget.style.setProperty(
              '--aura-x',
              ((event.clientX - bounds.left) / bounds.width - 0.5) * 28 + 'px'
            )
            event.currentTarget.style.setProperty(
              '--aura-y',
              ((event.clientY - bounds.top) / bounds.height - 0.5) * 16 + 'px'
            )
          }}
          onPointerLeave={(event) => {
            event.currentTarget.style.removeProperty('--aura-x')
            event.currentTarget.style.removeProperty('--aura-y')
          }}>
          <div aria-hidden="true" className="obs-aura nova-mesh" />
          <header>
            <h1 id="obs-home-title">
              <small className="obs-intro">
                <PrismSparkle size={20} />
                {greetingName ? (zh ? `你好，${greetingName}` : `Hello, ${greetingName}`) : zh ? '你好' : 'Hello'}
              </small>
              {zh ? '有什么我可以帮你的？' : 'How can I help you?'}
            </h1>
          </header>
          <form
            className="obs-compose"
            onSubmit={(event) => {
              event.preventDefault()
              if (draft.trim()) void launch(0, draft)
            }}>
            <textarea
              aria-label={zh ? '对话草稿' : 'Chat draft'}
              placeholder={zh ? '问点什么，或整理一份想法…' : 'Ask anything, or organize a thought…'}
              value={draft}
              rows={2}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.shiftKey && draft.trim()) {
                  event.preventDefault()
                  void launch(0, draft)
                }
              }}
            />
            {selectedKnowledge.length > 0 && (
              <div className="obs-compose-context">
                {selectedKnowledge.map((base) => (
                  <button
                    key={base.id}
                    type="button"
                    title={base.name}
                    aria-label={zh ? '移除知识库 ' + base.name : 'Remove knowledge base ' + base.name}
                    onClick={() => setKnowledgeIds((ids) => ids.filter((id) => id !== base.id))}>
                    <BookOpen size={12} />
                    <span>{base.name}</span>
                    <X size={12} />
                  </button>
                ))}
              </div>
            )}
            <div className="obs-compose-row">
              <Popover open={contextOpen} onOpenChange={setContextOpen}>
                <PopoverTrigger asChild>
                  <button type="button" aria-label={zh ? '添加上下文' : 'Add context'}>
                    <Plus size={16} aria-hidden="true" />
                  </button>
                </PopoverTrigger>
                <PopoverContent side="top" align="start" className="obs-home-context">
                  <button
                    type="button"
                    onClick={() => {
                      setContextOpen(false)
                      openTab('/app/knowledge')
                    }}>
                    <BookOpen size={15} />
                    {t('title.knowledge')}
                  </button>
                  {knowledgeLoading && <p>{t('common.loading')}</p>}
                  {knowledgeError && <p role="alert">{t('common.error')}</p>}
                  {bases.map((base) => (
                    <label key={base.id}>
                      <input
                        type="checkbox"
                        checked={knowledgeIds.includes(base.id)}
                        onChange={(event) => {
                          const checked = event.currentTarget.checked
                          setKnowledgeIds((ids) => (checked ? [...ids, base.id] : ids.filter((id) => id !== base.id)))
                        }}
                      />
                      <span>{base.name}</span>
                    </label>
                  ))}
                </PopoverContent>
              </Popover>
              <button type="button" className="obs-compose-knowledge" onClick={() => openTab('/app/knowledge')}>
                <BookOpen size={14} aria-hidden="true" />
                <span>{t('title.knowledge')}</span>
              </button>
              <CherryCloudModelSelector
                multiple={false}
                value={draftModel}
                onSelect={setSelectedModel}
                side="top"
                align="end"
                filter={(candidate) => !isNonChatModel(candidate)}
                trigger={
                  <button
                    type="button"
                    className="obs-compose-model"
                    title={draftModel?.name}
                    aria-label={t('button.select_model')}>
                    <PrismSparkle size={13} />
                    <span>{draftModel?.name ?? t('button.select_model')}</span>
                    <ChevronDown size={13} aria-hidden="true" />
                  </button>
                }
              />
              <button
                type="submit"
                className="obs-send"
                disabled={!draft.trim() || busy}
                aria-label={zh ? '在新对话中打开草稿' : 'Open draft in a new chat'}
                title={zh ? '在新对话中打开草稿' : 'Open draft in a new chat'}>
                <ArrowUp size={17} />
              </button>
            </div>
          </form>
          <section className="obs-scenarios" aria-label={zh ? '快速开始场景' : 'Quick start workflows'}>
            <button type="button" className="obs-scenario-card" onClick={() => openTab('/app/create?autopilot=1')}>
              <span className="obs-scenario-icon">
                <Clapperboard size={16} aria-hidden="true" />
              </span>
              <strong>{zh ? '小说一键生成动画' : 'Novel to Auto Animation'}</strong>
              <small>
                {zh
                  ? '输入故事自动完成分镜、出图、配音、BGM、字幕与 MP4 成片'
                  : 'Storyboard, images, voiceover, BGM, captions & MP4 export'}
              </small>
            </button>
            <button type="button" className="obs-scenario-card" onClick={() => openTab('/app/code')}>
              <span className="obs-scenario-icon">
                <Code2 size={16} aria-hidden="true" />
              </span>
              <strong>{zh ? '打开本地项目写代码' : 'Code in NOVA Code'}</strong>
              <small>
                {zh
                  ? '打开工作区目录，由本地编程 Agent 规划并修改代码'
                  : 'Open a local folder with the built-in coding agent'}
              </small>
            </button>
            <button type="button" className="obs-scenario-card" onClick={() => void launch(0)}>
              <span className="obs-scenario-icon">
                <MessageSquare size={16} aria-hidden="true" />
              </span>
              <strong>{zh ? '多模型深度对话' : 'Multi-Model Chat'}</strong>
              <small>
                {zh
                  ? '直连 Claude、GPT、Gemini 等主流模型，附带知识库检索'
                  : 'Chat with Claude, GPT, Gemini and your knowledge bases'}
              </small>
            </button>
          </section>
          {!summary?.keyActive && (
            <nav className="obs-quick" aria-label={accountLabel}>
              <button type="button" onClick={() => openRoute('/settings/provider', { id: NOVA_PROVIDER_ID })}>
                <Wallet />
                {accountLabel}
              </button>
            </nav>
          )}
          {error && <p role="alert">{zh ? '打开失败，请重试。' : 'Unable to open the workspace. Try again.'}</p>}
        </section>
      </div>
    </main>
  )
}
