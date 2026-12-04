/**
 * The editing pipeline: probe the sources, measure them, choose a cut list,
 * build the master, add music, and write the finished film. Every step reports
 * progress so the panel and the tool can show what is happening.
 */
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, extname, join } from 'node:path'

import * as ff from './ffmpeg.js'
import { compose, toWav } from './music.js'
import { pickFallback, pickTrack } from './music-library.js'
import { downloadFile } from './net.js'
import * as plan from './plan.js'
import { mediaKind, mutateProject, projectPaths, readProject, setStatus, writeProject as saveProject } from './library.js'

/** Output geometry per aspect and resolution preset. */
const GEOMETRY = {
  landscape: { '720p': [1280, 720], '1080p': [1920, 1080], '4k': [3840, 2160] },
  portrait: { '720p': [720, 1280], '1080p': [1080, 1920], '4k': [2160, 3840] },
  square: { '720p': [720, 720], '1080p': [1080, 1080], '4k': [2160, 2160] },
}

/** Bounds that keep a request inside what a laptop can actually encode. */
const LIMITS = {
  minDuration: 3,
  maxDuration: 600,
  maxSources: 60,
}

/**
 * Resolve the output frame size for a project.
 * @param {{ aspect?: string, resolution?: string }} settings
 * @returns {[number, number]}
 */
export function frameSize(settings) {
  const aspect = GEOMETRY[settings.aspect] ? settings.aspect : 'landscape'
  const resolution = GEOMETRY[aspect][settings.resolution] ? settings.resolution : '1080p'
  return GEOMETRY[aspect][resolution]
}

/**
 * Normalize project settings coming from the UI or a tool call.
 * @param {object} current
 * @param {object} patch
 */
export function mergeSettings(current, patch = {}) {
  const next = { ...current }
  if (patch.targetDuration !== undefined) {
    const value = Number(patch.targetDuration)
    if (Number.isFinite(value)) next.targetDuration = Math.max(LIMITS.minDuration, Math.min(LIMITS.maxDuration, Math.round(value)))
  }
  if (patch.aspect !== undefined && GEOMETRY[patch.aspect]) next.aspect = patch.aspect
  if (patch.resolution !== undefined) next.resolution = String(patch.resolution)
  if (patch.fps !== undefined) {
    const value = Number(patch.fps)
    if (Number.isFinite(value)) next.fps = Math.max(12, Math.min(60, Math.round(value)))
  }
  if (patch.segmentLength !== undefined) {
    const value = Number(patch.segmentLength)
    if (Number.isFinite(value)) next.segmentLength = Math.max(1, Math.min(12, value))
  }
  if (patch.fade !== undefined) {
    const value = Number(patch.fade)
    if (Number.isFinite(value)) next.fade = Math.max(0, Math.min(3, value))
  }
  if (patch.musicVolume !== undefined) {
    const value = Number(patch.musicVolume)
    if (Number.isFinite(value)) next.musicVolume = Math.max(0, Math.min(1, value))
  }
  if (patch.music !== undefined && ['auto', 'search', 'generate', 'none', 'upload'].includes(patch.music)) next.music = patch.music
  if (patch.mood !== undefined) next.mood = String(patch.mood)
  if (patch.seed !== undefined) {
    const value = Number(patch.seed)
    if (Number.isFinite(value)) next.seed = Math.trunc(value)
  }
  if (patch.name !== undefined) next.name = String(patch.name).slice(0, 120)
  return next
}

/**
 * Probe and measure every video source in a project.
 * @param {object} project
 * @param {(step: string, fraction: number) => Promise<void>} [report]
 */
