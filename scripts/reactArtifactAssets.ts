import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

import type { Plugin } from 'vite'

/** Pinned, bundled React and TypeScript. The preview has no CDN or package installer. */
export function reactArtifactAssets(): Plugin {
  const id = 'virtual:nova-react-artifact'
  return {
    name: 'nova-react-artifact-assets',
    resolveId(source) {
      return source === id ? '\0' + id : undefined
    },
    load(source) {
      if (source !== '\0' + id) return
      const require = createRequire(import.meta.url)
      const react = dirname(require.resolve('react/package.json'))
      const dom = dirname(require.resolve('react-dom/package.json'))
      const scheduler = dirname(require.resolve('scheduler/package.json', { paths: [dom] }))
      const modules = [
        ['scheduler', join(scheduler, 'cjs/scheduler.production.js')],
        ['react', join(react, 'cjs/react.production.js')],
        ['react-dom', join(dom, 'cjs/react-dom.production.js')],
        ['react-dom/client', join(dom, 'cjs/react-dom-client.production.js')]
      ]
      const runtimeRaw = modules
        .map(
          ([name, file]) =>
            `(function(module,exports,require){\n${readFileSync(file, 'utf8')}\n})(modules[${JSON.stringify(name)}]={exports:{}},modules[${JSON.stringify(name)}].exports,require);`
        )
        .join('\n')
      const compilerRaw = readFileSync(require.resolve('typescript'), 'utf8')
      let runtime = runtimeRaw
      let compiler = compilerRaw
      try {
        const viteRequire = createRequire(require.resolve('vite'))
        const { minifySync } = viteRequire('rolldown/experimental') as {
          minifySync?: (
            filename: string,
            code: string,
            options?: { compress?: boolean; mangle?: boolean }
          ) => { code: string; errors?: unknown[] }
        }
        if (typeof minifySync === 'function') {
          const minCompiler = minifySync('typescript.js', compilerRaw, { compress: true, mangle: true })
          if (minCompiler.code && (!minCompiler.errors || minCompiler.errors.length === 0)) {
            compiler = minCompiler.code
          }
          const minRuntime = minifySync('react-runtime.js', runtimeRaw, { compress: true, mangle: true })
          if (minRuntime.code && (!minRuntime.errors || minRuntime.errors.length === 0)) {
            runtime = minRuntime.code
          }
        }
      } catch {
        // Fallback to unminified sources if rolldown/experimental minifySync is unavailable.
      }
      // Both payloads live in one lazy chunk, fetched only when a user consents to running JSX.
      return 'export const runtime=' + JSON.stringify(runtime) + ';export const compiler=' + JSON.stringify(compiler)
    }
  }
}
