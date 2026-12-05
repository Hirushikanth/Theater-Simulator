import React, { useState, useRef, useCallback, useEffect } from 'react'
import Header from './components/Header'
import TheaterView from './components/TheaterView'
import ChannelMeters from './components/ChannelMeters'
import MetadataPanel from './components/MetadataPanel'
import FileInfo from './components/FileInfo'
import AudioPlayer from './components/AudioPlayer'
import StreamSelector from './components/StreamSelector'
import { AudioEngine } from './engine/audio-engine'
import { VBAPRenderer } from './engine/vbap-renderer'
import { EAC3Parser } from './parsers/eac3-parser'
import { ADMParser } from './parsers/adm-parser'
import { DAMFParser } from './parsers/damf-parser'
import { SpatialSimulator } from './engine/spatial-simulator'
import { VUMeterEngine } from './engine/vu-meter-engine'
import { DEFAULT_LAYOUT_ID, getLayout, isLayoutId } from './utils/layouts'
import { getFileExtension, getFileName } from './utils/helpers'

const audioEngine = new AudioEngine()
const vbapRenderer = new VBAPRenderer()
const vuMeterEngine = new VUMeterEngine(audioEngine, vbapRenderer)

const STREAM_SELECTION_CANCELLED = 'STREAM_SELECTION_CANCELLED'
const LAYOUT_STORAGE_KEY = 'atmos.theaterLayout'
const SMOOTH_MOTION_STORAGE_KEY = 'atmos.smoothObjectMotion'

function readStoredLayoutId () {
  try {
    const stored = window.localStorage.getItem(LAYOUT_STORAGE_KEY)
    if (isLayoutId(stored)) return stored
  } catch {}
  return DEFAULT_LAYOUT_ID
}

function readStoredSmoothMotion () {
  try {
    const stored = window.localStorage.getItem(SMOOTH_MOTION_STORAGE_KEY)
    if (stored === 'true') return true
    if (stored === 'false') return false
  } catch {}
  return true
}

const INTERACTIVE_SELECTOR = [
  'input',
  'textarea',
  'select',
  'button',
  'a[href]',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="slider"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="combobox"]',
  '[role="menuitem"]',
  '[role="option"]'
].join(',')

/**
 * True when Space/Enter belongs to the focused control rather than the
 * window-level play/pause shortcut. Checks the event target and its ancestors
 * so a click on a child of a button or select still counts.
 */
function isInteractiveTarget (target) {
  if (!(target instanceof Element)) return false
  return !!target.closest(INTERACTIVE_SELECTOR)
}

