/**
 * Audio Engine — Web Audio API graph with per-channel analysis
 *
 * Handles:
 * - Streaming decoded PCM WAV files via HTML5 Audio
 * - Channel splitting for per-channel metering
 * - AnalyserNode per channel for real-time FFT/time-domain data
 * - Playback synchronization for visualization
 */

import { CHANNEL_LAYOUTS } from '../utils/constants'

// Per-role gain when folding a bed onto the stereo output. Kept close to the
// original mix so the local render does not change character.
const STEREO_GAINS = {
  FL: [0.7, 0],
  FR: [0, 0.7],
  C: [0.5, 0.5],
  LFE: [0, 0],
  SL: [0.4, 0],
  SR: [0, 0.4],
  SBL: [0.4, 0],
  SBR: [0, 0.4],
  BC: [0.3, 0.3],
  TFL: [0.25, 0],
  TFR: [0, 0.25],
  TRL: [0.25, 0],
  TRR: [0, 0.25],
  TBL: [0.25, 0],
  TBR: [0, 0.25]
}

export class AudioEngine {
  constructor() {
    this.ctx = null
    this.audioEl = null
    this.source = null
    this.splitter = null
    this.analysers = new Map()
    this.gainNodes = new Map()
    this.masterGain = null

    this.isPlaying = false
    this.duration = 0
    this.channelCount = 0
    this.channelLayout = ''
    this.onTimeUpdate = null
    this.onEnded = null
    this._rafId = null
    this._pendingLoadReject = null

    // Pre-allocated buffer to avoid GC churn at 60fps
    this.sharedBuffer = new Float32Array(2048)
    this.levelsMap = new Map()
  }

