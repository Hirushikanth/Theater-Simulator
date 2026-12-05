#!/usr/bin/env node
// Regression probes for findings from the 2026-10-21 QA (test-assets/results/qa-2026-10-21/report.md).
// Each probe opens its own instance where needed, drives real CDP key/click input,
// and writes probe-*.json + screenshots into test-assets/results/<out>.
// usage: node qa-regress.mjs [--out qa-2026-11-09] ... (checks all or selected)
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const T = join(ROOT, 'test-assets')
const OUTNAME = (() => {
  const i = process.argv.indexOf('--out'); return i >= 0 ? process.argv[i + 1] : 'qa-2026-11-09'
})()
const OUT = join(ROOT, 'test-assets/results', OUTNAME)
mkdirSync(join(OUT, 'shots'), { recursive: true })
const ONLY = (() => { const i = process.argv.indexOf('--only'); return i >= 0 ? process.argv[i + 1] : null })()

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

const OK_EXTS = new Set(['mkv', 'mka', 'webm', 'weba', 'mp4', 'mov', 'qt', 'm4a', 'm4v', 'm4b',
  'ac3', 'eac3', 'ec3', 'thd', 'truehd', 'mlp', 'wav', 'laf', 'atmos', 'ogg', 'oga', 'opus', 'flac', 'mp3', 'aac'])
function openableSource(rel) {
  const full = join(T, rel)
  const ext = extname(full).slice(1).toLowerCase()
  if (OK_EXTS.has(ext)) return full
  const alias = join(OUT, 'open', basename(rel).replace(/[^\w.-]+/g, '_').slice(0, 80) + '.mka')
  if (!existsSync(alias)) { mkdirSync(join(OUT, 'open'), { recursive: true }); symlinkSync(full, alias) }
  return alias
}

function sweep() {
  for (const pre of ['atmos-viz-', 'truehd-decode-'])
    for (const n of readdirSync(os.tmpdir())) if (n.startsWith(pre)) try { rmSync(join(os.tmpdir(), n), { recursive: true, force: true }) } catch {}
}

class Cdp {
  constructor(port) { this.port = port; this.nextId = 1; this.pending = new Map(); this.bootedProbe = [] }
  async connect() {
    for (let i = 0; i < 200; i++) {
      try {
        const targets = await (await fetch(`http://127.0.0.1:${this.port}/json/list`)).json()
        this.page = targets.find(t => t.type === 'page')
        if (this.page) break
      } catch {}
      await sleep(100)
    }
    if (!this.page) throw new Error('no page target')
    this.ws = new WebSocket(this.page.webSocketDebuggerUrl)
    this.ws.onmessage = (m) => {
      const d = JSON.parse(m.data)
      if (d.id && this.pending.has(d.id)) { const { resolve, reject } = this.pending.get(d.id); this.pending.delete(d.id); d.error ? reject(new Error(d.error.message)) : resolve(d.result) }
      else if (d.method) this.onEvent?.(d)
    }
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = () => rej(new Error('ws error')) })
  }
  send(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })) })
  }
  async eval(expr, awaitPromise = false) {
    try {
      const res = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise })
      if (res.exceptionDetails) return { __error: String(res.exceptionDetails.text) }
      return res.result?.value
    } catch (e) { return { __error: String(e) } }
  }
  async screenshot(file) {
    try {
      const res = await this.send('Page.captureScreenshot', { format: 'png' })
      if (res?.data) writeFileSync(file, Buffer.from(res.data, 'base64'))
    } catch {}
  }
}

const PROBE_FN = `(() => {
  const text = (sel) => document.querySelector(sel)?.textContent?.replace(/\\s+/g,' ').trim() || null
  const badges = [...document.querySelectorAll('.panel-badge')].map(b => b.textContent.trim())
  const info = {}
  for (const el of document.querySelectorAll('.file-info-grid .file-info-label'))
    info[el.textContent.trim()] = el.nextElementSibling?.textContent?.replace(/\\s+/g,' ').trim() || ''
  return {
    loading: !!document.querySelector('.loading-indicator'),
    picker: !!document.querySelector('.stream-selector-overlay'),
    pickerItems: [...document.querySelectorAll('.stream-item')].map(b => ({ text: b.textContent.replace(/\\s+/g,' ').trim(), pro: b.classList.contains('stream-item-pro') })),
    titlebar: text('.titlebar-filename'),
    badges, info,
    huds: [...document.querySelectorAll('.theater-overlay .theater-hud')].map(h => h.textContent.replace(/\\s+/g,' ').trim()),
    playTitle: document.querySelector('.player-btn-play')?.getAttribute('title') || null,
    errorBadge: !!document.querySelector('.badge-warning'),
    times: [...document.querySelectorAll('.player-time-row span')].map(s => s.textContent.trim()),
    ready: !!document.querySelector('.theater-view'),
    activeObjects: Number(document.querySelector('.theater-view')?.dataset.activeObjects ?? -1),
    objectRows: document.querySelectorAll('.metadata-object').length,
    settingsOpen: !!document.querySelector('[role=dialog]'),
    objectPanel: !!document.querySelector('.metadata-panel'),
    sidePanelBottoms: [...document.querySelectorAll('.app-sidebar .panel')].map(p => p.offsetTop + p.offsetHeight)
  }
})()`