export default function App() {
  const [fileInfo, setFileInfo] = useState(null)
  const [fileName, setFileName] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [isPlaying, setIsPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(0.8)
  const [objects, setObjects] = useState([])
  const [speakerGains, setSpeakerGains] = useState(new Map())
  const [metadataSource, setMetadataSource] = useState(null)
  const [error, setError] = useState(null)
  const [streamPickerStreams, setStreamPickerStreams] = useState(null)

  const [enableSyntheticUpmix, setEnableSyntheticUpmix] = useState(false)
  const [useProfessionalDecoder, setUseProfessionalDecoder] = useState(true)
  const [smoothObjectMotion, setSmoothObjectMotion] = useState(readStoredSmoothMotion)
  const [layoutId, setLayoutId] = useState(readStoredLayoutId)

  const layout = getLayout(layoutId)

  const metadataParserRef = useRef(null)
  const rafRef            = useRef(null)
  const lastObjectsRef    = useRef([])    // identity-compare guard to skip redundant React state updates
  const theaterViewRef    = useRef(null)  // imperative handle to TheaterScene — bypasses React
  const lastRawTimeRef    = useRef(0)     // smooth playhead sync baseline
  const lastSyncTimeRef   = useRef(0)     // high-res timestamp of the sync baseline
  const seekTargetRef     = useRef(null)  // in-flight seek target, while element.seeking
  const smoothMotionRef   = useRef(smoothObjectMotion)

  // Track the active temp dirs so we don't delete them while playing!
  const activeTempDirsRef  = useRef([])
  const streamSelectionRef = useRef(null)
  // Latest loadFile for the OS open-file subscription below (avoids a stale closure)
  const loadFileRef = useRef(null)
  // Every load gets a generation token; only the newest one may commit state.
  const loadTokenRef      = useRef(0)
  // Whether the file being replaced was playing (drives auto-resume on switch).
  const wasPlayingRef     = useRef(false)

  const updateLoop = useCallback(() => {
    if (!audioEngine.isPlaying) return

    const rawTime = audioEngine.getCurrentTime()
    const now = performance.now()

    // A seek is asynchronous: the element keeps reporting the old position for
    // a few frames. Hold the playhead on the requested target until the seek
    // lands, otherwise the bar visibly snaps back and then forward.
    let baseTime = rawTime
    if (seekTargetRef.current !== null) {
      if (audioEngine.audioEl?.seeking) {
        baseTime = seekTargetRef.current
      } else {
        seekTargetRef.current = null
      }
    }

    // Align smooth time estimator when the audio playhead moves or seeks
    if (baseTime !== lastRawTimeRef.current) {
      lastRawTimeRef.current = baseTime
      lastSyncTimeRef.current = now
    }

    const elapsed = (now - lastSyncTimeRef.current) / 1000
    // Smoothly estimate current time, limiting the maximum single interpolation
    // step so a stalled media element does not run the playhead away. The cap
    // must stay above the media clock's update interval (some decoders only
    // report currentTime a few times per second), otherwise the bar freezes
    // between updates.
    const time = Math.min(baseTime + Math.min(elapsed, 0.25), audioEngine.duration || 99999)

    if (metadataParserRef.current) {
      const objs = metadataParserRef.current.getObjectsAtTime(time, smoothMotionRef.current)

      // ── FAST PATH (60 fps) ─────────────────────────────────────────────────
      // Drive the Three.js scene directly — no React state, no re-render, no
      // scheduling latency. The ref call is synchronous and completes before
      // the next Three.js animate() tick.
      if (theaterViewRef.current) {
        theaterViewRef.current.updateObjects(objs)
      }

      // Update VBAP gains whenever the keyframe changes and propagate to scene
      if (objs !== lastObjectsRef.current) {
        lastObjectsRef.current = objs

        if (objs.length > 0) {
          const gains = vbapRenderer.calculateSceneGains(objs)
          if (theaterViewRef.current) theaterViewRef.current.updateSpeakerGains(gains)
          vuMeterEngine.setSpeakerGains(gains)
          setObjects(objs)
          setSpeakerGains(gains)
        } else {
          // Objects gone — clear UI
          setObjects([])
        }
      }

      // ── REACT PATH (display refresh rate) ─────────────────────────────────
      // Playhead follows every rAF tick — 60 FPS on a 60 Hz display,
      // matching the device framerate (120 FPS on 120 Hz panels, etc.).
      setCurrentTime(time)
    } else {
      setCurrentTime(rawTime)
    }

    rafRef.current = requestAnimationFrame(updateLoop)
  }, [])

  /**
   * Start playback and every loop that follows it. Shared by the transport
   * button and by auto-resume after switching files.
   */
  const beginPlayback = useCallback(() => {
    // No audio element means a visualization-only load (e.g. DAMF without a
    // companion audio file) or a failed load. Starting the UI loop here would
    // show a false LIVE state and pin the playhead at 0.
    if (!audioEngine.audioEl) return

    lastRawTimeRef.current = audioEngine.getCurrentTime()
    lastSyncTimeRef.current = performance.now()

    const playback = audioEngine.play()
    setIsPlaying(true)
    vuMeterEngine.start()

    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(updateLoop)

    // If the element refuses to play, keep the UI honest.
    if (playback && typeof playback.catch === 'function') {
      playback.catch(() => {
        if (audioEngine.isPlaying) return // a newer play already won
        setIsPlaying(false)
        vuMeterEngine.stop()
        if (rafRef.current) {
          cancelAnimationFrame(rafRef.current)
          rafRef.current = null
        }
      })
    }
  }, [updateLoop])

  /**
   * Stop audio and every visualization loop, and fully release the media
   * element. Must run before any old temp directory is deleted.
   */
  const teardownPlayback = useCallback(() => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    seekTargetRef.current = null
    vuMeterEngine.stop()
    audioEngine.stop()
    audioEngine.cleanupGraph()
    setIsPlaying(false)
  }, [])

  // Apply the selected layout to the panning engine, meters, and (via
  // TheaterView) the 3D speaker array without interrupting playback.
  useEffect(() => {
    const selectedLayout = getLayout(layoutId)

    vbapRenderer.setLayout(selectedLayout)
    vuMeterEngine.setLayout(selectedLayout)

    if (lastObjectsRef.current.length > 0) {
      const gains = vbapRenderer.calculateSceneGains(lastObjectsRef.current)
      setSpeakerGains(gains)
      if (theaterViewRef.current) theaterViewRef.current.updateSpeakerGains(gains)
      vuMeterEngine.setSpeakerGains(gains)
    } else {
      const emptyGains = new Map()
      setSpeakerGains(emptyGains)
      vuMeterEngine.setSpeakerGains(emptyGains)
    }

    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, layoutId)
    } catch {}
  }, [layoutId])

  useEffect(() => {
    smoothMotionRef.current = smoothObjectMotion
    try {
      window.localStorage.setItem(SMOOTH_MOTION_STORAGE_KEY, String(smoothObjectMotion))
    } catch {}
  }, [smoothObjectMotion])

  useEffect(() => {
    audioEngine.onEnded = () => {
      wasPlayingRef.current = false
      setIsPlaying(false)
      // Park the playhead at the true end so the bar reaches 100%.
      setCurrentTime(audioEngine.duration || 0)
      vuMeterEngine.stop()
    }

    // OS-requested file (double-click / Open With / `open -a` / CLI arg)
    const unsubscribeOpenFile = window.atmosAPI?.onOpenFile?.((filePath) => {
      loadFileRef.current?.(filePath)
    })

    return () => {
      unsubscribeOpenFile?.()
      audioEngine.destroy()
      vuMeterEngine.stop()
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      
      // Final cleanup on component unmount
      for (const dir of activeTempDirsRef.current) {
        window.atmosAPI.cleanupTemp(dir)
      }
    }
  }, [])

  /**
   * Track a temp directory for cleanup later. `ctx` scopes it to one load so a
   * superseded load can only delete directories it created itself.
   */
  const trackTempDir = (ctx, dir) => {
    if (!dir) return
    if (!ctx.dirs.includes(dir)) ctx.dirs.push(dir)
    if (!activeTempDirsRef.current.includes(dir)) {
      activeTempDirsRef.current.push(dir)
    }
  }

  /**
   * Delete every directory that belonged to a superseded load. Safe because
   * that load no longer owns a media element.
   */
  const discardLoadDirs = (ctx) => {
    if (!ctx?.dirs?.length) return
    const dirs = ctx.dirs
    ctx.dirs = []
    activeTempDirsRef.current = activeTempDirsRef.current.filter(
      (dir) => !dirs.includes(dir)
    )
    for (const dir of dirs) {
      try {
        const cleanup = window.atmosAPI.cleanupTemp(dir)
        if (cleanup && typeof cleanup.catch === 'function') {
          cleanup.catch(() => {})
        }
      } catch {}
    }
  }

  /**
   * Cleanup all tracked temp directories. Snapshot first so directories added
   * by a newer load during the awaits are never deleted by this pass.
   */
  const cleanupTrackedDirs = async () => {
    const dirs = activeTempDirsRef.current
    activeTempDirsRef.current = []
    for (const dir of dirs) {
      try {
        await window.atmosAPI.cleanupTemp(dir)
      } catch {}
    }
  }

  const promptStreamSelection = useCallback((streams) => {
    return new Promise((resolve, reject) => {
      const entry = {
        resolve: (stream) => {
          if (streamSelectionRef.current === entry) streamSelectionRef.current = null
          resolve(stream)
        },
        reject: (err) => {
          if (streamSelectionRef.current === entry) streamSelectionRef.current = null
          reject(err)
        }
      }
      streamSelectionRef.current = entry
      setStreamPickerStreams(streams)
    })
  }, [])

  /**
   * Supersede an open picker. Without this, the previous loadFile stays
   * suspended forever when the user switches files instead of choosing.
   */
  const cancelPendingStreamSelection = useCallback(() => {
    const pending = streamSelectionRef.current
    streamSelectionRef.current = null
    setStreamPickerStreams(null)
    pending?.reject(new Error(STREAM_SELECTION_CANCELLED))
  }, [])

  const handleStreamSelect = useCallback((stream) => {
    setStreamPickerStreams(null)
    streamSelectionRef.current?.resolve(stream)
  }, [])

  const handleStreamCancel = useCallback(() => {
    cancelPendingStreamSelection()
  }, [cancelPendingStreamSelection])

  const handleFileOpen = useCallback(async () => {
    if (!window.atmosAPI) {
      setError('Native API not available. Please run as Electron app.')
      return
    }

    const filePath = await window.atmosAPI.openFileDialog()
    if (!filePath) return

    // Use the ref so this callback never captures a stale loadFile.
    await loadFileRef.current?.(filePath)
  }, [])

  const loadFile = useCallback(async (filePath, options = {}) => {
    if (!filePath || typeof filePath !== 'string') {
      console.warn('[loadFile] dropped without a file-system path:', filePath)
      setError('That file was dropped without a file-system path — use Open File instead.')
      setIsLoading(false)
      return
    }

    // Claim this load. Any older load still awaiting will see a stale token and
    // must not commit state.
    const ctx = { token: ++loadTokenRef.current, dirs: [] }
    const isCurrent = () => ctx.token === loadTokenRef.current

    // Remember intent so a switch while playing resumes the new file. Keep an
    // earlier intent when loads supersede each other before playback starts.
    wasPlayingRef.current = wasPlayingRef.current || !!audioEngine.isPlaying

    // The previous picker (if any) belongs to the file we are replacing.
    cancelPendingStreamSelection()

    // Tear down BEFORE touching state or files: this releases the old <audio>
    // element so its temp directory can be deleted safely.
    teardownPlayback()

    setIsLoading(true)
    setError(null)
    setObjects([])
    setMetadataSource(null)
    setCurrentTime(0)
    setSpeakerGains(new Map())
    setFileInfo(null)
    setDuration(0)
    metadataParserRef.current = null
    lastObjectsRef.current    = []   // reset so first frame of new file is never skipped
    lastRawTimeRef.current    = 0
    lastSyncTimeRef.current   = 0
    // Clear the scene immediately on new file load
    if (theaterViewRef.current) theaterViewRef.current.updateObjects([])

    try {
      setFileName(getFileName(filePath))

      // Safe now: no media element streams from these directories any more.
      await cleanupTrackedDirs()
      if (!isCurrent()) {
        discardLoadDirs(ctx)
        return
      }

      const ext = getFileExtension(filePath)

      // Route based on file extension
      if (ext === '.atmos') {
        // Standalone .atmos file — DAMF root file with companion files
        await loadAtmosStandalone(ctx, filePath)
      } else {
        // Container or raw file — analyze with ffprobe first
        await loadAnalyzedFile(ctx, filePath, ext, options)
      }

      if (!isCurrent()) {
        discardLoadDirs(ctx)
        return
      }

      setIsLoading(false)

      // Preserve the user's intent across a switch. No audio element means a
      // visualization-only file (e.g. DAMF without companion audio).
      const shouldResume = wasPlayingRef.current
      wasPlayingRef.current = false
      if (shouldResume && audioEngine.audioEl) beginPlayback()
    } catch (err) {
      if (!isCurrent()) {
        discardLoadDirs(ctx)
        return
      }
      wasPlayingRef.current = false
      if (err?.message === STREAM_SELECTION_CANCELLED) {
        // Nothing was loaded and the old file is already torn down — show the
        // empty state instead of keeping the cancelled filename.
        setFileName('')
        setIsLoading(false)
        return
      }
      console.error('Load error:', err)
      setError(err.message)
      setIsLoading(false)
    }
  }, [
    volume,
    enableSyntheticUpmix,
    useProfessionalDecoder,
    beginPlayback,
    teardownPlayback,
    cancelPendingStreamSelection
  ])

  // Keep the OS open-file subscription pointed at the latest loadFile
  loadFileRef.current = loadFile

  /**
   * Load a standalone .atmos file (DAMF root).
   * Looks for companion .atmos.metadata and .atmos.audio files.
   */
  const loadAtmosStandalone = async (ctx, filePath) => {
    const isCurrent = () => ctx.token === loadTokenRef.current
    try {
      // The .atmos file is the root; companion files share the same prefix
      // e.g., myfile.atmos, myfile.atmos.metadata, myfile.atmos.audio
      const metadataPath = `${filePath}.metadata`
      const audioPath = `${filePath}.audio`

      // Read root file
      const rootContent = await window.atmosAPI.readText(filePath)
      if (!isCurrent()) return
      if (!rootContent || rootContent.error) {
        throw new Error('Failed to read .atmos root file')
      }

      // Read metadata file
      const metadataContent = await window.atmosAPI.readText(metadataPath)
      if (!isCurrent()) return
      if (!metadataContent || metadataContent.error) {
        throw new Error('Companion .atmos.metadata file not found')
      }

      // Parse DAMF
      const parser = new DAMFParser()
      const result = parser.parse(rootContent, metadataContent)

      if (result.hasDAMF && result.objects.length > 0) {
        metadataParserRef.current = parser
        setMetadataSource('damf-standalone')

        setFileInfo({
          codec: 'damf',
          codecLong: 'Dolby Atmos Master Format',
          channels: parser.beds.length + parser.objects.length,
          channelLayout: `${parser.beds.length} beds + ${parser.objects.length} objects`,
          sampleRate: parser.sampleRate,
          bitRate: 0,
          duration: parser.duration,
          isAtmos: true,
          format: 'DAMF',
          filePath
        })

        setDuration(parser.duration)
      } else {
        throw new Error('No Atmos object metadata found in .atmos files')
      }

      // Audio: the companion .atmos.audio is a CAF file with all discrete
      // channels (beds + objects = 25+ ch). Fold every channel into a small
      // playable WAV via the binary CAF extractor — no FFmpeg, no re-encode.
      // If the companion file is missing or unreadable, fall back to
      // visualization-only (the previous behaviour).
      try {
        const caf = await window.atmosAPI.extractCafAudio(audioPath, { outChannels: 2 })
        if (caf?.outputDir) trackTempDir(ctx, caf.outputDir)
        if (!isCurrent()) return
        if (caf && !caf.error) {
          const safePath = caf.outputPath.replace(/\\/g, '/')
          const audioUrl = `atmos://stream/?path=${encodeURIComponent(safePath)}`
          const loadResult = await audioEngine.loadAudio(audioUrl, caf.channelCount, parser.duration)
          if (!isCurrent()) return
          setDuration(loadResult.duration || parser.duration)
          audioEngine.setVolume(volume)
        } else {
          console.warn('[DAMF standalone] CAF audio unavailable:', caf?.error || 'no output')
        }
      } catch (cafErr) {
        if (!isCurrent()) return
        console.warn('[DAMF standalone] CAF audio extraction failed:', cafErr?.message || cafErr)
      }
    } catch (err) {
      if (!isCurrent()) return
      console.error('Standalone .atmos load error:', err)
      throw err
    }
  }

  /**
   * Standard load path: analyze with ffprobe, then route by codec.
   */
  const loadAnalyzedFile = async (ctx, filePath, ext, options = {}) => {
    const isCurrent = () => ctx.token === loadTokenRef.current
    // The toggle handler passes the new value explicitly so it is not read
    // from a stale closure while React state is still updating.
    const professionalDecoder = options.useProfessionalDecoder ?? useProfessionalDecoder

    // Step 1: Analyze file
    const analysis = await window.atmosAPI.analyzeFile(filePath)
    if (!isCurrent()) return
    if (analysis.error) throw new Error(analysis.error)

    const streams = analysis.audioStreams
    if (!streams?.length) throw new Error('No audio stream found')

    // Single audio stream (e.g. .m4a + cover art) — no picker needed.
    const audioStream = streams.length === 1 ? streams[0] : await promptStreamSelection(streams)
    if (!isCurrent()) return

    setFileInfo({
      ...audioStream,
      format: analysis.format?.format_name || 'unknown',
      filePath
    })

    // Step 2: Determine codec pipeline
    const isTrueHD = audioStream.isTrueHD
    const isEAC3 = audioStream.isEAC3 || audioStream.isAC3
    // WAV and the broadcast-WAV family can carry ADM XML — the axml chunk
    // check is cheap. The extension only routes metadata, never the decoder.
    const isWav = ['.wav', '.bwf', '.bw64', '.rf64', '.w64'].includes(ext)
    const isADM = isWav

    const decodeOptions = {
      streamIndex: audioStream.index,
      channels: Math.min(audioStream.channels || 8, 8),
      sampleRate: audioStream.sampleRate || 48000,
      sourceChannels: audioStream.channels || 8
    }

    // Step 3: TrueHD object metadata via truehdd. Audio is still decoded by
    // FFmpeg in Step 3b (truehdd's multi-channel CAF has no playable layout).
    let audioUrl = null

    if (isTrueHD && professionalDecoder) {
      audioUrl = await decodeTrueHDFull(ctx, filePath, audioStream)
      if (!isCurrent()) return
    }

    // Step 3b: Decode audio for playback.
    // High-channel PCM WAV (ADM masters) uses the binary extractor because
    // FFmpeg's pan filter tops out at 64 channels. Everything else — including
    // float/ADPCM/A-law WAV variants — goes through FFmpeg, which is the only
    // path that can decode those formats.
    let decodedDuration = 0

    if (!audioUrl) {
      let decodeResult
      // The binary extractor only understands integer PCM. Float (FLT/DBL)
      // WAVs must go through FFmpeg, otherwise the samples are relabelled as
      // integer PCM and play as noise.
      const integerPcm = !audioStream.sampleFmt || /^(u8|s16|s32)$/i.test(audioStream.sampleFmt)
      const highChannelPcmWav =
        isWav && audioStream.isPCM && integerPcm && (audioStream.channels || 0) > 8

      if (highChannelPcmWav) {
        decodeResult = await window.atmosAPI.extractWavChannels(filePath, { outChannels: 8 })
        if (decodeResult?.outputDir) trackTempDir(ctx, decodeResult.outputDir)
        if (!isCurrent()) return

        if (decodeResult?.error) {
          console.warn('[wav] binary extraction failed, falling back to FFmpeg:', decodeResult.error)
          decodeResult = await window.atmosAPI.decodeAudio(filePath, decodeOptions)
          if (decodeResult?.outputDir) trackTempDir(ctx, decodeResult.outputDir)
          if (!isCurrent()) return
        }
      } else {
        decodeResult = await window.atmosAPI.decodeAudio(filePath, decodeOptions)
        if (decodeResult?.outputDir) trackTempDir(ctx, decodeResult.outputDir)
        if (!isCurrent()) return
      }

      if (decodeResult && !decodeResult.error) {
        decodedDuration = decodeResult.duration || 0
        const safePath = decodeResult.outputPath.replace(/\\/g, '/')
        audioUrl = `atmos://stream/?path=${encodeURIComponent(safePath)}`
      } else if (decodeResult?.error) {
        throw new Error(decodeResult.error)
      }
    }

    // Step 4: Load audio into engine. Prefer the container duration, then the
    // duration measured from the decoded file (raw .thd/.mlp report none).
    const playbackDuration = audioStream.duration || decodedDuration || 0
    setDuration(playbackDuration)
    if (!audioStream.duration && playbackDuration) {
      // Raw bitstreams have no container duration; show the decoded length in
      // Stream Info too instead of "N/A".
      setFileInfo((prev) => (prev && !prev.duration ? { ...prev, duration: playbackDuration } : prev))
    }

    if (audioUrl) {
      const loadResult = await audioEngine.loadAudio(
        audioUrl,
        Math.min(audioStream.channels || 8, 8),
        playbackDuration,
        audioStream.channelLayout || ''
      )
      if (!isCurrent()) return
      setDuration(loadResult.duration || playbackDuration)
      audioEngine.setVolume(volume)
    }

    // Step 5: Parse metadata (unless TrueHD already did it in step 3)
    if (!metadataParserRef.current) {
      if (isEAC3) {
        await parseEAC3Metadata(ctx, filePath, audioStream)
        if (!isCurrent()) return
        if (!metadataParserRef.current && audioStream.isAtmos) {
          setMetadataSource('joc-encrypted')
        }
      } else if (isADM) {
        await parseADMMetadata(ctx, filePath)
        if (!isCurrent()) return
      } else if (isTrueHD && !professionalDecoder) {
        if (audioStream.isAtmos) {
          setMetadataSource('mat-encrypted')
        }
      }
    }

    if (!isCurrent()) return

    // Step 6: Fallback
    if (!metadataParserRef.current && enableSyntheticUpmix) {
      metadataParserRef.current = new SpatialSimulator(audioEngine)
      setMetadataSource('synthetic')
    }
  }

  /**
   * Full TrueHD pipeline: truehdd for DAMF metadata, FFmpeg for audio.
   *
   * Architecture:
   *   - truehdd → .atmos.metadata → DAMF parser → object position visualization
   *   - FFmpeg → original file → standard 7.1 PCM → browser playback
   *
   * We do NOT use truehdd's CAF audio for playback. It has 25 discrete channels
   * with non-standard layout that causes FFmpeg rematrix failures. FFmpeg decodes
   * the original TrueHD container reliably to a clean 7.1 WAV.
   *
   * Returns null so loadAnalyzedFile falls through to its FFmpeg audio path (Step 4).
   */
  const decodeTrueHDFull = async (ctx, filePath, audioStream) => {
    const isCurrent = () => ctx.token === loadTokenRef.current
    try {
      const result = await window.atmosAPI.decodeTrueHD(filePath, {
        presentation: 3,
        bedConform: true,
        streamIndex: audioStream.index
      })

      // Track temp dirs immediately, even if this load is stale, so the
      // discard path can remove them.
      if (result?.outputDir) trackTempDir(ctx, result.outputDir)
      if (result?.wavDir) trackTempDir(ctx, result.wavDir)
      if (!isCurrent()) return null

      if (result?.error) {
        console.warn('truehdd decode error:', result.error)
        setMetadataSource('mat-encrypted')
        return null
      }

      // Parse DAMF metadata — this is the sole purpose of truehdd here
      if (result.metadataContent) {
        const parser = new DAMFParser()
        const parsed = parser.parse(result.rootContent, result.metadataContent)

        if (parsed.hasDAMF && parsed.objects.length > 0) {
          metadataParserRef.current = parser
          setMetadataSource('damf')
          console.log(`[TrueHD] DAMF parsed: ${parsed.objects.length} objects, ${parsed.beds.length} beds`)
        } else {
          // DAMF output exists but carries no dynamic objects (bed-only mix).
          // Nothing to visualise — but this is not an encrypted-Atmos failure.
          console.log('[TrueHD] DAMF contains no dynamic objects')
        }
      } else {
        // truehdd produced no .atmos/.atmos.metadata at all: the bitstream has
        // no object metadata (plain TrueHD, e.g. a 7.1 channel check). This is
        // not a parse failure, so it must not be labelled as encrypted Atmos.
        console.log('[TrueHD] No DAMF output — stream carries no Atmos object metadata')
      }

      // Return null — let loadAnalyzedFile handle audio via FFmpeg (Step 4 below)
      return null
    } catch (err) {
      if (!isCurrent()) return null
      console.warn('TrueHD full decode failed:', err)
      setMetadataSource('mat-encrypted')
      return null
    }
  }

  const parseEAC3Metadata = async (ctx, filePath, audioStream) => {
    const isCurrent = () => ctx.token === loadTokenRef.current
    try {
      const bsResult = await window.atmosAPI.extractBitstream(filePath, {
        streamIndex: audioStream.index
      })
      if (!isCurrent()) return
      if (bsResult.error) return

      const bsData = await window.atmosAPI.readBinary(bsResult.outputPath)
      if (!isCurrent()) return
      if (bsData.error) return

      const parser = new EAC3Parser()
      const result = parser.parse(bsData)

      if (result.objects.length > 0) {
        metadataParserRef.current = parser
        setMetadataSource('joc')
        // JOC parse success is ground truth — upgrade fileInfo even when the
        // ffprobe pre-hint missed (e.g. 5.1-ch E-AC-3 with no profile field).
        setFileInfo((prev) => (prev ? { ...prev, isAtmos: true } : prev))
      } else if (result.isAtmos) {
        setMetadataSource('joc-encrypted')
      }
    } catch (err) {
      if (!isCurrent()) return
      console.warn('EAC3 metadata parse failed:', err)
    }
  }

  const parseADMMetadata = async (ctx, filePath) => {
    const isCurrent = () => ctx.token === loadTokenRef.current
    try {
      // Use efficient axml-only reading instead of loading entire file
      const xmlString = await window.atmosAPI.readAXMLChunk(filePath)
      if (!isCurrent()) return

      if (xmlString && !xmlString.error) {
        const parser = new ADMParser()
        const result = parser.parseFromXml(xmlString)

        if (result.hasADM && result.objects.length > 0) {
          metadataParserRef.current = parser
          setMetadataSource('adm')
          console.log(`[ADM] Parsed: ${result.objects.length} objects`)
          return
        }
      }

      // Fallback: try loading the full file (for small files or non-standard containers)
      const wavData = await window.atmosAPI.readBinary(filePath)
      if (!isCurrent()) return
      if (wavData && !wavData.error) {
        const parser = new ADMParser()
        const result = parser.parse(wavData)

        if (result.hasADM && result.objects.length > 0) {
          metadataParserRef.current = parser
          setMetadataSource('adm')
        }
      }
    } catch (err) {
      if (!isCurrent()) return
      console.warn('ADM parse failed:', err)
    }
  }

  const handlePlay = useCallback(() => {
    if (isPlaying) {
      wasPlayingRef.current = false
      audioEngine.pause()
      setIsPlaying(false)
      vuMeterEngine.stop()
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current)
        rafRef.current = null
      }
    } else {
      beginPlayback()
    }
  }, [isPlaying, beginPlayback])

  const handleStop = useCallback(() => {
    wasPlayingRef.current = false
    audioEngine.stop()
    setIsPlaying(false)
    setCurrentTime(0)
    seekTargetRef.current = null
    vuMeterEngine.stop()
    lastObjectsRef.current = []
    setObjects([])
    setSpeakerGains(new Map())
    theaterViewRef.current?.resetVisuals()
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  const syncObjectsAt = useCallback((time, smooth) => {
    const parser = metadataParserRef.current
    if (!parser) return

    const objs = parser.getObjectsAtTime(time, smooth)
    lastObjectsRef.current = objs
    setObjects(objs)

    // Always update the 3D scene directly — works during pause too
    if (theaterViewRef.current) theaterViewRef.current.updateObjects(objs)

    if (objs.length > 0) {
      const gains = vbapRenderer.calculateSceneGains(objs)
      setSpeakerGains(gains)
      if (theaterViewRef.current) theaterViewRef.current.updateSpeakerGains(gains)
      vuMeterEngine.setSpeakerGains(gains)
    } else {
      // Clear ghost glows if scrubbing to an empty section
      const emptyGains = new Map()
      setSpeakerGains(emptyGains)
      if (theaterViewRef.current) theaterViewRef.current.updateSpeakerGains(emptyGains)
      vuMeterEngine.setSpeakerGains(emptyGains)
    }
  }, [])

  const handleSeek = useCallback((time) => {
    seekTargetRef.current = time
    audioEngine.seek(time)
    setCurrentTime(time)
    lastRawTimeRef.current = time
    lastSyncTimeRef.current = performance.now()
    syncObjectsAt(time, smoothMotionRef.current)
  }, [syncObjectsAt])

  const handleToggleSmoothMotion = useCallback((e) => {
    const next = e.target.checked
    smoothMotionRef.current = next
    setSmoothObjectMotion(next)
    if (!isPlaying) syncObjectsAt(audioEngine.getCurrentTime(), next)
  }, [isPlaying, syncObjectsAt])

  const handleVolumeChange = useCallback((val) => {
    setVolume(val)
    audioEngine.setVolume(val)
  }, [])

  const handleLayoutChange = useCallback((event) => {
    const nextLayoutId = event.target.value
    if (isLayoutId(nextLayoutId)) {
      setLayoutId(nextLayoutId)
    }
  }, [])

  const handleDragOver = useCallback((e) => {
    e.preventDefault()
    e.stopPropagation()
  }, [])

  const handleDrop = useCallback((e) => {
    e.preventDefault()
    e.stopPropagation()
    const files = e.dataTransfer?.files
    if (files?.length > 0) {
      const dropped = files[0]
      let filePath = dropped.path
      try {
        filePath = window.atmosAPI?.getFilePath?.(dropped) || filePath
      } catch {}
      console.log('[drop]', { name: dropped.name, path: filePath, size: dropped.size, type: dropped.type })
      if (!filePath || typeof filePath !== 'string') {
        setError('That file was dropped without a file-system path — use Open File instead.')
        return
      }
      loadFile(filePath)
    }
  }, [loadFile])

  const hasFile = !!fileInfo

  const handleToggleSynthetic = useCallback((e) => {
    const isEnabled = e.target.checked
    setEnableSyntheticUpmix(isEnabled)

    if (fileInfo && (!metadataSource || metadataSource.includes('encrypted') || metadataSource === 'synthetic')) {
      if (isEnabled) {
        metadataParserRef.current = new SpatialSimulator(audioEngine)
        setMetadataSource('synthetic')
      } else {
        metadataParserRef.current = null
        lastObjectsRef.current = []
        setObjects([])
        setSpeakerGains(new Map())

        if (fileInfo.isTrueHD && fileInfo.isAtmos) {
          setMetadataSource('mat-encrypted')
        } else if ((fileInfo.isEAC3 || fileInfo.isAC3) && fileInfo.isAtmos) {
          setMetadataSource('joc-encrypted')
        } else {
          setMetadataSource(null)
        }
      }
    }
  }, [fileInfo, metadataSource])

  const handleToggleProfessional = useCallback((e) => {
    const next = e.target.checked
    setUseProfessionalDecoder(next)
    if (fileInfo && fileInfo.isTrueHD && fileInfo.isAtmos) {
      // Pass the new value explicitly — the loadFile closure still sees the
      // previous state value during this render.
      loadFile(fileInfo.filePath, { useProfessionalDecoder: next })
    }
  }, [fileInfo, loadFile])

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.code !== 'Space') return
      if (e.defaultPrevented) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (isInteractiveTarget(e.target)) return
      e.preventDefault()
      handlePlay()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handlePlay])

  return (
    <div className="app-container" onDragOver={handleDragOver} onDrop={handleDrop}>
      <Header
        onOpenFile={handleFileOpen}
        fileName={fileName}
        isLoading={isLoading}
        enableSyntheticUpmix={enableSyntheticUpmix}
        onToggleSynthetic={handleToggleSynthetic}
        useProfessionalDecoder={useProfessionalDecoder}
        onToggleProfessional={handleToggleProfessional}
        smoothObjectMotion={smoothObjectMotion}
        onToggleSmoothMotion={handleToggleSmoothMotion}
        layoutId={layoutId}
        onLayoutChange={handleLayoutChange}
      />

      <div className="main-content">
        <TheaterView
          ref={theaterViewRef}
          objects={objects}
          speakerGains={speakerGains}
          vuMeterEngine={vuMeterEngine}
          metadataSource={metadataSource}
          isPlaying={isPlaying}
          hasFile={hasFile}
          onOpenFile={handleFileOpen}
          layout={layout}
        />
      </div>

      <div className="side-panel">
        <FileInfo fileInfo={fileInfo} metadataSource={metadataSource} error={error} layout={layout} />
        <ChannelMeters vuMeterEngine={vuMeterEngine} isPlaying={isPlaying} layout={layout} />
        <MetadataPanel objects={objects} metadataSource={metadataSource} />
      </div>

      <AudioPlayer
        isPlaying={isPlaying}
        currentTime={currentTime}
        duration={duration}
        volume={volume}
        fileInfo={fileInfo}
        metadataSource={metadataSource}
        objectCount={objects.length}
        onPlay={handlePlay}
        onStop={handleStop}
        onSeek={handleSeek}
        onVolumeChange={handleVolumeChange}
      />

      {streamPickerStreams && (
        <StreamSelector
          streams={streamPickerStreams}
          onSelect={handleStreamSelect}
          onCancel={handleStreamCancel}
        />
      )}
    </div>
  )
}