export async function analyze(project, report) {
  const bin = await requireFfmpeg()
  const videos = project.sources.filter((source) => source.kind === 'video')
  if (videos.length === 0) throw new Error('还没有导入视频素材')
  const clips = []
  for (const [index, source] of videos.entries()) {
    await report?.('探测素材', index / videos.length)
    const info = await ff.probe(bin.path, source.path)
    if (!info.hasVideo) continue
    if (!info.duration || info.duration < 0.4) continue
    const [scene, levels, brightness] = await Promise.all([
      ff.sceneScores(bin.path, source.path),
      info.hasAudio ? ff.audioLevels(bin.path, source.path) : Promise.resolve([]),
      ff.brightnessSeries(bin.path, source.path),
    ])
    const thumbName = `${source.sourceId}.jpg`
    const thumbPath = join(projectPaths(project.id).work, 'thumbs', thumbName)
    let thumb
    try {
      await mkdir(dirname(thumbPath), { recursive: true })
      await ff.extractFrame(bin.path, { input: source.path, at: Math.min(info.duration / 2, 2), width: 192, output: thumbPath })
      thumb = thumbName
    } catch {
      thumb = undefined
    }
    clips.push({
      index: clips.length,
      sourceId: source.sourceId,
      name: source.name,
      path: source.path,
      duration: info.duration,
      info,
      thumb,
      cuts: plan.detectCuts(scene),
      levels,
      brightness,
    })
  }
  if (clips.length === 0) throw new Error('导入的文件里没有可用的视频轨')
  const windows = clips.flatMap((clip) => plan.candidateWindows(clip, { target: project.settings.segmentLength }))
  const analysis = {
    analyzedAt: new Date().toISOString(),
    clips: clips.map((clip) => ({
      index: clip.index,
      sourceId: clip.sourceId,
      name: clip.name,
      path: clip.path,
      duration: Number(clip.duration.toFixed(3)),
      thumb: clip.thumb,
      width: clip.info.width,
      height: clip.info.height,
      fps: clip.info.fps,
      hasAudio: clip.info.hasAudio,
      cuts: clip.cuts.length,
      highlights: windows
        .filter((window) => window.clipIndex === clip.index)
        .sort((a, b) => b.score - a.score)
        .slice(0, 4)
        .map((window) => ({ start: window.start, duration: window.duration, score: window.score, reason: window.reason })),
    })),
    windows,
    totalFootage: Number(clips.reduce((sum, clip) => sum + clip.duration, 0).toFixed(3)),
    averageScore: windows.length === 0 ? 0 : Number(plan.mean(windows.map((window) => window.score)).toFixed(3)),
  }
  project.analysis = analysis
  await mutateProject(project.id, async (current) => {
    if (!current) return undefined
    current.analysis = analysis
    return saveProject(current)
  })
  return { analysis, clips }
}

/**
 * Find ffmpeg or explain why the pipeline cannot run.
 * @param {string} [configured]
 */
export async function requireFfmpeg(configured) {
  const found = await ff.locateFfmpeg(configured)
  if (!found) {
    throw new Error('没有找到 ffmpeg。请安装 ffmpeg，或在插件设置里填写 ffmpegPath。')
  }
  return found
}

/**
 * Plan the cut list for a target duration.
 * @param {object} project
 */
export function planTimeline(project) {
  const windows = project.analysis?.windows ?? []
  if (windows.length === 0) throw new Error('请先分析素材')
  const timeline = plan.selectTimeline(windows, {
    targetDuration: project.settings.targetDuration,
    minSegment: Math.max(0.8, project.settings.segmentLength * 0.45),
    maxSegments: 40,
    order: 'score',
  })
  if (timeline.length === 0) throw new Error('素材太短，凑不出目标时长，请降低时长或补充素材')
  return timeline
}

/**
 * Try to obtain a real track from outside: the bundled royalty-free catalog
 * first (reliable, licensed, deterministic), then a web search if the caller
 * supplied one. A failed attempt is never fatal — the caller falls back to a
 * generated bed.
 * @param {object} project
 * @param {object} context
 * @param {string} mood
 * @returns {Promise<{ path: string, source: string, mood: string, detail: string, attribution?: string } | undefined>}
 */
async function tryDownloaded(project, context, mood) {
  const raw = join(context.workDir, 'music-source.bin')
  const seed = project.settings.seed ?? 1

  const candidates = []
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const track = attempt === 0 ? pickTrack(mood, seed) : pickFallback(mood, seed, 1)
    candidates.push({ ...track, label: `${track.title} — ${track.artist}` })
  }
  if (context.searchMusic) {
    const query = `royalty free ${mood} background music mp3`
    context.log?.(`正在搜索音乐：${query}`)
    const found = await context.searchMusic(query).catch(() => undefined)
    if (found?.url) candidates.push({ title: found.title ?? found.url, url: found.url, label: found.title ?? found.url })
  }

  for (const candidate of candidates) {
    if (!candidate.url) continue
    context.log?.(`正在下载音乐：${candidate.label}`)
    const saved = context.download
      ? await context.download(candidate.url, raw)
      : Boolean(await downloadFile(candidate.url, raw))
    if (!saved) continue
    try {
      const info = await ff.probe(context.bin, raw)
      if (!info.hasAudio || !info.duration || info.duration < 3) continue
      const target = join(context.workDir, 'music.wav')
      await ff.toWav(context.bin, { input: raw, output: target })
      return {
        path: target,
        source: 'searched',
        mood: candidate.mood ?? mood,
        detail: `使用搜索到的音乐：${candidate.label}`,
        attribution: candidate.attribution,
      }
    } catch {
      // A file that will not decode is just the next candidate's turn.
    }
  }
  return undefined
}

