import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { after, before, test } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'

const sdk = 'data:text/javascript,' + encodeURIComponent(`
  export const isInvisiblySmallElement = element => element.width === 0 && element.height === 0
  export const restoreElements = elements => elements.filter(element => !isInvisiblySmallElement(element))
    .map(element => element.type === 'text' && !element.text ? { ...element, isDeleted: true } : element)
  export const exportToCanvas = async () => ({ toDataURL: () => 'data:image/png;base64,YXJ0' })
  export const exportToSvg = async () => { throw new Error('Only PNG is used by this test') }
`)
const pdfjs = 'data:text/javascript,' + encodeURIComponent(`
  export const mock = {}
  export const getDocument = ({ data }) => mock.load(data[0])
  export const GlobalWorkerOptions = {}
`)
const pdfEntry = new URL('../src/pdf-render.js', import.meta.url).href
const viewport = { width: 140, height: 110 }
const canvas = { toDataURL: () => 'data:image/png;base64,cGRm' }
const webview = new EventTarget()
const replies = []
const waiting = new Map()
const send = data => webview.dispatchEvent(new MessageEvent('message', { data }))
function replyFor(id) {
  const { promise, resolve } = Promise.withResolvers()
  waiting.set(id, resolve)
  return promise
}

let pdf, hooks
after(() => hooks?.deregister())
before(async () => {
  hooks = registerHooks({
    resolve(specifier, context, next) {
      const url = specifier === '@excalidraw/excalidraw' ? sdk
        : specifier === 'pdfjs-dist/legacy/build/pdf.mjs' ? pdfjs
        : specifier === pdfEntry ? new URL('../src/pdf-render.ts', import.meta.url).href : undefined
      return url ? { url, shortCircuit: true } : next(specifier, context)
    },
  })
  Object.assign(globalThis, {
    window: webview,
    document: { createElement: tag => { assert.equal(tag, 'canvas'); return canvas } },
    fetch: async () => new Response('fake local worker'),
    acquireVsCodeApi: () => ({
      postMessage(message) {
        replies.push(message)
        waiting.get(message.id)?.(message)
        waiting.delete(message.id)
      },
    }),
  })
  ;({ mock: pdf } = await import('pdfjs-dist/legacy/build/pdf.mjs'))
  await import('../src/export-worker.ts')
})

const rectangle = { id: 'rect0001', type: 'rectangle', width: 140, height: 110, opacity: 100 }
function job(id, elements, references = { images: {}, pdfs: {} }) {
  return { kind: 'render', id, scene: { type: 'excalidraw', version: 2, elements }, references, format: 'png', theme: 'light' }
}
function pdfJob(id, bytes, page = 1) {
  const image = { id: 'image001', type: 'image', fileId: 'pdf', width: 140, height: 110, opacity: 100, status: 'saved' }
  return job(id, [rectangle, image], {
    images: { pdf: { kind: 'pdf', file: 'pages.pdf', page } }, pdfs: { 'pages.pdf': bytes },
  })
}

for (const stage of ['渲染', '加载']) {
  test(`取消在途 PDF ${stage}后，后续 PDF 无需等待前一个任务自然完成或清理`, { timeout: 2000 }, async () => {
    const [a, b] = stage === '渲染' ? [1, 2] : [3, 4]
    const reached = Promise.withResolvers()
    const loading = Promise.withResolvers()
    const rendering = Promise.withResolvers()
    const cleanup = Promise.withResolvers()
    const actions = []
    const page = {
      getViewport: () => viewport,
      render() {
        reached.resolve()
        return { promise: rendering.promise, cancel() { actions.push('cancel A'); rendering.reject(new Error('render cancelled')) } }
      },
    }
    pdf.load = byte => {
      if (byte === 1) {
        if (stage === '加载') reached.resolve()
        return {
          promise: stage === '加载' ? loading.promise : Promise.resolve({ getPage: async () => page }),
          destroy() { actions.push('destroy A'); return cleanup.promise },
        }
      }
      assert.equal(byte, 2)
      actions.push('start B')
      return {
        promise: Promise.resolve({ getPage: async () => ({
          getViewport: () => viewport, render: () => ({ promise: Promise.resolve() }),
        }) }),
        destroy: async () => {},
      }
    }
    try {
      send(pdfJob(a, 'AQ=='))
      await reached.promise
      const next = replyFor(b)
      send(pdfJob(b, 'Ag=='))
      send({ kind: 'cancel', id: a })
      await turn()
      assert.deepEqual([...actions], stage === '渲染' ? ['cancel A', 'destroy A', 'start B'] : ['destroy A', 'start B'])
      assert.deepEqual(await next, { kind: 'result', id: b, ok: true, format: 'png', data: 'YXJ0' })
      assert(replies.every(message => message.id !== a))
    } finally {
      loading.resolve({ getPage: async () => page })
      rendering.resolve()
      cleanup.resolve()
      await turn()
    }
  })
}

test('零宽零高形状、全透明形状和被 SDK 清理的空文本不导出背景图', { timeout: 2000 }, async () => {
  const cases = [
    { ...rectangle, width: 0, height: 0 }, { ...rectangle, opacity: 0 }, { ...rectangle, type: 'text', text: '' },
  ]
  for (const [index, element] of cases.entries()) {
    const id = 10 + index
    const result = replyFor(id)
    send(job(id, [element]))
    assert.deepEqual(await result, { kind: 'result', id, ok: false, reason: 'empty-drawing' })
  }
})

test('越页 PDF 让整张导出失败，而不是丢弃图片后继续输出', { timeout: 2000 }, async t => {
  t.mock.method(console, 'error', () => {})
  pdf.load = () => ({
    promise: Promise.resolve({ getPage: async page => {
      assert.equal(page, 2)
      throw new Error('Invalid page request.')
    } }),
    destroy: async () => {},
  })
  const result = replyFor(20)
  send(pdfJob(20, 'AQ==', 2))
  assert.deepEqual(await result, { kind: 'result', id: 20, ok: false, reason: 'pdf-render-failed' })
})
