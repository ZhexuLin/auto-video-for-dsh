/**
 * Project storage: one directory per project under the DSH home, with a small
 * JSON state file as the single source of truth for the UI and the tools.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline as streamPipeline } from 'node:stream/promises'

/** Extensions the importer accepts as video. */
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi', '.flv', '.wmv', '.ts', '.mpg', '.mpeg', '.3gp'])
/** Extensions the importer accepts as a music file. */
export const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.aiff', '.aif'])

/** Where every project lives. */
export function studioRoot(env = process.env) {
  if (env.DSH_VIDEO_STUDIO_HOME) return env.DSH_VIDEO_STUDIO_HOME
  const home = env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'dsh-video-studio')
}

/** Projects directory. */
export function projectsRoot(env = process.env) {
  return join(studioRoot(env), 'projects')
}

/**
 * Stable identifier derived from a path, so re-importing the same file is idempotent.
 * @param {string} value
 */
export function shortId(value) {
  return createHash('sha1').update(value).digest('hex').slice(0, 12)
}

/** A fresh project id. */
export function newProjectId() {
  return randomUUID().replace(/-/g, '').slice(0, 16)
}

/**
 * Directory layout for one project.
 *
 * The id is asserted here rather than at every call site: every path below is
 * built by joining it onto the projects root, so an id containing separators or
 * dots would escape that root.
 * @param {string} id
 */
export function projectPaths(id) {
  if (typeof id !== 'string' || !/^[0-9a-z]{1,32}$/.test(id)) {
    throw Object.assign(new Error(`项目 id 无效：${String(id)}`), { status: 400 })
  }
  const dir = join(projectsRoot(), id)
  return {
    dir,
    state: join(dir, 'project.json'),
    sources: join(dir, 'sources'),
    work: join(dir, 'work'),
    outputs: join(dir, 'outputs'),
  }
}

/**
 * Create the directories a project needs.
 * @param {string} id
 */
export async function ensureProjectDirs(id) {
  const paths = projectPaths(id)
  await Promise.all([paths.sources, paths.work, paths.outputs].map((dir) => mkdir(dir, { recursive: true })))
  return paths
}

/**
 * Read one project, or undefined when it does not exist.
 * @param {string} id
 */
