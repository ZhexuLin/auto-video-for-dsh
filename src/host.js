/**
 * dsh-video-studio — Host half.
 *
 * Turns a pile of uploaded clips into a finished film: probe and measure every
 * source, pick the most interesting moments, cut and join them, then lay a music
 * bed under the result (an uploaded track, a searched one, or one generated here).
 *
 * Two surfaces share the same service functions: the `/video-studio` web routes
 * the panel talks to, and the `video_studio` agent tool.
 */
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname, join } from 'node:path'

import * as library from './library.js'
import * as pipeline from './pipeline.js'
import { moodNames } from './music.js'
import { LICENSE, catalogMoods, catalogSize } from './music-library.js'

export const name = 'dsh-video-studio'
export const inject = ['webServer', 'tools']

/** Cap for a JSON request body. */
const MAX_JSON = 4_000_000
/** Cap for one uploaded media file (bytes). */
const MAX_UPLOAD = 2_000_000_000

/** Content types the media route may serve. */
const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
}

/** Copy shown in the panel; the client picks a locale, the host only serves data. */
const MESSAGES = {
  unauthorized: '未授权：请从 DSH 页面访问',
  missingProject: '项目不存在',
  noFfmpeg: '没有找到 ffmpeg',
}

/**
 * Send a JSON response.
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function json(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/**
 * Read a request body with a hard cap.
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/**
 * Read and parse a JSON request body.
 * @param {import('node:http').IncomingMessage} req
 */
async function readJson(req) {
  const raw = await readBody(req, MAX_JSON)
  if (raw.length === 0) return {}
  try {
    return JSON.parse(raw.toString('utf8'))
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 })
  }
}

/**
 * Ask the connection service whether this request may use the plugin's routes.
 * The web server does not authorize plugin routes, so every request checks.
 * @param {any} ctx
 * @param {import('node:http').IncomingMessage} req
 */
export function requestRejection(ctx, req) {
  const connection = ctx.get('connection')
  if (typeof connection?.requestRejection !== 'function') return 403
  return connection.requestRejection({ headers: req.headers })
}

/**
 * Stream a file with Range support, so the panel can seek in the preview.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} file
 */
async function sendFile(req, res, file) {
  let info
  try {
    info = await stat(file)
  } catch {
    json(res, 404, { error: '文件不存在' })
    return
  }
  const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream'
  const range = req.headers.range
  res.setHeader('accept-ranges', 'bytes')
  res.setHeader('content-type', type)
  res.setHeader('cache-control', 'no-store')
  if (typeof range === 'string') {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
    if (match) {
      const start = match[1] === '' ? Math.max(0, info.size - Number(match[2] || 0)) : Number(match[1])
      const end = match[2] === '' || match[1] === '' ? info.size - 1 : Math.min(Number(match[2]), info.size - 1)
      if (start > end || start >= info.size) {
        res.writeHead(416, { 'content-range': `bytes */${info.size}` })
        res.end()
        return
      }
      res.writeHead(206, {
        'content-length': end - start + 1,
        'content-range': `bytes ${start}-${end}/${info.size}`,
      })
      if (req.method === 'HEAD') {
        res.end()
        return
      }
      createReadStream(file, { start, end }).pipe(res)
      return
    }
  }
  res.writeHead(200, { 'content-length': info.size })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(file).pipe(res)
}

/** Render jobs currently running, keyed by project id. */
const running = new Map()

/**
 * Run one render in the background, recording progress in the project file.
 * @param {any} ctx
 * @param {string} id
 * @param {{ path: string }} ffmpeg
 */
