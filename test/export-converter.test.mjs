import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { before, test } from 'node:test'
import { strings } from '../src/strings.ts'

const zh = strings('zh-cn')
import { setImmediate as turn } from 'node:timers/promises'

const vscode = 'data:text/javascript,' + encodeURIComponent(`
  import { posix, sep } from 'node:path'
  export const mock = {}
  const subscription = { dispose() {} }
  export class FileSystemError extends Error { code = 'FileNotFound' }
  export class RelativePattern { constructor(folder, pattern) { Object.assign(this, { folder, pattern }) } }
  export class Position {}
  export class Range {}
  export class TabInputCustom {}
  export class TabInputText {}
  export class WorkspaceEdit {}
  const uri = fsPath => { const path = fsPath.split(sep).join('/'); return { path, fsPath: path } }
  export const Uri = { file: uri, joinPath: (base, ...parts) => uri(posix.join(base.path, ...parts)) }
  export const ViewColumn = { Beside: -2 }
  export const commands = { executeCommand() {}, registerCommand: () => subscription }
  export const env = { language: 'zh-cn' }
  export const extensions = { getExtension: () => ({ activate: () => ({
    registerAddon(owner, definition) { definition.enable(mock.ctx); return { ok: true, dispose() {} } },
  }) }) }
  export const window = {
    createOutputChannel: () => ({ appendLine: line => mock.logs.push(line) }),
    createWebviewPanel: (...args) => mock.openPanel(...args),
    registerCustomEditorProvider: (...args) => { mock.editors.push(args[0]); return subscription },
    tabGroups: { all: [], activeTabGroup: {}, onDidChangeTabs: () => subscription, onDidChangeTabGroups: () => subscription },
  }
  export const workspace = {
    onDidOpenTextDocument: () => subscription, onDidChangeTextDocument: () => subscription,
    openTextDocument: async file => {
      mock.reads.push(file.path)
      return { getText: () => new TextDecoder().decode(mock.files.get(file.path)) }
    },
    getWorkspaceFolder: () => ({ uri: { path: mock.workspaceRoot } }),
    findFiles: async ({ folder, pattern }, exclude, limit) => {
      mock.finds.push([folder.uri.path, pattern, exclude, limit])
      return mock.findMatches.map(uri)
    },
    fs: {
      stat: async file => {
        if (!mock.files.has(file.path)) throw new FileSystemError(file.path)
        return { size: 3 }
      },
      readFile: file => {
        mock.reads.push(file.path)
        return mock.files.get(file.path)
      },
    },
  }
`)

const localFs = 'data:text/javascript,' + encodeURIComponent(`
  import { posix, sep } from 'node:path'
  import { mock } from ${JSON.stringify(vscode)}
  const portable = path => path.split(sep).join('/')
  const paths = () => [...mock.files.keys(), ...mock.realPaths.keys()]
  const directoryPrefix = path => path.endsWith('/') ? path : path + '/'
  const isDirectory = path => paths().some(file => file.startsWith(directoryPrefix(path)))
  export async function realpath(path) {
    path = portable(path)
    mock.resolved.push(path)
    const resolved = mock.realPaths.get(path) ?? path
    if (resolved instanceof Error) throw resolved
    return resolved.split('/').join(sep)
  }
  export async function stat(path) {
    path = portable(path)
    return { isFile: () => mock.files.has(path), isDirectory: () => isDirectory(path) }
  }
  export async function readdir(path) {
    path = portable(path)
    mock.scanned.push(path)
    const error = mock.fsErrors.get(path)
    if (error) throw error
    const prefix = directoryPrefix(path)
    const names = new Set(paths().filter(file => file.startsWith(prefix))
      .map(file => file.slice(prefix.length).split('/')[0]))
    return [...names].map(name => {
      const entry = posix.join(path, name)
      const link = mock.realPaths.has(entry)
      return {
        name, isSymbolicLink: () => link,
        isDirectory: () => !link && isDirectory(entry), isFile: () => !link && mock.files.has(entry),
      }
    })
  }
`)