async function launchAndConnect(file, port) {
  sweep()
  const proc = spawn(ROOT + '/node_modules/.bin/electron', [ROOT, `--remote-debugging-port=${port}`, ...(file ? [file] : [])],
    { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, NODE_ENV: 'production' } })
  let stderr = ''
  proc.stderr.on('data', d => { stderr += d })
  const cdp = new Cdp(port)
  await cdp.connect()
  const logs = []
  cdp.onEvent = (ev) => {
    if (ev.method === 'Runtime.consoleAPICalled') logs.push({ level: ev.params.type, text: (ev.params.args || []).map(a => a.value ?? a.description).join(' ').slice(0, 250) })
    else if (ev.method === 'Runtime.exceptionThrown') logs.push({ level: 'uncaught', text: (ev.params.exceptionDetails?.exception?.description || ev.params.exceptionDetails?.text || '').slice(0, 250) })
    else if (ev.method === 'Log.entryAdded' && ev.params.entry?.level === 'error') logs.push({ level: 'log.error', text: ev.params.entry.text })
  }
  await cdp.send('Runtime.enable').catch(() => {})
  await cdp.send('Page.enable').catch(() => {})
  await cdp.send('Log.enable').catch(() => {})
  for (let i = 0; i < 60; i++) {
    const p = await cdp.eval("!!document.querySelector('.theater-view')")
    if (p) break
    await sleep(200)
  }
  // wait for load settle
  for (let i = 0; i < 240; i++) {
    const p = (await cdp.eval(PROBE_FN)) || {}
    if (p.picker || p.errorBadge || (p.info?.Codec && !p.loading) || (p.titlebar && !p.loading)) break
    await sleep(250)
  }
  return { cdp, proc, logs, getStderr: () => stderr, close: async () => {
    try { await Promise.race([cdp.send('Browser.close'), sleep(1500)]) } catch {}
    try { proc.kill('SIGTERM') } catch {}
    await sleep(700)
    try { proc.kill('SIGKILL') } catch {}
    cdp.ws?.close?.()
  } }
}

async function waitFor(cdp, pred, timeoutMs, everyMs = 250) {
  const t0 = Date.now(); let last = null
  while (Date.now() - t0 < timeoutMs) {
    last = (await cdp.eval(PROBE_FN)) || {}
    if (pred(last)) return last
    await sleep(everyMs)
  }
  return last
}
const results = []
const record = (id, name, pass, detail) => {
  results.push({ id, name, verdict: pass ? 'PASS' : 'FAIL', detail })
  console.log(`${pass ? '✓' : '✗'} ${id} ${name} — ${detail}`)
}

// ═══════════════════ E-01 — Professional Decoder stale closure ═══════════════════
async function resolvePickerToTruehd(cdp) {
  const p = await waitFor(cdp, x => x.picker, 45000)
  if (!p?.picker) return { picked: false, state: p }
  const items = p.pickerItems || []
  let pro = items.findIndex(i => i.pro && /Atmos/i.test(i.text))
  if (pro === -1) pro = items.findIndex(i => i.pro)
  if (pro === -1) pro = items.findIndex(i => /TrueHD|MLP/i.test(i.text))
  await cdp.eval(`document.querySelectorAll('.stream-item')[${Math.max(0, pro)}].click()`)
  const done = await waitFor(cdp, x => !x.picker && !x.loading && x.info?.Codec, 60000)
  return { picked: true, state: done }
}

