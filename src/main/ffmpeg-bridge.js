import { spawn, execFile } from 'child_process'
import { mkdirSync } from 'fs'
import { join, extname } from 'path'
import { app } from 'electron'
import { tmpdir } from 'os'
import { randomUUID } from 'crypto'
import { resolveBinary } from './bin-resolve'

// Binary locations: newest working candidate wins (bundled static vs system).
// See bin-resolve.js — this survives the old failure mode where a broken
// bundled binary degraded to a bare 'ffprobe' that Finder-launched apps
// cannot resolve (sparse PATH → spawn ENOENT on every file open).
const ffmpegPath = resolveBinary('ffmpeg', { isPackaged: app.isPackaged })
const ffprobePath = resolveBinary('ffprobe', { isPackaged: app.isPackaged })

/**
 * Run ffprobe and return JSON stream/format info
 */
export async function analyzeFile(filePath) {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      '-show_entries', 'stream=index,codec_name,codec_long_name,codec_tag_string,codec_type,channels,channel_layout,sample_rate,sample_fmt,bits_per_raw_sample,bit_rate,duration,profile,tags',
      filePath
    ]
    execFile(ffprobePath, args, { maxBuffer: 1024 * 1024 * 10 }, (err, stdout, stderr) => {
      if (err) {
        const hint = /-86|EBADARCH|bad CPU/i.test(err.message)
          ? ' (ffprobe binary is the wrong CPU arch — install Rosetta or a native ffprobe, e.g. `brew install ffmpeg`, then restart)'
          : ''
        return reject(new Error(`ffprobe error: ${err.message}${hint}`))
      }
      try {
        const info = JSON.parse(stdout)
        // Detect Atmos indicators
        const audioStreams = (info.streams || []).filter(s => s.codec_type === 'audio')
        const result = {
          format: info.format,
          audioStreams: audioStreams.map(s => ({
            index: s.index,
            codec: s.codec_name,
            codecLong: s.codec_long_name,
            codecTag: s.codec_tag_string || '',
            profile: s.profile || '',
            channels: s.channels,
            channelLayout: s.channel_layout || '',
            sampleRate: parseInt(s.sample_rate) || 48000,
            sampleFmt: s.sample_fmt || '',
            bitsPerSample: parseInt(s.bits_per_raw_sample) || 0,
            bitRate: parseInt(s.bit_rate) || 0,
            duration: parseFloat(s.duration) || parseFloat(info.format?.duration) || 0,
            isAtmos: detectAtmos(s),
            isEAC3: s.codec_name === 'eac3',
            isTrueHD: s.codec_name === 'truehd',
            isAC3: s.codec_name === 'ac3',
            isAC4: s.codec_name === 'ac4',
            isPCM: s.codec_name?.startsWith('pcm_'),
            title: s.tags?.title || '',
            language: s.tags?.language || ''
          }))
        }
        resolve(result)
      } catch (parseErr) {
        reject(new Error(`Failed to parse ffprobe output: ${parseErr.message}`))
      }
    })
  })
}

export function detectAtmos(stream) {
  const codec = stream.codec_name || ''
  const profile = (stream.profile || '').toLowerCase()
  const codecLong = (stream.codec_long_name || '').toLowerCase()
  // FFmpeg labels a stream as Atmos only when its parser actually sees the
  // object extension — "Dolby Digital Plus + Dolby Atmos" / "Dolby TrueHD +
  // Dolby Atmos". This is the reliable pre-parse signal.
  if (codecLong.includes('atmos') || profile.includes('atmos')) return true
  // AC4 usually implies Atmos
  if (codec === 'ac4') return true
  // Deliberately no channel-count / codec-tag / bitrate heuristics: plain
  // 7.1 DD+ and non-Atmos TrueHD 7.1 share those properties, and flagging
  // them produced a misleading "E-AC-3 (Parse Fallback)" Atmos warning for
  // channel-based content. The JOC/DAMF parsers are the ground truth — when
  // a stream has object metadata, App.jsx upgrades the badge on parse
  // success even if this pre-hint missed it.
  return false
}

/**
 * Read the duration of a produced file with ffprobe. Raw bitstreams (e.g.
 * `.thd`/`.mlp`) report no duration themselves, but the decoded WAV they
 * produce does — that value is what the seek bar needs.
 */
export function probeDuration(filePath) {
  return new Promise((resolve) => {
    const args = [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_entries', 'format=duration:stream=duration',
      '-select_streams', 'a:0',
      filePath
    ]
    execFile(ffprobePath, args, { maxBuffer: 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve(0)
      try {
        const info = JSON.parse(stdout)
        resolve(
          parseFloat(info.format?.duration) ||
          parseFloat(info.streams?.[0]?.duration) ||
          0
        )
      } catch {
        resolve(0)
      }
    })
  })
}

