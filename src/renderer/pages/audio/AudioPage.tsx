import { AudioLines, AudioWaveform, Captions, FileStack, Headphones, Mic, Radio, UsersRound } from 'lucide-react'
import { type FC, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@cherrystudio/ui'
import { ToolWorkbench } from '@renderer/components/ToolWorkbench/ToolWorkbench'
import { useCurrentTabId, useIsActiveTab } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import type { NovaVoiceSettings } from '@shared/ipc/schemas/novaMedia'

import ConversationPanel from './components/ConversationPanel'
import DuplexPanel from './components/DuplexPanel'
import ProductionPanel from './components/ProductionPanel'
import SpeechPanel from './components/SpeechPanel'
import TranscribePanel from './components/TranscribePanel'
import VoiceLibraryPanel from './components/VoiceLibraryPanel'

export const VOICE_TABS = ['conversation', 'speech', 'transcribe', 'dialogue', 'batch', 'clones', 'duplex'] as const
export type VoiceTab = (typeof VOICE_TABS)[number]

/** NOVA speech: text to speech with every NOVA voice model, and transcription of files or recordings. */
const AudioPage: FC<{ tab?: VoiceTab; onTabChange?: (tab: VoiceTab) => void }> = ({ tab: routeTab, onTabChange }) => {
  const { t } = useTranslation()
  const [localTab, setLocalTab] = useState<VoiceTab>('conversation')
  const tab = routeTab ?? localTab
  const tabId = useCurrentTabId()
  const isActive = useIsActiveTab()
  const [settings, setSettings] = useState<NovaVoiceSettings | null>(null)

  useEffect(() => {
    void ipcApi
      .request('nova.voice.settings')
      .then(setSettings)
      .catch(() => undefined)
  }, [])
  const updateSettings = async (changes: Partial<NovaVoiceSettings>) =>
    setSettings(await ipcApi.request('nova.voice.update_settings', changes))

  const modes = [
    ['conversation', t('nova_media.voice.conversation'), Mic],
    ['duplex', t('nova_media.voice.duplex'), Radio],
    ['speech', t('nova_media.audio.tab.speech'), AudioLines],
    ['transcribe', t('nova_media.audio.tab.transcribe'), Captions],
    ['batch', t('nova_media.voice.batch'), FileStack],
    ['dialogue', t('nova_media.voice.dialogue'), UsersRound],
    ['clones', t('nova_media.voice.clones'), Headphones]
  ] as const
  return (
    <Tabs
      className="optical-document-tabs gap-0"
      value={tab}
      onValueChange={(mode) => (onTabChange ?? setLocalTab)(mode as VoiceTab)}
      activationMode="manual"
      variant="underline">
      <ToolWorkbench
        title={t('nova_ui.create.speech')}
        icon={AudioWaveform}
        surface="audio.view"
        actions={
          <TabsList aria-label={t('nova_ui.create.speech')}>
            {modes.map(([mode, title, Icon]) => (
              <TabsTrigger key={mode} value={mode}>
                <Icon size={15} aria-hidden />
                {title}
              </TabsTrigger>
            ))}
          </TabsList>
        }>
        <TabsContent value={tab}>
          <section className="optical-scroll flex-1" aria-label={modes.find(([mode]) => mode === tab)?.[1]}>
            {tabId && !isActive ? null : tab === 'duplex' ? (
              <DuplexPanel />
            ) : tab === 'clones' ? (
              <VoiceLibraryPanel />
            ) : tab === 'conversation' ? (
              <ConversationPanel settings={settings} />
            ) : tab === 'batch' || tab === 'dialogue' ? (
              <ProductionPanel mode={tab} key={tab} />
            ) : tab === 'speech' ? (
              <SpeechPanel settings={settings} onSettings={(changes) => void updateSettings(changes)} />
            ) : (
              <TranscribePanel settings={settings} onSettings={(changes) => void updateSettings(changes)} />
            )}
          </section>
        </TabsContent>
      </ToolWorkbench>
    </Tabs>
  )
}

export default AudioPage
