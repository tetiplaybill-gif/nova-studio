import { createFileRoute } from '@tanstack/react-router'
import { FolderGit2, LayoutList, PanelBottom, TerminalSquare } from 'lucide-react'
import { lazy, Suspense, useCallback, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import * as z from 'zod'

import { Button, Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { ToolWorkbench } from '@renderer/components/ToolWorkbench/ToolWorkbench'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import CodeCliPage from '@renderer/pages/code/CodeCliPage'
import { NovaCodeIntro } from '@renderer/pages/code/NovaCodeIntro'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import type { ProjectAnalysis } from '@shared/ipc/schemas/workstation'
import { CodeCli } from '@shared/types/codeCli'

import '@renderer/pages/code/CodeWorkspace.css'

const RepositoryWorkspace = lazy(() => import('@renderer/pages/code/RepositoryWorkspace'))
const ProjectTerminal = lazy(() => import('@renderer/pages/code/ProjectTerminal'))

const panels = ['changes', 'staged', 'history', 'blame', 'operations', 'files'] as const
export const Route = createFileRoute('/app/code')({
  validateSearch: (search) =>
    z
      .object({
        tool: z.enum(CodeCli).optional(),
        view: z.literal('project').optional(),
        panel: z.enum(panels).optional(),
        /** Opens the terminal dock on arrival, e.g. from a coding conversation's Overview. */
        terminal: z.literal('open').optional()
      })
      .parse(search),
  component: CodeCliRoute
})

function CodeCliRoute() {
  const { t, i18n } = useTranslation()
  const zh = i18n.language.startsWith('zh')
  const { tool, view, panel, terminal } = Route.useSearch()
  const isProjectView = view === 'project'
  const navigate = Route.useNavigate()
  const [project, setProject] = useState<ProjectAnalysis | null>(null)
  const [terminalOpen, setTerminalOpen] = useState(terminal === 'open')
  useEffect(() => {
    if (terminal !== 'open') return
    setTerminalOpen(true)
    void navigate({ search: (previous) => ({ ...previous, terminal: undefined }), replace: true })
  }, [navigate, terminal])
  const [overviewOpen, setOverviewOpen] = useState(false)
  const request = useRef(0)
  const terminalId = useId()
  const refreshProject = useCallback(async () => {
    const current = ++request.current
    try {
      const next = await ipcApi.request('workstation.current')
      if (current === request.current) setProject(next)
    } catch {
      if (current === request.current) setProject(null)
    }
  }, [])
  useIpcOn('workstation.changed', () => void refreshProject())
  useEffect(() => {
    void refreshProject()
    return () => {
      request.current++
    }
  }, [refreshProject])

  const handleToolChange = useCallback(
    (selectedTool: CodeCli) =>
      void navigate({ search: (previous) => ({ ...previous, tool: selectedTool }), replace: true }),
    [navigate]
  )

  function toggleTerminal() {
    setOverviewOpen(false)
    setTerminalOpen((open) => !open)
  }
  function showPanel(selected: (typeof panels)[number]) {
    setOverviewOpen(false)
    void navigate({ search: (previous) => ({ ...previous, view: 'project', panel: selected }), replace: true })
  }
  const terminalName = zh ? '终端' : 'Terminal'
  const overviewName = zh ? '工作区概览' : 'Workspace overview'

  return (
    <div className="obs-code-workspace">
      <ToolWorkbench
        title={project ? `${project.name} / ${t('code.title')}` : t('code.title')}
        icon={TerminalSquare}
        actions={
          <>
            <nav className="optical-scenes" aria-label={t('code.title')}>
              <button
                type="button"
                aria-pressed={!isProjectView}
                onClick={() =>
                  void navigate({ search: (previous) => ({ ...previous, view: undefined }), replace: true })
                }>
                {zh ? '编程工具' : 'Coding tools'}
              </button>
              <button type="button" aria-pressed={isProjectView} onClick={() => showPanel(panel ?? 'changes')}>
                {zh ? '项目 · Git 与终端' : 'Project · Git and terminal'}
              </button>
            </nav>
            <div className="obs-code-actions">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                title={terminalName}
                aria-label={terminalName}
                disabled={!project}
                aria-pressed={terminalOpen && Boolean(project)}
                aria-controls={terminalId}
                onClick={toggleTerminal}>
                <PanelBottom size={16} aria-hidden="true" />
              </Button>
              <Popover open={overviewOpen} onOpenChange={setOverviewOpen}>
                <PopoverTrigger asChild>
                  <Button type="button" variant="ghost" size="icon" aria-label={overviewName} title={overviewName}>
                    <LayoutList size={16} aria-hidden="true" />
                  </Button>
                </PopoverTrigger>
                <PopoverContent align="end" className="obs-code-overview" aria-label={overviewName}>
                  <div className="obs-code-overview-title">
                    <FolderGit2 size={15} aria-hidden="true" />
                    {project?.name ?? overviewName}
                  </div>
                  <Button type="button" variant="ghost" onClick={() => showPanel('changes')}>
                    {zh ? '审查更改' : 'Review changes'}
                  </Button>
                  <Button type="button" variant="ghost" onClick={() => showPanel('files')}>
                    {zh ? '项目文件' : 'Project files'}
                  </Button>
                  <Button type="button" variant="ghost" disabled={!project} onClick={toggleTerminal}>
                    {terminalName}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setOverviewOpen(false)
                      openSettingsTab('/settings/mcp/servers')
                    }}>
                    {zh ? 'MCP 服务' : 'MCP servers'}
                  </Button>
                </PopoverContent>
              </Popover>
            </div>
          </>
        }>
        <div hidden={isProjectView} className="optical-code-tools">
          <NovaCodeIntro />
          <CodeCliPage initialTool={tool} onToolChange={handleToolChange} />
        </div>
        {isProjectView && (
          <Suspense fallback={null}>
            <RepositoryWorkspace tab={panel ?? 'changes'} onSelectTab={showPanel} />
          </Suspense>
        )}
      </ToolWorkbench>
      <div id={terminalId} className="obs-code-terminal-dock" hidden={!terminalOpen || !project}>
        {terminalOpen && project && (
          <>
            <header>
              <span>
                {terminalName} · {project.name}
              </span>
              <Button type="button" variant="ghost" size="sm" onClick={toggleTerminal}>
                {t('common.close')}
              </Button>
            </header>
            <Suspense fallback={null}>
              <ProjectTerminal key={project.id} id={project.id} />
            </Suspense>
          </>
        )}
      </div>
    </div>
  )
}
