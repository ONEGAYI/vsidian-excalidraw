import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const board = fileURLToPath(new URL('../dist/board/', import.meta.url))
await access(path.join(board, 'export-worker.js')).catch(error => {
  throw new Error('Missing built export worker. Run npm run compile before the browser smoke test.', { cause: error })
})
const out = fileURLToPath(new URL('../out/', import.meta.url))
await mkdir(out, { recursive: true })
const scratch = await mkdtemp(path.join(out, 'export-browser-'))
process.env.TEMP = process.env.TMP = process.env.TMPDIR = scratch

const origin = 'http://export.test'
const browser = await chromium.launch({ executablePath: process.argv[2], args: ['--disable-breakpad', '--disable-crash-reporter'] })
try {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const requests = [], remote = [], errors = []
  await context.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) {
      remote.push(url.href)
      return route.abort()
    }
    requests.push(url.pathname)
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="UTF-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-test' ${origin} 'wasm-unsafe-eval'; style-src ${origin} 'unsafe-inline'; font-src ${origin} data:; img-src ${origin} data: blob:; connect-src ${origin} data: blob:; worker-src ${origin} blob:; frame-src 'none';">
      <script nonce="test">window.replies=[];window.acquireVsCodeApi=()=>({postMessage: reply => replies.push(reply)})</script>
      <script nonce="test" type="module" src="/board/export-worker.js"></script>` })
    const file = path.resolve(board, '.' + url.pathname.slice('/board'.length))
    assert(url.pathname.startsWith('/board/') && !path.relative(board, file).startsWith('..'))
    await route.fulfill({ path: file })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await page.goto(origin)
  await page.waitForFunction(() => replies.some(message => message.kind === 'ready'), undefined, { timeout: 10000 })

  const label = 'Vsidian · 导出'
  const element = (id, type, x, y, width, height, fields) => ({
    id, type, x, y, width, height, angle: 0, strokeColor: '#171717', backgroundColor: 'transparent',
    fillStyle: 'solid', strokeWidth: 1, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [],
    frameId: null, index: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false,
    boundElements: [], updated: 1, link: null, locked: false, ...fields,
  })
  const text = {
    text: label, originalText: label, fontSize: 40, fontFamily: 5, textAlign: 'left', verticalAlign: 'top',
    containerId: null, lineHeight: 1.25, autoResize: true,
  }
  const picture = fileId => ({ fileId, status: 'saved', scale: [1, 1], crop: null })
  const bitmap = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 8
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#167957'
    ctx.fillRect(0, 0, 8, 8)
    return canvas.toDataURL()
  })
  const scene = { type: 'excalidraw', version: 2, appState: { viewBackgroundColor: '#faf6eb' }, elements: [
    element('label001', 'text', 0, 0, 320, 56, text),
    element('image001', 'image', 890, 40, 160, 120, picture('bitmap')),
    element('image002', 'image', 1130, 40, 160, 120, picture('page')),
    element('deleted1', 'text', 5000, 0, 320, 56, { ...text, text: 'DELETED LABEL', isDeleted: true }),
  ], files: { bitmap: { id: 'bitmap', mimeType: 'image/png', dataURL: bitmap, created: 1 } } }
  const references = { images: { page: { kind: 'pdf', file: 'pages.pdf', page: 1 } }, pdfs: { 'pages.pdf': pdf().toString('base64') } }
  const variants = [['svg', 'light'], ['svg', 'dark'], ['png', 'light'], ['png', 'dark']]
  await page.evaluate(({ scene, references, variants }) => {
    for (const [id, [format, theme]] of variants.entries()) window.postMessage({ kind: 'render', id, scene, references, format, theme }, '*')
    window.postMessage({ kind: 'render', id: 4, scene, references, format: 'svg', theme: 'light' }, '*')
    window.postMessage({ kind: 'cancel', id: 4 }, '*')
    // This result can only arrive once the worker has passed the cancelled job in its queue.
    const deleted = { ...scene, elements: scene.elements.filter(element => element.isDeleted) }
    window.postMessage({ kind: 'render', id: 5, scene: deleted, references, format: 'svg', theme: 'light' }, '*')
  }, { scene, references, variants })
  await page.waitForFunction(() => replies.some(message => message.kind === 'result' && message.id === 5), undefined, { timeout: 20000 })
  const results = await page.evaluate(() => replies.filter(message => message.kind === 'result'))
  assert.deepEqual(results.map(result => result.id), [0, 1, 2, 3, 5])
  assert.deepEqual(results[4], { kind: 'result', id: 5, ok: false, reason: 'empty-drawing' })
  for (const [id, [format, theme]] of variants.entries()) {
    const result = results[id]
    assert.equal(result.ok, true, JSON.stringify({ result, errors }))
    assert.equal(result.format, format)
    if (format === 'svg') {
      assert.match(result.data, /^<svg\b/)
      assert(!result.data.includes('DELETED LABEL'))
      const svg = await page.evaluate(data => {
        const root = new DOMParser().parseFromString(data, 'image/svg+xml').documentElement
        return { namespace: root.namespaceURI, text: root.querySelector('text')?.textContent,
          images: [...root.querySelectorAll('image')].map(image => image.getAttribute('href') ?? image.getAttribute('xlink:href')),
          dark: root.hasAttribute('filter') }
      }, result.data)
      assert.equal(svg.namespace, 'http://www.w3.org/2000/svg')
      assert.equal(svg.text, label)
      assert.equal(svg.images.length, 2)
      assert(svg.images.every(data => data?.startsWith('data:image/png;base64,')))
      assert.equal(svg.dark, theme === 'dark')
      await writeFile(path.join(scratch, `${theme}.svg`), result.data)
    } else {
      const bytes = Buffer.from(result.data, 'base64')
      assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
      const png = await page.evaluate(async value => {
        const image = new Image()
        image.src = 'data:image/png;base64,' + value
        await image.decode()
        const canvas = document.createElement('canvas')
        canvas.width = image.width
        canvas.height = image.height
        const ctx = canvas.getContext('2d')
        ctx.drawImage(image, 0, 0)
        const pixel = (x, y) => [...ctx.getImageData(x, y, 1, 1).data]
        return { width: image.width, background: pixel(500, 11), bitmap: pixel(950, 110), pdf: pixel(1200, 110) }
      }, result.data)
      assert.equal(png.width, 1310)
      if (theme === 'light') {
        assert.deepEqual(png.background, [250, 246, 235, 255])
        assert.deepEqual(png.bitmap, [22, 121, 87, 255])
        assert.deepEqual(png.pdf, [199, 18, 168, 255])
      } else assert(png.background.slice(0, 3).every(channel => channel < 70) && png.background[3] === 255)
      await writeFile(path.join(scratch, `${theme}.png`), bytes)
    }
  }
  assert(requests.some(url => url.endsWith('/pdf-worker.js')))
  assert(requests.some(url => /\/fonts\/.*\.(woff2|ttf)$/.test(url)))
  assert.deepEqual(errors, [])

  const emptyElements = [
    element('zero0001', 'rectangle', 0, 0, 0, 0),
    element('hidden01', 'rectangle', 0, 0, 40, 40, { opacity: 0 }),
    element('empty001', 'text', 0, 0, 40, 40, { ...text, text: '', originalText: '' }),
  ]
  await page.evaluate(({ scene, references, emptyElements }) => {
    for (const [index, element] of emptyElements.entries()) {
      window.postMessage({ kind: 'render', id: 6 + index, scene: { ...scene, elements: [element] },
        references: { images: {}, pdfs: {} }, format: index === 1 ? 'png' : 'svg', theme: 'light' }, '*')
    }
    const badPdf = { ...references, images: { page: { ...references.images.page, page: 2 } } }
    window.postMessage({ kind: 'render', id: 9, scene, references: badPdf, format: 'png', theme: 'light' }, '*')
  }, { scene, references, emptyElements })
  await page.waitForFunction(() => replies.some(message => message.kind === 'result' && message.id === 9), undefined, { timeout: 10000 })
  const failures = await page.evaluate(() => replies.filter(message => message.kind === 'result' && message.id >= 6))
  assert.deepEqual(failures, [
    ...[6, 7, 8].map(id => ({ kind: 'result', id, ok: false, reason: 'empty-drawing' })),
    { kind: 'result', id: 9, ok: false, reason: 'pdf-render-failed' },
  ])
  assert.equal(errors.length, 1)
  assert.match(errors[0], /Could not render local drawing attachment:.*Invalid page request/)
  assert.deepEqual(remote, [])
  console.log('SVG/PNG × light/dark, text, bitmap, PDF, cancellation and export fallbacks passed:', scratch)
} finally {
  await browser.close()
}

function pdf() {
  const stream = '.78 .07 .66 rg 0 0 140 110 re f\n'
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 140 110] /Resources <<>> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`]
  let body = '%PDF-1.4\n'
  const offsets = []
  for (const [i, object] of objects.entries()) {
    offsets.push(body.length)
    body += `${i + 1} 0 obj\n${object}\nendobj\n`
  }
  return Buffer.from(body + 'xref\n0 5\n0000000000 65535 f \n' + offsets.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('')
    + `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF\n`)
}
