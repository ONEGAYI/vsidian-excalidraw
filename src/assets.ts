import { readdir, realpath, stat } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, posix, relative, sep } from 'node:path'
import { FileSystemError, RelativePattern, Uri, workspace } from 'vscode'
import type { DrawingPatch, Scene } from './format.ts'
import { imageImportLimit, importedImageTypes, type ImportedImage, type LocalReferences } from './protocol.ts'
import { localReference, notePreview, type LocalContent } from './references.ts'

const mimeTypes = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
} as const
const pdfFileLimit = 32 * 1024 * 1024
const drawingPdfLimit = 2 * pdfFileLimit

export function stageImportedImages(source: Uri, images: ImportedImage[], patch: DrawingPatch) {
  if (!Array.isArray(images)) throw new Error('invalid-image-import')
  const fileIds = new Set(patch.elements.flatMap(({ fields }) =>
    fields.type === 'image' && !fields.isDeleted && fields.fileId ? [fields.fileId] : []))
  let total = 0
  return images.map(({ id, dataURL }) => {
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id) || !fileIds.delete(id)
      || typeof dataURL !== 'string' || dataURL.length > Math.ceil(imageImportLimit / 3) * 4 + 32) {
      throw new Error('invalid-image-import')
    }
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+=*)$/.exec(dataURL)
    if (!match) throw new Error('invalid-image-import')
    const mime = match[1] as keyof typeof importedImageTypes
    const bytes = Buffer.from(match[2], 'base64')
    total += bytes.length
    if (!bytes.length || total > imageImportLimit) throw new Error('invalid-image-import')
    const target = `excalidraw-${id}.${importedImageTypes[mime]}`
    return { id, target, bytes, uri: Uri.joinPath(source, '..', target) }
  })
}

function isLocalAssetPath(target: string) {
  return !!target && !target.startsWith('/') && !/[:\\\0*?[\]{}]/.test(target)
}

export async function localResource(source: Uri, target: string): Promise<Uri | undefined> {
  if (!isLocalAssetPath(target)) return
  const folder = workspace.getWorkspaceFolder(source)
  const parent = Uri.joinPath(source, '..')
  const candidates = [Uri.joinPath(parent, target)]
  if (folder) candidates.push(Uri.joinPath(folder.uri, target))
  for (const candidate of candidates) {
    const relative = posix.relative(folder?.uri.path ?? parent.path, candidate.path)
    if (relative === '..' || relative.startsWith('../')) continue
    try {
      await workspace.fs.stat(candidate)
      return candidate
    } catch (error) {
      if (!(error instanceof FileSystemError) || error.code !== 'FileNotFound') throw error
    }
  }
  if (folder && !target.includes('/')) {
    const matches = await workspace.findFiles(new RelativePattern(folder, '**/' + target), undefined, 2)
    if (matches.length === 1) return matches[0]
  }
}

function withinDirectory(root: string, file: string) {
  const suffix = relative(root, file)
  return suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix)
}

function withinCanonicalDirectory(root: string, file: string) {
  // Windows relative() ignores case, even when the resolved directories are distinct.
  const prefix = root.endsWith(sep) ? root : root + sep
  return withinDirectory(root, file) && (process.platform !== 'win32' || file === root || file.startsWith(prefix))
}

const shortNameKey = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name

type ResourceResolution = { status: 'found'; uri: Uri } | { status: 'ambiguous' } | { status: 'missing' }
const missingResource = { status: 'missing' } as const

function ignoreMissingPath(error: unknown): undefined {
  const { code } = error as NodeJS.ErrnoException
  if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
}

async function exportFile(root: string, candidate: string) {
  const file = await realpath(candidate).catch(ignoreMissingPath)
  // Do not read through a symbolic link or junction leading out of the vault.
  if (file && withinCanonicalDirectory(root, file) && (await stat(file).catch(ignoreMissingPath))?.isFile()) return file
}

async function indexExportFiles(root: string) {
  const files = new Map<string, string[]>()
  const visited = new Set<string>()
  const pending = [root]
  while (pending.length) {
    const directory = await realpath(pending.pop()!).catch(ignoreMissingPath)
    if (!directory || !withinCanonicalDirectory(root, directory) || visited.has(directory)) continue
    visited.add(directory)
    const entries = await readdir(directory, { withFileTypes: true }).catch(ignoreMissingPath)
    for (const entry of entries ?? []) {
      const candidate = join(directory, entry.name)
      const link = entry.isSymbolicLink()
      const path = link ? await realpath(candidate).catch(ignoreMissingPath) : candidate
      if (!path || (link && !withinCanonicalDirectory(root, path))) continue
      const type = link ? await stat(path).catch(ignoreMissingPath) : entry
      if (type?.isDirectory()) pending.push(path)
      else if (type?.isFile()) {
        const key = shortNameKey(entry.name)
        const matches = files.get(key)
        if (matches) matches.push(candidate)
        else files.set(key, [candidate])
      }
    }
  }
  return files
}