function startRender(ctx, id, ffmpeg) {
  if (running.has(id)) return running.get(id)
  const task = (async () => {
    const paths = library.projectPaths(id)
    const project = await pipeline.loadProject(id)
    await library.setStatus(id, { phase: 'analyzing', progress: 0.02, message: '开始处理' })
    try {
      const analysis = project.analysis?.windows?.length ? undefined : await pipeline.analyze(project, pipeline.progressReporter(id))
      if (analysis) project.analysis = analysis.analysis
      await library.setStatus(id, { phase: 'rendering', progress: 0.1, message: '渲染中' })
      const result = await pipeline.render(project, {
        bin: ffmpeg.path,
        workDir: paths.work,
        outputsDir: paths.outputs,
        report: async (phase, progress) => {
          await library.setStatus(id, { phase: 'rendering', progress: 0.1 + progress * 0.85, message: phase })
        },
        searchMusic: (query) => searchMusic(ctx, query),
        log: (message) => void library.setStatus(id, { phase: 'rendering', progress: 0.8, message }),
      })
      await library.setStatus(id, { phase: 'done', progress: 1, message: '成片已生成' })
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await library.setStatus(id, { phase: 'failed', progress: 0, message })
      throw error
    } finally {
      running.delete(id)
    }
  })()
  running.set(id, task)
  task.catch(() => {})
  return task
}

/**
 * Search for a royalty-free track through the web service.
 * @param {any} ctx
 * @param {string} query
 */
async function searchMusic(ctx, query) {
  const web = ctx.get('web')
  if (typeof web?.search !== 'function') return undefined
  try {
    const result = await web.search({ query, maxResults: 8 })
    const source = (result?.sources ?? []).find((entry) => /\.(mp3|m4a|ogg|wav|flac)(\?|$)/i.test(entry.url ?? ''))
      ?? (result?.sources ?? [])[0]
    if (!source?.url) return undefined
    return { url: source.url, title: source.title }
  } catch {
    return undefined
  }
}

/**
 * Summarize a project for list views.
 * @param {object} project
 */
function summarize(project) {
  const analysis = project.analysis
  return {
    id: project.id,
    name: project.name,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    settings: project.settings,
    status: project.status,
    sourceCount: project.sources.length,
    sources: project.sources.map((source) => ({
      sourceId: source.sourceId,
      name: source.name,
      kind: source.kind,
      role: source.role,
      bytes: source.bytes,
    })),
    totalFootage: analysis?.totalFootage ?? 0,
    clipCount: analysis?.clips?.length ?? 0,
    latestOutput: project.outputs?.[0] ?? undefined,
    outputs: project.outputs ?? [],
  }
}

/**
 * Drop `undefined` members so tool results stay lossless JSON.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function plain(value) {
  return JSON.parse(JSON.stringify(value))
}

/**
 * Describe the plugin's capabilities and environment.
 * @param {any} ctx
 * @param {object} config
 */
async function health(ctx, config) {
  let ffmpeg
  let error
  try {
    ffmpeg = await pipeline.requireFfmpeg(config?.ffmpegPath)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }
  const web = ctx.get('web')
  return {
    ok: Boolean(ffmpeg),
    ffmpeg: ffmpeg ? { path: ffmpeg.path, version: ffmpeg.version, source: ffmpeg.source } : undefined,
    error,
    musicModes: ['auto', 'search', 'generate', 'upload', 'none'],
    moods: moodNames(),
    catalog: { tracks: catalogSize(), moods: catalogMoods(), license: LICENSE },
    searchReady: typeof web?.search === 'function',
    studioRoot: library.studioRoot(),
  }
}

/**
 * Apply a settings patch and persist it.
 * @param {string} id
 * @param {object} patch
 */
async function updateSettings(id, patch) {
  return library.mutateProject(id, async (project) => {
    if (!project) throw Object.assign(new Error('项目不存在'), { status: 404 })
    const { name, ...settings } = patch ?? {}
    project.settings = pipeline.mergeSettings(project.settings, settings)
    if (typeof name === 'string' && name.trim()) project.name = name.trim().slice(0, 120)
    return library.writeProject(project)
  })
}

/**
 * Import one uploaded file into a project.
 * @param {string} id
 * @param {Buffer} data
 * @param {string} fileName
 * @param {string} role
 */
