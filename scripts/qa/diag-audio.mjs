#!/usr/bin/env node
// Live audio-chain diagnostic for one fixture: opens, plays, inspects the
// <audio>/<video> element + atmos:// stream bytes + decoded channel count.
import { spawn } from 'node:child_process'
import { readdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const FILE = process.argv[2]
const PORT = 9472
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

function sweep() {
  for (const pre of ['atmos-viz-', 'truehd-decode-'])
    for (const n of readdirSync(os.tmpdir())) if (n.startsWith(pre)) try { rmSync(join(os.tmpdir(), n), { recursive: true, force: true }) } catch {}
}
sweep()
const proc = spawn(ROOT + '/node_modules/.bin/electron', [ROOT, `--remote-debugging-port=${PORT}`, FILE], { cwd: ROOT, stdio: 'ignore' })

let page = null
for (let i = 0; i < 200; i++) {
  try {
    const t = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
    page = t.find(x => x.type === 'page')
    if (page) break
  } catch {}
  await sleep(100)
}
const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0; const pending = new Map(); const events = new Map()
ws.onmessage = (m) => {
  const d = JSON.parse(m.data)
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id) }
  else if (d.method) (events.get(d.method) || []).forEach(f => f(d.params))
}
const send = (method, params = {}) => new Promise(r => { id++; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
const on = (m, f) => { if (!events.has(m)) events.set(m, []); events.get(m).push(f) }
on('Runtime.consoleAPICalled', (p) => console.log('[con]', (p.args || []).map(a => a.value ?? a.description).join(' ').slice(0, 260)))
on('Runtime.exceptionThrown', (p) => console.log('[EXC]', p.exceptionDetails?.exception?.description?.slice(0, 200) || p.exceptionDetails?.text))
on('Runtime.executionContextCreated', (p) => console.log('[ctx]', p.context?.name, p.context?.id))
on('Inspector.detached', (p) => console.log('[DETACHED]', p.reason))
on('Runtime.targetReloadedAfterCrash', (p) => console.log('[CRASH-RELOAD]'))
await new Promise(r => { ws.onopen = r })
const evalRaw = async (expr) => {
  const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
  if (res?.exceptionDetails) {
    console.log('[evalX]', res.exceptionDetails.exText || res.exceptionDetails.text, '|',
      (res.exceptionDetails.exception?.description || '').slice(0, 160))
    return undefined
  }
  return res?.result?.result?.value
}
const evalIn = evalRaw
console.log('[diag] expression:  evaluate returns Runtime.Evaluate.Result envelope = res.result.{result:{value}}')

for (let i = 0; i < 60; i++) {
  if (await evalIn("!!document.querySelector('.theater-view')")) break
  await sleep(200)
}
// wait loaded
let have = false
for (let i = 0; i < 120; i++) {
  const s = await evalIn(`({
    info: !!document.querySelector('.file-info-grid'),
    playing: document.querySelector('.player-btn-play')?.getAttribute('title')
  })`)
  if (s?.info) { have = true; break }
  await sleep(250)
}
console.log('loaded:', have)
await evalIn("document.querySelector('.player-btn-play').click()")
await sleep(2500)

const diag = await evalIn(`(async () => {
  const el = document.querySelector('audio') || document.querySelector('video')
  const out = {
    tag: el?.tagName, src: el?.src?.slice(0, 120), muted: el?.muted, paused: el?.paused,
    volume: el?.volume, err: el?.error && String(el.error.code),
    decodedBytes: el?.webkitAudioDecodedByteCount, ready: el?.readyState,
    audioTracksApi: typeof el?.audioTracks
  }
  // fetch the atmos stream to prove bytes exist
  try {
    const r = await fetch(el.src)
    const b = await r.arrayBuffer()
    out.streamStatus = r.status
    out.streamBytes = b.byteLength
    // first 64 bytes hex
    const h = [...new Uint8Array(b.slice(0, 48))].map(x => x.toString(16).padStart(2, '0')).join('')
    out.head = h
  } catch (e) { out.streamErr = String(e) }
  // AudioContext state via any live instance we can reach — probe globally
  out.ctxCount = window.__probeAudioCtx?.state || 'unreachable'
  return out
})()`)
console.log('DIAG:', JSON.stringify(diag, null, 1))
await sleep(1500)
const meters = await evalIn(`(()=>({
  bars: [...document.querySelectorAll('.meter-bar')].map(b=>b.style.height),
  dbs: [...document.querySelectorAll('.meter-db')].map(l=>l.textContent)
}))()`)
console.log('METERS:', JSON.stringify(meters))
try { proc.kill('SIGTERM') } catch {}
await sleep(800)
try { proc.kill('SIGKILL') } catch {}
ws.close?.()
sweep()
