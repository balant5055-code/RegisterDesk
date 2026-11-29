// Generates REAL browser canvas JPEG fixtures. Usage: node genFixtures.mjs <repoRoot>
import { createRequire } from 'node:module'
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const repo = process.argv[2]
const require = createRequire(path.join(repo, 'package.json'))
const outDir = path.join(repo, 'tests', 'fixtures', 'jpeg', 'browser')
fs.mkdirSync(outDir, { recursive: true })

// Runs IN the browser. Returns a JSON string. Synthetic drawn content only (gradients + shapes).
const PAGE = `async () => {
  const enc = (c, q) => new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('toBlob null')), 'image/jpeg', q))
  const b64 = async (b) => { const a = new Uint8Array(await b.arrayBuffer()); let s = ''; for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s) }
  function scene(w, h, opts) {
    const c = document.createElement('canvas'); c.width = w; c.height = h
    const x = c.getContext('2d', opts && opts.colorSpace ? { colorSpace: opts.colorSpace } : undefined)
    if (!(opts && opts.transparent)) { x.fillStyle = '#ffffff'; x.fillRect(0, 0, w, h) }
    const g = x.createLinearGradient(0, 0, w, h); g.addColorStop(0, 'rgba(20,90,210,1)'); g.addColorStop(1, 'rgba(250,110,30,0.45)')
    x.fillStyle = g; x.fillRect(w * 0.08, h * 0.08, w * 0.84, h * 0.84)
    x.fillStyle = opts && opts.colorSpace === 'display-p3' ? 'color(display-p3 0 1 0)' : '#10a050'
    x.beginPath(); x.arc(w * 0.3, h * 0.35, Math.min(w, h) * 0.15, 0, Math.PI * 2); x.fill()
    return c
  }
  const out = []
  const push = async (name, blob, extra) => out.push(Object.assign({ name, b64: await b64(blob) }, extra || {}))
  // profile qualities (small synthetic canvases — the encoder, not the size, is what is under test)
  await push('master-balanced-q85', await enc(scene(1200, 800), 0.85))
  await push('master-web-q78', await enc(scene(1200, 800), 0.78))
  await push('master-ultra-q68', await enc(scene(1200, 800), 0.68))
  await push('medium-q82', await enc(scene(800, 533), 0.82))
  await push('thumbnail-q72', await enc(scene(400, 267), 0.72))
  await push('portrait-q85', await enc(scene(600, 900), 0.85))
  // transparency: the app fills white first; without the fill the browser decides the background
  await push('transparent-whitefill-q85', await enc(scene(400, 300, {}), 0.85))
  await push('transparent-nofill-q85', await enc(scene(400, 300, { transparent: true }), 0.85))
  // wide-gamut canvas: does the encoder embed an ICC profile?
  let p3 = 'unsupported'
  try { const c = scene(400, 300, { colorSpace: 'display-p3' }); const s = c.getContext('2d').getContextAttributes ? c.getContext('2d').getContextAttributes().colorSpace : 'unknown'; p3 = s; await push('display-p3-q85', await enc(c, 0.85), { contextColorSpace: s }) } catch (e) { p3 = 'error:' + e.message }
  // orientation: a 300x200 source carrying EXIF Orientation=6 (EXIF injected here; pixels drawn by this browser)
  const src = new Uint8Array(await (await enc(scene(300, 200), 0.9)).arrayBuffer())
  const exif = [0xFF,0xE1,0x00,0x22, 0x45,0x78,0x69,0x66,0x00,0x00, 0x4D,0x4D,0x00,0x2A,0x00,0x00,0x00,0x08, 0x00,0x01, 0x01,0x12,0x00,0x03,0x00,0x00,0x00,0x01,0x00,0x06,0x00,0x00, 0x00,0x00,0x00,0x00]
  const oriented = new Uint8Array(src.length + exif.length); oriented.set(src.subarray(0, 2)); oriented.set(exif, 2); oriented.set(src.subarray(2), 2 + exif.length)
  const srcBlob = new Blob([oriented], { type: 'image/jpeg' })
  let orientation = { createImageBitmap: false }
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(srcBlob, { imageOrientation: 'from-image' })
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height
    const x = c.getContext('2d'); x.fillStyle = '#ffffff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(bmp, 0, 0)
    orientation = { createImageBitmap: true, decodedWidth: bmp.width, decodedHeight: bmp.height }
    await push('reencoded-from-exif-orientation6-q85', await enc(c, 0.85), { decodedWidth: bmp.width, decodedHeight: bmp.height })
  }
  return JSON.stringify({ ua: navigator.userAgent, p3, orientation, out })
}`