let activate, env, mock
before(async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === 'vscode') return { url: vscode, shortCircuit: true }
      if (specifier === 'node:fs/promises' && context.parentURL?.endsWith('/src/assets.ts')) {
        return { url: localFs, shortCircuit: true }
      }
      return next(specifier, context)
    },
  })
  try {
    ;({ activate } = await import('../src/extension.ts'))
    ;({ env, mock } = await import('vscode'))
  } finally {
    hooks.deregister()
  }
})

function fakePanel(args) {
  const messages = new Set()
  const closed = new Set()
  const posted = []
  const subscribe = (group, listener) => {
    group.add(listener)
    return { dispose: () => group.delete(listener) }
  }
  const panel = {
    args, posted, disposals: 0, deliver: () => true,
    get listeners() { return messages.size + closed.size },
    receive(message) { for (const listener of messages) listener(message) },
    dispose() {
      this.disposals++
      for (const listener of closed) listener()
    },
    onDidDispose: listener => subscribe(closed, listener),
    webview: {
      cspSource: 'https://test-webview.invalid', asWebviewUri: uri => uri.path,
      onDidReceiveMessage: listener => subscribe(messages, listener),
      async postMessage(message) {
        posted.push(message)
        return panel.deliver(message)
      },
    },
  }
  return panel
}

async function setup(t, supported = true) {
  const panels = [], pages = [], topics = new Map(), disabled = []
  let converter
  Object.assign(mock, {
    files: new Map(), realPaths: new Map(), reads: [], resolved: [], scanned: [], editors: [], logs: [], workspaceRoot: '/vault',
    fsErrors: new Map(), finds: [], findMatches: [],
    openPanel: (...args) => {
      const panel = fakePanel(args)
      panels.push(panel)
      return panel
    },
    ctx: {
      pages: { registerEditor: page => pages.push(page) },
      channel: { handle: (topic, handler) => topics.set(topic, handler) },
      onDispose: callback => disabled.push(callback),
      ...(supported ? { exportConverters: { register(declaration) {
        assert.equal(converter, undefined)
        converter = declaration
        return { dispose() {} }
      } } } : {}),
    },
  })
  await activate({ extension: { id: 'test.addon' }, extensionUri: { path: '/extension' }, subscriptions: [] })
  const stop = () => { for (const callback of disabled.splice(0)) callback() }
  t.after(stop)
  return { converter, panels, pages, topics, stop }
}

const target = (name, text, detectedKind) => ({
  kind: 'embed-file', fsPath: '/vault/diagrams/' + name, relPath: 'diagrams/' + name,
  ext: name.slice(name.lastIndexOf('.')), text, detectedKind,
})
const bare = target('Simple.excalidraw', '{"elements":[{"id":"shape001","type":"rectangle"}]}')
const attachmentDrawing = target('With assets.md', [
  '---', 'excalidraw-plugin: parsed', '---', '## Embedded Files', 'bitmap: [[photo.png]]',
  'page: [[assets/pages.pdf#page=2]]', '## Drawing', '```json',
  JSON.stringify({ type: 'excalidraw', version: 2, elements: [
    { id: 'image001', type: 'image', fileId: 'bitmap' }, { id: 'image002', type: 'image', fileId: 'page' },
  ] }), '```',
].join('\n'))
const request = (drawing = bare, format = 'svg', theme = 'light') => ({ target: drawing, format, theme })
const nestedDrawing = {
  ...attachmentDrawing, fsPath: '/W/Vault/diagrams/Figure.excalidraw.md', relPath: 'DIAGRAMS\\figure.EXCALIDRAW.md',
  text: attachmentDrawing.text.replace('[[photo.png]]', '[[assets/photo.png]]'),
}
const shortDrawing = {
  ...nestedDrawing, text: attachmentDrawing.text.replace('[[assets/pages.pdf#page=2]]', '[[pages.pdf#page=2]]'),
}
const signal = () => new AbortController().signal
const fail = reason => ({ ok: false, reason })

async function renderSvg(session, drawing, panels) {
  const exported = session.convert(request(drawing), signal())
  await turn()
  const [panel] = panels
  if (!panel) assert.fail((await exported).reason)
  panel.receive({ kind: 'ready' })
  await turn()
  const [render] = panel.posted
  assert.equal(render?.kind, 'render')
  panel.receive({ kind: 'result', id: render.id, ok: true, format: 'svg', data: '<svg/>' })
  assert.equal((await exported).ok, true)
  return render
}

