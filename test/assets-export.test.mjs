import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { before, test } from 'node:test'

const moduleUrl = source => 'data:text/javascript,' + encodeURIComponent(source)
const vscode = (fs = 'node:fs/promises') => moduleUrl(`
  import { readFile, stat } from ${JSON.stringify(fs)}
  import { join, sep } from 'node:path'
  export class FileSystemError extends Error {}
  export class RelativePattern {}
  const file = fsPath => ({ fsPath, path: fsPath.split(sep).join('/') })
  export const Uri = { file, joinPath: (base, ...parts) => file(join(base.fsPath, ...parts)) }
  export const workspace = { fs: { readFile: uri => readFile(uri.fsPath), stat: uri => stat(uri.fsPath) } }
`)

// Model a case-sensitive NTFS subtree without changing the runner's volume settings.
const caseSensitiveFs = moduleUrl(String.raw`
  import { basename, dirname, join } from 'node:path'
  const vault = 'D:\\Vault'
  const sibling = 'D:\\vault'
  const files = new Map([
    [join(vault, 'Media', 'upper.png'), 1],
    [join(vault, 'media', 'lower.png'), 2],
    [join(vault, 'media', 'photo.png'), 5],
    [join(vault, 'media', 'PHOTO.PNG'), 6],
    [join(sibling, 'outside.png'), 3],
    [join(sibling, 'hidden.png'), 4],
  ])
  const links = new Map([
    [join(vault, 'outside.png'), join(sibling, 'outside.png')],
    [join(vault, 'external'), sibling],
  ])
  const dirs = new Set([vault, ...[...files.keys()].map(dirname)])
  const entries = [...dirs, ...files.keys(), ...links.keys()]
  const type = path => ({
    isDirectory: () => dirs.has(path), isFile: () => files.has(path), isSymbolicLink: () => links.has(path),
  })
  export const realpath = async path => links.get(path) ?? path
  export const stat = async path => type(path)
  export const readdir = async dir => entries.filter(path => dirname(path) === dir)
    .map(path => ({ name: basename(path), ...type(path) }))
  export const readFile = async path => Uint8Array.of(files.get(path))
`)

let readAssets, Uri
before(async () => {
  ;({ readAssets, Uri } = await loadAssets())
})

async function loadAssets(fs) {
  const vscodeUrl = vscode(fs)
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'vscode') return { url: vscodeUrl, shortCircuit: true }
      if (fs && specifier === 'node:fs/promises' && context.parentURL?.endsWith('/src/assets.ts?ntfs')) {
        return { url: fs, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
  try {
    const { readAssets } = await (fs ? import('../src/assets.ts?ntfs') : import('../src/assets.ts'))
    const { Uri } = await import('vscode')
    return { readAssets, Uri }
  } finally {
    hooks.deregister()
  }
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'vsidian-export-assets-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const vault = join(root, 'vault')
  const diagrams = join(vault, 'diagrams')
  await mkdir(diagrams, { recursive: true })
  const source = Uri.file(join(diagrams, 'Board.excalidraw.md'))
  const scene = { elements: [{ id: 'image001', type: 'image', fileId: 'bitmap' }], files: {} }
  const put = async (path, bytes) => {
    const file = join(vault, path)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, Buffer.from(bytes))
  }
  const resolve = async (target = 'photo.png') => {
    const { files, missing, ambiguous } = await readAssets(source, scene, new Map([['bitmap', target]]), assert.fail, Uri.file(vault))
    return { dataURL: files.bitmap?.dataURL, missing, ambiguous }
  }
  return { root, vault, source, put, resolve }
}

const found = base64 => ({ dataURL: 'data:image/png;base64,' + base64, missing: [], ambiguous: [] })
const missing = (name = 'photo.png') => ({ dataURL: undefined, missing: [name], ambiguous: [] })

