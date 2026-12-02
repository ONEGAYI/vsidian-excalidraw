import type { DrawingPatch, Scene } from './format.ts'
import type { LocalContent } from './references.ts'

export const importedImageTypes = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
} as const
export const imageImportLimit = 8 * 1024 * 1024
export type ImportedImage = { id: string; dataURL: string }

export type LocalReferences = {
  cards: Record<string, LocalContent | null>
  images: Record<string, LocalContent>
  imageLinks: Record<string, string>
  pdfs: Record<string, string>
}

export type Request =
  | { kind: 'ready' | 'reload' }
  | { kind: 'patch'; id: number; version: number; patch: DrawingPatch; images?: ImportedImage[] }
  | { kind: 'save' | 'undo' | 'redo'; id: number }
  | { kind: 'markdown'; id: number; preserveBoard?: true }
  | { kind: 'link'; link: string }

export type State = {
  kind: 'state'
  version: number
  dirty: boolean
  enabled: boolean
  scene?: Scene
  references?: LocalReferences
  missing: string[]
  force: boolean
}
export type Message = State
  | { kind: 'status'; dirty: boolean }
  | { kind: 'web-policy'; origins: string[] }
  | { kind: 'result'; id: number; version: number; reason?: 'conflict' | 'deleted' | 'disabled' | 'reservedText' | 'inactive' | 'imageRejected' }

export type AddonExportFormat = 'svg' | 'png'
export type AddonExportTheme = 'light' | 'dark'

export interface AddonExportEmbedTarget {
  readonly kind: 'embed-file'
  readonly fsPath: string
  readonly relPath: string
  readonly ext: string
  readonly text: string
  readonly detectedKind?: string
}

export interface AddonExportCodeFenceTarget {
  readonly kind: 'code-fence'
  readonly language: string
  readonly info: string
  readonly source: string
  readonly notePath: string
}

export type AddonExportTarget = AddonExportEmbedTarget | AddonExportCodeFenceTarget

export interface AddonExportConvertRequest {
  readonly target: AddonExportTarget
  readonly format: AddonExportFormat
  readonly theme: AddonExportTheme
}

type ExportFailure = { readonly ok: false; readonly reason: string }
export type AddonExportConvertResult =
  | { readonly ok: true; readonly format: AddonExportFormat; readonly bytes: Uint8Array; readonly alt?: string }
  | ExportFailure

export interface AddonExportConverterSession {
  convert(request: AddonExportConvertRequest, signal: AbortSignal): Promise<AddonExportConvertResult>
  dispose(): void | Promise<void>
}

export interface AddonExportConverterDeclaration {
  readonly id: string
  readonly title: string
  readonly kind: 'embed-file' | 'code-fence'
  readonly languages?: readonly string[]
  /** For embed-file only: lowercase, dot-prefixed suffixes (e.g. '.excalidraw.md'). */
  readonly extensions?: readonly string[]
  matches?(target: AddonExportEmbedTarget): boolean
  readonly formats: readonly AddonExportFormat[]
  createSession(signal: AbortSignal): Promise<AddonExportConverterSession> | AddonExportConverterSession
}

export interface AddonExportConvertersContextApi {
  register(declaration: AddonExportConverterDeclaration): { dispose(): void }
}

export type ExportImageOptions = Pick<AddonExportConvertRequest, 'format' | 'theme'>
export type ExportReferences = Pick<LocalReferences, 'images' | 'pdfs'>
export type ExportWorkerRequest =
  | ({ kind: 'render'; id: number; scene: Scene; references: ExportReferences } & ExportImageOptions)
  | { kind: 'cancel'; id: number }
// SVG is XML text; PNG is base64. The extension host decodes both to bytes.
export type ExportArtwork = { ok: true; format: AddonExportFormat; data: string } | ExportFailure
export type ExportWorkerResponse = { kind: 'ready' } | ({ kind: 'result'; id: number } & ExportArtwork)