async function importUpload(id, file, role) {
  const kind = library.mediaKind(file.name)
  if (!kind) throw Object.assign(new Error(`不支持的文件类型：${file.name}`), { status: 415 })
  // Validate before consuming the body: a rejected upload should not stream
  // gigabytes into a project that cannot accept it.
  const existing = await library.readProject(id)
  if (!existing) throw Object.assign(new Error('项目不存在'), { status: 404 })
  if (existing.sources.length >= 60) throw Object.assign(new Error('一个项目最多 60 个素材'), { status: 400 })
  const saved = await library.addSourceFromStream(id, file)
  const source = {
    ...saved,
    kind,
    role: kind === 'audio' ? 'music' : (role === 'music' ? 'music' : 'footage'),
    addedAt: new Date().toISOString(),
  }
  return library.mutateProject(id, async (project) => {
    if (!project) throw Object.assign(new Error('项目不存在'), { status: 404 })
    if (project.sources.length >= 60) throw Object.assign(new Error('一个项目最多 60 个素材'), { status: 400 })
    project.sources.push(source)
    await library.writeProject(project)
    return source
  })
}

/**
 * Import files that already live on this machine.
 * @param {string} id
 * @param {string[]} paths
 */
async function importPaths(id, paths) {
  const prepared = []
  for (const filePath of paths) {
    const name = filePath.split('/').pop() ?? filePath
    const kind = library.mediaKind(name)
    if (!kind) continue
    const saved = await library.addSourceFromPath(id, filePath)
    prepared.push({
      ...saved,
      kind,
      role: kind === 'audio' ? 'music' : 'footage',
      addedAt: new Date().toISOString(),
    })
  }
  return library.mutateProject(id, async (project) => {
    if (!project) throw Object.assign(new Error('项目不存在'), { status: 404 })
    const added = []
    for (const source of prepared) {
      if (project.sources.some((entry) => entry.sourceId === source.sourceId)) continue
      project.sources.push(source)
      added.push(source)
    }
    if (added.length > 0) await library.writeProject(project)
    return added
  })
}

/**
 * Route one request under the plugin prefix.
 * @param {any} ctx
 * @param {object} config
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
/**
 * Project ids are generated hex strings. Rejecting anything else keeps a
 * crafted id from walking out of the projects directory, because every path is
 * built by joining the id onto a root.
 * @param {string} id
 */
export function validProjectId(id) {
  return typeof id === 'string' && /^[0-9a-z]{1,32}$/.test(id)
}

/**
 * Read the project id off a request, refusing anything that is not a plain id.
 * @param {URL} url
 */
function requireId(url) {
  const id = url.searchParams.get('id') ?? ''
  if (!validProjectId(id)) throw Object.assign(new Error(`项目 id 无效：${id || '（空）'}`), { status: 400 })
  return id
}

