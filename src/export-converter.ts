import { randomUUID } from 'node:crypto'
import { Uri, ViewColumn, window, type Disposable, type WebviewPanel } from 'vscode'
import { readAssets } from './assets.ts'
import { isExportableDrawing, readExportDrawing } from './format.ts'
import type {
  AddonExportConverterDeclaration, AddonExportConverterSession, AddonExportConvertResult, AddonExportFormat, ExportWorkerResponse,
} from './protocol.ts'
import { strings } from './strings.ts'

const workerViewType = 'onegayi.vsidian-excalidraw.exportWorker'
const workerStartupTimeout = 15_000
const failure = (reason: string): AddonExportConvertResult => ({ ok: false, reason })

function exportVaultRoot(source: Uri, relPath: string): Uri {
  const parts = relPath.replaceAll('\\', '/').split('/')
  if (parts.some(part => !part || part === '.' || part === '..' || /[:\0]/.test(part)) ||
      !source.path.toLowerCase().endsWith('/' + parts.join('/').toLowerCase())) {
    return Uri.joinPath(source, '..')
  }
  return Uri.joinPath(source, ...parts.map(() => '..'))
}

function workerHtml(panel: WebviewPanel, root: Uri, locale: string) {
  const nonce = randomUUID()
  const origin = panel.webview.cspSource
  const script = panel.webview.asWebviewUri(Uri.joinPath(root, 'export-worker.js')).toString()
  return `<!doctype html>
<html lang="${locale.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en'}"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${origin} 'wasm-unsafe-eval'; style-src ${origin} 'unsafe-inline'; font-src ${origin} data:; img-src ${origin} data: blob:; connect-src ${origin} data: blob:; worker-src ${origin} blob:; frame-src 'none';">
</head><body><p role="status">${strings(locale).exportRendering}</p>
<script nonce="${nonce}" type="module" src="${script}"></script></body></html>`
}

type Pending = { format: AddonExportFormat; finish(result: AddonExportConvertResult): void }

