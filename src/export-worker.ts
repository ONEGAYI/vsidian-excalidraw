import type { ExportArtwork, ExportWorkerRequest, ExportWorkerResponse } from './protocol.ts'

declare global {
  interface Window { EXCALIDRAW_ASSET_PATH: string }
}
declare function acquireVsCodeApi(): { postMessage(message: ExportWorkerResponse): void }

const assetRoot = new URL('./', import.meta.url).href
window.EXCALIDRAW_ASSET_PATH = assetRoot
const bridge = acquireVsCodeApi()
const jobs = new Map<number, AbortController>()
let queue = Promise.resolve()
let artwork: Promise<typeof import('./export-art.ts')> | undefined

async function render(message: Extract<ExportWorkerRequest, { kind: 'render' }>, signal: AbortSignal): Promise<ExportArtwork | undefined> {
  if (signal.aborted) return
  try {
    // The SDK reads the local asset path when its module loads.
    const { renderExportImage } = await (artwork ??= import('./export-art.ts'))
    return await renderExportImage(message.scene, message.references, assetRoot, message, signal)
  } catch (error) {
    if (signal.aborted) return
    console.error('Could not render Excalidraw export:', error)
    return { ok: false, reason: 'render-failed' }
  }
}

window.addEventListener('message', ({ data }: MessageEvent<ExportWorkerRequest>) => {
  if (data?.kind === 'cancel') {
    jobs.get(data.id)?.abort()
  } else if (data?.kind === 'render') {
    const controller = new AbortController()
    jobs.set(data.id, controller)
    queue = queue.then(async () => {
      try {
        const result = await render(data, controller.signal)
        if (result && !controller.signal.aborted) bridge.postMessage({ kind: 'result', id: data.id, ...result })
      } finally {
        jobs.delete(data.id)
      }
    }).catch(error => console.error('Could not send Excalidraw export:', error))
  }
})
bridge.postMessage({ kind: 'ready' })