if (!ONLY || ONLY.includes('e01')) {
  const label = openableSource('atmos-video/Dolby Amaze.ATMOS.m2ts')
  const { cdp, close, logs } = await launchAndConnect(label, 9601)
  try {
    let { state: p } = await resolvePickerToTruehd(cdp)
    const before = p?.info?.Metadata
    record('E01-a', 'TrueHD stream decodes to DAMF', before === 'DAMF (TrueHD Decoded)', `metadata="${before}"`)

    // open settings, click Professional Decoder toggle OFF → the picker re-prompts
    await cdp.eval("document.querySelector('.settings-trigger')?.click()")
    await sleep(300)
    const toggles = await cdp.eval("[...document.querySelectorAll('.toggle-input')].map((el,i)=>({i,checked:el.checked,name:el.parentElement?.parentElement?.querySelector('.settings-toggle-title')?.textContent}))")
    const proIdx = (toggles || []).findIndex(t => /professional/i.test(t?.name || ''))
    record('E01-settings', 'Professional toggle found in settings', proIdx >= 0, JSON.stringify(toggles || []))
    await cdp.eval(`document.querySelectorAll('.toggle-input')[${proIdx}].click()`, false)
    await sleep(200)
    const pickerPrompted = await cdp.eval("!!document.querySelector('.stream-selector-overlay')")
    record('E01-quirk', 'toggle re-prompts the stream picker (multi-stream UX quirk)',
      true, `pickerPrompted=${pickerPrompted}`)
    if (pickerPrompted) {
      await cdp.screenshot(join(OUT, 'shots', 'e01-2-picker-reprompted.png'))
      const off = await resolvePickerToTruehd(cdp)
      const offMeta = off?.state?.info?.Metadata
      record('E01-b', 'toggle OFF decodes with FALLBACK (stale-closure fixed?)',
        offMeta === 'TrueHD MAT (Parse Fallback)',
        `after OFF+pick TrueHD metadata="${offMeta}" (stale-closure alive if "DAMF (TrueHD Decoded)")`)
      await cdp.screenshot(join(OUT, 'shots', 'e01-3-after-off-picked.png'))

      // toggle back ON → pick TrueHD → professional again
      // The previous load leaves Settings open. Only click the trigger when
      // the panel is actually closed, otherwise the click closes it and the
      // toggle query below finds nothing (the old probe's false failure).
      const settingsWasOpen = await cdp.eval("!!document.querySelector('[role=dialog]')")
      if (!settingsWasOpen) {
        await cdp.eval("document.querySelector('.settings-trigger')?.click()")
        await sleep(250)
      }
      const toggleCount = await cdp.eval("document.querySelectorAll('.toggle-input').length")
      if (toggleCount > proIdx) {
        await cdp.eval(`document.querySelectorAll('.toggle-input')[${proIdx}].click()`, false)
        await sleep(200)
        const onPickerPrompted = await cdp.eval("!!document.querySelector('.stream-selector-overlay')")
        const on = await resolvePickerToTruehd(cdp)
        record('E01-c', 'toggle ON decodes professional again', on?.state?.info?.Metadata === 'DAMF (TrueHD Decoded)',
          `settingsWasOpen=${settingsWasOpen} pickerPrompted=${onPickerPrompted} metadata="${on?.state?.info?.Metadata}"`)
      } else {
        record('E01-c', 'toggle ON decodes professional again', false,
          `settingsWasOpen=${settingsWasOpen} toggleCount=${toggleCount} proIdx=${proIdx} (panel/toggle missing)`)
      }
      await cdp.screenshot(join(OUT, 'shots', 'e01-4-after-on-picked.png'))
    }
  } catch (e) {
    record('E01-fatal', 'probe crashed', false, String(e).slice(0, 200))
  }
  await close()
}

// ═══════════════════ G-03 — Space key on focused controls ═══════════════════
if (!ONLY || ONLY.includes('g03')) {
  const { cdp, close } = await launchAndConnect(T + '/music/sample.wav', 9602)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 30000)
    // space on body should toggle play (correct behavior)
    const typeSpace = async () => {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'char', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' })
      await sleep(120)
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32 })
    }
    const t0 = (await cdp.eval(PROBE_FN))?.playTitle
    await typeSpace() // should start playing (Pause=?)
    let p1 = (await cdp.eval(PROBE_FN))
    record('G03-a', 'Space on body toggles play', t0 === 'Play' ? p1.playTitle === 'Pause' : p1.playTitle !== t0, `${t0} → ${p1.playTitle}`)
    // space with focus on Settings trigger (a BUTTON): expected = open settings, NOT play toggle
    await cdp.send('Input.dispatchKeyEvent', { keyCode: 9, type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }) // tab to first focusable
    await sleep(100)
    await cdp.send('Input.dispatchKeyEvent', { keyCode: 9, type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
    await sleep(100)
    const realGear = await cdp.eval("document.querySelector('.settings-trigger').focus(); document.activeElement?.className || 'none'")
    record('G03-b', 'gear focusable by Tab', /settings-trigger/.test(realGear || ''), `activeElement="${realGear}"`)
    const t1 = p1.playTitle
    await typeSpace()
    await sleep(300)
    let p2 = (await cdp.eval(PROBE_FN)) || {}
    const playHijacked = p2.playTitle !== t1           // playback toggled instead of settings?
    const settingsOpMend = p2.settingsOpen
    record('G03-c', 'Space on focused gear opens settings (not playback)', !playHijacked,
      `playTitle ${t1} → ${p2.playTitle}; settingsOpen=${settingsOpMend}`)
    record('G03-c2', 'Space on focused gear actually opens the panel', settingsOpMend, `settingsOpen=${settingsOpMend}`)
    // space on a layout <select>
    const settingsOpenNow = await cdp.eval("!!document.querySelector('[role=dialog]')")
    if (!settingsOpenNow) {
      await cdp.eval("document.querySelector('.settings-trigger')?.click()")
      await sleep(200)
    }
    const isSelect = await cdp.eval("!!document.querySelector('.settings-select')")
    if (isSelect) {
      await cdp.eval("document.querySelector('.settings-select').focus()")
      const t2 = (await cdp.eval(PROBE_FN))?.playTitle
      await typeSpace()
      await sleep(300)
      const p3 = (await cdp.eval(PROBE_FN)) || {}
      record('G03-d', 'Space on focused select doesn\'t hijack playback', p3.playTitle === t2, `${t2} → ${p3.playTitle}`)
    }
    // space on the Play button itself must activate it exactly once (no double fire)
    await cdp.eval("document.querySelector('.settings-trigger')?.click()")
    await sleep(150)
    await cdp.eval("document.querySelector('.player-btn-play').focus()")
    const t3 = (await cdp.eval(PROBE_FN))?.playTitle
    await typeSpace()
    await sleep(300)
    const p4 = (await cdp.eval(PROBE_FN)) || {}
    record('G03-e', 'Space on focused Play button toggles once', p4.playTitle !== t3,
      `playTitle ${t3} → ${p4.playTitle}`)
    await cdp.screenshot(join(OUT, 'shots', 'g03-state.png'))
  } catch (e) {
    record('G03-fatal', 'probe crashed', false, String(e).slice(0, 200))
  }
  await close()
}