/**
 * Build the music bed: uploaded file, searched track, or generated bed.
 * @param {object} project
 * @param {{
 *   duration: number, timeline: Array<object>, workDir: string,
 *   searchMusic?: (query: string) => Promise<{ url: string, title?: string } | undefined>,
 *   download?: (url: string, target: string) => Promise<boolean>,
 *   bin: string,
 *   log?: (message: string) => void,
 * }} context
 * @returns {Promise<{ path?: string, source: string, mood?: string, detail?: string }>}
 */
export async function resolveMusic(project, context) {
  const mode = project.settings.music
  if (mode === 'none') return { source: 'none', detail: '按设置不使用背景音乐' }

  const uploaded = project.sources.find((source) => source.kind === 'audio' && source.role === 'music')
  if (uploaded) {
    const target = join(context.workDir, 'music.wav')
    await ff.toWav(context.bin, { input: uploaded.path, output: target })
    return { path: target, source: 'uploaded', detail: `使用上传的音乐：${uploaded.name}` }
  }
  if (mode === 'upload') {
    return { source: 'none', detail: '设置要求使用上传的音乐，但没有找到音乐文件，本次不加背景音乐' }
  }

  const mood = project.settings.mood && project.settings.mood !== 'auto'
    ? project.settings.mood
    : plan.inferMood(context.timeline, context.duration)

  if (mode === 'search' || mode === 'auto') {
    const bed = await tryDownloaded(project, context, mood)
    if (bed) return bed
    context.log?.('没有找到可用的音乐文件，改为生成配乐')
  }

  if (mode === 'search') {
    return { source: 'none', detail: '搜索没有拿到可用的音乐文件，本次不加背景音乐' }
  }

  const track = compose({ duration: context.duration, mood, seed: project.settings.seed })
  const target = join(context.workDir, 'music.wav')
  await writeFile(target, toWav(track))
  return { path: target, source: 'generated', mood, detail: `生成配乐：${mood} · ${track.bpm} BPM` }
}

/**
 * Render the film: normalized segments, concatenation, then one final pass that
 * adds the music bed and the fades.
 * @param {object} project
 * @param {{
 *   bin: string, workDir: string, outputsDir: string,
 *   report?: (step: string, fraction: number) => Promise<void>,
 *   searchMusic?: (query: string) => Promise<{ url: string, title?: string } | undefined>,
 *   download?: (url: string, target: string) => Promise<boolean>,
 * }} options
 */
