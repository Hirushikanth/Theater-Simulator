/**
 * HTTP byte-range parsing for the `atmos://` media protocol.
 *
 * Kept as a pure module so it can be unit-tested without Electron. Only a
 * single range is supported, which is all Chromium's media stack sends.
 */

/**
 * Parse a `Range: bytes=…` header against a file size.
 * @param {string|null|undefined} header
 * @param {number} size - total file size in bytes
 * @returns {{ start: number, end: number } | null} inclusive bounds, or null
 *   when the header is absent, malformed or unsatisfiable
 */
export function parseByteRange (header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!match || !Number.isFinite(size) || size <= 0) return null

  let start
  let end

  if (match[1] === '') {
    // Suffix range: the last N bytes.
    const suffix = parseInt(match[2], 10)
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = parseInt(match[1], 10)
    end = match[2] === '' ? size - 1 : parseInt(match[2], 10)
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null
    if (start >= size) return null
    end = Math.min(end, size - 1)
    if (end < start) return null
  }

  return { start, end }
}
