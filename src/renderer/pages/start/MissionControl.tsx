import {
  Activity,
  ArrowUp,
  AudioLines,
  Blocks,
  BookOpen,
  ChevronDown,
  Clapperboard,
  Code2,
  MessageSquarePlus,
  Mic,
  Plus,
  SlidersHorizontal,
  Wallet,
  X
} from 'lucide-react'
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
import { ipcApi } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { NOVA_PROVIDER_ID } from '@shared/data/presets/nova'
import type { Model } from '@shared/data/types/model'
import { conversationRouteUrl } from '@shared/utils/conversationRoute'
import { isNonChatModel } from '@shared/utils/model'

import { ProjectPanel } from './ProjectPanel'

import './PrismHome.css'

const platformNames: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }
const workflowRoutes = [
  ['Storyboard', '分镜制作', '/app/create?tab=video'],
  ['Prepare voiceover', '制作旁白', '/app/create?tab=speech'],
  ['Knowledge library', '知识库', '/app/knowledge']
] as const

function gpuLabel(status: string, zh: boolean) {
  if (status.includes('software')) return zh ? '软件渲染' : 'software rendering'
  if (status.startsWith('enabled')) return zh ? '已启用' : 'enabled'
  if (status.startsWith('disabled')) return zh ? '已禁用' : 'disabled'
  if (status.startsWith('unavailable')) return zh ? '不可用' : 'unavailable'
  return zh ? '状态未知' : 'unknown'
}

export default function MissionControl() {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const [reduceBrandMotion] = usePreference('workstation.reduce_motion')
  const systemReduce = useReducedMotion()
  const reduce = systemReduce || reduceBrandMotion
  const { openTab } = useTabs()
  const { createTopic } = useTopicMutations()
  const { summary, status, unavailable } = useNovaSummary()
  const greetingName = summary?.name?.trim() ?? ''
  const accountLabel = summary?.keyActive
    ? t('nova_ui.settings.balance', { amount: formatUsd(summary.balanceUsd) })
    : status?.signedIn === false
      ? t('nova_ui.home.sign_in')
      : t('nova_ui.settings.connect')
  const [health, setHealth] = useState<string>('…')
  const [online, setOnline] = useState<string>('…')
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [toolsOpen, setToolsOpen] = useState(false)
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
  const [pins, setPins] = useState<number[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('nova.studio.workflows') ?? '[0,1]')
      return Array.isArray(saved)
        ? saved.filter((i) => Number.isInteger(i) && i >= 0 && i < workflowRoutes.length)
        : [0, 1]
    } catch {
      return [0, 1]
    }
  })
  useEffect(() => {
    const update = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  useEffect(() => {
    if (!visible) return
    let live = true
    async function refresh() {
      const [system, api] = await Promise.allSettled([
        ipcApi.request('workstation.health'),
        ipcApi.request('nova.media.catalog_health')
      ])
      if (!live) return
      setHealth(
        system.status === 'fulfilled'
          ? (platformNames[system.value.platform] ?? system.value.platform) +
              ' · GPU ' +
              gpuLabel(system.value.gpu, zh) +
              (system.value.ffmpeg ? ' · FFmpeg' : '')
          : zh
            ? '系统未知'
            : 'System unknown'
      )
      setOnline(
        api.status === 'fulfilled'
          ? {
              online: zh ? 'API 在线' : 'API online',
              cached: zh ? '离线目录缓存' : 'Cached catalog',
              offline: zh ? 'API 离线' : 'API offline',
              unconfigured: zh ? 'API 未配置' : 'API not configured'
            }[api.value]
          : zh
            ? 'API 未验证'
            : 'API unverified'
      )
    }
    void refresh()
    const tick = setInterval(refresh, 60000)
    return () => {
      live = false
      clearInterval(tick)
    }
  }, [visible, zh])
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
      } else if (id === 1) {
        const project = await ipcApi.request('workstation.open', {})
        if (project) openTab('/app/code?view=project')
      } else {
        openTab(id === 2 ? '/app/create?tab=video' : '/app/audio')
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
          <nav className="obs-quick" aria-label={zh ? '快速启动' : 'Quick launch'}>
            <button type="button" disabled={busy} onClick={() => void launch(1)}>
              <Code2 />
              {zh ? '打开仓库' : 'Open repository'}
            </button>
            <button type="button" disabled={busy} onClick={() => void launch(0)}>
              <MessageSquarePlus />
              {zh ? '新建对话' : 'New chat'}
            </button>
            <button type="button" onClick={() => void launch(2)}>
              <Clapperboard />
              {zh ? '视频工作区' : 'Video studio'}
            </button>
            <button type="button" onClick={() => void launch(3)}>
              <AudioLines />
              {zh ? '语音工作区' : 'Voice studio'}
            </button>
            <button type="button" onClick={() => openRoute('/settings/provider', { id: NOVA_PROVIDER_ID })}>
              <Wallet />
              {accountLabel}
            </button>
          </nav>
          {error && <p role="alert">{zh ? '打开失败，请重试。' : 'Unable to open the workspace. Try again.'}</p>}
        </section>
        <details className="obs-project-tools" onToggle={(event) => setToolsOpen(event.currentTarget.open)}>
          <summary>
            <ChevronDown size={14} aria-hidden="true" />
            {t('nova_ui.prism.project_tools')}
          </summary>
          {toolsOpen && (
            <section className="obs-project-dock">
              <ProjectPanel active={visible} />
              <aside className="obs-shortcuts">
                <header>
                  <h2>{zh ? '固定工作流' : 'Pinned workflows'}</h2>
                </header>
                <ul>
                  {workflowRoutes.map(([en, cn, url], i) => {
                    const Icon = [Clapperboard, Mic, BookOpen][i]
                    return (
                      pins.includes(i) && (
                        <li key={url}>
                          <button type="button" onClick={() => openTab(url)}>
                            <Icon size={14} />
                            {zh ? cn : en}
                          </button>
                        </li>
                      )
                    )
                  })}
                </ul>
                <details>
                  <summary>
                    <SlidersHorizontal size={14} />
                    {zh ? '编辑快捷方式' : 'Edit shortcuts'}
                  </summary>
                  {workflowRoutes.map(([en, cn], i) => (
                    <label key={en}>
                      <input
                        type="checkbox"
                        checked={pins.includes(i)}
                        onChange={() => {
                          const value = pins.includes(i) ? pins.filter((n) => n !== i) : [...pins, i]
                          setPins(value)
                          try {
                            localStorage.setItem('nova.studio.workflows', JSON.stringify(value))
                          } catch {
                            /* Optional local preference. */
                          }
                        }}
                      />
                      {zh ? cn : en}
                    </label>
                  ))}
                </details>
                <button type="button" onClick={() => openTab('/app/launchpad')}>
                  <Blocks size={14} />
                  {zh ? '全部工具' : 'Browse all tools'}
                </button>
              </aside>
            </section>
          )}
        </details>
      </div>
      <footer className="obs-connection">
        <Activity size={12} />
        <span>{health}</span>
        <span>{unavailable ? t('nova_ui.home.account_unavailable') : online}</span>
      </footer>
    </main>
  )
}
