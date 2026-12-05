#!/usr/bin/env node
/**
 * Format-support regression checks.
 *
 * Guards two bugs this branch fixes:
 *   - the Open dialog / OS associations silently dropping formats FFmpeg can
 *     already decode (the lists live in two files, so they can drift)
 *   - the `atmos://` byte-range parser, which makes seeking and duration work
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { OPENABLE_EXTENSIONS } from '../src/main/supported-formats.js'
import { parseByteRange } from '../src/main/byte-range.js'
import { AudioEngine } from '../src/renderer/src/engine/audio-engine.js'
import { CHANNEL_LAYOUTS } from '../src/renderer/src/utils/constants.js'

const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'))
const associated = new Set(pkg.build.fileAssociations[0].ext)

const missing = OPENABLE_EXTENSIONS.filter((ext) => !associated.has(ext))
assert.deepEqual(
  missing,
  [],
  `package.json fileAssociations is missing: ${missing.join(', ')}`
)

assert.equal(
  new Set(OPENABLE_EXTENSIONS).size,
  OPENABLE_EXTENSIONS.length,
  'OPENABLE_EXTENSIONS contains duplicates'
)

// Fully specified, open-ended and suffix ranges.
assert.deepEqual(parseByteRange('bytes=0-1023', 10000), { start: 0, end: 1023 })
assert.deepEqual(parseByteRange('bytes=9000-', 10000), { start: 9000, end: 9999 })
assert.deepEqual(parseByteRange('bytes=-500', 10000), { start: 9500, end: 9999 })
assert.deepEqual(parseByteRange('bytes=0-999999', 10000), { start: 0, end: 9999 })

// Unsatisfiable / malformed headers must not produce a bogus 206.
assert.equal(parseByteRange('bytes=10000-', 10000), null)
assert.equal(parseByteRange('bytes=500-400', 10000), null)
assert.equal(parseByteRange('bytes=-0', 10000), null)
assert.equal(parseByteRange('', 10000), null)
assert.equal(parseByteRange('bytes=0-0', 0), null)

// Channel routing must survive every channel count the engine can receive.
// 5ch and 7ch used to throw "output index N exceeds number of outputs" inside
// setupGraph, leaving the file unopenable.
function fakeContext () {
  const leaf = () => ({ connect () {}, disconnect () {} })
  return {
    sampleRate: 48000,
    destination: leaf(),
    createMediaElementSource: () => ({
      ...leaf(), channelCount: 0, channelCountMode: '', channelInterpretation: ''
    }),
    createGain: () => ({
      ...leaf(), gain: { value: 1, setTargetAtTime () {} }
    }),
    createAnalyser: () => ({
      ...leaf(), fftSize: 0, smoothingTimeConstant: 0
    }),
    createChannelSplitter: (channels) => {
      const splitter = { ...leaf(), channelCountMode: '', channelInterpretation: '' }
      splitter.connect = (_dest, output) => {
        assert.ok(output === undefined || output < channels,
          `splitter output ${output} exceeds ${channels} channels`)
      }
      return splitter
    },
    createChannelMerger: (inputs) => {
      const merger = leaf()
      merger.connect = (_dest, _output, input) => {
        assert.ok(input === undefined || input < inputs,
          `merger input ${input} exceeds ${inputs} inputs`)
      }
      return merger
    }
  }
}

for (let channels = 1; channels <= 8; channels++) {
  const engine = new AudioEngine()
  engine.ctx = fakeContext()
  engine.channelCount = channels
  engine.channelLayout = ''
  engine.setupGraph({})
  assert.equal(engine.getChannelMap().length, channels, `wrong map length for ${channels}ch`)
}

assert.deepEqual(
  Object.assign(new AudioEngine(), { channelCount: 5, channelLayout: '' }).getChannelMap(),
  ['FL', 'FR', 'C', 'SL', 'SR']
)
assert.deepEqual(
  Object.assign(new AudioEngine(), { channelCount: 7, channelLayout: '6.1' }).getChannelMap(),
  ['FL', 'FR', 'C', 'LFE', 'BC', 'SL', 'SR']
)
assert.deepEqual(
  Object.assign(new AudioEngine(), { channelCount: 8, channelLayout: '5.1.2(side)' }).getChannelMap(),
  CHANNEL_LAYOUTS['5.1.2']
)

console.log(`format/graph/range checks passed (${OPENABLE_EXTENSIONS.length} extensions)`)