test('新宿主只注册一个导出转换器，旧宿主仍注册画板和阅读预览', async t => {
  const { converter, stop } = await setup(t)
  assert.deepEqual([converter?.id, converter?.title, converter?.kind, converter?.formats],
    ['excalidraw', 'Excalidraw', 'embed-file', ['svg', 'png']])
  assert.deepEqual(converter.extensions, ['.excalidraw', '.excalidraw.md', '.md'])
  assert.equal(converter.matches(attachmentDrawing), true)
  assert.equal(converter.matches(bare), true)
  assert.equal(converter.matches(target('Detected.json', bare.text, 'excalidraw')), true)
  assert.equal(converter.matches(target('Normal.md', '# Notes')), false)
  assert.equal(converter.matches(target('Broken.excalidraw', '{broken')), false)
  stop()

  const legacy = await setup(t, false)
  assert.equal(legacy.converter, undefined)
  assert.deepEqual(mock.editors, ['onegayi.vsidian-excalidraw.board'])
  assert.deepEqual(legacy.pages, [{ entry: 'dist/preview.js', resources: ['dist/board'] }])
  const photo = '/vault/media/nested/photo.png'
  mock.files.set(photo, new Uint8Array([1, 2, 3]))
  mock.findMatches.push(photo)
  const drawing = await legacy.topics.get('drawing.preview')({ fsPath: attachmentDrawing.fsPath, text: attachmentDrawing.text })
  assert.equal(drawing.scene.elements.length, 2)
  assert.equal(drawing.scene.files.bitmap.dataURL, 'data:image/png;base64,AQID')
  assert.deepEqual(mock.finds, [['/vault', '**/photo.png', undefined, 2]])
  assert.deepEqual(mock.reads, [photo])
  assert.deepEqual(mock.scanned, [])
  assert.equal(legacy.panels.length, 0)
})

test('单个 worker 等待就绪并复用，按请求关联主题、同目录图片和库内 PDF、SVG 和 PNG 字节', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.files.set('/vault/diagrams/photo.png', new Uint8Array([1, 2, 3]))
  mock.files.set('/vault/photo.png', new Uint8Array([7, 8, 9]))
  mock.files.set('/vault/media/photo.png', new Uint8Array([9, 8, 7]))
  mock.files.set('/vault/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  const session = await converter.createSession(signal())
  const first = session.convert(request(attachmentDrawing), signal())
  const second = session.convert(request(bare, 'png', 'dark'), signal())
  await turn()
  assert.equal(panels.length, 1)
  const [panel] = panels
  assert.deepEqual(panel.args, ['onegayi.vsidian-excalidraw.exportWorker', zh.exportTitle, { viewColumn: -2, preserveFocus: true }, {
    enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [{ path: '/extension/dist/board', fsPath: '/extension/dist/board' }],
  }])
  assert.match(panel.webview.html, /正在渲染 Excalidraw 导出图片/)
  assert.match(panel.webview.html, /frame-src 'none'/)
  assert.match(panel.webview.html, /\/extension\/dist\/board\/export-worker\.js/)
  assert.deepEqual(panel.posted, [])
  panel.receive({ kind: 'ready' })
  await turn()
  assert.equal(panel.posted.length, 2)
  const svg = panel.posted.find(message => message.format === 'svg')
  const png = panel.posted.find(message => message.format === 'png')
  assert.notEqual(svg.id, png.id)
  assert.deepEqual([svg.kind, svg.theme, png.kind, png.theme], ['render', 'light', 'render', 'dark'])
  assert.equal(svg.scene.files.bitmap.dataURL, 'data:image/png;base64,AQID')
  assert.equal(svg.references.images.page.page, 2)
  assert.equal(svg.references.pdfs['/vault/assets/pages.pdf'], 'BAUG')
  assert.deepEqual(mock.scanned, [])
  const svgText = '<svg xmlns="http://www.w3.org/2000/svg"><text>图</text></svg>'
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  panel.receive({ kind: 'result', id: png.id, ok: true, format: 'png', data: 'iVBORw0KGgo=' })
  panel.receive({ kind: 'result', id: svg.id, ok: true, format: 'svg', data: svgText })
  assert.deepEqual(await first, { ok: true, format: 'svg', bytes: new TextEncoder().encode(svgText) })
  assert.deepEqual(await second, { ok: true, format: 'png', bytes: pngBytes })
  session.dispose()
  session.dispose()
  assert.equal(panel.disposals, 1)
  assert.equal(panel.listeners, 0)
})

