/** The worker only parses/transpiles source. User JavaScript only runs inside the isolated guest. */
export const compileArtifactWorker = `
onmessage = ({data: source}) => {
  try {
    const result = ts.transpileModule(source, {fileName:'Artifact.tsx',reportDiagnostics:true,compilerOptions:{
      module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React,esModuleInterop:true
    }})
    const problem = result.diagnostics.find(d => d.category === ts.DiagnosticCategory.Error)
    if(problem) throw new Error(ts.flattenDiagnosticMessageText(problem.messageText,' '))
    postMessage({code: result.outputText})
  } catch (e) { postMessage({error: String(e.message || e)}) }
}
`
export function buildReactArtifact(runtime: string, compiled: string) {
  const js = `(() => {
    const root = document.getElementById('root')
    const modules = Object.create(null)
    const require = (name) => {if (!Object.hasOwn(modules,name)) throw new Error('Unsupported module: '+name);return modules[name].exports}
    const report = (e) => {root.textContent = String(e.message || e)}
    window.addEventListener('error', (event) => report(event.error || event.message))
    try {
      ${runtime}
      const React = require('react'), ReactDOM = require('react-dom/client')
      const component = (function(exports,module) {
        ${compiled}
        return module.exports.default || (typeof App === 'function' ? App : undefined)
      })((modules.artifact={exports:{}}).exports,modules.artifact)
      if(!component) throw new Error('Export a default component or define App')
      ReactDOM.createRoot(root).render(React.createElement(component))
    }catch(e){report(e)}
  })()`
  return (
    "<!doctype html><html><head><meta charset=\"UTF-8\"><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; base-uri 'none'; form-action 'none'\"><style>body{font:16px system-ui,sans-serif;margin:1rem}button,input{font:inherit}</style></head><body><div id=\"root\"></div><script>" +
    js.replace(/<\/script/gi, '<\\/script') +
    '</script></body></html>'
  )
}
export async function compileReactArtifact(source: string, signal: AbortSignal) {
  if (source.length > 100_000) throw new Error('React preview is limited to 100,000 characters.')
  const { compiler, runtime } = await import('virtual:nova-react-artifact')
  signal.throwIfAborted()
  const url = URL.createObjectURL(new Blob([compiler, '\n', compileArtifactWorker], { type: 'text/javascript' }))
  let worker: Worker | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  try {
    worker = new Worker(url)
    const code = await new Promise<string>((resolve, reject) => {
      abort = () => reject(new DOMException('Cancelled', 'AbortError'))
      signal.addEventListener('abort', abort, { once: true })
      timer = setTimeout(() => reject(new Error('React preview compilation timed out')), 15000)
      worker!.onerror = (event) => reject(new Error(event.message))
      worker!.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data.code))
      worker!.postMessage(source)
    })
    return buildReactArtifact(runtime, code)
  } finally {
    if (abort) signal.removeEventListener('abort', abort)
    clearTimeout(timer)
    worker?.terminate()
    URL.revokeObjectURL(url)
  }
}