function exportResourceResolver(source: Uri, vaultRoot: Uri) {
  const parent = Uri.joinPath(source, '..')
  const directories = parent.fsPath === vaultRoot.fsPath ? [vaultRoot] : [parent, vaultRoot]
  let realRoot: Promise<string | undefined> | undefined
  let index: ReturnType<typeof indexExportFiles> | undefined
  return async (target: string): Promise<ResourceResolution> => {
    if (!isLocalAssetPath(target)) return missingResource
    const root = await (realRoot ??= realpath(vaultRoot.fsPath).catch(ignoreMissingPath))
    if (!root) return missingResource
    for (const directory of directories) {
      const candidate = Uri.joinPath(directory, target)
      if (!withinDirectory(vaultRoot.fsPath, candidate.fsPath)) continue
      const file = await exportFile(root, candidate.fsPath)
      if (file) return { status: 'found', uri: Uri.file(file) }
    }
    if (target.includes('/')) return missingResource
    const candidates = (await (index ??= indexExportFiles(root))).get(shortNameKey(target))
    let match: string | undefined
    for (const candidate of candidates ?? []) {
      const file = await exportFile(root, candidate)
      if (!file) continue
      if (match && match !== file) return { status: 'ambiguous' }
      match = file
    }
    return match ? { status: 'found', uri: Uri.file(match) } : missingResource
  }
}

export async function readAssets(uri: Uri, scene: Scene, attachments: Map<string, string>, report: (error: unknown) => void,
  { vaultRoot, includeCards = true }: { vaultRoot?: Uri; includeCards?: boolean } = {}) {
  const resolveExport = vaultRoot && exportResourceResolver(uri, vaultRoot)
  const files = { ...scene.files }
  const missing: string[] = []
  const ambiguous = new Set<string>()
  const references: LocalReferences = {
    cards: Object.create(null), images: Object.create(null), imageLinks: Object.create(null), pdfs: Object.create(null),
  }
  type LoadedReference = LocalContent | 'ambiguous' | null
  const cached = new Map<string, Promise<LoadedReference>>()
  const pdfLoads = new Map<string, Promise<boolean>>()
  let pdfBytes = 0
  async function resolve(target: string): Promise<ResourceResolution> {
    if (!resolveExport) {
      const file = await localResource(uri, target)
      return file ? { status: 'found', uri: file } : missingResource
    }
    const result = await resolveExport(target)
    if (result.status === 'ambiguous') ambiguous.add(target)
    return result
  }
  function load(target: NonNullable<ReturnType<typeof localReference>>) {
    const key = target.path + '#' + target.fragment
    const existing = cached.get(key)
    if (existing) return existing
    const result = (async (): Promise<LoadedReference> => {
      try {
        const resolution = await resolve(target.path)
        if (resolution.status === 'ambiguous') return 'ambiguous'
        if (resolution.status === 'missing') return null
        const file = resolution.uri
        if (target.kind === 'pdf') {
          let pending = pdfLoads.get(file.path)
          if (!pending) {
            pending = (async () => {
              const { size } = await workspace.fs.stat(file)
              if (size > pdfFileLimit || pdfBytes + size > drawingPdfLimit) return false
              pdfBytes += size
              let retained = 0
              try {
                const bytes = await workspace.fs.readFile(file)
                if (bytes.byteLength > pdfFileLimit || pdfBytes - size + bytes.byteLength > drawingPdfLimit) return false
                references.pdfs[file.path] = Buffer.from(bytes).toString('base64')
                retained = bytes.byteLength
                return true
              } finally {
                pdfBytes += retained - size
              }
            })()
            pdfLoads.set(file.path, pending)
          }
          if (!await pending) return null
          return { kind: 'pdf' as const, file: file.path, page: target.page, rect: target.rect }
        }
        if ((await workspace.fs.stat(file)).size > 1024 * 1024) return null
        const document = await workspace.openTextDocument(file).then(opened => opened, error => {
          report(error)
          return null
        })
        if (!document) return null
        const preview = notePreview(document.getText(), target.fragment)
        return preview ? { kind: 'note' as const, ...preview } : null
      } catch (error) {
        if (!(error instanceof FileSystemError)) throw error
        report(error)
        return null
      }
    })()
    cached.set(key, result)
    return result
  }
  const cards = includeCards ? scene.elements.flatMap(element => {
    if (element.isDeleted || element.type !== 'embeddable' || !element.link) return []
    const target = localReference(element.link, true)
    return target ? [load(target).then(content => { references.cards[element.id] = content === 'ambiguous' ? null : content })] : []
  }) : []
  const imageIds = [...new Set(scene.elements.flatMap(e => !e.isDeleted && e.type === 'image' && e.fileId ? [e.fileId] : []))]
  await Promise.all([...cards, ...imageIds.map(async id => {
    if (Object.hasOwn(files, id)) return
    const value = attachments.get(id)
    const target = value?.split(/[|#]/, 1)[0]
    if (target) {
      const reference = localReference(value!)
      if (reference) {
        const content = await load(reference)
        if (content === 'ambiguous') return
        if (content) {
          references.images[id] = content
          references.imageLinks[id] = `[[${reference.path}${reference.fragment ? '#' + reference.fragment : ''}]]`
          return
        }
      }
      const mimeType = mimeTypes[extname(target).toLowerCase() as keyof typeof mimeTypes]
      if (mimeType) {
        try {
          const resolution = await resolve(target)
          if (resolution.status === 'ambiguous') return
          if (resolution.status === 'found') {
            const bytes = await workspace.fs.readFile(resolution.uri)
            files[id] = { id, mimeType, created: 0, dataURL: 'data:' + mimeType + ';base64,' + Buffer.from(bytes).toString('base64') }
            return
          }
        } catch (error) {
          if (!(error instanceof FileSystemError)) throw error
          report(error)
        }
      }
    }
    missing.push(target ? basename(target) : id)
  })])
  return { files, missing, ambiguous: [...ambiguous], references }
}