export function createDrawingExportConverter(extensionUri: Uri, locale: string, addonSignal: AbortSignal,
  report: (error: unknown) => void): AddonExportConverterDeclaration {
  const root = Uri.joinPath(extensionUri, 'dist', 'board')
  const copy = strings(locale)
  const workerReason = (code: string) => ({
    'empty-drawing': copy.exportEmptyDrawing,
    'pdf-render-failed': copy.exportPdfRenderFailed,
    'reference-render-failed': copy.exportReferenceRenderFailed,
    'render-failed': copy.exportRenderFailed,
  }[code] ?? code)
  return {
    id: 'excalidraw', title: 'Excalidraw', kind: 'embed-file', formats: ['svg', 'png'],
    extensions: ['.excalidraw', '.excalidraw.md', '.md'],
    matches: target => isExportableDrawing(target.text, target.fsPath, target.detectedKind),
    createSession(sessionSignal): AddonExportConverterSession {
      let panel: WebviewPanel | undefined
      let startup: Promise<boolean> | undefined
      let settleStartup: ((available: boolean) => void) | undefined
      let startupTimer: ReturnType<typeof setTimeout> | undefined
      let closed: string | undefined
      let nextId = 0
      const pending = new Map<number, Pending>()
      const subscriptions: Disposable[] = []

      function finishStartup(available: boolean) {
        clearTimeout(startupTimer)
        settleStartup?.(available)
        settleStartup = undefined
      }

      function close(reason: string, alreadyClosed = false) {
        if (closed) return
        closed = reason
        finishStartup(false)
        startup = undefined
        sessionSignal.removeEventListener('abort', cancelSession)
        addonSignal.removeEventListener('abort', dispose)
        for (const request of pending.values()) request.finish(failure(reason))
        for (const subscription of subscriptions.splice(0)) subscription.dispose()
        if (!alreadyClosed) panel?.dispose()
        panel = undefined
      }

      const cancelSession = () => close(copy.exportCancelled)
      const dispose = () => close(copy.exportCancelled)
      if (sessionSignal.aborted) cancelSession()
      else if (addonSignal.aborted) dispose()
      else {
        sessionSignal.addEventListener('abort', cancelSession, { once: true })
        addonSignal.addEventListener('abort', dispose, { once: true })
      }

      function receive(message: ExportWorkerResponse) {
        if (message?.kind === 'ready') return finishStartup(true)
        if (message?.kind !== 'result') return
        const request = pending.get(message.id)
        if (!request) return
        if (message.ok === false && typeof message.reason === 'string') {
          request.finish(failure(workerReason(message.reason)))
        } else if (message.ok === true && message.format === request.format && typeof message.data === 'string') {
          const data = Buffer.from(message.data, message.format === 'svg' ? 'utf8' : 'base64')
          const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          request.finish(bytes.length ? { ok: true, format: request.format, bytes } : failure(copy.exportInvalidResult))
        } else request.finish(failure(copy.exportInvalidResult))
      }

      function startPanel() {
        if (startup) return startup
        const starting = startup = new Promise<boolean>(resolve => { settleStartup = resolve })
        try {
          panel = window.createWebviewPanel(workerViewType, copy.exportTitle, { viewColumn: ViewColumn.Beside, preserveFocus: true }, {
            enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [root],
          })
          subscriptions.push(panel.onDidDispose(() => close(copy.exportWorkerClosed, true)), panel.webview.onDidReceiveMessage(receive))
          startupTimer = setTimeout(() => close(copy.exportWorkerUnavailable), workerStartupTimeout)
          panel.webview.html = workerHtml(panel, root, locale)
        } catch (error) {
          report(error)
          close(copy.exportWorkerUnavailable)
        }
        return starting
      }

      async function sendCancel(worker: WebviewPanel, id: number) {
        await worker.webview.postMessage({ kind: 'cancel', id })
      }

      return {
        dispose,
        async convert({ target, format, theme }, signal) {
          if (signal.aborted || sessionSignal.aborted) return failure(copy.exportCancelled)
          if (closed) return failure(closed)
          if (target.kind !== 'embed-file') return failure(copy.exportUnsupportedTarget)
          const { fsPath, relPath, text, detectedKind } = target
          let drawing: ReturnType<typeof readExportDrawing>
          try {
            drawing = readExportDrawing(text, fsPath, detectedKind)
          } catch {
            return failure(copy.exportInvalidDrawing)
          }
          const id = ++nextId
          let sent = false
          return new Promise(resolve => {
            const finish = (result: AddonExportConvertResult) => {
              pending.delete(id)
              signal.removeEventListener('abort', cancel)
              resolve(result)
            }
            const cancel = () => {
              finish(failure(copy.exportCancelled))
              if (sent && panel) void sendCancel(panel, id).catch(report)
            }
            pending.set(id, { format, finish })
            signal.addEventListener('abort', cancel, { once: true })

            async function render() {
              const source = Uri.file(fsPath)
              const assets = await readAssets(source, drawing.scene, drawing.attachments, report, {
                vaultRoot: exportVaultRoot(source, relPath), includeCards: false,
              }).catch(error => {
                if (!pending.has(id)) return
                report(error)
                const detail = error instanceof Error ? error.message : String(error)
                finish(failure(copy.exportReadAssetsFailed + detail))
              })
              if (!assets || !pending.has(id)) return
              const { files, missing, ambiguous, references: { images, pdfs } } = assets
              if (missing.length || ambiguous.length) {
                const reasons = []
                if (missing.length) reasons.push(copy.exportMissingAssets + missing.sort().join(', '))
                if (ambiguous.length) reasons.push(copy.exportAmbiguousAssets + ambiguous.sort().join(', '))
                return finish(failure(reasons.join('; ')))
              }
              if (!await startPanel() || !pending.has(id) || !panel) return
              sent = true
              try {
                if (!await panel.webview.postMessage({ kind: 'render', id, format, theme,
                  scene: { ...drawing.scene, files }, references: { images, pdfs } })) close(copy.exportWorkerUnavailable)
              } catch (error) {
                report(error)
                close(copy.exportWorkerUnavailable)
              }
            }
            void render().catch(error => {
              if (!pending.has(id)) return
              report(error)
              finish(failure(copy.exportRenderFailed))
            })
          })
        },
      }
    },
  }
}