test('以导出库为根解析图片和 PDF，不串用外层工作区的同名附件', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.workspaceRoot = '/W'
  mock.files.set('/W/assets/photo.png', new Uint8Array([7, 8, 9]))
  mock.files.set('/W/assets/pages.pdf', new Uint8Array([9, 8, 7]))
  mock.files.set('/W/Vault/assets/photo.png', new Uint8Array([1, 2, 3]))
  mock.files.set('/W/Vault/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  const session = await converter.createSession(signal())
  const exported = session.convert(request(nestedDrawing), signal())
  await turn()
  const [panel] = panels
  assert(panel)
  panel.receive({ kind: 'ready' })
  await turn()
  const [render] = panel.posted
  assert.equal(render.scene.files.bitmap.dataURL, 'data:image/png;base64,AQID')
  assert.deepEqual(render.references.images.page, { kind: 'pdf', file: '/W/Vault/assets/pages.pdf', page: 2, rect: undefined })
  assert.deepEqual({ ...render.references.pdfs }, { '/W/Vault/assets/pages.pdf': 'BAUG' })
  panel.receive({ kind: 'result', id: render.id, ok: true, format: 'svg', data: '<svg/>' })
  assert.equal((await exported).ok, true)
  assert.deepEqual(mock.reads.sort(), ['/W/Vault/assets/pages.pdf', '/W/Vault/assets/photo.png'])
})

test('唯一嵌套短名 PNG 和 PDF 页送入 worker，并共享一次导出库扫描', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.workspaceRoot = '/W'
  mock.files.set('/W/photo.png', new Uint8Array([7, 8, 9]))
  mock.files.set('/W/pages.pdf', new Uint8Array([9, 8, 7]))
  mock.files.set('/W/Vault/media/photo.png', new Uint8Array([1, 2, 3]))
  mock.files.set('/W/Vault/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  mock.realPaths.set('/W/Vault/aliases/photo.png', '/W/Vault/media/photo.png')
  const session = converter.createSession(signal())
  const render = await renderSvg(session, shortDrawing, panels)
  assert.equal(render.scene.files.bitmap.dataURL, 'data:image/png;base64,AQID')
  assert.deepEqual(render.references.images.page, { kind: 'pdf', file: '/W/Vault/assets/pages.pdf', page: 2, rect: undefined })
  assert.deepEqual({ ...render.references.pdfs }, { '/W/Vault/assets/pages.pdf': 'BAUG' })
  assert.deepEqual(mock.reads.sort(), ['/W/Vault/assets/pages.pdf', '/W/Vault/media/photo.png'])
  assert.deepEqual(mock.scanned.sort(), ['/W/Vault', '/W/Vault/aliases', '/W/Vault/assets', '/W/Vault/media'])
})

