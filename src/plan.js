/**
 * Turning measurements into a cut list: scene boundaries, interest scoring,
 * highlight selection, and timeline assembly. Pure functions only — the caller
 * owns probing and rendering, so this module stays testable without ffmpeg.
 */

/** How much each signal contributes to a window's interest score. */
const WEIGHTS = {
  scene: 1.0,
  motion: 0.55,
  loudness: 0.45,
  brightness: 0.25,
}

/**
 * Convert a scene-score series into cut points.
 * @param {Array<{ t: number, score: number }>} frames
 * @param {{ threshold?: number, minGap?: number }} [options]
 * @returns {number[]} boundary times, always starting at 0
 */
export function detectCuts(frames, options = {}) {
  const threshold = options.threshold ?? 0.18
  const minGap = options.minGap ?? 0.6
  const cuts = [0]
  for (const frame of frames) {
    if (frame.score < threshold) continue
    const last = cuts[cuts.length - 1]
    if (frame.t - last < minGap) continue
    cuts.push(Number(frame.t.toFixed(3)))
  }
  return cuts
}

/**
 * Split a clip into candidate windows of roughly `target` seconds, aligned to
 * real cut points where possible so segments start on a visual change.
 * @param {{
 *   index: number, path: string, duration: number,
 *   cuts: number[], levels: Array<{ t: number, rms: number }>,
 *   brightness: Array<{ t: number, y: number }>,
 * }} clip
 * @param {{ target?: number, min?: number, max?: number }} [options]
 * @returns {Array<{
 *   clipIndex: number, start: number, duration: number, score: number, reason: string,
 * }>}
 */
export function candidateWindows(clip, options = {}) {
  const target = options.target ?? 3
  const minLength = options.min ?? Math.max(0.8, target * 0.4)
  const maxLength = options.max ?? target * 2.2
  const duration = clip.duration
  if (duration < minLength) return []

  // Anchor starts on detected cuts; fall back to an even grid when a clip has none.
  const anchors = []
  for (const cut of clip.cuts) {
    if (cut >= duration - minLength) continue
    if (anchors.length === 0 || cut - anchors[anchors.length - 1] >= minLength * 0.75) anchors.push(cut)
  }
  if (anchors.length === 0) {
    for (let at = 0; at < duration - minLength; at += target) anchors.push(Number(at.toFixed(3)))
  }

  const windows = []
  for (const [order, start] of anchors.entries()) {
    const remaining = duration - start
    // Prefer a full target window; lengthen toward the next anchor when that
    // yields a nicer cut, but never past the clip or the max.
    const nextAnchor = anchors[order + 1]
    const room = nextAnchor === undefined ? remaining : Math.min(remaining, nextAnchor - start)
    const length = Math.max(minLength, Math.min(maxLength, room >= target ? target : room))
    const end = Math.min(duration, start + length)
    if (end - start < minLength) continue
    const scored = scoreWindow(clip, start, end)
    windows.push({
      clipIndex: clip.index,
      start: Number(start.toFixed(3)),
      duration: Number((end - start).toFixed(3)),
      score: scored.score,
      reason: scored.reason,
    })
  }
  return windows
}

/**
 * Score one time range using the measured signals.
 * @param {{
 *   cuts: number[], levels: Array<{ t: number, rms: number }>,
 *   brightness: Array<{ t: number, y: number }>,
 * }} clip
 * @param {number} start
 * @param {number} end
 * @returns {{ score: number, reason: string }}
 */
function scoreWindow(clip, start, end) {
  const span = Math.max(0.001, end - start)
  const cutsInside = clip.cuts.filter((cut) => cut > start + 0.15 && cut < end - 0.15).length
  // A cut near the start is a good entry point; too many inside means a busy,
  // fragmenting window.
  const sceneScore = cutsInside === 0 ? 0.45 : Math.max(0, 1 - Math.abs(cutsInside - 1) * 0.4)

  const loud = clip.levels.filter((level) => level.t >= start && level.t < end)
  const loudness = loud.length === 0 ? 0 : normalizeDb(mean(loud.map((level) => level.rms)))

  const bright = clip.brightness.filter((point) => point.t >= start && point.t < end)
  const brightness = bright.length < 2 ? 0 : normalizeRange(spread(bright.map((point) => point.y)), 0, 45)

  // Motion: mean absolute change of brightness between samples, which rises
  // with panning and subject movement.
  let motion = 0
  if (bright.length > 1) {
    const deltas = []
    for (let i = 1; i < bright.length; i += 1) deltas.push(Math.abs(bright[i].y - bright[i - 1].y))
    motion = normalizeRange(mean(deltas), 0, 12)
  }

  const score = sceneScore * WEIGHTS.scene
    + motion * WEIGHTS.motion
    + loudness * WEIGHTS.loudness
    + brightness * WEIGHTS.brightness

  const tags = []
  if (loudness > 0.62) tags.push('音频活跃')
  if (motion > 0.5) tags.push('画面动感')
  if (sceneScore > 0.4) tags.push('镜头清晰')
  if (brightness > 0.5) tags.push('明暗有变化')
  const reason = tags.length > 0 ? tags.join('·') : '平稳过渡'
  return { score: Number(score.toFixed(4)), reason }
}