export async function readProject(id) {
  try {
    const raw = await readFile(projectPaths(id).state, 'utf8')
    return JSON.parse(raw)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Per-project write queues. A render updates the status file repeatedly while
 * the panel reads it; without a queue two read-modify-write cycles interleave
 * and the JSON lands truncated. Every mutation funnels through here.
 * @type {Map<string, Promise<unknown>>}
 */
const writeQueues = new Map()

/**
 * Run a mutation against one project with exclusive access.
 * @template T
 * @param {string} id
 * @param {(project: object | undefined) => Promise<T> | T} mutate
 * @returns {Promise<T>}
 */
export async function mutateProject(id, mutate) {
  const previous = writeQueues.get(id) ?? Promise.resolve()
  const next = previous.then(async () => {
    const project = await readProject(id)
    return mutate(project)
  })
  writeQueues.set(id, next.catch(() => {}))
  try {
    return await next
  } finally {
    if (writeQueues.get(id) === next) writeQueues.delete(id)
  }
}

/**
 * Persist a project state file atomically: write a sibling temp file, then
 * rename it over the target, so a reader never observes a partial write.
 * @param {object} project
 */
export async function writeProject(project) {
  const paths = projectPaths(project.id)
  await mkdir(paths.dir, { recursive: true })
  project.updatedAt = new Date().toISOString()
  const temp = `${paths.state}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
  await writeFile(temp, JSON.stringify(project, null, 2), 'utf8')
  await rename(temp, paths.state)
  return project
}

/**
 * List every project, newest first.
 * @returns {Promise<object[]>}
 */
export async function listProjects() {
  let entries
  try {
    entries = await readdir(projectsRoot(), { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const projects = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const project = await readProject(entry.name).catch(() => undefined)
    if (project) projects.push(project)
  }
  projects.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  return projects
}

/**
 * Create an empty project.
 * @param {{ name?: string, settings?: object }} [input]
 */
export async function createProject(input = {}) {
  const id = newProjectId()
  await ensureProjectDirs(id)
  const now = new Date().toISOString()
  const project = {
    id,
    name: input.name?.trim() || '未命名成片',
    createdAt: now,
    updatedAt: now,
    settings: {
      targetDuration: 30,
      aspect: 'landscape',
      resolution: '1080p',
      fps: 30,
      segmentLength: 3,
      fade: 0.8,
      musicVolume: 0.4,
      music: 'auto',
      mood: 'auto',
      seed: 1,
      ...input.settings,
    },
    sources: [],
    analysis: undefined,
    outputs: [],
    status: { phase: 'idle', progress: 0, message: '', updatedAt: now },
  }
  await writeProject(project)
  return project
}

/**
 * Delete a project and everything it stored.
 * @param {string} id
 */
export async function deleteProject(id) {
  await rm(projectPaths(id).dir, { recursive: true, force: true })
}

/**
 * Copy one uploaded file into the project's sources directory.
 * @param {string} id
 * @param {{ name: string, data: Uint8Array }} file
 */
export async function addSourceFromBytes(id, file) {
  const paths = await ensureProjectDirs(id)
  const safe = safeName(file.name)
  const sourceId = shortId(`${safe}:${file.data.byteLength}`)
  const target = join(paths.sources, `${sourceId}${extname(safe).toLowerCase()}`)
  await writeFile(target, file.data)
  return { sourceId, path: target, name: safe, bytes: file.data.byteLength }
}

/**
 * Stream one upload into the project's sources directory without buffering the
 * whole file in memory. The source id depends on the final byte count, so the
 * file lands under a temporary name and is renamed once the size is known.
 * @param {string} id
 * @param {{ name: string, stream: AsyncIterable<Uint8Array>, maxBytes?: number }} file
 */
export async function addSourceFromStream(id, file) {
  const paths = await ensureProjectDirs(id)
  const safe = safeName(file.name)
  const limit = Number.isFinite(file.maxBytes) ? file.maxBytes : 2_000_000_000
  const temp = join(paths.sources, `.incoming-${process.pid}-${Math.random().toString(16).slice(2)}.part`)
  let bytes = 0
  const counter = new Transform({
    transform(chunk, _encoding, done) {
      bytes += chunk.length
      if (bytes > limit) {
        done(Object.assign(new Error('文件超过大小上限'), { status: 413 }))
        return
      }
      done(null, chunk)
    },
  })
  try {
    await streamPipeline(file.stream, counter, createWriteStream(temp))
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  if (bytes === 0) {
    await rm(temp, { force: true })
    throw Object.assign(new Error('上传内容为空'), { status: 400 })
  }
  const sourceId = shortId(`${safe}:${bytes}`)
  const target = join(paths.sources, `${sourceId}${extname(safe).toLowerCase()}`)
  await rename(temp, target)
  return { sourceId, path: target, name: safe, bytes }
}

/**
 * Register an existing file on disk as a project source without copying it.
 * @param {string} id
 * @param {string} filePath
 */
export async function addSourceFromPath(id, filePath) {
  const info = await stat(filePath)
  const safe = safeName(basename(filePath))
  return {
    sourceId: shortId(`${filePath}:${info.size}`),
    path: filePath,
    name: safe,
    bytes: info.size,
  }
}

/**
 * Strip path separators and control characters from an uploaded file name.
 * @param {string} name
 */
export function safeName(name) {
  const base = basename(String(name || 'file')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim()
  return base.length === 0 ? 'file' : base.slice(0, 120)
}

/**
 * Guess whether a file is video or audio from its extension.
 * @param {string} name
 * @returns {'video' | 'audio' | undefined}
 */
export function mediaKind(name) {
  const ext = extname(String(name || '')).toLowerCase()
  if (VIDEO_EXTENSIONS.has(ext)) return 'video'
  if (AUDIO_EXTENSIONS.has(ext)) return 'audio'
  return undefined
}

/**
 * Open a stored output for streaming.
 * @param {string} id
 * @param {string} name
 */
export async function openOutput(id, name) {
  const safe = safeName(name)
  const target = join(projectPaths(id).outputs, safe)
  const info = await stat(target)
  return { path: target, size: info.size, stream: () => createReadStream(target) }
}

/**
 * Open a stored source for streaming (used by the storyboard previews).
 * @param {string} id
 * @param {string} name
 */
export async function openSource(id, name) {
  const safe = safeName(name)
  const target = join(projectPaths(id).sources, safe)
  const info = await stat(target)
  return { path: target, size: info.size }
}

/**
 * Update a project's status block.
 * @param {string} id
 * @param {{ phase: string, progress?: number, message?: string }} status
 */
export async function setStatus(id, status) {
  return mutateProject(id, async (project) => {
    if (!project) return undefined
    project.status = { ...status, updatedAt: new Date().toISOString() }
    return writeProject(project)
  })
}
