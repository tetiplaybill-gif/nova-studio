import { useEffect, useState } from 'react'

import { ipcApi } from '@renderer/ipc'
import type { OutputFor } from '@shared/ipc/types'
export function FfmpegSetup({ available, installed, zh }: { available: boolean; installed: () => void; zh: boolean }) {
  const [details, setDetails] = useState<OutputFor<'studio.ffmpeg.info'> | null>(null),
    [busy, setBusy] = useState(false),
    [error, fail] = useState(false)
  useEffect(() => {
    let live = true
    void ipcApi
      .request('studio.ffmpeg.info')
      .then((d) => {
        if (live) setDetails(d)
      })
      .catch(() => {
        if (live) fail(true)
      })
    return () => {
      live = false
    }
  }, [available])
  if (available)
    return details?.license ? (
      <details>
        <summary>{zh ? 'FFmpeg 许可证' : 'FFmpeg license'}</summary>
        <pre className="whitespace-pre-wrap">{details.license}</pre>
      </details>
    ) : null
  return (
    <div>
      {details?.supported && (
        <>
          {zh ? '本地导出需要' : 'Local exports require'} FFmpeg {details.version} ·{' '}
          {Math.ceil(details.bytes / 1048576)} MiB · GPL
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true)
              fail(false)
              try {
                if (await ipcApi.request('studio.ffmpeg.install')) installed()
              } catch {
                fail(true)
              } finally {
                setBusy(false)
              }
            }}>
            {busy ? (zh ? '正在下载并校验…' : 'Downloading and verifying…') : zh ? '下载 FFmpeg' : 'Download FFmpeg'}
          </button>
        </>
      )}
      {details && !details.supported && (
        <p>{zh ? '请安装适用于当前平台的系统 FFmpeg。' : 'Install system FFmpeg for this platform.'}</p>
      )}
      {error && (
        <p role="alert">
          {zh
            ? 'FFmpeg 检查未完成。请检查网络与磁盘空间，再重试。'
            : 'Could not verify FFmpeg. Check network and disk space, then retry.'}
        </p>
      )}
    </div>
  )
}
