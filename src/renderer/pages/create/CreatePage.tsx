import { Blend, Film, Image, Map, ScanLine, Waves } from 'lucide-react'
import { type FC, lazy, Suspense } from 'react'
import { useTranslation } from 'react-i18next'

import { Tabs, TabsContent, TabsList, TabsTrigger } from '@cherrystudio/ui'
import { ToolWorkbench } from '@renderer/components/ToolWorkbench/ToolWorkbench'

const tabIcons = { canvas: Map, image: Image, video: Film, speech: Waves, analyze: ScanLine }

const StudioCanvas = lazy(() => import('./StudioCanvas'))
const PaintingPage = lazy(() => import('../paintings/PaintingPage'))
const VideoPage = lazy(() => import('../video/VideoPage'))
const AudioPage = lazy(() => import('../audio/AudioPage'))
const AnalyzePage = lazy(() => import('../analyze/AnalyzePage'))

export const CREATE_TABS = ['canvas', 'image', 'video', 'speech', 'analyze'] as const
export type CreateTab = (typeof CREATE_TABS)[number]

interface Props {
  tab: CreateTab
  prompt?: string
  autopilot?: boolean
  onTabChange: (tab: CreateTab) => void
}

/** One place for everything NOVA makes besides chat: image, video, speech and analysis. */
const CreatePage: FC<Props> = ({ tab, prompt, autopilot, onTabChange }) => {
  const { t, i18n } = useTranslation()
  return (
    <Tabs
      className="optical-document-tabs gap-0"
      value={tab}
      onValueChange={(mode) => onTabChange(mode as CreateTab)}
      activationMode="manual"
      variant="underline">
      <ToolWorkbench
        title={t('nova_ui.nav.create')}
        icon={Blend}
        surface="create.view"
        actions={
          <TabsList aria-label={t('nova_ui.nav.create')}>
            {CREATE_TABS.map((mode) => {
              const Icon = tabIcons[mode]
              return (
                <TabsTrigger key={mode} value={mode}>
                  <Icon size={15} aria-hidden />
                  {mode === 'canvas'
                    ? i18n.language.startsWith('zh')
                      ? '创作画布'
                      : 'Canvas'
                    : t(`nova_ui.create.${mode}`)}
                </TabsTrigger>
              )
            })}
          </TabsList>
        }>
        <TabsContent value={tab}>
          <Suspense fallback={null}>
            {tab === 'canvas' && <StudioCanvas initialAutopilot={autopilot} />}
            {tab === 'image' && <PaintingPage />}
            {tab === 'video' && <VideoPage initialPrompt={prompt} />}
            {tab === 'speech' && <AudioPage />}
            {tab === 'analyze' && <AnalyzePage />}
          </Suspense>
        </TabsContent>
      </ToolWorkbench>
    </Tabs>
  )
}

export default CreatePage