/**
 * Decode audio to multi-channel PCM WAV using FFmpeg.
 *
 * For high-channel-count sources (ADM BWF, DAMF .atmos, TrueHD CAF) with
 * non-standard layouts, FFmpeg's automatic channel rematrix (SWR) fails with
 * "Input channel layout X is invalid or unsupported". In that case we select
 * channels by index with a `pan` filter, which bypasses SWR's rematrix.
 * (`-map_channel` did this too, but FFmpeg 8 removed it — since this app
 * prefers the newest working FFmpeg on the machine, it must not rely on it.)
 */
export function decodeAudio(inputPath, options = {}) {
  const {
    streamIndex = 0,
    sampleRate = 48000,
    channels = 8,
    sourceChannels = null  // actual channel count in the source (if known)
  } = options

  const outputDir = join(tmpdir(), `atmos-viz-${randomUUID()}`)
  const outputPath = join(outputDir, 'decoded.wav')

  // How many output channels we want (never more than 8 for browser compat)
  const outChannels = Math.min(channels, 8)

  // Explicit channel-by-index selection (first N channels, no rematrix).
  const panExpr = `pan=${outChannels}c|${Array.from({ length: outChannels }, (_, ch) => `c${ch}=c${ch}`).join('|')}`
  const explicitArgs = [
    '-filter_complex', `[0:${streamIndex}]${panExpr}[out]`,
    '-map', '[out]',
    '-c:a', 'pcm_s16le',
    '-ar', String(sampleRate)
  ]
  // Standard path — FFmpeg handles the downmix (works for ≤8ch sources).
  const standardArgs = [
    '-map', `0:${streamIndex}`,
    '-c:a', 'pcm_s16le',
    '-ac', String(outChannels),
    '-ar', String(sampleRate)
  ]

  const needsExplicitMap = sourceChannels !== null && sourceChannels > outChannels
  // High-channel sources try index selection first; everything else prefers
  // the normal downmix and only falls back to index selection.
  const attempts = needsExplicitMap
    ? [['explicit channel selection', explicitArgs], ['standard downmix', standardArgs]]
    : [['standard downmix', standardArgs], ['explicit channel selection', explicitArgs]]

  const runAttempt = (args) => new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ['-y', '-i', inputPath, ...args, outputPath])
    let stderr = ''
    proc.stderr.on('data', (data) => { stderr += data.toString() })
    proc.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`FFmpeg decode failed (code ${code}): ${stderr.slice(-500)}`))
    })
    proc.on('error', reject)
  })

  return (async () => {
    mkdirSync(outputDir, { recursive: true })

    let lastError = null
    for (const [label, args] of attempts) {
      try {
        await runAttempt(args)
        const duration = await probeDuration(outputPath)
        return { outputPath, outputDir, channelCount: outChannels, duration }
      } catch (err) {
        lastError = err
        console.warn(`[ffmpeg] ${label} failed:`, err.message.slice(0, 200))
      }
    }

    throw lastError || new Error('FFmpeg decode failed')
  })()
}

/**
 * Extract raw codec bitstream for metadata parsing
 */
export function extractBitstream(inputPath, options = {}) {
  const { streamIndex = 0, codecRawFileExt = '.eac3' } = options
  const ext = codecRawFileExt
  const outputDir = join(tmpdir(), `atmos-viz-${randomUUID()}`)
  const outputPath = join(outputDir, `raw${ext}`)

  return new Promise((resolve, reject) => {
    const { mkdirSync } = require('fs')
    mkdirSync(outputDir, { recursive: true })

    const args = [
      '-y',
      '-i', inputPath,
      '-map', `0:${streamIndex}`,
      '-c:a', 'copy',
      outputPath
    ]

    const proc = spawn(ffmpegPath, args)
    let stderr = ''

    proc.stderr.on('data', (data) => { stderr += data.toString() })
    proc.on('close', (code) => {
      if (code === 0) {
        resolve({ outputPath, outputDir })
      } else {
        reject(new Error(`FFmpeg bitstream extraction failed (code ${code}): ${stderr.slice(-500)}`))
      }
    })
    proc.on('error', (err) => reject(err))
  })
}

/**
 * Extract raw TrueHD bitstream from an MKV/MKA container.
 * truehdd requires a raw .thd stream, not a container.
 */