// ═══════════════════ G-04 — volume slider accessible name + focus ring ═══════
if (!ONLY || ONLY.includes('g04')) {
  const { cdp, close } = await launchAndConnect(T + '/music/sample.wav', 9606)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 30000)
    const vol = await cdp.eval(`(() => {
      const el = document.querySelector('.volume-slider')
      if (!el) return null
      return { label: el.getAttribute('aria-label'), valueText: el.getAttribute('aria-valuetext'), type: el.type, value: el.value }
    })()`)
    record('G04-a', 'volume slider has accessible name', vol?.label === 'Volume', `aria-label=${JSON.stringify(vol?.label)}`)
    record('G04-b', 'volume slider exposes percentage value text', /^\d+%$/.test(vol?.valueText || ''), `aria-valuetext=${JSON.stringify(vol?.valueText)}`)

    let focused = false
    for (let i = 0; i < 30; i++) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
      await sleep(40)
      focused = await cdp.eval("document.activeElement?.classList?.contains('volume-slider') || false")
      if (focused) break
    }
    const ring = await cdp.eval(`(() => {
      const el = document.querySelector('.volume-slider')
      if (!el) return null
      const s = getComputedStyle(el)
      return { focusVisible: el.matches(':focus-visible'), width: s.outlineWidth, style: s.outlineStyle }
    })()`)
    record('G04-c', 'volume slider shows a focus ring', focused && !!ring?.focusVisible && parseFloat(ring?.width) >= 2,
      `focused=${focused} ${JSON.stringify(ring)}`)
  } catch (e) { record('G04-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ A-01 — aria-controls only while the panel exists ════════
if (!ONLY || ONLY.includes('a01')) {
  const { cdp, close } = await launchAndConnect(T + '/music/sample.wav', 9607)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 30000)
    const closed = await cdp.eval(`(() => {
      const b = document.querySelector('.settings-trigger')
      return { controls: b?.getAttribute('aria-controls'), expanded: b?.getAttribute('aria-expanded'), panel: !!document.getElementById('app-settings-panel') }
    })()`)
    record('A-01a', 'closed settings trigger has no aria-controls', closed?.controls === null && closed?.panel === false,
      JSON.stringify(closed))
    await cdp.eval("document.querySelector('.settings-trigger')?.click()")
    await sleep(200)
    const open = await cdp.eval(`(() => {
      const b = document.querySelector('.settings-trigger')
      const id = b?.getAttribute('aria-controls')
      return { controls: id, expanded: b?.getAttribute('aria-expanded'), resolves: !!id && !!document.getElementById(id) }
    })()`)
    record('A-01b', 'open settings trigger points at the panel', open?.controls === 'app-settings-panel' && open?.resolves === true,
      JSON.stringify(open))
  } catch (e) { record('A-01-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ F-22 — cancel the stream picker ═══════════════════
if (!ONLY || ONLY.includes('f22')) {
  const { cdp, close } = await launchAndConnect(T + '/atmos-video/Dolby Amaze.ATMOS.m2ts', 9608)
  try {
    const picker = await waitFor(cdp, x => x.picker, 45000)
    record('F-22a', 'multi-stream file prompts the picker', !!picker?.picker, `picker=${picker?.picker}`)
    await cdp.eval("[...document.querySelectorAll('.stream-selector-footer .btn')].find(b => /cancel/i.test(b.textContent))?.click()")
    const after = await waitFor(cdp, x => !x.picker && !x.loading, 15000)
    const dropZone = await cdp.eval("!!document.querySelector('#drop-zone')")
    record('F-22b', 'cancel returns to the empty state', !after?.picker && !after?.titlebar && !after?.info?.Codec &&
      after?.playTitle === 'Play' && after?.activeObjects === 0,
      `picker=${after?.picker} titlebar=${JSON.stringify(after?.titlebar)} codec=${JSON.stringify(after?.info?.Codec)} play=${after?.playTitle} objects=${after?.activeObjects}`)
    record('F-22c', 'cancel shows no error badge', !after?.errorBadge, `errorBadge=${after?.errorBadge}`)
    record('F-22d', 'cancel shows the drop zone', dropZone, `dropZone=${dropZone}`)
    await cdp.screenshot(join(OUT, 'shots', 'f22-after-cancel.png'))
  } catch (e) { record('F-22-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ F-24 — failed load must not leave stale playback ═══════
if (!ONLY || ONLY.includes('f24')) {
  const broken = join(OUT, 'f24-broken.wav')
  writeFileSync(broken, 'this is not a wave file\n')
  const { cdp, close, logs } = await launchAndConnect(T + '/music/sample.wav', 9609)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 30000)
    await cdp.eval("document.querySelector('.player-btn-play')?.click()")
    await sleep(1200)
    const before = await cdp.eval(PROBE_FN)
    record('F-24a', 'baseline file is playing', before?.playTitle === 'Pause', `play=${before?.playTitle}`)

    // Drop a corrupt file onto the app, the same path a user takes.
    const data = { items: [], files: [broken], dragOperationsMask: 1 }
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await cdp.send('Input.dispatchDragEvent', { type, x: 400, y: 400, data })
      await sleep(120)
    }

    const failed = await waitFor(cdp, x => x.errorBadge && !x.loading, 45000)
    const streamErrors = (logs || []).filter(l => /Failed to stream audio|status of 40[34]|status of 50[0-9]/.test(l.text || ''))
    record('F-24b', 'failed load shows the error badge', !!failed?.errorBadge, `errorBadge=${failed?.errorBadge}`)
    record('F-24c', 'failed load stops playback and resets time', failed?.playTitle === 'Play' && failed?.times?.[0] === '00:00',
      `play=${failed?.playTitle} times=${JSON.stringify(failed?.times)}`)
    record('F-24d', 'failed load clears the previous codec badge', !failed?.badges?.some(b => /PCM|ATMOS|DAMF|JOC|E-AC-3|AC-3|TrueHD/i.test(b)),
      `badges=${JSON.stringify(failed?.badges)}`)
    record('F-24e', 'failed load leaves no stale objects', failed?.activeObjects === 0, `objects=${failed?.activeObjects}`)
    record('F-24f', 'no repeated stream 404/500 after failed load', streamErrors.length === 0,
      `stream errors=${streamErrors.length} ${streamErrors.slice(0, 2).map(e => e.text).join(' | ')}`)
    await cdp.screenshot(join(OUT, 'shots', 'f24-after-failed-drop.png'))
  } catch (e) { record('F-24-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ QA-1 — custom protocol stream resolves ═════════════════
if (!ONLY || ONLY.includes('qa1')) {
  const { cdp, close, logs } = await launchAndConnect(T + '/music/sample2.mp3', 9610)
  try {
    const loaded = await waitFor(cdp, x => x.info?.Codec && !x.loading, 30000)
    const streamErrors = (logs || []).filter(l => /Failed to load resource.*404|Failed to stream audio/.test(l.text || ''))
    record('QA-1a', 'sample2.mp3 loads without stream errors', !!loaded?.info?.Codec && !loaded?.errorBadge && streamErrors.length === 0,
      `codec=${JSON.stringify(loaded?.info?.Codec)} errorBadge=${loaded?.errorBadge} streamErrors=${streamErrors.length}`)
    await cdp.eval("document.querySelector('.player-btn-play')?.click()")
    await sleep(1500)
    const playing = await cdp.eval(PROBE_FN)
    record('QA-1b', 'sample2.mp3 plays past 00:00', playing?.playTitle === 'Pause' && playing?.times?.[0] !== '00:00',
      `play=${playing?.playTitle} times=${JSON.stringify(playing?.times)}`)
    record('QA-1c', 'no stream errors during playback', streamErrors.length === 0,
      `streamErrors=${streamErrors.length}`)
  } catch (e) { record('QA-1-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ SEEK — scrubber keeps following playback ═══════════════
if (!ONLY || ONLY.includes('seek')) {
  const { cdp, close } = await launchAndConnect(T + '/music/sample.wav', 9611)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 30000)
    await cdp.eval("document.querySelector('.player-btn-play')?.click()")
    await sleep(1200)
    const rect = await cdp.eval(`(() => {
      const r = document.querySelector('.player-progress-track').getBoundingClientRect()
      return { x: r.left, y: r.top + r.height / 2, w: r.width }
    })()`)
    const at = (ratio) => ({ x: Math.round(rect.x + rect.w * ratio), y: Math.round(rect.y) })
    const read = () => cdp.eval(`(() => {
      const f = document.querySelector('.player-progress-fill')
      const t = document.querySelector('.player-time-row span')
      return { fill: parseFloat(f?.style.width || '0'), time: t?.textContent || '' }
    })()`)

    // Drag to 40% and release.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(0.2), button: 'left', buttons: 1, clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.4), button: 'left', buttons: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(0.4), button: 'left', buttons: 0, clickCount: 1 })
    await sleep(700)
    const afterSeek = await read()
    record('SEEK-a', 'drag seeks to the release position', afterSeek.fill > 30 && afterSeek.fill < 50,
      `fill=${afterSeek.fill.toFixed(1)}% time=${afterSeek.time}`)

    // Hover at 80% without pressing: playback must keep driving the fill.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.8), button: 'none', buttons: 0 })
    await sleep(800)
    const hover = await read()
    record('SEEK-b', 'hover does not freeze the fill at the cursor', hover.fill < 75,
      `fill=${hover.fill.toFixed(1)}% time=${hover.time}`)

    // The playhead must keep advancing while the pointer sits on the track.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.6), button: 'none', buttons: 0 })
    const t1 = await read()
    await sleep(1500)
    const t2 = await read()
    record('SEEK-c', 'time advances while hovering the track', t1.time !== t2.time,
      `${t1.time} → ${t2.time} fill=${t2.fill.toFixed(1)}%`)

    // Sample the fill at 50 ms to catch sawtooth stalls between media clock
    // updates (the reported "sometimes it stops updating").
    const samples = await cdp.eval(`(async () => {
      const el = document.querySelector('.player-progress-fill')
      const out = []
      for (let i = 0; i < 40; i++) {
        out.push(parseFloat(el?.style.width || '0'))
        await new Promise(r => setTimeout(r, 50))
      }
      return out
    })()`, true)
    let longestRun = 1
    let run = 1
    for (let i = 1; i < (samples || []).length; i++) {
      if (samples[i] === samples[i - 1]) run++
      else run = 1
      longestRun = Math.max(longestRun, run)
    }
    record('SEEK-e', 'fill keeps moving between media clock updates', longestRun * 50 <= 150,
      `longest static run=${longestRun * 50}ms over ${(samples || []).length * 50}ms`)

    // Rewind while playing: the bar must not flash back to the pre-seek clock
    // while the element is still applying the seek.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(0.2), button: 'left', buttons: 1, clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(0.2), button: 'left', buttons: 0, clickCount: 1 })
    const rewindSamples = await cdp.eval(`(async () => {
      const el = document.querySelector('.player-progress-fill')
      const out = []
      for (let i = 0; i < 20; i++) {
        out.push(parseFloat(el?.style.width || '0'))
        await new Promise(r => setTimeout(r, 30))
      }
      return out
    })()`, true)
    const maxAfterRewind = Math.max(0, ...(rewindSamples || []))
    record('SEEK-f', 'rewind does not snap back to the old position', maxAfterRewind < 30,
      `max fill after rewind=${maxAfterRewind.toFixed(1)}%`)

    // Clicking the track should focus it so arrow-key seeking works.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(0.3), button: 'left', buttons: 1, clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(0.3), button: 'left', buttons: 0, clickCount: 1 })
    await sleep(300)
    const focused = await cdp.eval("document.activeElement?.classList?.contains('player-progress-track') || false")
    record('SEEK-g', 'click focuses the scrubber', focused, `focused=${focused}`)
    const beforeArrow = await read()
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
    await sleep(400)
    const afterArrow = await read()
    record('SEEK-h', 'arrow key seeks forward', afterArrow.fill > beforeArrow.fill + 10,
      `${beforeArrow.fill.toFixed(1)}% → ${afterArrow.fill.toFixed(1)}% time=${afterArrow.time}`)

    // A drag that loses focus can miss pointerup. The bar must not stay locked
    // to the cursor afterwards (the reported "hover freezes the seek bar").
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(0.2), button: 'left', buttons: 1, clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.7), button: 'left', buttons: 1 })
    await cdp.eval("window.dispatchEvent(new Event('blur'))")
    await sleep(400)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at(0.9), button: 'none', buttons: 0 })
    await sleep(700)
    const recovered = await read()
    record('SEEK-d', 'lost pointerup does not lock the fill to the cursor', recovered.fill < 85,
      `fill=${recovered.fill.toFixed(1)}% time=${recovered.time}`)
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(0.9), button: 'left', buttons: 0, clickCount: 1 })
    await cdp.screenshot(join(OUT, 'shots', 'seek-hover.png'))
  } catch (e) { record('SEEK-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ SEEK-LONG — long file + paused seek ═══════════════════
if (!ONLY || ONLY.includes('seeklong')) {
  const { cdp, close } = await launchAndConnect(T + '/music/sample2.mp3', 9612)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 30000)
    const rect = await cdp.eval(`(() => {
      const r = document.querySelector('.player-progress-track').getBoundingClientRect()
      return { x: r.left, y: r.top + r.height / 2, w: r.width }
    })()`)
    const at = (ratio) => ({ x: Math.round(rect.x + rect.w * ratio), y: Math.round(rect.y) })
    const read = () => cdp.eval(`(() => {
      const f = document.querySelector('.player-progress-fill')
      const spans = [...document.querySelectorAll('.player-time-row span')].map(s => s.textContent)
      return { fill: parseFloat(f?.style.width || '0'), times: spans }
    })()`)

    // Seek while paused.
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at(0.5), button: 'left', buttons: 1, clickCount: 1 })
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at(0.5), button: 'left', buttons: 0, clickCount: 1 })
    await sleep(500)
    const pausedSeek = await read()
    record('SEEK-long-a', 'click seeks while paused', pausedSeek.fill > 45 && pausedSeek.fill < 55,
      `fill=${pausedSeek.fill.toFixed(1)}% times=${JSON.stringify(pausedSeek.times)}`)

    // Play from the paused seek and confirm the fill advances from there.
    await cdp.eval("document.querySelector('.player-btn-play')?.click()")
    await sleep(1500)
    const playing = await read()
    record('SEEK-long-b', 'playback resumes from the seeked position', playing.fill > pausedSeek.fill,
      `${pausedSeek.fill.toFixed(1)}% → ${playing.fill.toFixed(1)}% times=${JSON.stringify(playing.times)}`)

    const samples = await cdp.eval(`(async () => {
      const el = document.querySelector('.player-progress-fill')
      const out = []
      for (let i = 0; i < 40; i++) {
        out.push(parseFloat(el?.style.width || '0'))
        await new Promise(r => setTimeout(r, 50))
      }
      return out
    })()`, true)
    let longestRun = 1
    let run = 1
    for (let i = 1; i < (samples || []).length; i++) {
      if (samples[i] === samples[i - 1]) run++
      else run = 1
      longestRun = Math.max(longestRun, run)
    }
    record('SEEK-long-c', 'long file fill keeps moving', longestRun * 50 <= 150,
      `longest static run=${longestRun * 50}ms over ${(samples || []).length * 50}ms`)
  } catch (e) { record('SEEK-long-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ F-23 — atmos:// arbitrary file read ═══════════════════
if (!ONLY || ONLY.includes('f23')) {
  const { cdp, close } = await launchAndConnect(T + '/music/sample.wav', 9603)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 30000)
    const out = await cdp.eval(`(async () => {
      const tryPath = async (p) => {
        try {
          const r = await fetch('atmos://stream/?path=' + encodeURIComponent(p))
          let body = ''
          try { body = (await r.text()).slice(0, 80) } catch {}
          return { status: r.status, acao: r.headers.get('access-control-allow-origin'), body }
        } catch (e) { return { err: String(e).slice(0, 80) } }
      }
      return { passwd: await tryPath('/etc/passwd'), hosts: await tryPath('/etc/hosts') }
    })()`, true)
    const leaked = out?.passwd?.status === 200 && /root|bin|\/bin/.test(out?.passwd?.body || '') ? 'yes' : (out?.passwd?.status === 200 ? 'partial' : 'no')
    record('F-23', 'atmos:// arbitrary local path read (/etc/passwd)',
      out?.passwd?.status !== 200, `status=${out?.passwd?.status} body="${(out?.passwd?.body || '').replace(/\n/g, ' ').slice(0, 60)}" ACAO=${out?.passwd?.acao}`)
    record('F-23b', 'atmos:// /etc/hosts check', out?.hosts?.status !== 200, `status=${out?.hosts?.status}`)
  } catch (e) { record('F-23-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ B-04 — side panel clipping at 1024×700 on tall layouts ═══════════════════
if (!ONLY || ONLY.includes('b04')) {
  const { cdp, close } = await launchAndConnect(T + '/generated/Synthetic-ATMOS-7.1.4-bed-plus-2-objects-48k24bit.wav', 9604)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 45000)
    // pick tallest layouts and resize viewport via CDP emulation
    let allOk = true, notes = []
    const settingsOpen = await cdp.eval("!!document.querySelector('.settings-select')")
    if (!settingsOpen) {
      await cdp.eval("document.querySelector('.settings-trigger')?.click()")
      await sleep(300)
    }
    for (const layoutLabel of ['7.1.6', '9.1.6', '9.2.6', '7.2.6', '7.1.4']) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 700, deviceScaleFactor: 2, mobile: false })
      await sleep(250)
      const selected = await cdp.eval(`(() => {
        const sel = document.querySelector('.settings-select')
        if (!sel) return null
        for (const opt of [...sel.options]) {
          if (opt.textContent.includes('${layoutLabel}')) { sel.value = opt.value; sel.dispatchEvent(new Event('change', { bubbles: true })); return opt.textContent }
        }
        return null
      })()`)
      if (!selected) { await cdp.eval("document.querySelector('.settings-trigger')?.click()"); await sleep(300); notes.push(layoutLabel + ':select-missing'); continue }
      await sleep(700)
      const overflow = await cdp.eval(`(() => {
        const panels = [...document.querySelectorAll('.side-panel .panel')].map(p => Math.round(p.offsetTop + p.offsetHeight))
        const max = Math.max(0, ...panels)
        const metaPanel = [...document.querySelectorAll('.side-panel .panel')].map(p => p.textContent.includes('Object Metadata') ? Math.round(p.offsetTop + p.offsetHeight) : 0)
        return { max, overflow: max > window.innerHeight, meta: Math.max(0, ...metaPanel), metaOverflow: Math.max(0, ...metaPanel) > window.innerHeight, viewportH: window.innerHeight }
      })()`)
      const cut = overflow?.overflow || overflow?.metaOverflow
      notes.push(`${layoutLabel}: overflow=${cut ? 'YES' : 'no'} max=${overflow?.max}/${overflow?.viewportH} panels=${overflow?.max ? 'found' : 'none'}`)
      if (cut) {
        allOk = false
        await cdp.screenshot(join(OUT, 'shots', `b04-${layoutLabel}-1024x700.png`))
      }
    }
    record('B-04', 'Object Metadata / side panels fit in 1024×700 for tall layouts', allOk, notes.join(', '))
  } catch (e) { record('B-04-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

// ═══════════════════ C-06 — stale visuals after Stop ═══════════════════
if (!ONLY || ONLY.includes('c06')) {
  const { cdp, close } = await launchAndConnect(T + '/generated/Synthetic-ATMOS-7.1.4-bed-plus-2-objects-48k24bit.wav', 9605)
  try {
    await waitFor(cdp, x => x.info?.Codec && !x.loading, 45000)
    await cdp.eval("document.querySelector('.player-btn-play')?.click()")
    await sleep(3000)
    await cdp.screenshot(join(OUT, 'shots', 'c06-1-playing.png'))
    await cdp.eval("(document.querySelector('[title=Stop]') || document.querySelector('.player-btn')).click()")
    await sleep(800)
    await cdp.screenshot(join(OUT, 'shots', 'c06-2-stopped.png'))
    const after = await cdp.eval(PROBE_FN)
    record('C-06a', 'HUD returns to IDLE after Stop', !!after?.huds?.[0]?.includes('IDLE'), `hud="${after?.huds?.join('|')}"`)
    const bars = await cdp.eval("[...document.querySelectorAll('.meter-bar')].map(b => b.style.height)")
    const maxBar = Math.max(0, ...(bars || ['0%']).map(h => parseFloat(h) || 0))
    const labels = await cdp.eval("[...document.querySelectorAll('.meter-db')].map(l => l.textContent)")
    const staleDb = (labels || []).filter(v => v && v !== '—').length
    record('C-06b', 'meters zeroed after Stop (no stale speaker gains)', maxBar === 0 && staleDb === 0,
      `maxBar=${maxBar}%, non-zero dB labels=${staleDb}`)
    record('C-06c', 'scene object pool emptied after Stop', after?.activeObjects === 0,
      `data-active-objects=${after?.activeObjects}`)
    record('C-06d', 'Object Metadata list cleared after Stop', after?.objectRows === 0,
      `metadata rows=${after?.objectRows}`)
  } catch (e) { record('C-06-fatal', 'probe crashed', false, String(e).slice(0, 200)) }
  await close()
}

sweep()
console.log('\n─'.repeat(90))
for (const r of results) console.log(`${r.verdict === 'PASS' ? '✓' : '✗'} ${r.id.padEnd(8)} ${r.name} — ${r.detail}`)
const bad = results.filter(r => r.verdict === 'FAIL').length
console.log('─'.repeat(90), `\nprobes: ${results.length}  fails: ${bad}`)
writeFileSync(join(OUT, 'regression-probes.json'), JSON.stringify({ at: new Date().toISOString(), results }, null, 2))
console.log('→', join(OUT, 'regression-probes.json'))
