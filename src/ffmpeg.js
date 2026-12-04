/**
 * ffmpeg discovery, probing, and the transcode primitives the editor builds on.
 * No ffprobe: the probe parses the `ffmpeg -i` banner, which every build prints.
 */
import { execFile } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { homedir } from 'node:os'

/** Candidate absolute locations, most specific first. */
const CANDIDATES = [
  '/Users/zhexulin/Library/Application Support/bilibili/ffmpeg/ffmpeg',
  '/opt/homebrew/bin/ffmpeg',
  '/usr/local/bin/ffmpeg',
  '/usr/bin/ffmpeg',
]

/** Binary name to look for on PATH. */
const BINARY = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'

/**
 * Find a usable ffmpeg.
 * @param {string} [configured] - explicit path from Config, tried first.
 * @returns {Promise<{ path: string, source: string } | undefined>}
 */
export async function locateFfmpeg(configured) {
  const tries = []
  if (configured) tries.push({ path: configured, source: 'config' })
  if (process.env.DSH_VIDEO_STUDIO_FFMPEG) tries.push({ path: process.env.DSH_VIDEO_STUDIO_FFMPEG, source: 'env' })
  for (const candidate of CANDIDATES) tries.push({ path: candidate, source: 'known-path' })
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir) tries.push({ path: join(dir, BINARY), source: 'PATH' })
  }
  for (const entry of tries) {
    try {
      await access(entry.path, constants.X_OK)
    } catch {
      continue
    }
    const version = await probeVersion(entry.path)
    if (version) return { path: entry.path, source: entry.source, version }
  }
  return undefined
}

/**
 * Read the first line of `ffmpeg -version`.
 * @param {string} bin
 * @returns {Promise<string | undefined>}
 */
async function probeVersion(bin) {
  try {
    const { stdout } = await run(bin, ['-hide_banner', '-version'], { timeoutMs: 10_000 })
    return stdout.split('\n')[0]?.trim() || undefined
  } catch {
    return undefined
  }
}

/**
 * Run one ffmpeg command.
 * @param {string} bin
 * @param {readonly string[]} args
 * @param {{ timeoutMs?: number, maxBuffer?: number }} [options]
 * @returns {Promise<{ stdout: string, stderr: string, code: number }>}
 */
export function run(bin, args, options = {}) {
  const timeout = options.timeoutMs ?? 15 * 60_000
  const maxBuffer = options.maxBuffer ?? 128 * 1024 * 1024
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout, maxBuffer, encoding: 'utf8', windowsHide: true }, (error, stdout, stderr) => {
      const code = error?.code ?? 0
      if (error && typeof code !== 'number') {
        reject(new Error(`ffmpeg 启动失败：${error.message}`))
        return
      }
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code })
    })
  })
}

/**
 * Run ffmpeg and throw with the tail of stderr when it fails.
 * @param {string} bin
 * @param {readonly string[]} args
 * @param {string} label
 * @param {{ timeoutMs?: number, maxBuffer?: number }} [options]
 */
export async function runOrThrow(bin, args, label, options = {}) {
  const result = await run(bin, args, options)
  if (result.code !== 0) {
    const tail = result.stderr.trim().split('\n').slice(-8).join('\n')
    throw new Error(`${label}失败（ffmpeg 退出码 ${result.code}）：${tail}`)
  }
  return result
}

/**
 * Parse `HH:MM:SS.mmm` or plain seconds.
 * @param {string} text
 * @returns {number | undefined}
 */
export function parseClock(text) {
  const trimmed = text.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  const match = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(trimmed)
  if (!match) return undefined
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])
}

/**
 * Parse the input banner ffmpeg prints to stderr.
 * @param {string} stderr
 * @returns {{
 *   duration?: number, width?: number, height?: number, fps?: number,
 *   hasVideo: boolean, hasAudio: boolean, rotation?: number, bitrate?: number,
 * }}
 */