test('同名 PNG 返回英文歧义提示且不启动 worker，显式相对路径仍可转换', { timeout: 2000 }, async t => {
  const language = env.language
  env.language = 'en'
  t.after(() => { env.language = language })
  const { converter, panels } = await setup(t)
  mock.files.set('/W/Vault/media/photo.png', new Uint8Array([1, 2, 3]))
  mock.files.set('/W/Vault/other/photo.png', new Uint8Array([7, 8, 9]))
  mock.files.set('/W/Vault/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  const session = converter.createSession(signal())
  assert.deepEqual(await session.convert(request(shortDrawing), signal()), fail(strings('en').exportAmbiguousAssets + 'photo.png'))
  assert.deepEqual(panels, [])
  assert.deepEqual(mock.reads, ['/W/Vault/assets/pages.pdf'])

  const scans = mock.scanned.length
  const explicit = { ...nestedDrawing, text: nestedDrawing.text.replace('[[assets/photo.png]]', '[[media/photo.png]]') }
  const render = await renderSvg(session, explicit, panels)
  assert.equal(render.scene.files.bitmap.dataURL, 'data:image/png;base64,AQID')
  assert.equal(mock.scanned.length, scans)
})

test('同名 Markdown 卡片不参与静态导出，SVG 仍包含同目录 PNG', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.files.set('/vault/first/Notes.md', new TextEncoder().encode('# First note'))
  mock.files.set('/vault/second/Notes.md', new TextEncoder().encode('# Second note'))
  const photo = '/vault/diagrams/photo.png'
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQqwwHAAGPAOds3mKBAAAAAElFTkSuQmCC'
  mock.files.set(photo, Buffer.from(png, 'base64'))
  const drawing = target('Card.excalidraw.md', [
    '---', 'excalidraw-plugin: parsed', '---', '## Embedded Files', 'bitmap: [[photo.png]]', '## Drawing', '```json',
    JSON.stringify({ type: 'excalidraw', version: 2, elements: [
      { id: 'shape001', type: 'rectangle', x: 0, y: 0, width: 40, height: 40 },
      { id: 'image001', type: 'image', fileId: 'bitmap', x: 50, y: 0, width: 20, height: 20, status: 'saved', scale: [1, 1] },
      { id: 'card0001', type: 'embeddable', link: '[[Notes.md]]', x: 80, y: 0, width: 60, height: 40 },
    ] }), '```',
  ].join('\n'))
  const session = converter.createSession(signal())
  const exported = session.convert(request(drawing), signal())
  await turn()
  const [panel] = panels
  if (!panel) assert.fail((await exported).reason)
  panel.receive({ kind: 'ready' })
  await turn()
  const [render] = panel.posted
  assert.equal(render?.kind, 'render')
  const { dataURL } = render.scene.files.bitmap
  assert.equal(dataURL, 'data:image/png;base64,' + png)
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><image width="20" height="20" href="' + dataURL + '"/></svg>'
  panel.receive({ kind: 'result', id: render.id, ok: true, format: 'svg', data: svg })
  assert.deepEqual(await exported, { ok: true, format: 'svg', bytes: new TextEncoder().encode(svg) })
  assert.deepEqual(mock.reads, [photo])
  assert(!mock.resolved.some(path => path.endsWith('/Notes.md')))
  assert.deepEqual(mock.scanned, [])
})

test('同名 PDF 图像阻断导出，若另外缺图则一并提示', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.files.set('/W/Vault/assets/pages.pdf', new Uint8Array([1, 2, 3]))
  mock.files.set('/W/Vault/other/pages.pdf', new Uint8Array([4, 5, 6]))
  const session = converter.createSession(signal())
  assert.deepEqual(await session.convert(request(shortDrawing), signal()),
    fail(zh.exportMissingAssets + 'photo.png; ' + zh.exportAmbiguousAssets + 'pages.pdf'))
  assert.deepEqual(mock.reads, [])

  const photo = '/W/Vault/diagrams/photo.png'
  mock.files.set(photo, new Uint8Array([7, 8, 9]))
  assert.deepEqual(await session.convert(request(shortDrawing), signal()), fail(zh.exportAmbiguousAssets + 'pages.pdf'))
  assert.deepEqual(mock.reads, [photo])
  assert.deepEqual(panels, [])
})

test('短名扫描遇到 ELOOP 时展示读取原因，不以残缺扫描结果启动 worker', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.files.set('/W/Vault/media/photo.png', new Uint8Array([1, 2, 3]))
  mock.files.set('/W/Vault/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  const loop = '/W/Vault/loop'
  const error = Object.assign(new Error('ELOOP: too many symbolic links, realpath ' + loop), { code: 'ELOOP' })
  mock.realPaths.set(loop, error)
  const session = converter.createSession(signal())
  const exported = session.convert(request(shortDrawing), signal())
  await turn()
  assert.equal(panels.length, 0)
  assert.deepEqual(await exported, fail(zh.exportReadAssetsFailed + error.message))
  assert.ok(mock.logs.some(line => line.includes(error.message)))
})

