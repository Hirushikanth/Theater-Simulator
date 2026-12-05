/**
 * Formats the app can open.
 *
 * The decoder backend is FFmpeg, which demuxes far more containers than the
 * original hard-coded list admitted. Everything below is fed through ffprobe
 * first, so the actual codec is detected from content — the extension only
 * controls whether the Open dialog, OS file associations and the CLI accept
 * the file at all.
 *
 * Keep this list in sync with `build.fileAssociations` in package.json.
 */

export const AUDIO_EXTENSIONS = [
  // Dolby / object-based bitstreams
  'ac3', 'eac3', 'ec3', 'ac4', 'thd', 'truehd', 'mlp', 'atmos',
  // Lossless / compressed audio
  'aac', 'm4a', 'm4b', 'm4r', 'mp3', 'mp2', 'mpa', 'flac', 'ogg', 'oga',
  'opus', 'spx', 'ape', 'wv', 'tta', 'wma', 'mpc', 'amr', 'gsm',
  // PCM / broadcast WAV family
  'wav', 'bwf', 'bw64', 'rf64', 'w64', 'aiff', 'aif', 'aifc', 'caf', 'au', 'snd',
  // Audio-only containers
  'mka', 'weba', 'laf'
]

export const VIDEO_EXTENSIONS = [
  'mkv', 'webm', 'mp4', 'm4v', 'mov', 'qt', 'avi', 'wmv', 'asf', 'flv', 'f4v',
  'mpg', 'mpeg', 'm2v', 'ts', 'mts', 'm2ts', 'm2t', 'vob', '3gp', '3g2',
  'ogv', 'mxf', 'rm', 'rmvb', 'divx', 'dv'
]

export const OPENABLE_EXTENSIONS = [...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS]

/** Open-dialog filters: the first one is the default selection. */
export const OPEN_DIALOG_FILTERS = [
  { name: 'Audio & Video', extensions: OPENABLE_EXTENSIONS },
  { name: 'Dolby Atmos & TrueHD', extensions: ['truehd', 'thd', 'mlp', 'eac3', 'ec3', 'ac3', 'ac4', 'atmos'] },
  { name: 'All Files', extensions: ['*'] }
]
