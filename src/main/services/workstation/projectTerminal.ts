import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type { IPty } from 'node-pty'

const limit = 128 * 1024
export class ProjectTerminal {
  readonly session = randomUUID()
  private text = ''
  private offset = 0
  private exit: number | null = null
  private constructor(private readonly child: IPty) {
    child.onData((value) => {
      this.text += value
      const excess = this.text.length - limit
      if (excess > 0) {
        this.text = this.text.slice(excess)
        this.offset += excess
      }
    })
    child.onExit(({ exitCode }) => {
      this.exit = exitCode
    })
  }
  static async open(cwd: string) {
    const { spawn } = await import('node-pty')
    const win = process.platform === 'win32'
    const env: Record<string, string> = {}
    for (const key of [
      'PATH',
      'HOME',
      'USER',
      'LOGNAME',
      'LANG',
      'LC_CTYPE',
      'TMPDIR',
      'TMP',
      'TEMP',
      'USERPROFILE',
      'SystemRoot',
      'WINDIR',
      'PATHEXT',
      'LOCALAPPDATA',
      'APPDATA',
      'COMSPEC'
    ]) {
      const value = process.env[key]
      if (value) env[key] = value
    }
    const shell = win
      ? path.win32.join(
          process.env.SystemRoot || 'C:\\Windows',
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe'
        )
      : process.platform === 'darwin'
        ? '/bin/zsh'
        : '/bin/bash'
    const args = win ? ['-NoLogo', '-NoProfile'] : process.platform === 'darwin' ? ['-f'] : ['--noprofile', '--norc']
    const child = spawn(shell, args, {
      cwd,
      env: { ...env, TERM: 'xterm-256color' },
      cols: 80,
      rows: 24,
      name: 'xterm-256color'
    })
    return new ProjectTerminal(child)
  }
  read(cursor: number) {
    const next = this.offset + this.text.length
    const reset = cursor < this.offset || cursor > next
    const start = reset ? this.offset : cursor
    const data = this.text.slice(start - this.offset, start - this.offset + 16384)
    return { data, reset, cursor: start + data.length, exit: start + data.length === next ? this.exit : null }
  }
  write(data: string) {
    if (this.exit !== null) throw Error('Terminal exited')
    this.child.write(data)
  }
  resize(cols: number, rows: number) {
    if (this.exit === null) this.child.resize(cols, rows)
  }
  close() {
    if (this.exit === null) this.child.kill()
  }
}