export function parseProbe(stderr) {
  const info = { hasVideo: false, hasAudio: false }
  const duration = /Duration:\s*(\d+:\d{2}:\d{2}(?:\.\d+)?)/.exec(stderr)
  if (duration) info.duration = parseClock(duration[1])
  const bitrate = /Duration:.*?bitrate:\s*(\d+)\s*kb\/s/.exec(stderr)
  if (bitrate) info.bitrate = Number(bitrate[1])
  const video = /Stream #\d+:\d+.*?:\s*Video:\s*([^\n]*)/.exec(stderr)
  if (video) {
    info.hasVideo = true
    const line = video[1]
    const size = /(\d{2,5})x(\d{2,5})/.exec(line)
    if (size) {
      info.width = Number(size[1])
      info.height = Number(size[2])
    }
    const fps = /(\d+(?:\.\d+)?)\s*fps/.exec(line)
    if (fps) info.fps = Number(fps[1])
    else {
      const tbr = /(\d+(?:\.\d+)?)\s*tbr/.exec(line)
      if (tbr) info.fps = Number(tbr[1])
    }
    const rotate = /rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees/.exec(stderr)
    if (rotate) info.rotation = Number(rotate[1])
  }
  if (/Stream #\d+:\d+.*?:\s*Audio:/.test(stderr)) info.hasAudio = true
  return info
}

/**
 * Probe one media file.
 * @param {string} bin
 * @param {string} file
 */
export async function probe(bin, file) {
  const result = await run(bin, ['-hide_banner', '-nostdin', '-i', file], { timeoutMs: 60_000 })
  const info = parseProbe(result.stderr)
  if (!info.hasVideo && !info.hasAudio) {
    const tail = result.stderr.trim().split('\n').slice(-4).join('\n')
    throw new Error(`无法解析媒体文件 ${file}：${tail}`)
  }
  if (!info.duration || info.duration <= 0) info.duration = 0
  return info
}

/**
 * Per-frame scene-change score, sampled at a low rate to bound output size.
 * @param {string} bin
 * @param {string} file
 * @param {{ sampleFps?: number, maxWidth?: number }} [options]
 * @returns {Promise<Array<{ t: number, score: number }>>}
 */
export async function sceneScores(bin, file, options = {}) {
  const fps = options.sampleFps ?? 8
  const width = options.maxWidth ?? 320
  const filter = `fps=${fps},scale=${width}:-2,select='gte(scene,0)',metadata=print:file=-`
  const result = await run(bin, [
    '-hide_banner', '-nostats', '-nostdin', '-i', file,
    '-an', '-sn', '-vf', filter, '-f', 'null', '-',
  ], { timeoutMs: 20 * 60_000 })
  const frames = []
  let pendingTime
  for (const line of result.stdout.split('\n')) {
    const head = /pts_time:(-?\d+(?:\.\d+)?)/.exec(line)
    if (head) {
      pendingTime = Number(head[1])
      continue
    }
    const score = /lavfi\.scene_score=(-?\d+(?:\.\d+)?)/.exec(line)
    if (score && pendingTime !== undefined) {
      frames.push({ t: pendingTime, score: Math.max(0, Number(score[1])) })
      pendingTime = undefined
    }
  }
  return frames
}

/**
 * Loudness envelope in dBFS over fixed windows.
 * @param {string} bin
 * @param {string} file
 * @param {{ windowSec?: number }} [options]
 * @returns {Promise<Array<{ t: number, rms: number, peak: number }>>}
 */
export async function audioLevels(bin, file, options = {}) {
  const windowSec = options.windowSec ?? 0.5
  const filter = `astats=metadata=1:reset=1:length=${windowSec},ametadata=print:file=-`
  const result = await run(bin, [
    '-hide_banner', '-nostats', '-nostdin', '-i', file,
    '-vn', '-sn', '-af', filter, '-f', 'null', '-',
  ], { timeoutMs: 20 * 60_000 })
  const levels = []
  let pendingTime
  let rms
  for (const line of result.stdout.split('\n')) {
    const head = /pts_time:(-?\d+(?:\.\d+)?)/.exec(line)
    if (head) {
      if (pendingTime !== undefined && rms !== undefined) levels.push({ t: pendingTime, rms })
      pendingTime = Number(head[1])
      rms = undefined
      continue
    }
    const value = /lavfi\.astats\.\d+\.RMS_level=(-?[\d.]+|-inf|nan)/.exec(line)
    if (value && pendingTime !== undefined) {
      const raw = value[1]
      rms = raw === '-inf' || raw === 'nan' ? -90 : Number(raw)
    }
  }
  if (pendingTime !== undefined && rms !== undefined) levels.push({ t: pendingTime, rms })
  return levels
}

/**
 * Mean luminance per sampled frame; a cheap motion/brightness signal.
 * @param {string} bin
 * @param {string} file
 * @param {{ sampleFps?: number }} [options]
 * @returns {Promise<Array<{ t: number, y: number }>>}
 */
export async function brightnessSeries(bin, file, options = {}) {
  const fps = options.sampleFps ?? 2
  const filter = `fps=${fps},scale=160:-2,signalstats,metadata=print:file=-`
  const result = await run(bin, [
    '-hide_banner', '-nostats', '-nostdin', '-i', file,
    '-an', '-sn', '-vf', filter, '-f', 'null', '-',
  ], { timeoutMs: 20 * 60_000 })
  const series = []
  let pendingTime
  for (const line of result.stdout.split('\n')) {
    const head = /pts_time:(-?\d+(?:\.\d+)?)/.exec(line)
    if (head) {
      pendingTime = Number(head[1])
      continue
    }
    const value = /lavfi\.signalstats\.YAVG=(-?\d+(?:\.\d+)?)/.exec(line)
    if (value && pendingTime !== undefined) {
      series.push({ t: pendingTime, y: Number(value[1]) })
      pendingTime = undefined
    }
  }
  return series
}

/**
 * Render one normalized segment: fixed size, fps, pixel format, SAR, and audio
 * layout, so later concatenation can stream-copy.
 * @param {string} bin
 * @param {{
 *   input: string, output: string, start: number, duration: number,
 *   width: number, height: number, fps: number, hasAudio: boolean,
 *   crf?: number, preset?: string,
 * }} spec
 */
export async function renderSegment(bin, spec) {
  const args = ['-hide_banner', '-nostdin', '-y']
  if (spec.start > 0) args.push('-ss', spec.start.toFixed(3))
  args.push('-i', spec.input)
  // A silent source needs a real audio input so every segment shares a layout;
  // the null source is an input, so it must precede every output-side option.
  if (!spec.hasAudio) args.push('-f', 'lavfi', '-t', spec.duration.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000')
  args.push('-t', spec.duration.toFixed(3))
  const video = [
    `scale=${spec.width}:${spec.height}:force_original_aspect_ratio=increase`,
    `crop=${spec.width}:${spec.height}`,
    `fps=${spec.fps}`,
    'setsar=1',
    'format=yuv420p',
  ].join(',')
  args.push('-vf', video)
  if (spec.hasAudio) {
    args.push('-map', '0:v:0', '-map', '0:a:0')
  } else {
    args.push('-map', '0:v:0', '-map', '1:a:0', '-shortest')
  }
  args.push(
    '-c:v', 'libx264', '-preset', spec.preset ?? 'veryfast', '-crf', String(spec.crf ?? 20),
    '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart',
    spec.output,
  )
  await runOrThrow(bin, args, '渲染片段')
}

/**
 * Concatenate normalized segments without re-encoding.
 * @param {string} bin
 * @param {{ listFile: string, output: string }} spec
 */
export async function concatSegments(bin, spec) {
  await runOrThrow(bin, [
    '-hide_banner', '-nostdin', '-y',
    '-f', 'concat', '-safe', '0', '-i', spec.listFile,
    '-c', 'copy', '-movflags', '+faststart', spec.output,
  ], '拼接成片')
}

/**
 * Lay a music bed under the master audio, ducking nothing else.
 * @param {string} bin
 * @param {{
 *   video: string, music: string, output: string, duration: number,
 *   musicVolume: number, videoVolume: number, fade: number,
 * }} spec
 */
export async function mixMusic(bin, spec) {
  const fade = Math.min(spec.fade, Math.max(0.5, spec.duration / 6))
  const fadeOutStart = Math.max(0, spec.duration - fade)
  const music = [
    `[1:a]atrim=0:${spec.duration.toFixed(3)},asetpts=N/SR/TB`,
    `volume=${spec.musicVolume}`,
    `afade=t=in:st=0:d=${fade.toFixed(2)}`,
    `afade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fade.toFixed(2)}`,
    'aresample=48000',
  ].join(',') + '[m]'
  const voice = `[0:a]volume=${spec.videoVolume}[v]`
  const graph = `${voice};${music};[v][m]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]`
  await runOrThrow(bin, [
    '-hide_banner', '-nostdin', '-y',
    '-i', spec.video, '-i', spec.music,
    '-filter_complex', graph,
    '-map', '0:v:0', '-map', '[a]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', '-shortest',
    spec.output,
  ], '混音输出')
}

/**
 * Global fade in/out on picture and sound.
 * @param {string} bin
 * @param {{ input: string, output: string, duration: number, fade: number }} spec
 */
export async function applyFades(bin, spec) {
  const fade = Math.min(spec.fade, Math.max(0.4, spec.duration / 8))
  const outStart = Math.max(0, spec.duration - fade)
  const graph = [
    `[0:v]fade=t=in:st=0:d=${fade.toFixed(2)},fade=t=out:st=${outStart.toFixed(2)}:d=${fade.toFixed(2)}[v]`,
    `[0:a]afade=t=in:st=0:d=${fade.toFixed(2)},afade=t=out:st=${outStart.toFixed(2)}:d=${fade.toFixed(2)}[a]`,
  ].join(';')
  await runOrThrow(bin, [
    '-hide_banner', '-nostdin', '-y',
    '-i', spec.input,
    '-filter_complex', graph,
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart',
    spec.output,
  ], '淡入淡出')
}

/**
 * Final pass: picture fades, optional music bed, and the master audio fade, all
 * in a single encode so the cut list is only compressed twice in total.
 * @param {string} bin
 * @param {{
 *   video: string, output: string, duration: number, fade: number,
 *   music?: string, musicVolume?: number, videoVolume?: number,
 * }} spec
 */
export async function finalize(bin, spec) {
  const fade = Math.min(spec.fade, Math.max(0.4, spec.duration / 8))
  const outStart = Math.max(0, spec.duration - fade)
  const chains = [
    `[0:v]fade=t=in:st=0:d=${fade.toFixed(2)},fade=t=out:st=${outStart.toFixed(2)}:d=${fade.toFixed(2)}[v]`,
  ]
  let audioMap = '[a]'
  if (spec.music) {
    const musicFade = Math.min(Math.max(0.8, spec.duration / 8), Math.max(0.5, spec.duration / 4))
    const musicOut = Math.max(0, spec.duration - musicFade)
    chains.push(`[0:a]volume=${spec.videoVolume ?? 1}[av]`)
    chains.push([
      `[1:a]atrim=0:${spec.duration.toFixed(3)},asetpts=N/SR/TB,aresample=48000`,
      `volume=${spec.musicVolume ?? 0.35}`,
      `afade=t=in:st=0:d=${musicFade.toFixed(2)}`,
      `afade=t=out:st=${musicOut.toFixed(2)}:d=${musicFade.toFixed(2)}`,
    ].join(',') + '[am]')
    chains.push('[av][am]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]')
  } else {
    chains.push(`[0:a]volume=${spec.videoVolume ?? 1},alimiter=limit=0.95[a]`)
  }
  const args = ['-hide_banner', '-nostdin', '-y', '-i', spec.video]
  if (spec.music) args.push('-i', spec.music)
  args.push(
    '-filter_complex', chains.join(';'),
    '-map', '[v]', '-map', audioMap,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
    '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-movflags', '+faststart', '-shortest',
    spec.output,
  )
  await runOrThrow(bin, args, '输出成片', { timeoutMs: 60 * 60_000 })
}

/**
 * Extract one JPEG frame for the storyboard preview.
 * @param {string} bin
 * @param {{ input: string, at: number, output: string, width: number }} spec
 */
export async function extractFrame(bin, spec) {
  await runOrThrow(bin, [
    '-hide_banner', '-nostdin', '-y',
    '-ss', Math.max(0, spec.at).toFixed(3), '-i', spec.input,
    '-frames:v', '1', '-vf', `scale=${spec.width}:-2`, '-q:v', '4', spec.output,
  ], '抽帧')
}

/**
 * Convert an arbitrary audio file to a normalized stereo WAV.
 * @param {string} bin
 * @param {{ input: string, output: string }} spec
 */
export async function toWav(bin, spec) {
  await runOrThrow(bin, [
    '-hide_banner', '-nostdin', '-y',
    '-i', spec.input,
    '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
    spec.output,
  ], '音频转码')
}

/** Absolute path helper kept here so every caller resolves the home the same way. */
export function homeDir() {
  return homedir()
}
