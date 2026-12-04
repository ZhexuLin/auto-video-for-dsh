window.__ModuleLoader__.load({ id: 'dsh-video-studio', factory: (require) => {
  const module = { exports: {} }
  const exports = module.exports
  const React = require('react')
  const h = React.createElement

  /* ---------------------------------------------------------------- store -- */

  const listeners = new Set()
  const store = {
    open: false,
    view: 'projects',
    health: null,
    projects: [],
    project: null,
    busy: '',
    error: '',
    notice: '',
  }

  function emit() {
    for (const listener of listeners) listener()
  }

  function set(patch) {
    Object.assign(store, patch)
    emit()
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function useStore() {
    const [, force] = React.useReducer((count) => count + 1, 0)
    React.useEffect(() => subscribe(force), [])
    return store
  }

  /* ------------------------------------------------------------------ api -- */

  // Absolute prefix: the Host half registers the `/video-studio` route prefix on
  // the same origin as this page, so a root-absolute URL is always correct.
  const BASE = '/video-studio/'

  async function api(path, options, timeoutMs) {
    const limit = typeof timeoutMs === 'number' ? timeoutMs : 20000
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), limit)
    let response
    try {
      response = await fetch(BASE + path, { ...(options || {}), signal: controller.signal })
    } catch (error) {
      if (error && error.name === 'AbortError') throw new Error('请求超时，请稍后重试')
      throw error
    } finally {
      clearTimeout(timer)
    }
    const text = await response.text()
    let body = {}
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = { error: text.slice(0, 200) }
    }
    if (!response.ok) throw new Error(body.error || `请求失败（${response.status}）`)
    return body
  }

  function postJson(path, value, timeoutMs) {
    return api(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(value),
    }, timeoutMs)
  }

  async function refreshProjects() {
    const body = await api('api/projects')
    set({ projects: body.projects || [] })
    return body.projects || []
  }

  async function openProject(id) {
    const body = await api(`api/project?id=${encodeURIComponent(id)}`)
    set({ project: body.project, view: 'editor', error: '' })
    return body.project
  }

  async function refreshProject() {
    if (!store.project) return
    const body = await api(`api/project?id=${encodeURIComponent(store.project.id)}`)
    set({ project: body.project })
    return body.project
  }

  // Busy lock with a token: two overlapping tasks must not clear each other's
  // lock, and closing the panel must drop a lock that no longer has a UI.
  let busyToken = 0

  // Settings writes are serialised by a second token. It lives at module scope
  // because the busy lock re-renders the editor, and a per-render token would
  // reset to zero on every repaint and stop ordering anything.
  let settingsToken = 0

  function withBusy(label, work) {
    const mine = ++busyToken
    const alive = () => mine === busyToken
    set({ busy: label, error: '', notice: '' })
    return work(alive)
      .then(() => true)
      .catch((error) => {
        if (alive()) set({ error: error.message || String(error) })
        // Callers that optimistically painted a value need to know the write
        // failed so they can put the previous value back on screen.
        return false
      })
      .finally(() => {
        if (alive()) set({ busy: '' })
      })
  }

  function closePanel() {
    busyToken += 1
    stopAnalyzePoll()
    set({ open: false, busy: '', error: '', notice: '' })
  }

  // The analysis request is a long single POST; its progress poller must not
  // survive the panel, otherwise it keeps hitting the Host for up to 30 minutes.
  let analyzeTimer = null

  function stopAnalyzePoll() {
    if (analyzeTimer) {
      clearInterval(analyzeTimer)
      analyzeTimer = null
    }
  }

  // The host drawer mask sits above the shell overlay layer, so on narrow
  // windows an open drawer would swallow every click on this panel. Close it
  // first; the click that opened us already decided what the user wants.
  function dismissDrawer() {
    const mask = document.querySelector('[data-sidebar-mask]')
    if (mask && window.getComputedStyle(mask).pointerEvents !== 'none') mask.click()
  }

  /* ------------------------------------------------------------- styling -- */

  const CSS = `
  .vs-root { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; pointer-events: auto; }
  .vs-scrim { position: absolute; inset: 0; background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, .45)); backdrop-filter: blur(2px); }
  .vs-panel { position: relative; width: min(1080px, 94vw); height: min(760px, 88vh); display: flex; flex-direction: column;
    background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
    border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px; overflow: hidden;
    box-shadow: 0 24px 64px color-mix(in srgb, var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, .45)) 70%, transparent); font-size: 13px; }
  .vs-panel:focus { outline: none; }
  .vs-head { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
  .vs-banner { display: flex; align-items: center; gap: 10px; padding: 8px 16px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); }
  .vs-title { font-size: 14px; font-weight: 600; }
  .vs-sub { color: var(--dsw-alias-label-secondary); font-size: 12px; }
  .vs-body { flex: 1; display: flex; min-height: 0; }
  .vs-side { width: 244px; border-right: 1px solid var(--dsw-alias-border-l1); padding: 12px; overflow: auto; overscroll-behavior: contain; display: flex; flex-direction: column; gap: 8px; }
  .vs-main { flex: 1; padding: 16px; overflow: auto; overscroll-behavior: contain; min-width: 0; }
  .vs-btn { appearance: none; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2);
    color: var(--dsw-alias-label-primary); border-radius: 8px; padding: 6px 10px; font-size: 12px; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px; text-decoration: none; font-family: inherit; }
  .vs-btn:hover { border-color: var(--dsw-alias-brand-primary); }
  .vs-btn:disabled { opacity: .45; cursor: not-allowed; }
  .vs-btn.primary { background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
    border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary));
    color: var(--dsw-alias-label-primary-inverted, var(--dsw-alias-bg-layer-1)); }
  .vs-btn.ghost { background: transparent; }
  .vs-btn.vs-danger { color: var(--dsw-alias-state-error-primary); }
  .vs-btn.vs-danger:hover { border-color: var(--dsw-alias-state-error-primary); }
  .vs-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .vs-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-2); cursor: pointer;
    display: block; width: 100%; text-align: left; font: inherit; color: inherit; }
  .vs-card:hover { border-color: var(--dsw-alias-brand-primary); }
  .vs-card.active { border-color: var(--dsw-alias-brand-primary); }
  .vs-card:disabled { opacity: .45; cursor: not-allowed; }
  .vs-card:disabled:hover { border-color: var(--dsw-alias-border-l1); }
  .vs-btn:focus-visible, .vs-card:focus-visible, .vs-input:focus-visible, .vs-select:focus-visible {
    outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
  .vs-progress-label { display: flex; justify-content: space-between; gap: 8px; margin-top: 10px; }
  .vs-video-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; margin-top: 6px; }
  .vs-card-title { display: block; font-weight: 600; margin-bottom: 4px; }
  .vs-meta { display: block; color: var(--dsw-alias-label-secondary); font-size: 11.5px; }
  .vs-field { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin: 7px 0; }
  .vs-field > span { color: var(--dsw-alias-label-secondary); font-size: 12px; }
  .vs-input, .vs-select { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
    border: 1px solid var(--dsw-alias-border-l2); border-radius: 7px; padding: 4px 7px; font-size: 12px; min-width: 96px;
    font-family: inherit; color-scheme: light dark; }
  .vs-range { flex: 1; min-width: 96px; accent-color: var(--dsw-alias-brand-primary); background: transparent; }
  .vs-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
  .vs-ok { color: var(--dsw-alias-state-success-primary); font-size: 12px; }
  .vs-warn { color: var(--dsw-alias-state-warn-primary); font-size: 12px; }
  .vs-empty { color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.7; }
  .vs-list { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
  .vs-thumb { width: 96px; height: 54px; object-fit: cover; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-base); flex: none; }
  .vs-seg { display: flex; gap: 10px; align-items: center; padding: 6px; border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
  .vs-video { width: 100%; border-radius: 10px; background: var(--dsw-alias-bg-base); max-height: 320px; }
  .vs-progress { height: 6px; border-radius: 99px; background: var(--dsw-alias-bg-base); overflow: hidden; }
  .vs-progress > div { height: 100%; background: var(--dsw-alias-brand-primary); transition: width .25s ease; }
  .vs-hr { height: 1px; background: var(--dsw-alias-border-l1); margin: 12px 0; }
  .vs-tag { display: inline-block; padding: 1px 6px; border-radius: 99px; font-size: 11px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
  .vs-close { margin-left: auto; }
  .vs-name { font-size: 14px; font-weight: 600; background: transparent; color: inherit; border: 1px solid transparent;
    border-radius: 7px; padding: 2px 6px; min-width: 120px; max-width: 280px; font-family: inherit; color-scheme: light dark; }
  .vs-name:hover { border-color: var(--dsw-alias-border-l1); }
  .vs-name:focus { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); outline: none; }
  .vs-drop { border: 1px dashed var(--dsw-alias-border-l2); border-radius: 10px; padding: 18px; text-align: center;
    color: var(--dsw-alias-label-secondary); font-size: 12.5px; margin-bottom: 12px; }
  .vs-drop.over { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
  @media (max-width: 900px) {
    .vs-panel { width: 96vw; height: 92vh; }
    .vs-body { flex-direction: column; }
    .vs-side { width: auto; max-height: 38%; border-right: none; border-bottom: 1px solid var(--dsw-alias-border-l1); }
  }
  `

  /* -------------------------------------------------------------- labels -- */

  const ASPECT_LABELS = [['landscape', '横屏 16:9'], ['portrait', '竖屏 9:16'], ['square', '方形 1:1']]
  const RESOLUTION_LABELS = [['720p', '720p 高清'], ['1080p', '1080p 全高清'], ['4k', '4K 超清']]
  const MUSIC_LABELS = [
    ['auto', '自动（先搜曲库，失败则生成）'],
    ['search', '搜索曲库'],
    ['generate', '本地生成配乐'],
    ['upload', '只用我上传的音乐'],
    ['none', '不加音乐'],
  ]
  const MOOD_LABELS = { auto: '自动', calm: '平静', warm: '温暖', upbeat: '明快', epic: '史诗', chill: '轻松' }

  function labeled(pairs) {
    return pairs.map((pair) => h('option', { key: pair[0], value: pair[0] }, pair[1]))
  }

  /* --------------------------------------------------------------- dialog -- */

  // Modal behaviour shared by the panel and the crash fallback: move focus in,
  // keep Tab inside, close on Escape, and restore focus and scrolling on exit.
  // Both callers must behave identically, so neither owns a private copy.
  function useDialogTrap(ref, active, onEscape, initialRef) {
    const escapeRef = React.useRef(onEscape)
    React.useEffect(() => {
      escapeRef.current = onEscape
    })
    React.useEffect(() => {
      if (!active) return undefined
      const previous = document.activeElement
      const node = ref.current
      const start = (initialRef && initialRef.current) || node
      if (start && start.focus) start.focus()
      const bodyOverflow = document.body.style.overflow
      document.body.style.overflow = 'hidden'
      function focusables() {
        if (!node) return []
        const found = node.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
        return Array.prototype.filter.call(found, (element) => !element.disabled && element.offsetParent !== null)
      }
      function onKey(event) {
        if (event.key === 'Escape') {
          // Escape inside an open native <select> popup only closes the popup.
          if (event.target && event.target.tagName === 'SELECT') return
          escapeRef.current()
          return
        }
        if (event.key !== 'Tab' || !node) return
        const list = focusables()
        if (list.length === 0) return
        const first = list[0]
        const last = list[list.length - 1]
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault()
          first.focus()
        }
      }
      // Clicking a non-focusable area inside the dialog drops focus onto <body>,
      // from where Tab would walk into the page behind it.
      function onFocusIn(event) {
        if (!node) return
        if (event.target === document || event.target === document.body || !node.contains(event.target)) {
          const list = focusables()
          if (list.length > 0) list[0].focus()
        }
      }
      window.addEventListener('keydown', onKey, true)
      document.addEventListener('focusin', onFocusIn, true)
      return () => {
        window.removeEventListener('keydown', onKey, true)
        document.removeEventListener('focusin', onFocusIn, true)
        document.body.style.overflow = bodyOverflow
        if (previous && previous.focus) previous.focus()
      }
    }, [active])
  }

  /* ---------------------------------------------------------------- panel -- */

  function Panel() {
    const state = useStore()
    const panelRef = React.useRef(null)
    useDialogTrap(panelRef, state.open, closePanel)

    if (!state.open) return null

    return h('div', { className: 'vs-root' },
      h('div', { className: 'vs-scrim', 'aria-hidden': 'true', onClick: closePanel }),
      h('div', {
        className: 'vs-panel',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '视频工作室',
        tabIndex: -1,
        ref: panelRef,
      },
      h('div', { className: 'vs-head' },
        h('div', null,
          h('div', { className: 'vs-title' }, '视频工作室'),
          h('div', { className: 'vs-sub' }, state.health
            ? (state.health.ok
              ? `ffmpeg ${state.health.ffmpeg.version || '已就绪'} · ${state.health.searchReady ? '可搜索音乐' : '仅生成音乐'}`
              : (state.health.error || 'ffmpeg 未就绪'))
            : '正在检查环境…'),
        ),
        h('button', { className: 'vs-btn ghost vs-close', onClick: closePanel }, '关闭'),
      ),
      state.error || state.notice
        ? h('div', {
          className: 'vs-banner',
          role: state.error ? 'alert' : 'status',
          'aria-live': state.error ? 'assertive' : 'polite',
        },
        state.error ? h('span', { className: 'vs-error' }, state.error) : h('span', { className: 'vs-ok' }, state.notice),
        h('button', {
          className: 'vs-btn ghost',
          style: { marginLeft: 'auto', padding: '2px 8px' },
          onClick: () => set({ error: '', notice: '' }),
        }, '知道了'),
        )
        : null,
      h('div', { className: 'vs-body' },
        h('div', { className: 'vs-side' }, h(Sidebar, { state })),
        h('div', { className: 'vs-main' }, state.view === 'editor' && state.project
          ? h(Editor, { key: state.project.id, state })
          : h(Projects, { state })),
      ),
      ),
    )
  }

  function Sidebar({ state }) {
    const loading = !state.health || state.busy === '检查环境' || state.busy === '刷新'
    return h(React.Fragment, null,
      h('div', { className: 'vs-row' },
        h('button', {
          className: 'vs-btn primary',
          disabled: loading,
          onClick: () => withBusy('创建项目', async () => {
            const body = await postJson('api/projects', { name: '新成片' })
            await refreshProjects()
            await openProject(body.project.id)
          }),
        }, '新建项目'),
        h('button', {
          className: 'vs-btn ghost',
          disabled: loading,
          onClick: () => withBusy('刷新', refreshProjects),
        }, '刷新'),
      ),
      state.busy ? h('div', { className: 'vs-meta' }, `${state.busy}…`) : null,
      h('div', { className: 'vs-list' },
        state.projects.length === 0
          ? h('div', { className: 'vs-empty' }, loading ? '正在加载项目…' : '还没有项目。点「新建项目」开始。')
          : state.projects.map((project) => h('button', {
            key: project.id,
            type: 'button',
            className: 'vs-card' + (state.project && state.project.id === project.id ? ' active' : ''),
            disabled: Boolean(state.busy),
            onClick: () => withBusy('打开项目', () => openProject(project.id)),
          },
          h('span', { className: 'vs-card-title' }, project.name),
          h('span', { className: 'vs-meta' },
            `${project.sourceCount} 个素材 · ${project.clipCount} 段可用`,
            project.latestOutput ? ` · 成片 ${project.latestOutput.duration}s` : ''),
          )),
      ),
    )
  }

  function Projects({ state }) {
    return h('div', null,
      h('div', { className: 'vs-empty' },
        '在左侧新建或选择一个项目，把视频素材拖进来或点「添加视频」；插件会分析镜头、挑出精彩片段、拼接成片，并自动配上音乐。',
        h('div', { className: 'vs-hr' }),
        state.health && !state.health.ok
          ? h('div', { className: 'vs-error' }, state.health.error || 'ffmpeg 未就绪，暂时无法渲染。')
          : null,
        state.health && state.health.ok
          ? h('div', { className: 'vs-meta' }, `配乐：${state.health.searchReady ? '自动搜索曲库' : '本地生成'} · 曲库 ${state.health.catalog ? state.health.catalog.tracks : 0} 首（${state.health.catalog ? state.health.catalog.license : ''}）`)
          : null,
      ),
    )
  }

  function Editor({ state }) {
    const project = state.project
    const settings = project.settings || {}
    const analysis = project.analysis
    const latest = project.outputs && project.outputs[0]
    const phase = project.status && project.status.phase
    const [polling, setPolling] = React.useState(phase === 'rendering' || phase === 'analyzing')
    const [progress, setProgress] = React.useState(project.status && phase !== 'idle' && phase !== 'done' ? project.status : null)
    const [videoError, setVideoError] = React.useState(false)
    const [durationDraft, setDurationDraft] = React.useState(String((project.settings || {}).targetDuration ?? 30))
    const [volumeDraft, setVolumeDraft] = React.useState(Number((project.settings || {}).musicVolume ?? 0.4))
    const [nameDraft, setNameDraft] = React.useState(project.name)
    const [dragOver, setDragOver] = React.useState(false)
    const videoInput = React.useRef(null)
    const musicInput = React.useRef(null)

    React.useEffect(() => {
      setDurationDraft(String((settings.targetDuration ?? 30)))
    }, [project.id, settings.targetDuration])

    React.useEffect(() => {
      setVolumeDraft(Number(settings.musicVolume ?? 0.4))
    }, [project.id, settings.musicVolume])

    React.useEffect(() => {
      setNameDraft(project.name)
    }, [project.id, project.name])

    React.useEffect(() => {
      if (!polling) return undefined
      let cancelled = false
      const timer = setInterval(async () => {
        try {
          const body = await api(`api/project/status?id=${encodeURIComponent(project.id)}`)
          if (cancelled) return
          setProgress(body.status || null)
          if (!body.running) {
            setPolling(false)
            await refreshProject()
            await refreshProjects()
            const phase = body.status && body.status.phase
            if (phase === 'failed') {
              set({ error: body.status.message || '渲染失败' })
            } else if (phase === 'done') {
              set({ notice: '成片已生成' })
            }
          }
        } catch (error) {
          if (cancelled) return
          setPolling(false)
          set({ error: error.message || '查询渲染状态失败' })
        }
      }, 1200)
      return () => {
        cancelled = true
        clearInterval(timer)
      }
    }, [polling, project.id])

    React.useEffect(() => {
      setVideoError(false)
    }, [latest && latest.name])

    function patchSettings(patch) {
      return withBusy('保存设置', async (alive) => {
        const mine = ++settingsToken
        const body = await postJson('api/project/settings', { id: project.id, settings: patch })
        if (mine !== settingsToken || !alive()) return
        // The settings response carries the summary, which has no analysis, so
        // merging keeps the thumbnails and the "N segments" label on screen.
        set({ project: { ...store.project, ...body.project } })
      })
    }

    function upload(fileList, role) {
      const files = Array.from(fileList || [])
      if (files.length === 0) return
      withBusy('上传素材', async (alive) => {
        const before = (store.project ? store.project.sources.length : 0)
        const failed = []
        let done = 0
        for (const file of files) {
          // Closing the panel abandons the batch: keeping it alive would write a
          // busy label into a panel that no longer exists and could never be
          // cleared, which disables every control.
          if (!alive()) return
          set({ busy: `上传素材 ${done + 1}/${files.length}` })
          try {
            await api(`api/project/upload?id=${encodeURIComponent(project.id)}`, {
              method: 'POST',
              headers: { 'x-file-name': encodeURIComponent(file.name), 'x-file-role': role },
              body: file,
            }, 30 * 60 * 1000)
          } catch (error) {
            failed.push(`${file.name}（${error.message || '失败'}）`)
          }
          done += 1
        }
        if (!alive()) return
        await refreshProject()
        await refreshProjects()
        const after = (store.project ? store.project.sources.length : before)
        const added = Math.max(0, after - before)
        const parts = []
        if (added > 0) parts.push(`已上传 ${added} 个文件`)
        if (added < files.length - failed.length) parts.push(`${files.length - failed.length - added} 个重复已跳过`)
        if (failed.length > 0) parts.push(`${failed.length} 个失败：${failed.join('、')}`)
        if (!alive()) return
        if (failed.length > 0) set({ error: parts.join('；') })
        else set({ notice: parts.join('；') || '没有新增文件' })
      })
    }

    function analyze() {
      withBusy('分析素材', async (alive) => {
        // Analysis is a synchronous Host request that reports progress into the
        // project status, so poll it in parallel purely for the progress bar.
        setProgress({ phase: 'analyzing', progress: 0, message: '正在分析素材…' })
        stopAnalyzePoll()
        analyzeTimer = setInterval(async () => {
          try {
            const body = await api(`api/project/status?id=${encodeURIComponent(project.id)}`)
            // A request already in flight when the poller stops still resolves;
            // dropping its answer keeps a closed panel's progress bar clean.
            if (analyzeTimer && alive()) setProgress(body.status || null)
          } catch {
            /* progress polling is best effort */
          }
        }, 1200)
        try {
          await postJson('api/project/analyze', { id: project.id }, 30 * 60 * 1000)
        } finally {
          stopAnalyzePoll()
        }
        if (!alive()) return
        await refreshProject()
        await refreshProjects()
        setProgress(null)
        set({ notice: '素材分析完成' })
      })
    }

    function commitName() {
      const next = nameDraft.trim()
      if (!next || next === project.name) {
        setNameDraft(project.name)
        return
      }
      withBusy('重命名', async (alive) => {
        const body = await postJson('api/project/settings', { id: project.id, settings: { name: next } })
        if (!alive()) return
        set({ project: { ...store.project, ...body.project } })
        await refreshProjects()
      })
    }

    function removeProject() {
      if (!window.confirm(`删除项目「${project.name}」？素材与已生成的成片都会被删除，且无法恢复。`)) return
      withBusy('删除项目', async (alive) => {
        await api(`api/project?id=${encodeURIComponent(project.id)}`, { method: 'DELETE' })
        if (!alive()) return
        await refreshProjects()
        if (!alive()) return
        set({ view: 'projects', project: null, notice: '项目已删除' })
      })
    }

    // The slider updates a local draft; only a real change is written back, so
    // pointer-up plus blur does not post the same value twice.
    function commitVolume() {
      const next = Number(volumeDraft)
      if (!Number.isFinite(next)) return
      if (Math.abs(next - Number(settings.musicVolume ?? 0.4)) < 0.001) return
      patchSettings({ musicVolume: next })
    }

    function startRender() {
      const payload = {
        ...settings,
        targetDuration: Number(durationDraft) || settings.targetDuration,
        musicVolume: volumeDraft,
      }
      withBusy('开始渲染', async (alive) => {
        await postJson('api/project/render', { id: project.id, settings: payload })
        if (!alive()) return
        setProgress({ phase: 'rendering', progress: 0.02, message: '正在渲染…' })
        setPolling(true)
        set({ notice: '正在渲染，请稍候…' })
      })
    }

    const showProgress = polling || (progress && progress.phase && progress.phase !== 'done' && progress.phase !== 'idle' && progress.phase !== 'failed' && progress.progress < 1)
    const percent = Math.round(((progress && progress.progress) || 0) * 100)

    return h('div', {
      onDragOver: (event) => {
        event.preventDefault()
        setDragOver(true)
      },
      onDragLeave: (event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return
        setDragOver(false)
      },
      onDrop: (event) => {
        event.preventDefault()
        setDragOver(false)
        if (event.dataTransfer && event.dataTransfer.files) upload(event.dataTransfer.files, 'footage')
      },
    },
    h('div', { className: 'vs-row' },
      h('input', {
        className: 'vs-name',
        value: nameDraft,
        'aria-label': '项目名称',
        onChange: (event) => setNameDraft(event.target.value),
        onBlur: commitName,
        onKeyDown: (event) => {
          if (event.key === 'Enter') event.target.blur()
        },
      }),
      h('span', { className: 'vs-tag' }, `${project.sources.length} 素材`),
      analysis ? h('span', { className: 'vs-tag' }, `${(analysis.clips || []).length} 段可用 · ${Number(analysis.totalFootage || 0).toFixed(0)}s`) : null,
      h('div', { style: { flex: 1 } }),
      h('button', {
        className: 'vs-btn ghost',
        disabled: Boolean(state.busy),
        onClick: () => set({ view: 'projects' }),
      }, '返回列表'),
      h('button', {
        className: 'vs-btn ghost vs-danger',
        disabled: Boolean(state.busy),
        onClick: removeProject,
      }, '删除项目'),
    ),
    h('div', { className: 'vs-hr' }),
    h('div', { className: 'vs-drop' + (dragOver ? ' over' : '') }, '把视频文件拖到这里，或点下面的「添加视频」'),
    h('div', { className: 'vs-row' },
      h('button', {
        type: 'button',
        className: 'vs-btn',
        disabled: Boolean(state.busy),
        onClick: () => videoInput.current && videoInput.current.click(),
      }, '添加视频'),
      h('input', {
        ref: videoInput,
        type: 'file',
        multiple: true,
        accept: 'video/*',
        style: { display: 'none' },
        onChange: (event) => {
          upload(event.target.files, 'footage')
          event.target.value = ''
        },
      }),
      h('button', {
        type: 'button',
        className: 'vs-btn',
        disabled: Boolean(state.busy),
        onClick: () => musicInput.current && musicInput.current.click(),
      }, '添加音乐'),
      h('input', {
        ref: musicInput,
        type: 'file',
        accept: 'audio/*',
        style: { display: 'none' },
        onChange: (event) => {
          upload(event.target.files, 'music')
          event.target.value = ''
        },
      }),
      h('button', {
        className: 'vs-btn',
        disabled: Boolean(state.busy) || project.sources.length === 0,
        onClick: analyze,
      }, analysis ? '重新分析' : '分析素材'),
    ),

    project.sources.length === 0
      ? h('div', { className: 'vs-empty', style: { marginTop: 10 } }, '先添加视频素材（可多选）。没有音乐也没关系，插件会自动搜索或生成配乐。')
      : h('div', { className: 'vs-list' },
        project.sources.map((source) => {
          const clip = analysis && analysis.clips
            ? analysis.clips.find((entry) => entry.sourceId === source.sourceId || entry.name === source.name)
            : undefined
          return h('div', { key: source.sourceId || source.name, className: 'vs-seg' },
            clip && clip.thumb
              ? h('img', {
                className: 'vs-thumb',
                alt: `${source.name} 的预览帧`,
                loading: 'lazy',
                src: `${BASE}media?id=${encodeURIComponent(project.id)}&kind=thumb&name=${encodeURIComponent(clip.thumb)}`,
                onError: (event) => {
                  event.currentTarget.style.visibility = 'hidden'
                },
              })
              : h('div', { className: 'vs-thumb', style: { display: 'grid', placeItems: 'center' } },
                h('span', { className: 'vs-meta' }, source.kind === 'audio' ? '音乐' : '视频')),
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', null, source.name),
              h('div', { className: 'vs-meta' },
                `${source.kind === 'audio' ? '音乐' : '视频'} · ${(Number(source.bytes || 0) / 1e6).toFixed(1)} MB`,
                clip ? ` · ${clip.width}x${clip.height} · ${clip.duration}s · ${clip.cuts} 个镜头` : ''),
            ),
          )
        }),
      ),

    h('div', { className: 'vs-hr' }),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '0 24px' } },
      field('成片时长（秒）', h('input', {
        className: 'vs-input',
        type: 'number',
        min: 3,
        max: 600,
        value: durationDraft,
        onChange: (event) => setDurationDraft(event.target.value),
        onBlur: () => {
          const next = Number(durationDraft)
          if (Number.isFinite(next) && next >= 3 && next <= 600) patchSettings({ targetDuration: next })
          else setDurationDraft(String((settings.targetDuration ?? 30)))
        },
      })),
      field('画面比例', h(Choice, {
        label: '画面比例',
        value: settings.aspect,
        disabled: Boolean(state.busy),
        onChange: (next) => patchSettings({ aspect: next }),
      }, labeled(ASPECT_LABELS))),
      field('分辨率', h(Choice, {
        label: '分辨率',
        value: settings.resolution,
        disabled: Boolean(state.busy),
        onChange: (next) => patchSettings({ resolution: next }),
      }, labeled(RESOLUTION_LABELS))),
      field('音乐来源', h(Choice, {
        label: '音乐来源',
        value: settings.music,
        disabled: Boolean(state.busy),
        onChange: (next) => patchSettings({ music: next }),
      }, labeled(MUSIC_LABELS))),
      field('音乐音量', h('div', { className: 'vs-row', style: { gap: 8 } },
        h('input', {
          className: 'vs-range',
          type: 'range',
          min: 0,
          max: 1,
          step: 0.05,
          value: volumeDraft,
          'aria-label': '背景音乐音量',
          onChange: (event) => setVolumeDraft(Number(event.target.value)),
          onPointerUp: commitVolume,
          onKeyUp: commitVolume,
          onBlur: commitVolume,
        }),
        h('span', { className: 'vs-meta' }, `${Math.round((volumeDraft ?? 0) * 100)}%`),
      )),
      field('配乐情绪', h(Choice, {
        label: '配乐情绪',
        value: settings.mood,
        disabled: Boolean(state.busy),
        onChange: (next) => patchSettings({ mood: next }),
      }, ['auto', ...((state.health && state.health.moods) || ['calm', 'warm', 'upbeat', 'epic', 'chill'])]
        .map((value) => h('option', { key: value, value }, MOOD_LABELS[value] || value)))),
      h(NumField, {
        label: '帧率（fps）',
        value: settings.fps,
        min: 12,
        max: 60,
        step: 1,
        onCommit: (next) => patchSettings({ fps: next }),
      }),
      h(NumField, {
        label: '单段时长（秒）',
        value: settings.segmentLength,
        min: 1,
        max: 12,
        step: 0.5,
        onCommit: (next) => patchSettings({ segmentLength: next }),
      }),
      h(NumField, {
        label: '淡入淡出（秒）',
        value: settings.fade,
        min: 0,
        max: 3,
        step: 0.1,
        onCommit: (next) => patchSettings({ fade: next }),
      }),
      h(NumField, {
        label: '随机种子',
        value: settings.seed,
        min: 0,
        max: 999999,
        step: 1,
        onCommit: (next) => patchSettings({ seed: Math.trunc(next) }),
      }),
    ),

    h('div', { className: 'vs-hr' }),
    h('div', { className: 'vs-row' },
      h('button', {
        className: 'vs-btn primary',
        disabled: Boolean(state.busy) || project.sources.length === 0,
        onClick: startRender,
      }, '生成成片'),
      state.busy ? h('span', { className: 'vs-meta' }, `${state.busy}…`) : null,
      polling ? h('span', { className: 'vs-warn' }, (progress && progress.message) || '渲染中…') : null,
      latest ? h('a', {
        className: 'vs-btn ghost',
        href: `${BASE}media?id=${encodeURIComponent(project.id)}&name=${encodeURIComponent(latest.name)}`,
        download: latest.name,
      }, '下载成片') : null,
    ),

    showProgress
      ? h('div', null,
        h('div', {
          className: 'vs-progress',
          role: 'progressbar',
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': percent,
          'aria-label': '渲染进度',
        }, h('div', { style: { width: `${percent}%` } })),
        h('div', { className: 'vs-progress-label' },
          h('span', { className: 'vs-meta' }, (progress && progress.message) || '准备中…'),
          h('span', { className: 'vs-meta' }, `${percent}%`),
        ),
      )
      : null,

    latest ? h('div', { style: { marginTop: 12 } },
      videoError
        ? h('div', { className: 'vs-video-error' }, '浏览器无法播放这个文件，请用「下载成片」保存后用本地播放器查看。')
        : h('video', {
          key: latest.name,
          className: 'vs-video',
          controls: true,
          preload: 'metadata',
          'aria-label': `成片预览：${latest.name}`,
          onError: () => setVideoError(true),
          src: `${BASE}media?id=${encodeURIComponent(project.id)}&name=${encodeURIComponent(latest.name)}`,
        }),
      h('div', { className: 'vs-meta', style: { marginTop: 6 } },
        `${latest.duration}s · ${latest.width}x${latest.height} · ${latest.segments} 个片段 · ${latest.music && latest.music.detail ? latest.music.detail : ''}`),
      latest.music && latest.music.attribution
        ? h('div', { className: 'vs-meta', style: { marginTop: 2 } }, `音乐署名：${latest.music.attribution}`)
        : null,
      h('div', { className: 'vs-list' },
        (latest.timeline || []).map((item) => h('div', { key: item.order, className: 'vs-seg' },
          h('span', { className: 'vs-tag' }, `#${item.order + 1}`),
          h('div', { style: { flex: 1, minWidth: 0 } }, item.clip,
            h('div', { className: 'vs-meta' }, `${Number(item.start || 0).toFixed(1)}s 起 · ${Number(item.duration || 0).toFixed(1)}s · ${item.reason || ''}`)),
          h('span', { className: 'vs-meta' }, item.score ? Number(item.score).toFixed(2) : ''),
        )),
      ),
    ) : null,
    )
  }

  // A controlled <select> whose value comes from the Host store would jump back
  // to the old option until the POST round-trips. Keep a local draft, adopt the
  // Host value once it arrives, and roll back when the save reports a failure.
  function Choice(props) {
    const [draft, setDraft] = React.useState(props.value)
    React.useEffect(() => {
      setDraft(props.value)
    }, [props.value])
    return h('select', {
      className: 'vs-select',
      value: draft === undefined || draft === null ? '' : draft,
      'aria-label': props.label,
      disabled: Boolean(props.disabled),
      onChange: (event) => {
        const next = event.target.value
        const previous = props.value
        setDraft(next)
        const saving = props.onChange(next)
        if (saving && typeof saving.then === 'function') {
          saving.then((ok) => {
            if (ok === false) setDraft(previous)
          })
        }
      },
    }, props.children)
  }

  function field(label, control) {
    return h('label', { className: 'vs-field' }, h('span', null, label), control)
  }

  // Numeric setting that keeps a local draft and only commits on blur, so
  // typing "1" on the way to "12" does not fire a request per keystroke.
  function NumField(props) {
    const min = props.min
    const max = props.max
    const [draft, setDraft] = React.useState(String(props.value ?? ''))
    React.useEffect(() => {
      setDraft(String(props.value ?? ''))
    }, [props.value])
    return h('label', { className: 'vs-field' }, h('span', null, props.label), h('input', {
      className: 'vs-input',
      type: 'number',
      min,
      max,
      step: props.step,
      value: draft,
      'aria-label': props.label,
      onChange: (event) => setDraft(event.target.value),
      onBlur: () => {
        const next = Number(draft)
        if (!Number.isFinite(next) || next < min || next > max) {
          setDraft(String(props.value ?? ''))
          return
        }
        if (Math.abs(next - Number(props.value)) < 1e-9) {
          setDraft(String(props.value ?? ''))
          return
        }
        setDraft(String(next))
        const saving = props.onCommit(next)
        if (saving && typeof saving.then === 'function') {
          saving.then((ok) => {
            if (ok === false) setDraft(String(props.value ?? ''))
          })
        }
      },
      onKeyDown: (event) => {
        if (event.key === 'Enter') event.target.blur()
      },
      onWheel: (event) => event.target.blur(),
    }))
  }

  /* --------------------------------------------------------- sidebar entry -- */

  function SidebarButton({ wide }) {
    const state = useStore()
    return h('button', {
      className: 'vs-btn ghost',
      title: '视频工作室',
      'aria-label': '视频工作室',
      'aria-expanded': state.open ? 'true' : 'false',
      style: wide
        ? { width: '100%', height: 32, padding: '0 8px', display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'flex-start', border: 'none' }
        : { width: 28, height: 28, padding: 0, display: 'grid', placeItems: 'center', border: 'none' },
      onClick: () => {
        const next = !state.open
        if (!next) {
          closePanel()
          return
        }
        // A background task can finish while the panel is closed and leave a
        // notice behind; showing it on reopen would describe stale work.
        set({ open: true, error: '', notice: '' })
        dismissDrawer()
        if (store.project) refreshProject().catch(() => {})
        if (!store.health) {
          withBusy('检查环境', async () => {
            const health = await api('api/health')
            set({ health })
            await refreshProjects()
          })
        } else {
          withBusy('刷新', refreshProjects)
        }
      },
    },
    h('svg', {
      width: 16,
      height: 16,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { flex: 'none' },
    },
    h('rect', { x: 2.5, y: 6, width: 14, height: 12, rx: 2.5 }),
    h('path', { d: 'M16.5 11.2l4.2-2.4v6.4l-4.2-2.4z' }),
    h('path', { d: 'M6.4 10.2v3.6M8.8 9v6' }),
    ),
    wide ? h('span', { style: { fontSize: 12 } }, '视频工作室') : null,
    )
  }

  /* -------------------------------------------------------------- boundary -- */

  // A stale project file from an older version can throw inside render; without
  // a boundary that blanks the whole overlay layer and the sidebar entry lies
  // about the panel being open.
  // The fallback is its own dialog so a crashed panel cannot leave the page
  // behind it reachable by Tab, and so Escape closes it the same way.
  function CrashFallback(props) {
    const ref = React.useRef(null)
    const buttonRef = React.useRef(null)
    useDialogTrap(ref, true, props.onDismiss, buttonRef)
    return h('div', { className: 'vs-root' },
      h('div', { className: 'vs-scrim', 'aria-hidden': 'true', onClick: props.onDismiss }),
      h('div', {
        className: 'vs-panel',
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-label': '视频工作室出错了',
        tabIndex: -1,
        ref,
      },
        h('div', { className: 'vs-head' }, h('span', { className: 'vs-title' }, '视频工作室出错了')),
        h('div', { className: 'vs-main' },
          h('div', { className: 'vs-error' }, props.message || '未知错误'),
          h('div', { className: 'vs-meta', style: { marginTop: 8 } }, '可以关闭面板后重试；如果反复出现，请刷新页面。'),
          h('button', {
            className: 'vs-btn',
            style: { marginTop: 12 },
            ref: buttonRef,
            onClick: props.onDismiss,
          }, '关闭面板'),
        ),
      ),
    )
  }

  class Boundary extends React.Component {
    constructor(props) {
      super(props)
      this.state = { failed: false, message: '' }
    }

    static getDerivedStateFromError(error) {
      return { failed: true, message: error && error.message ? error.message : String(error) }
    }

    dismiss() {
      this.setState({ failed: false, message: '' })
      // Reuse the normal close path so the busy token, the progress poller and
      // the scroll lock are all reset exactly as for a healthy panel.
      closePanel()
    }

    render() {
      if (!this.state.failed) return this.props.children
      return h(CrashFallback, { message: this.state.message, onDismiss: () => this.dismiss() })
    }
  }

  function Guarded() {
    return h(Boundary, null, h(Panel))
  }

  /* ------------------------------------------------------------------ apply -- */

  module.exports = {
    inject: ['slots'],
    apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style')
        style.textContent = CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'dsh-video-studio: styles')

      ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-video-studio-panel',
        order: 40,
      }, Guarded)), 'dsh-video-studio: overlay panel')

      ctx.effect(() => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'dsh-video-studio-entry',
        order: 30,
      }, SidebarButton)), 'dsh-video-studio: sidebar entry')
    },
  }
  return module.exports
} })