test('真实磁盘：库内短名唯一时可读，同名时须指定路径，库根和同目录优先', async t => {
  const { put, resolve } = await fixture(t)
  await put('media/nested/photo.png', [1, 2, 3])
  assert.deepEqual(await resolve(), found('AQID'))
  assert.deepEqual(await resolve('PHOTO.PNG'), process.platform === 'win32' ? found('AQID') : missing('PHOTO.PNG'))
  assert.deepEqual(await resolve('other/photo.png'), missing())

  await put('other/photo.png', [4, 5, 6])
  assert.deepEqual(await resolve(), { dataURL: undefined, missing: [], ambiguous: ['photo.png'] })
  assert.deepEqual(await resolve('media/nested/photo.png'), found('AQID'))

  await put('photo.png', [7, 8, 9])
  assert.deepEqual(await resolve(), found('BwgJ'))
  await put('diagrams/photo.png', [9, 8, 7])
  assert.deepEqual(await resolve(), found('CQgH'))
})

test('真实磁盘：PDF 选页与画板卡片的同名候选都计入歧义', async t => {
  const { source, vault, put } = await fixture(t)
  for (const directory of ['assets', 'other']) {
    await put(directory + '/pages.pdf', [1, 2, 3])
    await put(directory + '/handout.pdf', [4, 5, 6])
  }
  const scene = { elements: [
    { type: 'image', fileId: 'page' },
    { type: 'embeddable', id: 'card', link: '[[handout.pdf#page=3]]' },
  ], files: {} }
  const { missing, ambiguous, references } = await readAssets(source, scene,
    new Map([['page', 'pages.pdf#page=2']]), assert.fail, Uri.file(vault))
  assert.deepEqual(missing, [])
  assert.deepEqual(ambiguous.sort(), ['handout.pdf', 'pages.pdf'])
  assert.equal(references.cards.card, null)
  assert.deepEqual(Object.keys(references.images), [])
  assert.deepEqual(Object.keys(references.pdfs), [])
})

test('真实磁盘：库内目录链接去重，跳过指向库外的目录链接', { timeout: 2000 }, async t => {
  const { root, vault, put, resolve } = await fixture(t)
  const outside = join(root, 'outside')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  await put('media/photo.png', [1, 2, 3])
  await mkdir(outside)
  await writeFile(join(outside, 'photo.png'), Buffer.from([4, 5, 6]))
  await symlink(vault, join(vault, 'media', 'loop'), linkType)
  await symlink(join(vault, 'media'), join(vault, 'alias'), linkType)
  await symlink(outside, join(vault, 'external'), linkType)
  assert.deepEqual(await resolve(), found('AQID'))
})

test('真实磁盘：短名扫描遇到 ELOOP 时拒绝从残缺索引选出唯一文件', { timeout: 2000 }, async t => {
  const { vault, put, resolve } = await fixture(t)
  await put('media/photo.png', [1, 2, 3])
  const loop = join(vault, 'loop')
  await symlink(loop, loop, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(realpath(loop), { code: 'ELOOP' })
  await assert.rejects(resolve(), { code: 'ELOOP' })
})

test('Windows：规范路径保留目录大小写，不合并不同目录或放行库外链接', { skip: process.platform !== 'win32' }, async () => {
  const { readAssets, Uri } = await loadAssets(caseSensitiveFs)
  const vault = String.raw`D:\Vault`
  const source = Uri.file(win32.join(vault, 'diagrams', 'Board.excalidraw.md'))
  const attachments = new Map([
    ['upper', 'upper.png'], ['lower', 'lower.png'], ['photo', 'photo.png'], ['outside', 'outside.png'], ['hidden', 'hidden.png'],
  ])
  const scene = { elements: [...attachments.keys()].map(fileId => ({ type: 'image', fileId })), files: {} }
  const { files, missing, ambiguous } = await readAssets(source, scene, attachments, assert.fail, Uri.file(vault))
  assert.deepEqual({ images: Object.keys(files).sort(), missing: missing.sort(), ambiguous }, {
    images: ['lower', 'upper'], missing: ['hidden.png', 'outside.png'], ambiguous: ['photo.png'],
  })
})