  /**
   * Initialize the AudioContext
   */
  async init() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ sampleRate: 48000 })
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume()
    }
    return this.ctx
  }

  /**
   * Load streaming audio via URL instead of RAM Buffer
   * @param {string} url - The atmos:// URL mapped to the WAV file
   * @param {number} knownChannelCount - Channels from ffprobe
   * @param {number} knownDuration - Duration from ffprobe
   */
  async loadAudio(url, knownChannelCount, knownDuration, knownLayout = '') {
    await this.init()

    // Order matters: stop() must run while audioEl still exists, then
    // cleanupGraph() releases the element before a new one replaces it.
    this.stop()
    this.cleanupGraph()

    this.channelCount = knownChannelCount || 8
    this.channelLayout = knownLayout || ''
    this.duration = Number.isFinite(knownDuration) && knownDuration > 0 ? knownDuration : 0

    // Capture the element for THIS load. Handlers only ever touch `el`, never
    // the mutable this.audioEl, so a late canplay from a superseded load can
    // neither build a graph on the wrong element nor resolve the wrong caller.
    const el = new Audio()
    this.audioEl = el
    el.crossOrigin = 'anonymous'
    el.preload = 'auto'

    return new Promise((resolve, reject) => {
      let settled = false

      const onCanPlay = () => {
        if (this.audioEl !== el) {
          settle(reject, new Error('Audio load superseded by a newer request'))
          return
        }
        try {
          // Keep the finest duration available: the decoded file's own
          // duration when the media element can report it, otherwise the value
          // supplied by ffprobe/the decoded output.
          if (Number.isFinite(el.duration) && el.duration > 0) {
            this.duration = el.duration
          }
          this.setupGraph(el)
          // Keep error/ended listeners alive for the lifetime of this element
          // so a mid-playback stream failure still stops the UI.
          settle(resolve, {
            duration: this.duration,
            channelCount: this.channelCount,
            sampleRate: this.ctx.sampleRate
          }, { keepEnded: true, keepError: true })
        } catch (err) {
          // setupGraph failures must settle the promise, otherwise App.jsx
          // stays in "Decoding..." forever.
          settle(reject, err)
        }
      }

      const onError = () => {
        if (!settled) {
          console.error('Audio element error:', el.error)
          settle(reject, new Error('Failed to stream audio file via custom protocol.'))
          return
        }
        // Failure after the load resolved (stream mid-playback): ignore stale
        // elements, otherwise stop the UI instead of leaving it "playing".
        if (this.audioEl !== el) return
        console.error('Audio element error during playback:', el.error)
        this.isPlaying = false
        this.stopTimeUpdateLoop()
        if (this.onEnded) this.onEnded()
      }

      const onEnded = () => {
        if (this.audioEl !== el) return
        this.isPlaying = false
        if (this.onEnded) this.onEnded()
      }

      const onSupersede = (err) => settle(reject, err)

      const settle = (fn, value, { keepEnded = false, keepError = false } = {}) => {
        if (settled) return
        settled = true
        el.removeEventListener('canplay', onCanPlay)
        if (!keepError) el.removeEventListener('error', onError)
        if (!keepEnded) el.removeEventListener('ended', onEnded)
        if (this._pendingLoadReject === onSupersede) {
          this._pendingLoadReject = null
        }
        fn(value)
      }

      this._pendingLoadReject = onSupersede

      el.addEventListener('canplay', onCanPlay)
      el.addEventListener('error', onError)
      el.addEventListener('ended', onEnded)

      // Start streaming
      el.src = url
    })
  }

  /**
   * Set up the Web Audio graph with per-channel analysis
   */
  setupGraph(audioEl = this.audioEl) {
    // MediaElementSource can only be created once per element. Bind to the
    // element that actually fired canplay so a stale load cannot graph the
    // element belonging to a newer load.
    this.source = this.ctx.createMediaElementSource(audioEl)
    
    // CRITICAL: Force the source node to preserve all discrete channels.
    // Prevents the browser from downmixing the stream.
    this.source.channelCount = this.channelCount
    this.source.channelCountMode = 'explicit'
    this.source.channelInterpretation = 'discrete'

    // Master gain
    this.masterGain = this.ctx.createGain()
    this.masterGain.gain.value = 1.0
    this.masterGain.connect(this.ctx.destination)

    // Channel splitter
    this.splitter = this.ctx.createChannelSplitter(this.channelCount)
    this.splitter.channelCountMode = 'explicit'
    this.splitter.channelInterpretation = 'discrete'

    // Connect source to splitter
    this.source.connect(this.splitter)

    this.analysers.clear()
    this.gainNodes.clear()

    const channelMap = this.getChannelMap()

    for (let ch = 0; ch < this.channelCount; ch++) {
      const speakerId = channelMap[ch] || `CH${ch}`
      
      const analyser = this.ctx.createAnalyser()
      analyser.fftSize = 2048
      analyser.smoothingTimeConstant = 0.3
      analyser.minDecibels = -90
      analyser.maxDecibels = 0

      const gainNode = this.ctx.createGain()
      gainNode.gain.value = 1.0

      this.splitter.connect(analyser, ch)
      
      // Prevent GC suspension of "dead-end" analysers
      const dummyGain = this.ctx.createGain()
      dummyGain.gain.value = 0.0
      analyser.connect(dummyGain)
      dummyGain.connect(this.masterGain)

      this.splitter.connect(gainNode, ch)

      this.analysers.set(speakerId, analyser)
      this.gainNodes.set(speakerId, gainNode)
    }

    // Downmix merger for local speakers. Every source channel is routed by
    // role, and every connection is bounds-checked against the real channel
    // count — hard-coded indices crashed 5ch/7ch/9ch sources with
    // "output index N exceeds number of outputs".
    const outputChannels = Math.min(this.channelCount, 2)
    const merger = this.ctx.createChannelMerger(outputChannels)

    for (let ch = 0; ch < this.channelCount; ch++) {
      const role = channelMap[ch] || `CH${ch}`
      const weights = STEREO_GAINS[role]
        // Unknown/generic channels alternate left/right so the file is still
        // audible instead of silently dropped.
        ? STEREO_GAINS[role]
        : (ch % 2 === 0 ? [0.35, 0] : [0, 0.35])

      if (outputChannels === 1) {
        const monoGain = this.ctx.createGain()
        monoGain.gain.value = weights[0] + weights[1]
        this.splitter.connect(monoGain, ch)
        monoGain.connect(merger, 0, 0)
        continue
      }

      if (weights[0] > 0) {
        const leftGain = this.ctx.createGain()
        leftGain.gain.value = weights[0]
        this.splitter.connect(leftGain, ch)
        leftGain.connect(merger, 0, 0)
      }
      if (weights[1] > 0) {
        const rightGain = this.ctx.createGain()
        rightGain.gain.value = weights[1]
        this.splitter.connect(rightGain, ch)
        rightGain.connect(merger, 0, 1)
      }
    }

    merger.connect(this.masterGain)
  }

  getChannelMap() {
    const layouts = {
      1: ['C'],
      2: ['FL', 'FR'],
      3: ['FL', 'FR', 'C'],
      // 4ch assumption: quad (FL, FR, SL, SR) — FFmpeg's common 4ch layout.
      4: ['FL', 'FR', 'SL', 'SR'],
      5: ['FL', 'FR', 'C', 'SL', 'SR'],
      6: ['FL', 'FR', 'C', 'LFE', 'SL', 'SR'],
      // 6.1 (7ch): the back centre replaces the rear pair.
      7: ['FL', 'FR', 'C', 'LFE', 'BC', 'SL', 'SR'],
      8: ['FL', 'FR', 'C', 'LFE', 'SL', 'SR', 'SBL', 'SBR'],
      // 7.1.2 (10ch)
      10: ['FL', 'FR', 'C', 'LFE', 'SL', 'SR', 'SBL', 'SBR', 'TFL', 'TFR'],
      12: ['FL', 'FR', 'C', 'LFE', 'SL', 'SR', 'SBL', 'SBR', 'TFL', 'TFR', 'TRL', 'TRR']
    }

    // 8 channels is ambiguous: 7.1 vs 5.1.2 — disambiguate via the ffprobe
    // channel_layout string when available (defaults to 7.1, preserving
    // previous behavior when no layout was captured).
    if (this.channelCount === 8 && /5\.1\.2|tfl|tfr|top|height/i.test(this.channelLayout || '')) {
      return CHANNEL_LAYOUTS['5.1.2'] || layouts[8]
    }
    if (layouts[this.channelCount]) return layouts[this.channelCount]
    // Unknown count (e.g. 7ch 6.1/7.0 variants, 9ch, 16ch): generic per-index
    // keys so no phantom SBL/SBR-style meters appear. The selected output
    // layout still renders, and object-driven VBAP remains unaffected.
    return Array.from({ length: this.channelCount }, (_, ch) => `CH${ch}`)
  }

  /**
   * Start playback
   */
  play() {
    if (!this.audioEl || !this.ctx) return Promise.resolve()
    if (this.ctx.state === 'suspended') this.ctx.resume()

    this.isPlaying = true
    this.startTimeUpdateLoop()

    // Return the play promise so callers can roll the UI back to IDLE when
    // playback is blocked (autoplay policy, decode failure, etc.).
    const playback = this.audioEl.play()
    if (playback && typeof playback.catch === 'function') {
      return playback.catch((err) => {
        this.isPlaying = false
        this.stopTimeUpdateLoop()
        throw err
      })
    }
    return Promise.resolve()
  }

  /**
   * Pause playback
   */
  pause() {
    if (!this.audioEl) return
    this.audioEl.pause()
    this.isPlaying = false
  }

  /**
   * Stop playback completely
   */
  stop() {
    if (this.audioEl) {
      this.audioEl.pause()
      this.audioEl.currentTime = 0
    }
    this.isPlaying = false
    this.stopTimeUpdateLoop()
  }

  /**
   * Seek to a specific time
   */
  seek(time) {
    if (!this.audioEl || !Number.isFinite(time)) return
    const elementDuration = this.audioEl.duration
    const max = Number.isFinite(this.duration) && this.duration > 0
      ? this.duration
      : (Number.isFinite(elementDuration) && elementDuration > 0 ? elementDuration : null)
    const target = Math.max(0, max === null ? time : Math.min(time, max))
    try {
      this.audioEl.currentTime = target
    } catch {
      // Ignore seeks before the element has metadata; the next one will land.
    }
  }

  /**
   * Get current playback time
   */
  getCurrentTime() {
    if (this.audioEl) return this.audioEl.currentTime
    return 0
  }

  /**
   * Set master volume (0-1)
   */
  setVolume(value) {
    if (this.masterGain) {
      this.masterGain.gain.setTargetAtTime(value, this.ctx.currentTime, 0.02)
    }
  }

  getTimeDomainData(speakerId) {
    const analyser = this.analysers.get(speakerId)
    if (!analyser) return this.sharedBuffer.fill(0)

    // Reuse the exact same memory array endlessly!
    analyser.getFloatTimeDomainData(this.sharedBuffer)
    return this.sharedBuffer
  }

  getFrequencyData(speakerId) {
    const analyser = this.analysers.get(speakerId)
    if (!analyser) return new Uint8Array(1024)

    const data = new Uint8Array(analyser.frequencyBinCount)
    analyser.getByteFrequencyData(data)
    return data
  }

  getChannelLevel(speakerId) {
    const data = this.getTimeDomainData(speakerId)
    let sum = 0
    for (let i = 0; i < data.length; i++) {
      sum += data[i] * data[i]
    }
    const rms = Math.sqrt(sum / data.length)
    return rms > 0 ? 20 * Math.log10(rms) : -100
  }

  getAllChannelLevels() {
    // Reuse the pre-allocated map
    for (const [id] of this.analysers) {
      this.levelsMap.set(id, this.getChannelLevel(id))
    }
    return this.levelsMap
  }

  startTimeUpdateLoop() {
    const update = () => {
      if (!this.isPlaying) return
      if (this.onTimeUpdate) {
        this.onTimeUpdate(this.getCurrentTime())
      }
      this._rafId = requestAnimationFrame(update)
    }
    this._rafId = requestAnimationFrame(update)
  }

  stopTimeUpdateLoop() {
    if (this._rafId) {
      cancelAnimationFrame(this._rafId)
      this._rafId = null
    }
  }

  cleanupGraph() {
    // A load still waiting for canplay can never settle once its element is
    // detached. Reject it so callers don't hang (e.g. on a failed switch).
    if (this._pendingLoadReject) {
      const rejectPending = this._pendingLoadReject
      this._pendingLoadReject = null
      rejectPending(new Error('Audio load superseded by a newer request'))
    }

    if (this.source) {
      try { this.source.disconnect() } catch {}
      this.source = null
    }

    if (this.splitter) {
      try { this.splitter.disconnect() } catch {}
      this.splitter = null
    }

    if (this.masterGain) {
      try { this.masterGain.disconnect() } catch {}
      this.masterGain = null
    }

    for (const analyser of this.analysers.values()) {
      try { analyser.disconnect() } catch {}
    }
    for (const gainNode of this.gainNodes.values()) {
      try { gainNode.disconnect() } catch {}
    }

    this.analysers.clear()
    this.gainNodes.clear()

    if (this.audioEl) {
      this.audioEl.pause()
      this.audioEl.removeAttribute('src')
      this.audioEl.load()
      this.audioEl = null
    }
  }

  destroy() {
    if (this._pendingLoadReject) {
      const rejectPending = this._pendingLoadReject
      this._pendingLoadReject = null
      rejectPending(new Error('Audio engine destroyed'))
    }
    this.stop()
    this.cleanupGraph()
    if (this.ctx) {
      this.ctx.close()
      this.ctx = null
    }
  }
}