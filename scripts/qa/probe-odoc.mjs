#!/usr/bin/env node
// Verify macOS odoc (open -a) delivery works for OPENABLE_EXTS-passing and non-passing files.
import { spawn } from 'node:child_process'
import { execSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const APP = ROOT + '/node_modules/electron/dist/Electron.app'
const PORT = 9451
const FILE = process.argv[2]

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const electron = spawn(execSync('which electron | cat').toString().trim() || ROOT + '/node_modules/.bin/electron', [], {})
const proc = spawn(ROOT + '/node_modules/.bin/electron', [ROOT, `--remote-debugging-port=${PORT}`], { cwd: ROOT, stdio: 'ignore' })
await sleep(4000)
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = targets.find(t => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const events = new Map()
ws.onmessage = (m) => {
  const d = JSON.parse(m.data)
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d.result); pending.delete(d.id) }
  else if (d.method) { (events.get(d.method) || []).forEach(f => f(d.params)) }
  else if (d.method === undefined) {}
}
const send = (method, params) => new Promise(r => { id++; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })) })
const evalIn = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true })).result?.value
const on = (m, f) => { if (!events.has(m)) events.set(m, []); events.get(m).push(f) }
await new Promise(r => { ws.onopen = r })
on('Runtime.consoleAPICalled', (p) => console.log('[renderer]', p.type, (p.args || []).map(a => a.value ?? a.description).join(' ').slice(0, 200)))

await send('Runtime.enable', {})
// wait for shell
for (let i = 0; i < 30; i++) {
  if (await evalIn("!!document.querySelector('.theater-view')")) break
  await sleep(200)
}
console.log('app shell ready. now delivering file via open -a…')
execSync(`/usr/bin/open -a "${APP}" "${FILE}"`, { stdio: 'inherit' })
await sleep(8000)
const state = await evalIn(`(() => ({
  title: document.querySelector('.titlebar-filename')?.textContent || null,
  picker: !!document.querySelector('.stream-selector-overlay'),
  pickerItems: [...document.querySelectorAll('.stream-item')].map(b => b.textContent.trim()),
  info: !!document.querySelector('.file-info-grid'),
  loading: !!document.querySelector('.loading-indicator'),
  error: !!document.querySelector('.badge-warning')
}))()`)
console.log('state:', JSON.stringify(state))
proc.kill('SIGTERM')
await sleep(500)
proc.kill('SIGKILL')