export function extractTrueHDStream(inputPath, options = {}) {
  const { streamIndex = 0 } = options
  const outputDir = join(tmpdir(), `atmos-viz-${randomUUID()}`)
  const outputPath = join(outputDir, 'raw.thd')

  return new Promise((resolve, reject) => {
    const { mkdirSync } = require('fs')
    mkdirSync(outputDir, { recursive: true })

    const args = [
      '-y',
      '-i', inputPath,
      '-map', `0:${streamIndex}`,
      '-c:a', 'copy',
      '-f', 'truehd',
      outputPath
    ]

    const proc = spawn(ffmpegPath, args)
    let stderr = ''

    proc.stderr.on('data', (data) => { stderr += data.toString() })
    proc.on('close', (code) => {
      if (code === 0) {
        resolve({ outputPath, outputDir })
      } else {
        reject(new Error(`FFmpeg TrueHD extraction failed (code ${code}): ${stderr.slice(-500)}`))
      }
    })
    proc.on('error', (err) => reject(err))
  })
}

/**
 * Read only the 'axml' RIFF chunk from a WAV/BW64 file.
 * This avoids loading multi-GB audio data into memory just to extract ADM XML.
 */
export async function readAXMLChunk(filePath) {
  const { open } = require('fs/promises')
  let fh

  try {
    fh = await open(filePath, 'r')

    // Read RIFF header (12 bytes)
    const headerBuf = Buffer.alloc(12)
    await fh.read(headerBuf, 0, 12, 0)

    const magic = headerBuf.toString('ascii', 0, 4)
    if (magic !== 'RIFF' && magic !== 'RF64' && magic !== 'BW64') {
      return null  // Not a WAV file
    }

    let offset = 12
    const stat = await fh.stat()
    const fileSize = stat.size

    // Scan RIFF chunks for 'axml'
    const chunkHeaderBuf = Buffer.alloc(8)
    while (offset < fileSize - 8) {
      await fh.read(chunkHeaderBuf, 0, 8, offset)
      const chunkId = chunkHeaderBuf.toString('ascii', 0, 4)
      const chunkSize = chunkHeaderBuf.readUInt32LE(4)

      if (chunkId === 'axml') {
        // Read just the XML chunk
        const xmlBuf = Buffer.alloc(chunkSize)
        await fh.read(xmlBuf, 0, chunkSize, offset + 8)
        return xmlBuf.toString('utf-8')
      }

      // Skip to next chunk (pad to even boundary)
      offset += 8 + chunkSize
      if (chunkSize % 2 !== 0) offset++
    }

    return null  // No axml chunk found
  } catch (err) {
    console.error('Failed to read axml chunk:', err)
    return null
  } finally {
    if (fh) await fh.close()
  }
}

/**
 * Generate waveform data from audio file
 */
export function generateWaveform(inputPath, options = {}) {
  const { width = 1000 } = options
  const outputDir = join(tmpdir(), `atmos-viz-${randomUUID()}`)
  const outputPath = join(outputDir, 'waveform.json')

  return new Promise((resolve, reject) => {
    const { mkdirSync } = require('fs')
    mkdirSync(outputDir, { recursive: true })

    // Use ffmpeg to extract amplitude envelope
    const args = [
      '-y',
      '-i', inputPath,
      '-filter_complex', `[0:a]aformat=sample_fmts=s16:channel_layouts=mono,compand=gain=-6,showwavespic=s=${width}x100:colors=00ffd5[wav]`,
      '-map', '[wav]',
      '-frames:v', '1',
      join(outputDir, 'wave.png')
    ]

    const proc = spawn(ffmpegPath, args)
    proc.on('close', () => {
      // Simple fallback: just return success even if waveform generation fails
      resolve({ outputDir })
    })
    proc.on('error', () => resolve({ outputDir }))
  })
}

/**
 * Cleanup temporary directories created during decoding/extraction
 */
export async function cleanupTempDir(dirPath) {
  const { rm } = require('fs/promises')
  try {
    // Safety check: ensure we only delete directories in the temp path that we likely created
    if (dirPath && (dirPath.includes('atmos-viz') || dirPath.includes('truehd-decode'))) {
      await rm(dirPath, { recursive: true, force: true })
    }
  } catch (err) {
    console.error('Failed to cleanup temp dir:', err)
  }
}

export async function cleanupAllTempDirs() {
  const { readdir, rm } = require('fs/promises')
  const osTmp = tmpdir()
  try {
    const files = await readdir(osTmp)
    for (const file of files) {
      if (file.startsWith('atmos-viz-') || file.startsWith('truehd-decode-')) {
        await rm(join(osTmp, file), { recursive: true, force: true }).catch(() => {})
      }
    }
  } catch (err) {
    console.error('Failed to cleanup global temp dirs:', err)
  }
}
