import type Database from 'better-sqlite3'
import { app, BrowserWindow, dialog } from 'electron'

import type { DeviceVault } from './profile'
import { importRecovery, verifiedDeviceKey } from './profile'

/** No preload, Node bindings, remote content, or renderer IPC. The native dialog owns file selection. */
async function promptPassphrase(zh: boolean): Promise<string | null> {
  const title = zh ? '恢复 NOVA 凭据保险库' : 'Recover NOVA credential vault'
  const window = new BrowserWindow({
    width: 480,
    height: 245,
    resizable: false,
    title,
    show: false,
    autoHideMenuBar: true,
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, devTools: false }
  })
  const contents = window.webContents
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-navigate', (event) => event.preventDefault())
  let cancel!: () => void
  const closed = new Promise<null>((resolve) => {
    cancel = () => resolve(null)
  })
  window.once('closed', cancel)
  try {
    const html =
      "<!doctype html><html><head><meta charset=\"utf-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'\"><title>" +
      title +
      '</title><style>body{font:16px system-ui;margin:28px;color-scheme:light dark}label,input{display:block;margin:10px 0}input{padding:7px;width:94%}button{margin-right:8px;padding:6px 12px}</style></head><body><form><label for="pass">' +
      (zh ? '输入恢复文件的口令' : 'Enter the passphrase for your recovery file') +
      '</label><input type="password" id="pass" required minlength="12" maxlength="512" autocomplete="off"><button type="submit">' +
      (zh ? '解锁' : 'Unlock') +
      '</button><button type="button" id="cancel">' +
      (zh ? '取消' : 'Cancel') +
      '</button></form></body></html>'
    await window.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    if (window.isDestroyed()) return null
    const result = contents.executeJavaScript(`new Promise(resolve=>{
      const input=document.querySelector('input');
      document.querySelector('form').onsubmit=event=>{event.preventDefault();const value=input.value;input.value='';resolve(value)};
      document.querySelector('#cancel').onclick=()=>{input.value='';resolve(null)};
      input.focus();
    })`)
    window.show()
    return (await Promise.race([closed, result])) as string | null
  } finally {
    if (!window.isDestroyed()) window.destroy()
  }
}

export async function unlockProfile(db: Database.Database, device: DeviceVault, id: string) {
  await app.whenReady()
  if (!device.available()) throw Error('Unlock the system credential store and restart NOVA Studio')
  try {
    return verifiedDeviceKey(db, device, id)
  } catch {
    const zh = app.getLocale().startsWith('zh')
    for (;;) {
      const choice = await dialog.showOpenDialog({
        title: zh ? '选择此数据库的 NOVA 凭据恢复文件' : 'Choose the NOVA credential recovery file for this database',
        filters: [{ name: 'NOVA recovery', extensions: ['json'] }],
        properties: ['openFile']
      })
      if (choice.canceled || !choice.filePaths[0]) throw Error('Credential recovery was cancelled')
      const pass = await promptPassphrase(zh)
      if (!pass) throw Error('Credential recovery was cancelled')
      try {
        await importRecovery(device, choice.filePaths[0], pass, db)
        return verifiedDeviceKey(db, device, id)
      } catch {
        const retry = await dialog.showMessageBox({
          type: 'warning',
          message: zh ? '恢复文件和口令未能解锁此数据库。' : 'The file and passphrase could not unlock this database.',
          buttons: zh ? ['退出', '重试'] : ['Quit', 'Retry'],
          defaultId: 1,
          cancelId: 0
        })
        if (retry.response !== 1) throw Error('Credential recovery was cancelled')
      }
    }
  }
}