export async function render(project, options) {
  const { bin, workDir, outputsDir, report } = options
  const timeline = planTimeline(project)
  const [width, height] = frameSize(project.settings)
  const fps = project.settings.fps
  const clips = (project.analysis?.clips ?? []).map((clip) => ({
    path: clip.path,
    info: { hasAudio: clip.hasAudio, width: clip.width, height: clip.height },
  }))
  const renderPlan = plan.buildRenderPlan({ clips, timeline, width, height, fps })

  await mkdir(workDir, { recursive: true })
  const segmentFiles = []
  for (const [index, segment] of renderPlan.segments.entries()) {
    await report?.('渲染片段', 0.05 + 0.6 * (index / renderPlan.segments.length))
    const output = join(workDir, `seg-${String(segment.order).padStart(3, '0')}.mp4`)
    await ff.renderSegment(bin, {
      input: segment.input,
      output,
      start: segment.start,
      duration: segment.duration,
      width,
      height,
      fps,
      hasAudio: segment.hasAudio,
    })
    segmentFiles.push(output)
  }

  await report?.('拼接成片', 0.7)
  const listFile = join(workDir, 'concat.txt')
  await writeFile(listFile, segmentFiles.map((file) => `file '${file.replace(/'/g, "'\\''")}'`).join('\n') + '\n', 'utf8')
  const joined = join(workDir, 'joined.mp4')
  await ff.concatSegments(bin, { listFile, output: joined })

  await report?.('准备音乐', 0.78)
  const music = await resolveMusic(project, {
    duration: renderPlan.duration,
    timeline,
    workDir,
    bin,
    searchMusic: options.searchMusic,
    download: options.download,
    log: (message) => options.log?.(message),
  })

  await report?.('输出成片', 0.85)
  const outputName = `${project.id}-${Date.now()}.mp4`
  const outputPath = join(outputsDir, outputName)
  await ff.finalize(bin, {
    video: joined,
    output: outputPath,
    duration: renderPlan.duration,
    fade: project.settings.fade,
    music: music.path,
    musicVolume: project.settings.musicVolume,
  })
  const info = await ff.probe(bin, outputPath)
  const size = await stat(outputPath)
  const output = {
    name: outputName,
    bytes: size.size,
    duration: Number((info.duration ?? renderPlan.duration).toFixed(2)),
    width: info.width,
    height: info.height,
    fps: info.fps,
    createdAt: new Date().toISOString(),
    segments: renderPlan.segments.length,
    music: { source: music.source, mood: music.mood, detail: music.detail, attribution: music.attribution },
    timeline: timeline.map((item, order) => ({
      order,
      clip: clips[item.clipIndex] ? project.analysis.clips[item.clipIndex].name : String(item.clipIndex),
      start: item.start,
      duration: item.duration,
      score: item.score,
      reason: item.reason,
    })),
  }
  project.outputs = [output, ...(project.outputs ?? [])].slice(0, 10)
  await mutateProject(project.id, async (current) => {
    if (!current) return undefined
    current.outputs = [output, ...(current.outputs ?? [])].slice(0, 10)
    return saveProject(current)
  })
  // Intermediates are large (one file per segment plus the joined cut); drop them
  // once the film is safely on disk so repeated renders do not fill the disk.
  await cleanWork(workDir)
  return { output, plan: renderPlan, music }
}

/**
 * Remove intermediates from a previous render.
 * @param {string} workDir
 */
export async function cleanWork(workDir) {
  const entries = await readdir(workDir).catch(() => [])
  await Promise.all(entries
    .filter((name) => /\.(mp4|wav|txt|bin)$/i.test(name))
    .map((name) => import('node:fs/promises').then((fs) => fs.rm(join(workDir, name), { force: true }))))
}

/**
 * Extract storyboard thumbnails for the chosen segments.
 * @param {{ bin: string, project: object, timeline: Array<object>, workDir: string }} input
 */
export async function storyboard(input) {
  const thumbsDir = join(input.workDir, 'thumbs')
  await mkdir(thumbsDir, { recursive: true })
  const thumbs = []
  for (const [order, item] of input.timeline.entries()) {
    const clip = input.project.analysis.clips[item.clipIndex]
    if (!clip) continue
    const name = `thumb-${String(order).padStart(3, '0')}.jpg`
    const target = join(thumbsDir, name)
    try {
      await ff.extractFrame(input.bin, { input: clip.path, at: item.start + Math.min(0.6, item.duration / 2), output: target, width: 320 })
      thumbs.push({ order, name, clip: clip.name, start: item.start, duration: item.duration })
    } catch {
      // A missing thumbnail is cosmetic; the cut list still renders.
    }
  }
  return thumbs
}

/**
 * Re-read a project and make sure its directory still exists.
 * @param {string} id
 */
export async function loadProject(id) {
  const project = await readProject(id)
  if (!project) throw Object.assign(new Error(`项目不存在：${id}`), { status: 404 })
  return project
}

/** Report helper that also persists progress into the project state file. */
export function progressReporter(id) {
  return async (phase, progress, message = '') => {
    await setStatus(id, { phase, progress: Math.max(0, Math.min(1, progress)), message })
  }
}

/**
 * Reject source lists that are obviously too large.
 * @param {number} count
 */
export function assertSourceCount(count) {
  if (count > LIMITS.maxSources) throw new Error(`一次最多导入 ${LIMITS.maxSources} 个素材`)
}

export { LIMITS, GEOMETRY }
export { projectPaths, mediaKind, extname }
