const { createHash } = require('node:crypto')
const { createReadStream, copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { parse } = require('yaml')

const { getExpectedReleaseArtifacts } = require('./edition')
const { mergeMacManifests } = require('./merge-mac-manifests')
const { version } = require('../../package.json')

const productName = 'NOVA Studio'
const releaseTargets = [
  { platform: 'windows', architecture: 'x64' },
  { platform: 'mac', architecture: 'x64' },
  { platform: 'mac', architecture: 'arm64' }
]

async function digestInstaller(path) {
  const sha256 = createHash('sha256')
  const sha512 = createHash('sha512')
  for await (const chunk of createReadStream(path)) {
    sha256.update(chunk)
    sha512.update(chunk)
  }
  return { sha256: sha256.digest('hex'), sha512: sha512.digest('base64') }
}

async function assembleNovaRelease({ artifactsDir, outputDir, releaseVersion = version }) {
  const edition = 'global'
  const assets = new Map()
  const checksums = new Map()
  const manifests = new Map()

  for (const { platform, architecture } of releaseTargets) {
    const directory = join(artifactsDir, `NOVA-Studio-${platform}-${architecture}`)
    const expected = getExpectedReleaseArtifacts({
      edition,
      platform,
      architecture,
      productName,
      version: releaseVersion
    })
    const [manifest] = expected.manifests
    const contents = readFileSync(join(directory, manifest.file), 'utf8')
    const updateInfo = parse(contents)
    const [upgradeInstaller] = manifest.urls
    const entries = updateInfo?.files
    if (
      !Array.isArray(entries) ||
      entries.length !== 1 ||
      entries[0]?.url !== upgradeInstaller ||
      updateInfo.version !== releaseVersion
    ) {
      throw new Error(`Unexpected update manifest for ${platform}-${architecture}`)
    }
    const [entry] = entries

    const files = [...expected.files]
    if (platform === 'windows') files.push(`${upgradeInstaller}.blockmap`)

    for (const file of files) {
      const path = join(directory, file)
      const stat = statSync(path)
      if (!stat.isFile() || stat.size === 0) throw new Error(`Invalid release asset: ${file}`)
      assets.set(file, path)
      if (file.endsWith('.blockmap')) continue

      const { sha256, sha512 } = await digestInstaller(path)
      checksums.set(file, sha256)
      if (file === upgradeInstaller && (entry.sha512 !== sha512 || entry.size !== stat.size)) {
        throw new Error(`Update manifest hash or size mismatch: ${file}`)
      }
    }
    const { path: updatePath, sha512 } = updateInfo
    if (updatePath !== upgradeInstaller || sha512 !== entry.sha512) {
      throw new Error(`Update manifest path or hash mismatch: ${manifest.file}`)
    }
    const sources = manifests.get(manifest.file) ?? []
    manifests.set(manifest.file, [...sources, contents])
  }

  const releaseManifests = [...manifests].map(([file, sources]) => [
    file,
    sources.length === 1
      ? sources[0]
      : mergeMacManifests({ edition, productName, version: releaseVersion, manifests: sources }).contents
  ])
  const checksumLines = [...checksums.keys()].sort().map((file) => `${checksums.get(file)}  ${file}`)

  mkdirSync(outputDir)
  for (const [file, source] of assets) copyFileSync(source, join(outputDir, file))
  for (const [file, contents] of releaseManifests) writeFileSync(join(outputDir, file), contents)
  writeFileSync(join(outputDir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`)
}

if (require.main === module) {
  const [artifactsDir, outputDir] = process.argv.slice(2)
  assembleNovaRelease({ artifactsDir, outputDir }).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}

module.exports = { assembleNovaRelease }
