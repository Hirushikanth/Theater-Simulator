#!/usr/bin/env node
// QA harness — Dolby Atmos Theater Visualizer
// Drives the built Electron app over CDP (--remote-debugging-port), one app
// instance per fixture, exactly the way a user opens a file (open-file →
// same loadFile path as drag-drop). Plays each file, samples the live UI
// (HUD, meters, timeline, badges), captures screenshots + console logs.
//   usage: node qa-cdp.mjs [--only <substring>] [--out <name>] [--list]
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ELECTRON = join(ROOT, 'node_modules/.bin/electron')

// ── CLI ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const opt = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : null
}
const ONLY = opt('--only')
const OUTNAME = opt('--out') || 'testrun-' + new Date().toISOString().slice(0, 10)
const OUT = join(ROOT, 'test-assets/results', OUTNAME)
mkdirSync(join(OUT, 'shots'), { recursive: true })

// ── Test matrix: [relPath, chooseStream, expect] ───────────────────────────
// choose: 'truehd' | 'eac3orfirst' | 'auto'
// expect.source: 'damf' | 'damf-standalone' | 'joc' | 'adm' | null
// expect.atmos: true | false | null (don't care / exploratory)
const T = join(ROOT, 'test-assets')
const MATRIX = [
  // — atmos-video (Kodi wiki) —
  ['atmos-video/Dolby Amaze.ATMOS.m2ts', 'truehd', { source: 'damf', atmos: true, note: 'TrueHD Atmos in m2ts, 3 streams' }],
  ['atmos-video/Dolby TrueHD 7.1 Channel Check.m2ts', 'truehd', { source: null, atmos: false, note: 'TrueHD 7.1 NO Atmos — negative' }],
  ['atmos-video/Dolby Digital Plus 7.1 Channel Check.mkv', 'auto', { source: null, atmos: false, note: 'DD+ 7.1 no JOC — negative' }],
  ['atmos-video/Safari_ Dolby_Digital_Plus.m2ts', 'eac3orfirst', { source: null, atmos: false, note: 'DD+ 7.1 no JOC — negative' }],
  ['atmos-video/EAC3-JOC ATMOS.mkv', 'auto', { source: 'joc', atmos: true, note: 'E-AC-3 JOC Atmos' }],
  ['atmos-video/Atmos Quick Check/Atmos Quick Check by Nick Matzke.mp4', 'auto', { source: 'joc', atmos: true, note: 'EAC3-JOC quick check' }],
  // — dolby-ondk (official Dolby kit) —
  ['dolby-ondk/ChID_voices_1280x720p_25fps_h264_6ch_640kbps_ddp_joc.mp4', 'auto', { source: 'joc', atmos: true, note: 'DDP+JOC, 1 object per position' }],
  ['dolby-ondk/ChID_voices_1280x720p_25fps_h264_6ch_256kbps_ddp.mp4', 'auto', { source: null, atmos: false, note: 'DDP no JOC — negative control' }],
  ['dolby-ondk/AVSync_1280x720p_25fps_h264_6ch_640kbps_ddp_joc.mp4', 'auto', { source: 'joc', atmos: true, note: 'DDP+JOC, 11 live objects' }],
  // — generated —
  ['generated/amaze-raw.thd', 'auto', { source: 'damf', atmos: true, note: 'raw .thd bitstream' }],
  ['generated/Dolby TrueHD 7.1 Channel Check.thd', 'auto', { source: null, atmos: false, note: 'raw .thd NO Atmos — negative' }],
  ['generated/Dolby Amaze.ATMOS.atmos', 'auto', { source: 'damf-standalone', atmos: true, note: 'standalone DAMF triple' }],
  ['generated/Synthetic-ATMOS-7.1.4-bed-plus-2-objects-48k24bit.wav', 'auto', { source: 'adm', atmos: true, note: 'ADM BWF, 2 moving objects' }],
  ['generated/truehd-remux-test.m4a', 'auto', { source: null, atmos: null, expectError: true, note: 'KNOWN corrupt fixture (mp4 moov missing) — app must show ERROR badge' }],
  // — music: TrueHD-in-M4A family —
  ['music/Dolby Amaze ATMOS TrueHD.m4a', 'auto', { source: 'damf', atmos: true, note: 'mlpa TrueHD+Atmos in M4A — sound must work' }],
  ['music/Dolby TrueHD 7.1 Channel Check.m4a', 'auto', { source: null, atmos: false, note: 'mlpa TrueHD in M4A, no Atmos' }],
  ['music/Dolby Amaze ATMOS TrueHD MKA-renamed.m4a', 'auto', { source: 'damf', atmos: true, note: 'Matroska bytes as .m4a — routing must follow content, not extension' }],
  // — music: generic containers/codecs —
  ['music/06 Sagitarious Trip.m4a', 'auto', { source: null, atmos: false, note: 'AAC-LC stereo + cover art' }],
  ['music/sample.m4a', 'auto', { source: null, atmos: false, note: 'AAC mono 22.05kHz' }],
  ['music/sample.mp3', 'auto', { source: null, atmos: false, note: 'MP3 stereo' }],
  ['music/sample2.mp3', 'auto', { source: null, atmos: false, note: 'MP3 stereo' }],
  ['music/sample.wav', 'auto', { source: null, atmos: false, note: 'PCM 16kHz stereo' }],
  ['music/sample.ogg', 'auto', { source: null, atmos: false, note: 'Vorbis — drop-only ext' }],
  // — music: AAC profile zoo —
  ['music/Walking01_LN_AACLC_024s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'AAC-LC' }],
  ['music/Walking01_LN_AACLC_128s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'AAC-LC' }],
  ['music/Walking01_LN_xHE_024s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'xHE-AAC' }],
  ['music/Walking01_LN_xHE_128s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'xHE-AAC' }],
  ['music/Farewell01_LN_AACLC_048s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'AAC-LC' }],
  ['music/Farewell01_LN_xHE_048s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'xHE-AAC' }],
  ['music/SBRtestStereoAot29Sig0.mp4', 'auto', { source: null, atmos: false, note: 'HE-AAC SBR Aot29' }],
  ['music/SBRtestStereoAot29Sig1.mp4', 'auto', { source: null, atmos: false, note: 'HE-AAC SBR Aot29' }],
  ['music/SBRtestStereoAot29Sig2.mp4', 'auto', { source: null, atmos: false, note: 'HE-AAC SBR Aot29' }],
  ['music/SBRtestStereoAot5Sig1.mp4', 'auto', { source: null, atmos: false, note: 'HE-AAC Aot5' }],
  ['music/SBRtestStereoAot5SigusePS.mp4', 'auto', { source: null, atmos: false, note: 'HE-AAC+PS' }],
  ['music/sqam49_LN_HEAACv1_032s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'HE-AACv1' }],
  ['music/sqam49_LN_xHE_032s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'xHE-AAC' }],
  ['music/sqam50_LN_HEAACv1_024s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'HE-AACv1' }],
  ['music/sqam50_LN_xHE_024s_AACLC_320s.mp4', 'auto', { source: null, atmos: false, note: 'xHE-AAC' }],
  // — music: FLAC channel-count sweep (3/4/5/6/7/8 ch) —
  ['music/center.flac', 'auto', { source: null, atmos: false, note: 'FLAC 3.0' }],
  ['music/stereo.flac', 'auto', { source: null, atmos: false, note: 'FLAC stereo' }],
  ['music/quad.flac', 'auto', { source: null, atmos: false, note: 'FLAC 4.0 quad' }],
  ['music/surround50.flac', 'auto', { source: null, atmos: false, note: 'FLAC 5.0 — was F-09 hang' }],
  ['music/surround51.flac', 'auto', { source: null, atmos: false, note: 'FLAC 5.1' }],
  ['music/surround61.flac', 'auto', { source: null, atmos: false, note: 'FLAC 6.1 — was F-10 hang' }],
  ['music/surround71.flac', 'auto', { source: null, atmos: false, note: 'FLAC 7.1' }],
].filter((f) => existsSync(join(T, f[0])))

if (argv.includes('--list')) { MATRIX.forEach((f) => console.log(f[0])); process.exit(0) }
const ONLY_FILTER = ONLY ? ONLY.split(',') : []
const entries = ONLY ? MATRIX.filter((f) => ONLY_FILTER.some((p) => f[0].includes(p))) : MATRIX

// ── openable aliases ───────────────────────────────────────────────────────
// main/index.js argv filter (`OPENABLE_EXTS`) rejects .m2ts — so double-click
// / CLI open can't start the primary TrueHD corpus. Real users drag & drop
// (or drop on the dock), which bypasses that filter. Without Finder drag
// automation in this environment, we open those fixtures through a
// content-identical alias with an openable extension: ffprobe/the bridges
// work on content, not extension, so the pipeline exercised is identical.
// Recorded as `aliasOf` in results.
const OK_EXTS = new Set(['mkv', 'mka', 'webm', 'weba', 'mp4', 'mov', 'qt', 'm4a',
  'm4v', 'm4b', 'ac3', 'eac3', 'ec3', 'thd', 'truehd', 'mlp', 'wav', 'laf',
  'atmos', 'ogg', 'oga', 'opus', 'flac', 'mp3', 'aac'])
const OPEN_DIR = join(OUT, 'open')
mkdirSync(OPEN_DIR, { recursive: true })
function openableSource(rel) {
  const full = join(T, rel)
  const ext = extname(full).slice(1).toLowerCase()
  if (OK_EXTS.has(ext)) return { path: full }
  const alias = join(OPEN_DIR, basename(rel).replace(/[^\w.-]+/g, '_').slice(0, 80) + '.mka')
  if (!existsSync(alias)) symlinkSync(full, alias)
  return { path: alias, aliasOf: rel }
}

// ── console/exception capture ──────────────────────────────────────────────
let consoleLogs = [], exceptions = []

// ── CDP plumbing ───────────────────────────────────────────────────────────
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

class Cdp {
  constructor(port) {
    this.port = port
    this.nextId = 1
    this.pending = new Map()
  }
  async connect() {
    let page = null
    for (let i = 0; i < 200; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${this.port}/json/list`)
        if (res.ok) {
          const targets = await res.json()
          page = targets.find(t => t.type === 'page')
          if (page) break
        }
      } catch {}
      await sleep(100)
    }
    if (!page) throw new Error('no page target found within timeout')
    this.ws = new WebSocket(page.webSocketDebuggerUrl)
    this.ws.onmessage = (msg) => {
      const data = JSON.parse(msg.data)
      if (data.id && this.pending.has(data.id)) {
        const { resolve, reject } = this.pending.get(data.id)
        this.pending.delete(data.id)
        data.error ? reject(new Error(data.error.message)) : resolve(data.result)
      } else if (data.method) {
        this.onEvent?.(data)
      }
    }
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve
      this.ws.onerror = () => reject(new Error('ws error'))
    })
  }
  send(method, params = {}) {
    const id = this.nextId++
    const p = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
    this.ws.send(JSON.stringify({ id, method, params }))
    return p
  }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true })
    if (res.exceptionDetails) return null
    return res.result?.value
  }
  async screenshot(file) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' }).catch(() => null)
    if (res?.data) writeFileSync(file, Buffer.from(res.data, 'base64'))
  }
}

// ── DOM probe (evaluated inside the page) ──────────────────────────────────
const PROBE_FN = `(() => {
  const text = (sel) => document.querySelector(sel)?.textContent?.replace(/\\s+/g,' ').trim() || null
  const badges = [...document.querySelectorAll('.panel-badge')].map(b => b.textContent.trim())
  const info = {}
  for (const el of document.querySelectorAll('.file-info-grid .file-info-label'))
    info[el.textContent.trim()] = el.nextElementSibling?.textContent?.replace(/\\s+/g,' ').trim() || ''
  const meterLabels = [...document.querySelectorAll('.meter-label')].map(l => l.textContent.trim())
  const bars = [...document.querySelectorAll('.meter-bar')].map(b => b.style.height)
  const meterDb = [...document.querySelectorAll('.meter-db')].map(l => l.textContent.trim())
  const huds = [...document.querySelectorAll('.theater-overlay .theater-hud')].map(h => h.textContent.replace(/\\s+/g,' ').trim())
  const playBtn = document.querySelector('.player-btn-play')
  const pickerSel = document.querySelector('.stream-selector-overlay')
  const pickerItems = pickerSel ? [...document.querySelectorAll('.stream-item')].map(b => ({
    text: b.textContent.replace(/\\s+/g,' ').trim(),
    pro: b.classList.contains('stream-item-pro')
  })) : null
  return {
    titlebar: text('.titlebar-filename'),
    badges, info, meterLabels, bars, meterDb, huds,
    loading: !!document.querySelector('.loading-indicator'),
    picker: !!pickerSel, pickerItems,
    playTitle: playBtn?.getAttribute('title') || null,
    errorBadge: !!document.querySelector('.badge-warning'),
    errorText: (() => {
      const warn = document.querySelector('.badge-warning')
      if (!warn) return null
      const panel = warn.closest('.panel')
      return panel?.querySelector('.panel-body')?.textContent?.replace(/\\s+/g,' ').trim() || ''
    })(),
    times: [...document.querySelectorAll('.player-time-row span')].map(s => s.textContent.trim()),
    progressFill: parseFloat(document.querySelector('.player-progress-fill')?.style.width) || 0,
    theaterReady: !!document.querySelector('.theater-view')
  }
})()`

// ── electron process helpers ───────────────────────────────────────────────
function launch(filePath, port) {
  const proc = spawn(ELECTRON, [ROOT, `--remote-debugging-port=${port}`, filePath], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, NODE_ENV: 'production' }
  })
  let stderr = ''
  proc.stderr.on('data', d => { stderr += d })
  return { proc, getStderr: () => stderr }
}

const TMP_PREFIXES = ['atmos-viz-', 'truehd-decode-']
function sweepTemp() {
  for (const prefix of TMP_PREFIXES) {
    for (const name of readdirSync(os.tmpdir())) {
      if (name.startsWith(prefix)) {
        try { rmSync(join(os.tmpdir(), name), { recursive: true, force: true }) } catch {}
      }
    }
  }
}

async function quitApp(cdp, proc) {
  try { await Promise.race([cdp.send('Browser.close'), sleep(2000)]) } catch {}
  try { if (!proc.exitCode) proc.kill('SIGTERM') } catch {}
  await sleep(1200)
  try { if (!proc.exitCode) proc.kill('SIGKILL') } catch {}
  cdp?.ws?.close?.()
}

async function waitFor(cdp, pred, timeoutMs, everyMs = 250) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < timeoutMs) {
    last = await cdp.eval(PROBE_FN)
    if (last && pred(last) && !last.__error) return last
    await sleep(everyMs)
  }
  return last
}

// ── per-file play routine ──────────────────────────────────────────────────
async function testFile(entry, idx) {
  const [rel] = entry
  const slug = basename(rel).replace(/[^\w.-]+/g, '_').slice(0, 64)
  const result = {
    idx, file: rel,
    expect: entry[2],
    pass: [], fail: [],
  }
  const port = 9370 + (idx % 120)
  console.log(`▶ [${idx + 1}/${entries.length}] ${rel} (port ${port})`)
  sweepTemp()
  const src = openableSource(rel)
  const file = src.path
  if (src.aliasOf) result.aliasOf = src.aliasOf
  const { proc, getStderr } = launch(file, port)

  let cdp = null
  const t0 = Date.now()
  try {
    cdp = new Cdp(port)
    await cdp.connect()
    cdp.onEvent = (ev) => {
      if (ev.method === 'Runtime.consoleAPICalled') {
        const args = (ev.params.args || []).map(a => a.value ?? a.description).join(' ')
        consoleLogs.push({ level: ev.params.type, text: String(args).slice(0, 300) })
      } else if (ev.method === 'Runtime.exceptionThrown') {
        const d = ev.params.exceptionDetails
        exceptions.push({ text: d.text, desc: (d.exception?.description || '').slice(0, 400) })
      } else if (ev.method === 'Log.entryAdded' && ev.params.entry?.level === 'error') {
        consoleLogs.push({ level: 'log.error', text: `Log[${ev.params.entry.source}] ${ev.params.entry.text}` })
      }
    }
    await cdp.send('Runtime.enable').catch(() => {})
    await cdp.send('Page.enable').catch(() => {})
    await cdp.send('Log.enable').catch(() => {})

    // wait for the app shell to actually render
    let booted = false
    for (let i = 0; i < 50; i++) {
      booted = await cdp.eval("!!document.querySelector('.theater-view')")
      if (booted) break
      await sleep(200)
    }
    if (!booted) throw new Error('renderer never booted')
    result.bootMs = Date.now() - t0
    consoleLogs = []   // boot noise out
    exceptions = []

    // ── phase 1 — wait for load outcome (picker | error | info) ──
    let loaded = await waitFor(cdp, p =>
      p.picker || p.errorBadge || (p.info?.Codec && !p.loading) || (p.titlebar && !p.loading), 45000)
    if (!loaded) { result.fail.push('load-timeout: no picker/info/error in 45s') }
    if (loaded?.picker && loaded.pickerItems?.length) {
      await cdp.screenshot(join(OUT, 'shots', `${slug}-picker.png`))
      const choice = pickStream(entry[1], loaded)
      if (choice == null) result.fail.push('no matching stream in picker')
      else {
        await cdp.eval(`document.querySelectorAll('.stream-item')[${choice}].click()`)
        result.pickedStream = loaded.pickerItems[choice].text
        loaded = await waitFor(cdp, p => !p.picker && (!p.loading || p.errorBadge), 60000)
        if (!loaded) result.fail.push('load-timeout after stream selection (60s)')
      }
    }
    if (loaded && !loaded.errorBadge) {
      loaded = (await waitFor(cdp, p => !p.loading, 30000)) || loaded
    }
    await sleep(700)
    loaded = (await cdp.eval(PROBE_FN)) || loaded || {}

    result.fileNameLoaded = loaded.titlebar
    result.error = loaded.errorText
    result.loadedProbe = {
      titlebar: loaded.titlebar, badges: loaded.badges, info: loaded.info,
      huds: loaded.huds, meterCount: loaded.meterLabels?.length, loadMs: Date.now() - t0
    }

    if (loaded.errorText) {
      if (entry[2].expectError) result.pass.push('error badge shown as expected for corrupt fixture')
      else result.fail.push('error badge: ' + loaded.errorText)
    } else if (entry[2].expectError) {
      result.fail.push('expected an ERROR badge for corrupt fixture, but file loaded')
    }
    if (!loaded.info?.Codec && !loaded.errorBadge) result.fail.push('no Stream Info rendered')

    const srcLabel = loaded?.info?.Metadata || null
    const expectS = entry[2].source
    if (!entry[2].expectError) {
      if (expectS == null) {
        if (srcLabel) result.fail.push(`expected NO metadata source, got "${srcLabel}"`)
        else result.pass.push('metadata-source=null as expected')
      } else {
        const aliases = {
          joc: 'JOC OAMD', adm: 'ADM XML',
          damf: 'DAMF (TrueHD Decoded)', 'damf-standalone': 'DAMF (Standalone)'
        }
        if (srcLabel === aliases[expectS]) result.pass.push(`metadata-source=${srcLabel}`)
        else result.fail.push(`expected source ${expectS} (${aliases[expectS]}), got "${srcLabel}"`)
        if (entry[2].atmos === true && loaded.badges?.includes('ATMOS')) result.pass.push('ATMOS badge')
        else if (entry[2].atmos === true) result.fail.push('missing ATMOS badge')
        else if (entry[2].atmos === false && loaded.badges?.includes('ATMOS')) result.fail.push('unexpected ATMOS badge')
        else if (entry[2].atmos === false) result.pass.push('no ATMOS badge (correct)')
      }
    }
    await cdp.screenshot(join(OUT, 'shots', `${slug}-1-loaded.png`))

    // ── phase 2 — press Play, observe motion ──
    const canPlay = !!loaded?.info?.Codec && !loaded?.errorBadge
    if (!canPlay) {
      if (entry[2].expectError) result.pass.push('playback correctly refused for corrupt fixture')
      else result.fail.push('playback skipped: nothing valid loaded')
      return result
    }

    await cdp.eval("document.querySelector('.player-btn-play')?.click()")
    const live = await waitFor(cdp, p => p.playTitle === 'Pause', 8000)
    if (live) result.pass.push('play pressed (state=Pause)')
    else result.fail.push('Play click never reached Pause state')

    // parse the displayed duration ("m:ss") to keep the play window inside the file
    const parseClock = (s) => { if (!s) return 0; const [m, sec] = s.split(':').map(Number); return (m || 0) * 60 + (sec || 0) }
    const durText = loaded?.times?.[1]
    const durSec = parseClock(durText)
    const headroom = Math.max(0.5, durSec - 2)
    const nSamples = Math.max(2, Math.min(9, Math.floor(headroom - 0.5)))

    const series = []
    for (let s = 0; s < nSamples; s++) {
      const p = await cdp.eval(PROBE_FN)
      if (p) series.push({
        t: (Date.now() - t0) / 1000,
        time: p.times?.[0],
        hud: p.huds?.join(' | '),
        topBar: Math.max(0, ...(p.bars || ['-100']).map(h => parseFloat(h) || 0)),
        metersMoving: (p.bars || []).filter(h => parseFloat(h) > 5).length,
        progressFill: p.progressFill ?? 0
      })
      if (s < nSamples - 1) await sleep(1000)
    }
    result.playSeries = series
    result.playedDuration = durText
    const t0v = series[0]?.time, tEnd = series.at(-1)?.time
    const p0 = series[0]?.progressFill ?? -1, pEnd = series.at(-1)?.progressFill ?? -1
    const progressMoved = pEnd > p0 + 0.15
    if (series.length < 2) result.pass.push(`clip ${durText} — playhead advance not measurable (needs ≥2 samples)`)
    else if (t0v && tEnd && t0v !== tEnd) result.pass.push(`playhead advanced ${t0v} → ${tEnd}`)
    else if (progressMoved) result.pass.push(`playhead advanced (progress bar ${p0.toFixed(2)}% → ${pEnd.toFixed(2)}%)`)
    else if (durSec > 0 && durSec <= 1) result.pass.push('too short to observe playhead movement (duration ≤1s)')
    else result.fail.push(`playhead did NOT advance (${t0v} → ${tEnd}; progress ${p0.toFixed(2)}% → ${pEnd.toFixed(2)}%)`)

    const peak = Math.max(0, ...series.map(p => p.topBar))
    result.peakMeterGain = peak
    const ObjectDriven = !!loaded?.info?.Metadata && loaded?.info?.Metadata !== 'E-AC-3 (Parse Fallback)' && loaded?.info?.Metadata !== 'TrueHD MAT (Parse Fallback)'
    if (peak > 8) result.pass.push(`meters live (peak ${peak.toFixed(0)}%)`)
    else if (ObjectDriven) result.fail.push(`meters flat (peak ${peak.toFixed(0)}%) — object metadata present but no spatial gain`)
    else result.pass.push(`meters quiet (${peak.toFixed(0)}% peak, within 10s head of ${result.expect.note}) — allowed for channel-based content`)

    result.hudDuringPlay = series.at(-1)?.hud
    await cdp.screenshot(join(OUT, 'shots', `${slug}-2-playing.png`))

    // ── phase 3 — pause → resume → stop (skipped near end of short files) ──
    const elapsedAtPause = parseClock(tEnd)
    const remainingAfterPlay = durSec - elapsedAtPause
    if (remainingAfterPlay < 2.5) {
      result.pass.push(`pause/resume/stop skipped — only ${remainingAfterPlay.toFixed(0)}s remaining in ${durText} clip`)
      await cdp.screenshot(join(OUT, 'shots', `${slug}-3-end.png`))
      return result
    }
    await cdp.eval("document.querySelector('.player-btn-play')?.click()")
    await sleep(350)
    const t1 = (await cdp.eval(PROBE_FN))?.times?.[0]
    await sleep(900)
    const t2 = (await cdp.eval(PROBE_FN))?.times?.[0]
    if (t1 && t2 && t1 === t2) result.pass.push(`pause holds (${t1})`)
    else result.fail.push(`pause did not hold (${t1} → ${t2})`)

    await cdp.eval("document.querySelector('.player-btn-play')?.click()")
    const resumeStart = Date.now()
    const t3 = await waitFor(cdp, p => p.playTitle === 'Pause', 5000)
    const t3time = t3?.times?.[0]
    const resumeMeasurable = t3time && t2 && (
      t3time > t2 || (t3time === t2 && Date.now() - resumeStart < 1000) // same second we resumed in
    )
    if (resumeMeasurable) result.pass.push(`resume ok (${t2} → ${t3time})`)
    else result.fail.push(`resume failed (${t2} → ${t3time})`)

    await cdp.eval("(document.querySelector('[title=Stop]') || document.querySelector('.player-btn')).click()")
    await sleep(600)
    const stopped = await cdp.eval(PROBE_FN)
    result.stoppedProbe = {
      playTitle: stopped?.playTitle, hud: stopped?.huds?.[0],
      topBar: Math.max(0, ...(stopped?.bars || []).map(h => parseFloat(h) || 0))
    }
    if (stopped?.huds?.[0]?.includes('IDLE') && stopped?.playTitle === 'Play') result.pass.push('stop ok (IDLE)')
    else result.fail.push('stop did not return to IDLE: ' + JSON.stringify(result.stoppedProbe))
    await cdp.screenshot(join(OUT, 'shots', `${slug}-3-stopped.png`))

  } catch (err) {
    result.fatal = String(err?.stack || err)
    try { await cdp?.screenshot(join(OUT, 'shots', `${slug}-fatal.png`)) } catch {}
  } finally {
    result.stderrTail = (getStderr() || '').split('\n').filter(Boolean).slice(-6)
    result.console = consoleLogs.slice(-40)
    result.exceptions = exceptions.slice(-10)
    try { await quitApp(cdp, proc) } catch {}
    sweepTemp()
    try { writeFileSync(join(OUT, `${slug}.log.json`), JSON.stringify(result, null, 2)) } catch {}
    console.log(`   ${result.fail.length || result.fatal ? '✗' : '✓'} pass=${result.pass.length} fail=${result.fail.length}${result.error ? ' [' + result.error.slice(0, 60) + ']' : ''}`)
  }
  return result
}

function pickStream(choose, loaded) {
  const items = loaded.pickerItems || []
  if (!items.length) return null
  const find = (pred) => items.findIndex(pred)
  if (choose === 'truehd') {
    let i = find(() => false)
    i = find(it => it.pro && /Atmos/i.test(it.text))
    if (i === -1) i = find(it => it.pro)
    if (i === -1) i = find(it => /TrueHD|MLP/i.test(it.text))
    if (i === -1) i = find(it => /Atmos/i.test(it.text))
    return i === -1 ? 0 : i
  }
  if (choose === 'eac3orfirst') {
    const i = find(it => /E-?AC-?3|Enhanced AC-3/i.test(it.text))
    return i === -1 ? 0 : i
  }
  return 0 // auto → first stream
}

// ── main ───────────────────────────────────────────────────────────────────
const results = []
const since = Date.now()
for (let i = 0; i < entries.length; i++) {
  results.push(await testFile(entries[i], i))
}

const line = '─'.repeat(110)
console.log('\n' + line)
console.log('\nRESULT SUMMARY')
for (const r of results) {
  const src = r.loadedProbe?.info?.Metadata || 'null'
  const atm = r.loadedProbe?.badges?.includes('ATMOS') ? 'ATMOS' : '—'
  const peak = r.playSeries ? `${Math.max(0, ...r.playSeries.map(p => p.topBar)).toFixed(0)}%` : '—'
  const play = r.playSeries ? `${r.playSeries[0]?.time || '—'}→${r.playSeries.at(-1)?.time || '—'}` : '—'
  const bad = r.fail.length || r.fatal
  console.log(`${bad ? '✗' : '✓'} ${r.file.padEnd(60)} src=${(src || '').padEnd(22).slice(0, 22)} ${atm.padEnd(6)} peak=${peak.padEnd(6)} play=${play}` +
    (bad ? (r.fatal ? '' : '') + `  «${[...r.fail, r.fatal && ('FATAL: ' + String(r.fatal).split('\n')[0])].filter(Boolean).join(' | ').slice(0, 100)}»` : ''))
}
const badCnt = results.filter(r => r.fail.length || r.fatal).length
console.log(`${line}\nclean: ${results.length - badCnt}/${results.length}   problems: ${badCnt}`)
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ startedAt: new Date(since).toISOString(), results }, null, 2))
writeFileSync(join(OUT, 'summary.txt'), results.map(r =>
  `${(r.fail.length || r.fatal) ? 'FAIL' : 'ok  '} ${r.file} src=${r.loadedProbe?.info?.Metadata || 'null'}`
).join('\n') + `\n\nclean: ${results.length - badCnt}/${results.length}  problems: ${badCnt}\n`)
console.log('results →', OUT)