async function route(ctx, config, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname.replace(/^\/video-studio/, '')
  const method = req.method ?? 'GET'

  if (path === '/api/health' && method === 'GET') {
    json(res, 200, await health(ctx, config))
    return
  }

  if (path === '/api/projects' && method === 'GET') {
    const projects = await library.listProjects()
    json(res, 200, { projects: projects.map(summarize) })
    return
  }

  if (path === '/api/projects' && method === 'POST') {
    const body = await readJson(req)
    const project = await library.createProject({ name: body.name, settings: body.settings })
    json(res, 201, { project: summarize(project) })
    return
  }

  if (path === '/api/project' && method === 'GET') {
    const id = requireId(url)
    const project = await library.readProject(id)
    if (!project) {
      json(res, 404, { error: MESSAGES.missingProject })
      return
    }
    json(res, 200, { project: { ...summarize(project), analysis: project.analysis ?? null } })
    return
  }

  if (path === '/api/project' && method === 'DELETE') {
    const id = requireId(url)
    // readProject answers undefined for an unknown id; deleting it would report
    // a success that removed nothing.
    if (!(await library.readProject(id))) {
      json(res, 404, { error: `项目不存在：${id}` })
      return
    }
    await library.deleteProject(id)
    json(res, 200, { ok: true })
    return
  }

  if (path === '/api/project/settings' && method === 'POST') {
    const body = await readJson(req)
    if (!validProjectId(body.id)) throw Object.assign(new Error(`项目 id 无效：${body.id || '（空）'}`), { status: 400 })
    const project = await updateSettings(body.id, body.settings ?? {})
    // The panel keeps analysis on screen across a settings save, so send it
    // back rather than letting the summary erase the thumbnails.
    json(res, 200, { project: { ...summarize(project), analysis: project.analysis ?? null } })
    return
  }

  if (path === '/api/project/upload' && method === 'POST') {
    const id = requireId(url)
    const fileName = decodeURIComponent(req.headers['x-file-name'] ?? 'upload.bin')
    const role = String(req.headers['x-file-role'] ?? 'footage')
    const source = await importUpload(id, { name: fileName, stream: req, maxBytes: MAX_UPLOAD }, role)
    json(res, 201, { source })
    return
  }

  if (path === '/api/project/import' && method === 'POST') {
    const body = await readJson(req)
    if (!validProjectId(body.id)) throw Object.assign(new Error(`项目 id 无效：${body.id || '（空）'}`), { status: 400 })
    const added = await importPaths(body.id, body.paths ?? [])
    json(res, 200, { added })
    return
  }

  if (path === '/api/project/analyze' && method === 'POST') {
    const body = await readJson(req)
    if (!validProjectId(body.id)) throw Object.assign(new Error(`项目 id 无效：${body.id || '（空）'}`), { status: 400 })
    const project = await pipeline.loadProject(body.id)
    const ffmpeg = await pipeline.requireFfmpeg(config?.ffmpegPath)
    const result = await pipeline.analyze(project, pipeline.progressReporter(body.id))
    json(res, 200, { project: { ...summarize(project), analysis: result.analysis }, ffmpeg: ffmpeg.version })
    return
  }

  if (path === '/api/project/plan' && method === 'GET') {
    const id = requireId(url)
    const project = await pipeline.loadProject(id)
    const timeline = pipeline.planTimeline(project)
    json(res, 200, { timeline })
    return
  }

  if (path === '/api/project/render' && method === 'POST') {
    const body = await readJson(req)
    if (!validProjectId(body.id)) throw Object.assign(new Error(`项目 id 无效：${body.id || '（空）'}`), { status: 400 })
    const ffmpeg = await pipeline.requireFfmpeg(config?.ffmpegPath)
    if (body.settings) await updateSettings(body.id, body.settings)
    const task = startRender(ctx, body.id, ffmpeg)
    json(res, 202, { started: true })
    task.catch(() => {})
    return
  }

  if (path === '/api/project/status' && method === 'GET') {
    const id = requireId(url)
    const project = await library.readProject(id)
    if (!project) {
      json(res, 404, { error: MESSAGES.missingProject })
      return
    }
    json(res, 200, { status: project.status, running: running.has(id), latestOutput: project.outputs?.[0] ?? null })
    return
  }

  if (path === '/media' && (method === 'GET' || method === 'HEAD')) {
    const id = requireId(url)
    const name = url.searchParams.get('name') ?? ''
    const kind = url.searchParams.get('kind') ?? 'output'
    const project = await library.readProject(id)
    if (!project) {
      json(res, 404, { error: MESSAGES.missingProject })
      return
    }
    const paths = library.projectPaths(id)
    if (kind === 'thumb') {
      await sendFile(req, res, join(paths.work, 'thumbs', library.safeName(name)))
      return
    }
    if (kind === 'source') {
      const source = project.sources.find((entry) => entry.name === name)
      if (!source) {
        json(res, 404, { error: '素材不存在' })
        return
      }
      await sendFile(req, res, source.path)
      return
    }
    await sendFile(req, res, join(paths.outputs, library.safeName(name)))
    return
  }

  json(res, 404, { error: '未知接口' })
}

