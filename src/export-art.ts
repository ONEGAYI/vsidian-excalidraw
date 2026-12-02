import { exportToCanvas, exportToSvg, isInvisiblySmallElement, restoreElements } from '@excalidraw/excalidraw'
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { BinaryFiles } from '@excalidraw/excalidraw/types'
import type { Scene } from './format.ts'
import type { ExportArtwork, ExportImageOptions, ExportReferences } from './protocol.ts'
import { renderReferenceImages } from './reference-art.ts'
import { displayElements } from './scene.ts'

const pngPrefix = 'data:image/png;base64,'

export async function renderExportImage(scene: Scene, references: ExportReferences, assetRoot: string,
  options: ExportImageOptions, signal: AbortSignal): Promise<ExportArtwork> {
  signal.throwIfAborted()
  const projected = displayElements(scene.elements.filter(element => !element.isDeleted))
  // Use the SDK's restoration rules, including elements that become deleted during restoration.
  const elements = restoreElements(projected as unknown as ExcalidrawElement[], null)
    .filter(element => !element.isDeleted && element.opacity > 0 && !isInvisiblySmallElement(element))
  if (!elements.length) return { ok: false, reason: 'empty-drawing' }

  const { files, missing } = await renderReferenceImages(references.images, references.pdfs, assetRoot, signal)
  signal.throwIfAborted()
  if (missing.length) {
    return { ok: false, reason: missing.some(id => references.images[id].kind === 'pdf') ? 'pdf-render-failed' : 'reference-render-failed' }
  }
  const exportInput = {
    elements,
    appState: {
      exportBackground: true,
      exportWithDarkMode: options.theme === 'dark',
      viewBackgroundColor: typeof scene.appState?.viewBackgroundColor === 'string' ? scene.appState.viewBackgroundColor : '#ffffff',
    },
    files: { ...scene.files, ...files } as BinaryFiles,
  }

  if (options.format === 'svg') {
    const svg = await exportToSvg(exportInput)
    signal.throwIfAborted()
    // The SDK adds an unnamespaced xmlns attribute; let XMLSerializer emit the namespace once.
    svg.removeAttribute('xmlns')
    return { ok: true, format: 'svg', data: new XMLSerializer().serializeToString(svg) }
  }

  const canvas = await exportToCanvas({ ...exportInput, exportPadding: 10, maxWidthOrHeight: 4096 })
  signal.throwIfAborted()
  const png = canvas.toDataURL('image/png')
  return png.startsWith(pngPrefix)
    ? { ok: true, format: 'png', data: png.slice(pngPrefix.length) }
    : { ok: false, reason: 'render-failed' }
}
