import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from 'lucide-react'
import type { ComponentType, ReactNode } from 'react'
import { useId, useState } from 'react'

import './ToolWorkbench.css'

interface Props {
  title: string
  icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }>
  actions?: ReactNode
  inspector?: {
    title: string
    content: ReactNode
    placement?: 'start'
    disclosure?: { open: boolean; onOpenChange: (open: boolean) => void }
  }
  children: ReactNode
  overlays?: ReactNode
  surface?: string
}

/** Prism workbench composition. The document stays mounted when its inspector closes. */
export function ToolWorkbench({ title, icon: Icon, actions, inspector, children, overlays, surface }: Props) {
  const inspectorId = useId()
  const [localOpen, setLocalOpen] = useState(true)
  const inspecting = inspector?.disclosure?.open ?? localOpen
  const setInspecting = inspector?.disclosure?.onOpenChange ?? setLocalOpen
  const leading = inspector?.placement === 'start'
  const ToggleIcon = leading
    ? inspecting
      ? PanelLeftClose
      : PanelLeftOpen
    : inspecting
      ? PanelRightClose
      : PanelRightOpen
  const toggle = inspector && (
    <button
      type="button"
      className="optical-inspector-switch"
      aria-expanded={inspecting}
      aria-controls={inspectorId}
      onClick={() => setInspecting(!inspecting)}>
      <ToggleIcon size={16} aria-hidden />
      {inspector.title}
    </button>
  )
  const panel = inspector && (
    <aside
      inert={!inspecting}
      aria-hidden={!inspecting}
      id={inspectorId}
      className="optical-inspector"
      aria-label={inspector.title}>
      <header>{inspector.title}</header>
      <div className="optical-inspector-body">{inspector.content}</div>
    </aside>
  )
  return (
    <section className="optical-workbench" data-ui={surface} data-leading={leading || undefined} aria-label={title}>
      <header className="optical-console">
        {leading && toggle}
        <div className="optical-app-title">
          <Icon size={16} aria-hidden />
          <h1 title={title}>{title}</h1>
        </div>
        {actions && <div className="optical-scene-switch">{actions}</div>}
        {!leading && toggle}
      </header>
      <div
        className="optical-work-area"
        data-has-inspector={Boolean(inspector)}
        data-inspecting={Boolean(inspector && inspecting)}>
        {leading && panel}
        <div className="optical-stage">{children}</div>
        {!leading && panel}
      </div>
      {overlays}
    </section>
  )
}