/**
 * Register the agent tool.
 * @param {any} ctx
 * @param {object} config
 */
function registerTool(ctx, config) {
  const parameters = {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        enum: ['projects', 'create', 'import', 'analyze', 'plan', 'render', 'status', 'settings'],
        description: '要执行的操作：projects 列出项目；create 新建项目；import 导入素材；analyze 分析素材；plan 预览剪辑方案；render 渲染成片；status 查看进度；settings 修改设置。',
      },
      projectId: { type: 'string', description: '项目 id；除 projects、create 外都需要。' },
      name: { type: 'string', description: 'create/settings：项目名称。' },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'import：本机素材的绝对路径或相对工作目录的路径，可混有视频与音频。',
      },
      settings: {
        type: 'object',
        additionalProperties: false,
        description: 'create/render/settings：剪辑参数。',
        properties: {
          targetDuration: { type: 'number', description: '成片目标时长（秒），3–600。' },
          aspect: { type: 'string', enum: ['landscape', 'portrait', 'square'], description: '画面比例。' },
          resolution: { type: 'string', enum: ['720p', '1080p', '4k'], description: '输出分辨率。' },
          fps: { type: 'number', description: '输出帧率，12–60。' },
          segmentLength: { type: 'number', description: '单个镜头的目标长度（秒）。' },
          fade: { type: 'number', description: '首尾淡入淡出时长（秒）。' },
          musicVolume: { type: 'number', description: '背景音乐音量，0–1。' },
          music: {
            type: 'string',
            enum: ['auto', 'search', 'generate', 'upload', 'none'],
            description: '音乐来源：auto 优先用上传音乐，其次搜索，最后生成；search 只搜索；generate 只生成；upload 只用上传的音乐；none 不加音乐。',
          },
          mood: { type: 'string', description: '生成音乐的情绪，如 calm/warm/upbeat/epic/chill，auto 表示自动判断。' },
          seed: { type: 'number', description: '生成音乐的随机种子。' },
        },
      },
    },
  }

  const output = {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        summary: { type: 'string' },
        projectId: { type: 'string' },
        project: { type: 'object' },
        timeline: { type: 'array' },
        output: { type: 'object' },
      },
    },
    render: (_args, value) => [{ type: 'text', text: value?.summary ?? '已完成' }],
  }

  ctx.tools.register({
    name: 'video_studio',
    description: '自动剪辑视频成片：把若干视频素材分析后挑出精彩片段，拼接、配乐并输出 MP4。action 决定这一步做什么。',
    parameters,
    output,
    isConcurrencySafe: false,
    timeoutMs: 30 * 60_000,
    async execute(args, exec) {
      const action = String(args.action ?? '')
      const id = args.projectId ? String(args.projectId) : ''

      if (action === 'projects') {
        const projects = await library.listProjects()
        const lines = projects.map((project) => `- ${project.name}（${project.id}）：${project.sources.length} 个素材，${project.outputs?.length ?? 0} 个成片`)
        return plain({
          summary: projects.length === 0 ? '还没有项目。' : `共 ${projects.length} 个项目：\n${lines.join('\n')}`,
          projects: projects.map(summarize),
        })
      }

      if (action === 'create') {
        const project = await library.createProject({ name: args.name, settings: args.settings })
        return plain({
          summary: `已创建项目「${project.name}」（${project.id}）。下一步用 action=import 导入素材。`,
          projectId: project.id,
          project: summarize(project),
        })
      }

      if (!id) throw new Error('这个操作需要 projectId')
      const project = await pipeline.loadProject(id)

      if (action === 'import') {
        const files = Array.isArray(args.files) ? args.files.map(String) : []
        if (files.length === 0) throw new Error('import 需要 files')
        const added = await importPaths(id, files)
        const updated = await pipeline.loadProject(id)
        return plain({
          summary: added.length === 0
            ? '这些文件都已导入过，没有新增素材。'
            : `已导入 ${added.length} 个素材：${added.map((source) => source.name).join('、')}。下一步用 action=analyze 分析。`,
          projectId: id,
          project: summarize(updated),
        })
      }

      if (action === 'analyze') {
        const ffmpeg = await pipeline.requireFfmpeg(config?.ffmpegPath)
        void ffmpeg
        const result = await pipeline.analyze(project, pipeline.progressReporter(id))
        const lines = result.analysis.clips.map((clip) => `- ${clip.name}：${clip.duration.toFixed(1)}s，${clip.cuts} 个镜头切点，${clip.hasAudio ? '有声音' : '无声'}`)
        return plain({
          summary: `分析完成：${result.analysis.clips.length} 段素材共 ${result.analysis.totalFootage.toFixed(1)} 秒，候选片段 ${result.analysis.windows.length} 个。\n${lines.join('\n')}\n下一步用 action=render 出片，或用 action=plan 先看剪辑方案。`,
          projectId: id,
          project: summarize({ ...project, analysis: result.analysis }),
        })
      }

      if (action === 'plan') {
        const timeline = pipeline.planTimeline(project)
        const [width, height] = pipeline.frameSize(project.settings)
        return plain({
          summary: `剪辑方案：${timeline.length} 个片段，共 ${timeline.reduce((sum, item) => sum + item.duration, 0).toFixed(1)} 秒，输出 ${width}x${height}。`,
          projectId: id,
          timeline,
        })
      }

      if (action === 'settings') {
        const updated = await updateSettings(id, { ...(args.settings ?? {}), name: args.name })
        return plain({
          summary: `已更新设置：时长 ${updated.settings.targetDuration}s，${updated.settings.aspect} / ${updated.settings.resolution}，音乐 ${updated.settings.music}。`,
          projectId: id,
          project: summarize(updated),
        })
      }

      if (action === 'status') {
        return plain({
          summary: `项目「${project.name}」状态：${project.status?.phase ?? 'idle'}${project.status?.message ? `（${project.status.message}）` : ''}。`,
          projectId: id,
          project: summarize(project),
        })
      }

      if (action === 'render') {
        if (args.settings) await updateSettings(id, args.settings)
        const ffmpeg = await pipeline.requireFfmpeg(config?.ffmpegPath)
        const fresh = await pipeline.loadProject(id)
        if (!fresh.analysis?.windows?.length) {
          await pipeline.analyze(fresh, pipeline.progressReporter(id))
        }
        const task = startRender(ctx, id, ffmpeg)
        const result = await task
        void exec
        const output = result.output
        const credit = output.music.attribution ? `（署名：${output.music.attribution}）` : ''
        return plain({
          summary: `成片已生成：${output.duration} 秒，${output.width}x${output.height}，${(Number(output.bytes || 0) / 1e6).toFixed(1)} MB，${output.segments} 个片段。音乐：${output.music.detail ?? output.music.source}${credit}。`,
          projectId: id,
          output,
          timeline: output.timeline,
        })
      }

      throw new Error(`不支持的操作：${action}`)
    },
  })
}

/**
 * Plugin entry.
 * @param {any} ctx
 * @param {{ ffmpegPath?: string }} [config]
 */
export function apply(ctx, config = {}) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/video-studio',
    handler: async (req, res) => {
      const rejection = requestRejection(ctx, req)
      if (rejection) {
        json(res, rejection, { error: MESSAGES.unauthorized })
        return
      }
      try {
        await route(ctx, config, req, res)
      } catch (error) {
        const status = Number(error?.status) || 500
        const message = error instanceof Error ? error.message : String(error)
        if (!res.headersSent) json(res, status, { error: message })
        else res.end()
      }
    },
  }), 'dsh-video-studio: /video-studio routes')

  ctx.effect(() => {
    registerTool(ctx, config)
    return () => {}
  }, 'dsh-video-studio: video_studio tool')

  ctx.effect(() => () => {
    for (const task of running.values()) task.catch(() => {})
    running.clear()
  }, 'dsh-video-studio: running jobs')
}

export default { name, inject, apply }
