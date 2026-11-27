const fs = require('node:fs')
const path = require('node:path')

function prepareDarwinHelper(root, arch) {
  const candidates = ['build/Release', 'build/Debug', 'prebuilds/darwin-' + arch]
  const dir = candidates.find((dir) => fs.existsSync(path.join(root, dir, 'pty.node')))
  if (!dir) throw new Error('Missing macOS PTY native module')
  const file = path.join(root, dir, 'spawn-helper')
  fs.chmodSync(file, 0o755)
  fs.accessSync(file, fs.constants.X_OK)
}
module.exports = { prepareDarwinHelper }
if (require.main === module && process.platform === 'darwin')
  prepareDarwinHelper(path.dirname(require.resolve('node-pty/package.json')), process.arch)
