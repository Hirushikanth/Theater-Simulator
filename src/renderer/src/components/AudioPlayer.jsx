import React, { useCallback, useEffect, useRef, useState } from 'react'
import { formatTime } from '../utils/helpers'

export default function AudioPlayer({
  isPlaying, currentTime, duration, volume, fileInfo,
  metadataSource, objectCount, onPlay, onStop, onSeek, onVolumeChange
}) {
  // While the user drags, the fill follows the pointer locally. Audio seeks
  // are throttled and then committed on release so a long decode is not
  // re-seeked on every mouse move.
  const [dragRatio, setDragRatio] = useState(null)
  const draggingRef = useRef(false)
  const dragPointerIdRef = useRef(null)
  const dragRatioRef = useRef(null)
  const trackRef = useRef(null)
  const lastSeekAtRef = useRef(0)

  const safeDuration = Number.isFinite(duration) && duration > 0 ? duration : 0
  const playedRatio = safeDuration > 0
    ? Math.min(1, Math.max(0, (currentTime || 0) / safeDuration))
    : 0
  const shownRatio = dragRatio ?? playedRatio
  const progress = shownRatio * 100

  const ratioFromClientX = useCallback((clientX) => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return 0
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
  }, [])

  const seekToRatio = useCallback((ratio) => {
    if (safeDuration <= 0) return
    onSeek(Math.max(0, Math.min(1, ratio)) * safeDuration)
  }, [safeDuration, onSeek])

  const handlePointerDown = useCallback((e) => {
    if (safeDuration <= 0) return
    if (typeof e.button === 'number' && e.button !== 0) return
    if (draggingRef.current) return
    const ratio = ratioFromClientX(e.clientX)
    draggingRef.current = true
    dragPointerIdRef.current = e.pointerId
    dragRatioRef.current = ratio
    setDragRatio(ratio)
    lastSeekAtRef.current = performance.now()
    seekToRatio(ratio)
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
    // No preventDefault: the track is focusable, and clicking it should move
    // focus there so the arrow-key seek path works immediately.
  }, [ratioFromClientX, seekToRatio])

  const handlePointerMove = useCallback((e) => {
    if (!draggingRef.current) return
    if (dragPointerIdRef.current !== null && e.pointerId !== dragPointerIdRef.current) return
    const ratio = ratioFromClientX(e.clientX)
    // Update the live ref synchronously so a fast move+release in the same
    // tick still commits the release position, not the press position.
    dragRatioRef.current = ratio
    setDragRatio(ratio)
    const now = performance.now()
    if (now - lastSeekAtRef.current > 120) {
      lastSeekAtRef.current = now
      seekToRatio(ratio)
    }
  }, [ratioFromClientX, seekToRatio])

  // Commit once, from whichever signal arrives first. Clears the local preview
  // so the fill goes back to following playback.
  const commitDrag = useCallback(() => {
    if (!draggingRef.current) return
    const ratio = dragRatioRef.current
    draggingRef.current = false
    dragPointerIdRef.current = null
    dragRatioRef.current = null
    setDragRatio(null)
    if (ratio !== null) seekToRatio(ratio)
  }, [seekToRatio])

  const handlePointerUp = useCallback((e) => {
    commitDrag()
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch {}
  }, [commitDrag])

  // A pointerup can be missed when the window loses focus mid-drag or the
  // button is released outside the app. Without this safety net the preview
  // ratio stays latched and the bar follows the cursor instead of playback.
  useEffect(() => {
    window.addEventListener('pointerup', commitDrag)
    window.addEventListener('pointercancel', commitDrag)
    window.addEventListener('blur', commitDrag)
    return () => {
      window.removeEventListener('pointerup', commitDrag)
      window.removeEventListener('pointercancel', commitDrag)
      window.removeEventListener('blur', commitDrag)
    }
  }, [commitDrag])

  const handleKeyDown = useCallback((e) => {
    if (safeDuration <= 0) return
    let nextRatio = null
    if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') nextRatio = playedRatio - 5 / safeDuration
    else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') nextRatio = playedRatio + 5 / safeDuration
    else if (e.key === 'Home') nextRatio = 0
    else if (e.key === 'End') nextRatio = 1
    if (nextRatio === null) return
    e.preventDefault()
    e.stopPropagation()
    seekToRatio(nextRatio)
  }, [playedRatio, safeDuration, seekToRatio])

  const handleVolumeInput = useCallback((e) => {
    onVolumeChange(parseFloat(e.target.value))
  }, [onVolumeChange])

  return (
    <div className="player-bar">
      {/* Transport controls */}
      <div className="player-controls">
        <button className="player-btn" onClick={onStop} title="Stop">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
            <rect x="6" y="6" width="12" height="12" rx="1" />
          </svg>
        </button>
        <button className="player-btn player-btn-play" onClick={onPlay} title={isPlaying ? 'Pause' : 'Play'}>
          {isPlaying ? (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <rect x="6" y="4" width="4" height="16" rx="1" />
              <rect x="14" y="4" width="4" height="16" rx="1" />
            </svg>
          ) : (
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <polygon points="6,4 20,12 6,20" />
            </svg>
          )}
        </button>
      </div>

      {/* Timeline */}
      <div className="player-timeline">
        <div
          className="player-progress-track"
          ref={trackRef}
          role="slider"
          tabIndex={safeDuration > 0 ? 0 : -1}
          aria-label="Playback position"
          aria-valuemin={0}
          aria-valuemax={Math.round(safeDuration)}
          aria-valuenow={Math.round(currentTime || 0)}
          aria-valuetext={`${formatTime(currentTime)} of ${formatTime(duration)}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onLostPointerCapture={handlePointerUp}
          onKeyDown={handleKeyDown}
          style={{ cursor: safeDuration > 0 ? 'pointer' : 'default', userSelect: 'none' }}
        >
          <div className="player-progress-fill" style={{ width: `${progress}%` }} />
        </div>
        <div className="player-time-row">
          <span>{formatTime(currentTime)}</span>
          <span>{formatTime(duration)}</span>
        </div>
      </div>

      {/* Info & Volume */}
      <div className="player-info">
        <div className="player-format">
          {fileInfo && (
            <span className="panel-badge badge-codec" style={{ fontSize: '8px' }}>
              {fileInfo.codec?.toUpperCase()}
            </span>
          )}
          {metadataSource && (
            <span className="panel-badge badge-atmos" style={{ fontSize: '8px' }}>
              ATMOS
            </span>
          )}
        </div>
        <div className="player-volume">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text-tertiary)" strokeWidth="2">
            <polygon points="11,5 6,9 2,9 2,15 6,15 11,19" fill="var(--text-tertiary)" />
            {volume > 0.5 && <path d="M19.07 4.93a10 10 0 010 14.14" />}
            {volume > 0.2 && <path d="M15.54 8.46a5 5 0 010 7.07" />}
          </svg>
          <input
            type="range"
            className="volume-slider"
            min="0"
            max="1"
            step="0.01"
            value={volume}
            onChange={handleVolumeInput}
            aria-label="Volume"
            aria-valuetext={`${Math.round(volume * 100)}%`}
          />
        </div>
      </div>
    </div>
  )
}