function save(browser, version, json) {
  const r = JSON.parse(json)
  const files = []
  for (const f of r.out) {
    const file = `${browser}-${f.name}.jpg`
    fs.writeFileSync(path.join(outDir, file), Buffer.from(f.b64, 'base64'))
    const extra = { ...f }
    delete extra.b64
    delete extra.name
    files.push({ file, ...extra })
  }
  return { browser, version, userAgent: r.ua, displayP3Context: r.p3, orientation: r.orientation, files }
}

async function viaPlaywright(channel, label) {
  const { chromium } = require('@playwright/test')
  const b = await chromium.launch({ channel, headless: true })
  try {
    const p = await b.newPage()
    await p.goto('about:blank')
    const json = await p.evaluate(`(${PAGE})()`)
    return save(label, b.version(), json)
  } finally { await b.close() }
}

async function viaFirefoxBidi() {
  const exe = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-ff-fixture-'))
  const port = 9333
  const child = spawn(exe, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', String(port), 'about:blank'], { stdio: 'ignore' })
  const pid = child.pid
  console.log('firefox pid', pid)
  try {
    let ws
    for (let i = 0; i < 60; i++) {
      try { ws = await new Promise((res, rej) => { const s = new WebSocket(`ws://127.0.0.1:${port}/session`); s.onopen = () => res(s); s.onerror = () => rej(new Error('ws')) }); break }
      catch { await new Promise(r => setTimeout(r, 500)) }
    }
    if (!ws) throw new Error('Firefox BiDi unreachable')
    let id = 0; const pending = new Map()
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id) } }
    const send = (method, params) => new Promise((res, rej) => { const n = ++id; pending.set(n, d => d.type === 'error' ? rej(new Error(d.error + ': ' + d.message)) : res(d.result)); ws.send(JSON.stringify({ id: n, method, params })) })
    const sess = await send('session.new', { capabilities: {} })
    const tree = await send('browsingContext.getTree', {})
    const context = tree.contexts[0].context
    const r = await send('script.callFunction', { functionDeclaration: PAGE, awaitPromise: true, target: { context }, resultOwnership: 'none' })
    if (r.type === 'exception') throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.text))
    const out = save('firefox', sess.capabilities.browserVersion, r.result.value)
    try { await send('session.end', {}) } catch {}
    ws.close()
    return out
  } finally {
    try { execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' }) } catch {}
    try { fs.rmSync(profile, { recursive: true, force: true }) } catch {}
  }
}

const manifest = { generatedAt: new Date().toISOString(), generator: 'canvas.toBlob("image/jpeg", q) in a real browser; synthetic drawn content only', safari: 'UNAVAILABLE — Windows host, no Safari/WebKit build; no Safari fixture exists', results: [], failures: [] }
for (const [fn, label] of [[() => viaPlaywright('chrome', 'chrome'), 'chrome'], [() => viaPlaywright('msedge', 'edge'), 'edge'], [() => viaFirefoxBidi(), 'firefox']]) {
  try { manifest.results.push(await fn()); console.log('ok', label) }
  catch (e) { manifest.failures.push({ browser: label, error: String(e && e.message || e) }); console.log('FAIL', label, e && e.message) }
}
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify(manifest.results.map(r => ({ b: r.browser, v: r.version, n: r.files.length, p3: r.displayP3Context, o: r.orientation })), null, 1))
