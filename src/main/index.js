import { app, BrowserWindow, protocol } from 'electron'
import { createReadStream, existsSync } from 'fs'
import { stat } from 'fs/promises'
import { Readable } from 'stream'
import { join, extname } from 'path'
import { tmpdir } from 'os'
import { setupIpcHandlers } from './ipc-handlers'
import { cleanupAllTempDirs } from './ffmpeg-bridge'
import { OPENABLE_EXTENSIONS } from './supported-formats'
import { parseByteRange } from './byte-range'

// Must be registered before app is ready
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'atmos',
    privileges: {
      secure: true,
      standard: true,
      supportFetchAPI: true,
      bypassCSP: true,
      stream: true,
      corsEnabled: true
    }
  }
])

let mainWindow = null

// Extensions accepted for OS-open / CLI arguments. The Open dialog uses the
// same shared list, and drag & drop bypasses it entirely (ffprobe decides from
// content). See supported-formats.js.
const OPENABLE_EXTS = OPENABLE_EXTENSIONS

let pendingOpenPath = null

function isOpenableFile(p) {
  if (!p || typeof p !== 'string' || p.startsWith('-')) return false
  const lower = p.toLowerCase()
  return existsSync(p) && OPENABLE_EXTS.some((ext) => lower.endsWith(`.${ext}`))
}

// Deliver an OS-requested file to the renderer (double-click, Open With,
// `open <file> -a`, CLI argument). Before the window exists, park it.
function dispatchOpenFile(filePath) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
    mainWindow.webContents.send('app:open-file', filePath)
  } else {
    pendingOpenPath = filePath
  }
}

// macOS double-click / Open With. Registered before ready — the event can
// arrive during launch, before any window exists (hence pendingOpenPath).
app.on('open-file', (event, filePath) => {
  event.preventDefault()
  dispatchOpenFile(filePath)
})

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 1200,
    minHeight: 800,
    backgroundColor: '#0a0a0f',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 15, y: 15 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webSecurity: true 
    }
  })

  mainWindow.setTitle('Dolby Atmos Theater Visualizer')

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  if (process.env.NODE_ENV === 'development') {
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  }
}

// Only files this app produced may be streamed to the renderer. Everything
// played goes through a temp decode/extract directory, so there is no reason
// to expose arbitrary absolute paths (the old handler happily served
// /etc/passwd).
const TEMP_STREAM_PREFIXES = [
  join(tmpdir(), 'atmos-viz-'),
  join(tmpdir(), 'truehd-decode-')
]

function isAllowedStreamPath(filePath) {
  return TEMP_STREAM_PREFIXES.some((prefix) => filePath.startsWith(prefix))
}

const CONTENT_TYPES = {
  '.wav': 'audio/wav',
  '.w64': 'audio/wav',
  '.rf64': 'audio/wav',
  '.bw64': 'audio/wav',
  '.caf': 'audio/x-caf',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.ac3': 'audio/ac3',
  '.eac3': 'audio/eac3',
  '.ec3': 'audio/eac3',
  '.thd': 'audio/truehd',
  '.truehd': 'audio/truehd',
  '.mlp': 'audio/mlp'
}

function contentTypeFor(filePath) {
  return CONTENT_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream'
}

function streamFile (filePath, options) {
  if (options.method === 'HEAD') return null
  return Readable.toWeb(createReadStream(filePath, options.range))
}

app.whenReady().then(async () => {
  protocol.handle('atmos', async (request) => {
    try {
      const url = new URL(request.url)
      let filePath = url.searchParams.get('path')

      if (!filePath) return new Response('No path provided', { status: 400 })

      // Handle Windows pathing issues (removing leading slash from /C:/...)
      if (process.platform === 'win32' && filePath.startsWith('/')) {
        filePath = filePath.slice(1)
      }

      if (!isAllowedStreamPath(filePath)) {
        return new Response('Forbidden', { status: 403 })
      }

      const info = await stat(filePath).catch(() => null)
      if (!info || !info.isFile()) {
        return new Response('Not found', { status: 404 })
      }

      const size = info.size
      const headers = {
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
        'Cache-Control': 'no-store',
        'Content-Type': contentTypeFor(filePath)
      }

      // Byte-range support is what lets the <audio> element know the real
      // duration and seek without downloading the whole decoded file first.
      const range = parseByteRange(request.headers.get('Range'), size)
      if (!range) {
        if (request.headers.get('Range')) {
          return new Response(null, {
            status: 416,
            headers: { ...headers, 'Content-Range': `bytes */${size}` }
          })
        }
        return new Response(streamFile(filePath, { method: request.method }), {
          status: 200,
          headers: { ...headers, 'Content-Length': String(size) }
        })
      }

      const length = range.end - range.start + 1
      return new Response(streamFile(filePath, { method: request.method, range }), {
        status: 206,
        headers: {
          ...headers,
          'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
          'Content-Length': String(length)
        }
      })
    } catch (err) {
      console.error('Protocol error:', err)
      return new Response('Protocol Error', { status: 500 })
    }
  })

  // Garbage collect any leftover temp files from crashed sessions
  await cleanupAllTempDirs()

  setupIpcHandlers()
  createWindow()

  // CLI / cold-start file argument. `open-file` above takes precedence when
  // the OS delivers the path as an event instead of an argument.
  if (!pendingOpenPath) {
    const argvFile = process.argv.find(isOpenableFile)
    if (argvFile) pendingOpenPath = argvFile
  }
  if (pendingOpenPath && mainWindow && !mainWindow.isDestroyed()) {
    const pending = pendingOpenPath
    pendingOpenPath = null
    mainWindow.webContents.once('did-finish-load', () => dispatchOpenFile(pending))
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Cleanup massive temporary files when the app closes.
// The async cleanup runs once, then a normal quit is allowed to proceed so the
// regular shutdown ordering (window teardown, session flush) is not skipped by
// a forced app.exit().
let shutdownCleanupDone = false

app.on('before-quit', async (e) => {
  if (shutdownCleanupDone) return
  e.preventDefault()
  shutdownCleanupDone = true
  try {
    await cleanupAllTempDirs()
  } catch (err) {
    console.error('Failed to clean temp dirs on quit:', err)
  }
  app.quit()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})