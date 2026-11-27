import { ListChecks } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Dialog, DialogContent, DialogTitle } from '@cherrystudio/ui'
import { ipcApi } from '@renderer/ipc'
import type { OutputFor } from '@shared/ipc/types'

export function WorkstationJobs() {
  const zh = useTranslation().i18n.language.startsWith('zh')
  const label = zh ? '创作任务' : 'Render queue'
  const [open, setOpen] = useState(false),
    [jobs, setJobs] = useState<OutputFor<'studio.queue'> | null>(null),
    [error, fail] = useState(false),
    [pausing, pause] = useState(false)
  useEffect(() => {
    if (!open) return
    let live = true,
      timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const current = await ipcApi.request('studio.queue')
        if (live) {
          setJobs(current)
          fail(false)
        }
      } catch {
        if (live) fail(true)
      }
      if (live) timer = setTimeout(() => void poll(), 1500)
    }
    void poll()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [open])
  const states = {
    queued: zh ? '待执行' : 'Queued',
    running: zh ? '运行中' : 'Running',
    cached: zh ? '使用缓存' : 'Cached',
    done: zh ? '已完成' : 'Done',
    failed: zh ? '失败' : 'Failed',
    paused: zh ? '暂停' : 'Paused'
  }
  return (
    <>
      <button type="button" aria-label={label} title={label} aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <ListChecks size={18} />
        <span>{label}</span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[80vh] overflow-auto">
          <DialogTitle>{label}</DialogTitle>
          {error ? (
            <p role="alert">{zh ? '无法读取任务状态。' : 'Could not read the queue.'}</p>
          ) : !jobs ? (
            <p>{zh ? '正在读取…' : 'Loading…'}</p>
          ) : (
            <>
              {!jobs.length && <p>{zh ? '当前没有创作任务。' : 'No render jobs in this window.'}</p>}
              {jobs.map((group) => (
                <section key={group.scope}>
                  <strong>
                    {group.scope === 'personal'
                      ? zh
                        ? '个人画布'
                        : 'Personal canvas'
                      : (zh ? '项目' : 'Project') + ' · ' + group.scope.slice(0, 8)}
                  </strong>
                  {group.nodes.map((n) => (
                    <div key={n.id} className="flex items-baseline justify-between gap-3 py-1">
                      <span>{n.asset?.name || n.id.slice(0, 8)}</span>
                      <span>{states[n.state]}</span>
                    </div>
                  ))}
                  {group.exporting && (
                    <p>
                      {zh ? '本地导出' : 'Local export'} <progress max={100} value={group.exportProgress} />
                    </p>
                  )}
                  {group.exportResult && !group.exporting && <p className="break-all">{group.exportResult}</p>}
                </section>
              ))}
              {jobs.some((group) => group.running || group.exporting) && (
                <Button
                  disabled={pausing}
                  onClick={async () => {
                    pause(true)
                    try {
                      await ipcApi.request('studio.pause_all')
                      setJobs(await ipcApi.request('studio.queue'))
                    } catch {
                      fail(true)
                    } finally {
                      pause(false)
                    }
                  }}>
                  {zh ? '暂停全部任务' : 'Pause all jobs'}
                </Button>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