test('短名扫描遇到 readdir EACCES 时报告读取失败，不报缺件或启动 worker', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  const directory = '/W/Vault/private'
  mock.files.set(directory + '/photo.png', new Uint8Array([1, 2, 3]))
  mock.files.set('/W/Vault/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  const error = Object.assign(new Error('EACCES: permission denied, scandir ' + directory), { code: 'EACCES' })
  mock.fsErrors.set(directory, error)
  t.after(() => { mock.fsErrors.delete(directory) })
  const session = converter.createSession(signal())
  assert.deepEqual(await session.convert(request(shortDrawing), signal()), fail(zh.exportReadAssetsFailed + error.message))
  assert.ok(mock.scanned.includes(directory))
  assert.deepEqual(panels, [])
})

test('短名扫描不读取库外文件，也不遍历指向库外的目录链接', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.workspaceRoot = '/W'
  mock.files.set('/W/outside/photo.png', new Uint8Array([7, 8, 9]))
  mock.files.set('/W/Vault/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  mock.realPaths.set('/W/Vault/media/photo.png', '/W/outside/photo.png')
  mock.realPaths.set('/W/Vault/linked', '/W/outside')
  const session = converter.createSession(signal())
  assert.deepEqual(await session.convert(request(shortDrawing), signal()), fail(zh.exportMissingAssets + 'photo.png'))
  assert.deepEqual(panels, [])
  assert.deepEqual(mock.reads, ['/W/Vault/assets/pages.pdf'])
  assert(!mock.scanned.includes('/W/outside'))
  assert(!mock.scanned.includes('/W/Vault/linked'))
})

test('导出库内图片缺失、指向库外的链接及越界相对路径均降级，不读取库外附件', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.workspaceRoot = '/W'
  mock.files.set('/W/assets/photo.png', new Uint8Array([7, 8, 9]))
  mock.files.set('/W/Vault/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  const session = await converter.createSession(signal())
  const missing = session.convert(request(nestedDrawing), signal())
  await turn()
  assert.deepEqual(panels, [])
  assert.deepEqual(await missing, fail(zh.exportMissingAssets + 'photo.png'))
  mock.files.set('/W/Vault/assets/photo.png', new Uint8Array([1, 2, 3]))
  mock.realPaths.set('/W/Vault/assets/photo.png', '/W/assets/photo.png')
  assert.deepEqual(await session.convert(request(nestedDrawing), signal()), fail(zh.exportMissingAssets + 'photo.png'))
  const escape = { ...nestedDrawing, text: nestedDrawing.text.replace('[[assets/photo.png]]', '[[../../assets/photo.png]]') }
  assert.deepEqual(await session.convert(request(escape), signal()), fail(zh.exportMissingAssets + 'photo.png'))
  assert.deepEqual(panels, [])
  assert.deepEqual(mock.reads, Array(3).fill('/W/Vault/assets/pages.pdf'))
  assert(!mock.resolved.includes('/W/assets/photo.png'))
})

test('relPath 不是安全的图档后缀时仅在图档目录内查附件', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  mock.workspaceRoot = '/W/Vault'
  mock.files.set('/W/Vault/assets/photo.png', new Uint8Array([1, 2, 3]))
  mock.files.set('/W/Vault/diagrams/assets/pages.pdf', new Uint8Array([4, 5, 6]))
  const session = await converter.createSession(signal())
  const invalid = ['other/Figure.excalidraw.md', '../diagrams/Figure.excalidraw.md', '/diagrams/Figure.excalidraw.md']
  for (const relPath of invalid) {
    const exported = session.convert(request({ ...nestedDrawing, relPath }), signal())
    await turn()
    assert.deepEqual(panels, [])
    assert.deepEqual(await exported, fail(zh.exportMissingAssets + 'photo.png'))
  }
  assert.deepEqual(mock.reads, Array(invalid.length).fill('/W/Vault/diagrams/assets/pages.pdf'))
})

test('转换器拒绝宿主联合类型中的代码围栏请求，不启动 worker', async t => {
  const { converter, panels } = await setup(t)
  const session = await converter.createSession(signal())
  const fence = { kind: 'code-fence', language: 'mermaid', info: 'mermaid', source: 'graph LR', notePath: '/vault/note.md' }
  assert.deepEqual(await session.convert(request(fence), signal()), fail(zh.exportUnsupportedTarget))
  assert.deepEqual(panels, [])
})