/**
 * Pick the cut list for one target duration.
 * @param {Array<ReturnType<typeof candidateWindows>[number]>} windows
 * @param {{
 *   targetDuration: number, maxSegments?: number, minSegment?: number,
 *   order?: 'score' | 'chronological',
 * }} options
 * @returns {Array<ReturnType<typeof candidateWindows>[number]>}
 */
export function selectTimeline(windows, options) {
  const targetDuration = Math.max(1, options.targetDuration)
  const minSegment = options.minSegment ?? 1
  const maxSegments = options.maxSegments ?? 40
  const ranked = [...windows].sort((a, b) => b.score - a.score)

  const chosen = []
  let total = 0
  for (const window of ranked) {
    if (chosen.length >= maxSegments) break
    if (total >= targetDuration) break
    let take = window.duration
    const left = targetDuration - total
    if (take > left) take = Math.max(minSegment, Math.min(take, left))
    if (take < minSegment) continue
    chosen.push({ ...window, duration: Number(take.toFixed(3)) })
    total += take
  }
  if (chosen.length === 0) return []
  // Trim a small overshoot from the last segment rather than leaving the film long.
  const overshoot = total - targetDuration
  if (overshoot > 0.05) {
    const last = chosen[chosen.length - 1]
    const adjusted = last.duration - overshoot
    if (adjusted >= minSegment) last.duration = Number(adjusted.toFixed(3))
    else if (chosen.length > 1) chosen.pop()
  }
  if (options.order === 'chronological') {
    chosen.sort((a, b) => a.clipIndex - b.clipIndex || a.start - b.start)
  }
  return chosen
}

/**
 * Mean of a numeric array.
 * @param {number[]} values
 */
export function mean(values) {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

/**
 * Spread (max - min) of a numeric array.
 * @param {number[]} values
 */
function spread(values) {
  if (values.length === 0) return 0
  return Math.max(...values) - Math.min(...values)
}

/** Map dBFS (-60..0) onto 0..1. */
function normalizeDb(db) {
  return clamp((db + 45) / 45)
}

/** Map an arbitrary range onto 0..1. */
function normalizeRange(value, low, high) {
  return clamp((value - low) / (high - low))
}

/** Clamp into 0..1. */
function clamp(value) {
  if (Number.isNaN(value)) return 0
  return Math.max(0, Math.min(1, value))
}

/**
 * Choose a mood for the generated bed from the selected material.
 * @param {Array<{ score: number, reason: string }>} segments
 * @param {number} targetDuration
 * @returns {string}
 */
export function inferMood(segments, targetDuration) {
  const average = segments.length === 0 ? 0 : mean(segments.map((segment) => segment.score))
  const pace = segments.length / Math.max(1, targetDuration) * 60
  if (average > 1.25 && pace > 14) return 'upbeat'
  if (average > 1.05) return 'epic'
  if (average < 0.6) return 'calm'
  if (pace < 9) return 'chill'
  return 'warm'
}

/**
 * Build the render plan for the chosen segments.
 * @param {{
 *   clips: Array<{ path: string, info: { hasAudio: boolean, width: number, height: number } }>,
 *   timeline: Array<{ clipIndex: number, start: number, duration: number }>,
 *   width: number, height: number, fps: number,
 * }} input
 * @returns {{ width: number, height: number, fps: number, duration: number, segments: Array<object> }}
 */
export function buildRenderPlan(input) {
  const segments = input.timeline.map((item, order) => {
    const clip = input.clips[item.clipIndex]
    return {
      order,
      input: clip.path,
      start: item.start,
      duration: item.duration,
      hasAudio: Boolean(clip.info.hasAudio),
    }
  })
  const duration = segments.reduce((sum, segment) => sum + segment.duration, 0)
  return { width: input.width, height: input.height, fps: input.fps, duration: Number(duration.toFixed(3)), segments }
}
