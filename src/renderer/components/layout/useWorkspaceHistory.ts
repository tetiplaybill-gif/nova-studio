import { useEffect, useState } from 'react'

import { useTabs } from '@renderer/hooks/tab'

type Visit = { id: string; url: string }

export function useWorkspaceHistory() {
  const { activeTab, tabs, setActiveTab, updateTab } = useTabs()
  const activeId = activeTab?.id
  const activeUrl = activeTab?.url
  const [trail, setTrail] = useState<{ visits: Visit[]; index: number }>({ visits: [], index: -1 })

  useEffect(() => {
    if (!activeId || !activeUrl) return
    setTrail((previous) => {
      const current = previous.visits[previous.index]
      if (current?.id === activeId && current.url === activeUrl) return previous
      const visits = [...previous.visits.slice(0, previous.index + 1), { id: activeId, url: activeUrl }].slice(-64)
      return { visits, index: visits.length - 1 }
    })
  }, [activeId, activeUrl])

  function findVisit(direction: -1 | 1) {
    for (let index = trail.index + direction; index >= 0 && index < trail.visits.length; index += direction) {
      if (tabs.some((tab) => tab.id === trail.visits[index].id)) return index
    }
    return -1
  }

  function goTo(index: number) {
    const visit = trail.visits[index]
    if (!visit) return
    setTrail((previous) => ({ ...previous, index }))
    updateTab(visit.id, { url: visit.url })
    setActiveTab(visit.id)
  }

  const back = findVisit(-1)
  const forward = findVisit(1)
  return { back: back < 0 ? undefined : () => goTo(back), forward: forward < 0 ? undefined : () => goTo(forward) }
}
