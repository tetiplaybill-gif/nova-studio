import {
  Activity,
  Archive,
  AudioLines,
  Bell,
  Cloud,
  Command,
  Crop,
  FileBox,
  FileCode,
  Globe,
  HardDrive,
  Info,
  MonitorSmartphone,
  MousePointer2,
  Package,
  Palette,
  PictureInPicture2,
  Radio,
  ScanText,
  Search,
  Settings2,
  Terminal,
  TextCursorInput,
  ToolCase,
  UserRound,
  Zap
} from 'lucide-react'
import type { ReactNode } from 'react'
import { createElement } from 'react'

import { GatewayIcon } from '@renderer/components/icons/GatewayIcon'
import { McpLogo } from '@renderer/components/icons/SvgIcon'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'
import { cherryServices } from '@shared/data/presets/nova'
import { isSettingsPath } from '@shared/data/types/settingsPath'

/** Resolve the section label without changing the default settings tab title. */
export function getSettingsSectionTitleKey(url: string): string | undefined {
  if (!isSettingsPath(url)) return undefined
  const pathname = parseAppRouteUrl(url)?.pathname
  if (pathname === undefined) return undefined
  return (
    settingsMenu.find(({ route }) => pathname === route || pathname.startsWith(`${route}/`))?.titleKey ??
    (pathname === '/settings/search' ? 'common.search' : undefined)
  )
}
export interface SettingsMenuEntry {
  /** Settings section route; also the aggregation key for `.search.ts` leaves */
  route: string
  /** i18n key of the menu title — always searchable as the section baseline */
  titleKey: string
  icon: ReactNode
  /** Searchable Control Center category. */
  groupKey: string
  builtinTool?: boolean
}

export const BUILTIN_TOOLS_GROUP_KEY = 'settings.menuGroups.builtinTools'

/**
 * Single source of truth for the settings sidebar menu.
 * Array order = menu render order = search tie-break order.
 * Adding a settings section requires registering it here, which also makes its
 * title searchable — the settings search baseline is structural, not manual.
 */
function section(group: string, entries: [string, string, ReactNode, boolean?][]): SettingsMenuEntry[] {
  return entries.map(([slug, titleKey, icon, builtinTool]) => ({
    route: `/settings/${slug}`,
    titleKey,
    icon,
    groupKey: `settings.menuGroups.${group}`,
    builtinTool
  }))
}

export const settingsMenu: readonly SettingsMenuEntry[] = [
  ...section('routing', [
    ['provider', 'settings.provider.title', createElement(Cloud)],
    ['api-gateway', 'apiGateway.title', createElement(GatewayIcon)],
    ['local-models', 'settings.dependencies.localModels.title', createElement(FileBox)],
    ['channels', 'settings.channels.title', createElement(Radio)],
    ['profile', 'settings.profile.title', createElement(UserRound)],
    ...(cherryServices.enabled
      ? [
          ['device-connections', 'deviceConnections.title', createElement(MonitorSmartphone)] as [
            string,
            string,
            ReactNode
          ]
        ]
      : [])
  ]),
  ...section('defaults', [
    ['model', 'settings.model', createElement(Package)],
    ['voice', 'settings.voice.title', createElement(AudioLines)]
  ]),
  ...section('storage', [
    ['data', 'settings.data.title', createElement(HardDrive)],
    ['archive', 'settings.data.trash.title', createElement(Archive)]
  ]),
  ...section('compute', [
    ['general', 'settings.general.common.title', createElement(Settings2)],
    ['dependencies', 'settings.dependencies.title', createElement(Terminal)],
    ['usage', 'settings.usage.title', createElement(Activity)],
    ['about', 'settings.about.label', createElement(Info)]
  ]),
  ...section('extensions', [
    [
      'mcp',
      'agent.settings.toolsMcp.mcp.tab',
      createElement(McpLogo, { width: 16, height: 16, className: 'text-foreground' })
    ],
    ['skills', 'settings.skills.title', createElement(ToolCase)],
    ['prompts', 'settings.prompts.title', createElement(Zap), true],
    ['computer-use', 'settings.computerUse.title', createElement(MousePointer2), true],
    ['browser', 'settings.browser.title', createElement(Globe), true],
    ['websearch', 'settings.tool.websearch.title', createElement(Search), true],
    [
      'file-processing',
      'settings.tool.file_processing.features.document_to_markdown.title',
      createElement(FileCode),
      true
    ],
    ['ocr', 'settings.tool.file_processing.features.image_to_text.title', createElement(ScanText), true]
  ]),
  ...section('appearance', [
    ['appearance', 'settings.appearance.title', createElement(Palette)],
    ['shortcut', 'settings.shortcuts.title', createElement(Command)],
    ['notifications', 'settings.notification.title', createElement(Bell)],
    ['quick-assistant', 'settings.quickAssistant.title', createElement(PictureInPicture2)],
    ['selection-assistant', 'selection.name', createElement(TextCursorInput)],
    ['screenshot', 'settings.screenshot.title', createElement(Crop)]
  ])
]