test('无效图档、空画板、渲染异常和空响应均可回退，单个失败不影响下一个图档', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  const session = await converter.createSession(signal())
  assert.deepEqual(await session.convert(request(target('Broken.excalidraw', '{broken')), signal()), fail(zh.exportInvalidDrawing))
  assert.deepEqual(panels, [])
  const empty = session.convert(request(target('Empty.excalidraw', '{"elements":[]}')), signal())
  await turn()
  const [panel] = panels
  panel.receive({ kind: 'ready' })
  await turn()
  panel.receive({ kind: 'result', id: panel.posted.at(-1).id, ...fail('empty-drawing') })
  assert.deepEqual(await empty, fail(zh.exportEmptyDrawing))

  const failed = session.convert(request(), signal())
  await turn()
  panel.receive({ kind: 'result', id: panel.posted.at(-1).id, ...fail('render-failed') })
  assert.deepEqual(await failed, fail(zh.exportRenderFailed))
  const malformed = session.convert(request(), signal())
  await turn()
  panel.receive({ kind: 'result', id: panel.posted.at(-1).id, ok: true, format: 'svg', data: '' })
  assert.deepEqual(await malformed, fail(zh.exportInvalidResult))
})

test('单次取消在附件读取和渲染阶段均即时返回，不影响其他请求', { timeout: 2000 }, async t => {
  const { converter, panels } = await setup(t)
  const photo = Promise.withResolvers()
  mock.files.set('/vault/diagrams/photo.png', photo.promise)
  const session = await converter.createSession(signal())
  const assetAbort = new AbortController()
  const pendingAsset = session.convert(request(attachmentDrawing), assetAbort.signal)
  await turn()
  assetAbort.abort()
  assert.deepEqual(await pendingAsset, fail(zh.exportCancelled))
  photo.resolve(new Uint8Array([1, 2, 3]))
  await turn()
  assert.deepEqual(panels, [])

  const abort = new AbortController()
  const cancelled = session.convert(request(), abort.signal)
  const other = session.convert(request(bare, 'png'), signal())
  await turn()
  const [panel] = panels
  panel.receive({ kind: 'ready' })
  await turn()
  const [svg, png] = panel.posted
  abort.abort()
  assert.deepEqual(await cancelled, fail(zh.exportCancelled))
  assert.deepEqual(panel.posted.at(-1), { kind: 'cancel', id: svg.id })
  panel.receive({ kind: 'result', id: svg.id, ok: true, format: 'svg', data: '<svg/>' })
  panel.receive({ kind: 'result', id: png.id, ok: true, format: 'png', data: 'iVBORw0KGgo=' })
  assert.equal((await other).ok, true)
})

test('会话关闭、宿主取消、面板手动关闭或组件停用都会清空等待中的请求和监听器', { timeout: 2000 }, async t => {
  const { converter, panels, stop } = await setup(t)
  for (const reason of ['disposed', 'cancelled', 'worker-closed', 'worker-unavailable', 'disabled']) {
    const abort = new AbortController()
    const session = await converter.createSession(abort.signal)
    const conversions = [session.convert(request(), signal()), session.convert(request(bare, 'png'), signal())]
    await turn()
    const panel = panels.at(-1)
    if (reason === 'disposed' || reason === 'worker-unavailable') {
      panel.deliver = () => reason !== 'worker-unavailable'
      panel.receive({ kind: 'ready' })
      if (reason === 'disposed') await turn()
    }
    if (reason === 'disposed') session.dispose()
    if (reason === 'cancelled') abort.abort() // before ready
    if (reason === 'worker-closed') panel.dispose()
    if (reason === 'disabled') stop()
    const expected = fail(
      reason === 'worker-closed' ? zh.exportWorkerClosed
        : reason === 'worker-unavailable' ? zh.exportWorkerUnavailable
          : zh.exportCancelled,
    )
    assert.deepEqual(await Promise.all(conversions), [expected, expected])
    assert.deepEqual(await session.convert(request(), signal()), expected)
    session.dispose()
    assert.equal(panel.disposals, 1)
    assert.equal(panel.listeners, 0)
  }
  assert.equal(panels.length, 5)
})
