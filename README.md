# dsh-video-studio

把一堆视频素材交给它，自动分析、剪辑、配乐，输出一条成片。

## 它能做什么

1. **导入素材** — 面板里多选上传视频/音乐，或让 agent 用本机路径导入。
2. **分析** — 逐段探测时长、分辨率、帧率、有无音轨；用场景切换、画面动感、音频活跃度、明暗变化给候选片段打分。
3. **剪辑** — 按目标时长从高分片段里挑镜头，统一分辨率/帧率/像素格式后拼接。
4. **配乐** — 三级回退，永不为空：
   - 你上传了音乐 → 直接用；
   - 否则从内置的无版权曲库下载（45 首 Kevin MacLeod，CC BY 4.0，按情绪 `calm` / `chill` / `warm` / `upbeat` / `epic` 分组，种子固定时选曲稳定）；
   - 曲库也拿不到（离线、下载失败）→ 由 `src/music.js` 现场合成一段配乐，不依赖网络。
5. **成片** — 一次编码完成淡入淡出与混音，输出 MP4。

曲库曲目使用 CC BY 4.0 授权，**需要署名**：成片记录的 `music.attribution` 就是署名行（例如 `"Luminous Rain" by Kevin MacLeod (incompetech.com), licensed under CC BY 4.0`），面板会显示，agent 工具也会在结果摘要里带上。发布成片时请把这一行放进简介。

## 使用方式

- **面板**：侧栏底部的「视频工作室」按钮打开。选项目 → 上传素材（可多选，也可直接拖进来）→ 点「分析素材」→ 调时长/比例/分辨率/帧率/单段时长/淡入淡出/随机种子/音乐来源/音量/情绪 → 点「生成成片」→ 面板内预览、下载；「删除项目」会二次确认。
- **agent 工具**：`video_studio`，`action` 取 `projects` / `create` / `import` / `analyze` / `plan` / `render` / `status` / `settings`。

典型对话：

> 帮我把这几个视频剪成 30 秒的竖屏成片，音乐你挑。

agent 会 `create` → `import`（传本机路径）→ `render`，缺音乐时自动走曲库或合成。

## 音乐来源设置

| 取值 | 行为 |
| --- | --- |
| `auto` | 先用上传的音乐，再试曲库/搜索，最后本地生成（默认） |
| `search` | 只用外部曲库；都失败就不加音乐 |
| `generate` | 跳过曲库，直接本地合成 |
| `upload` | 只用上传的音乐 |
| `none` | 不加背景音乐 |

## 设置项

`targetDuration` 成片时长（3–600 秒）、`aspect` 横屏/竖屏/方形、`resolution` 720p/1080p/4K、`fps` 12–60、`segmentLength` 单段时长（1–12 秒）、`fade` 首尾淡入淡出（0–3 秒）、`seed` 随机种子（固定时选曲与选段稳定）、`musicVolume` 音乐音量（0–1）、`music` 音乐来源、`mood` 配乐情绪。面板改动即保存，渲染时会带上当前面板值。

## ffmpeg

插件按顺序查找：插件设置里的 `ffmpegPath` → 环境变量 `DSH_VIDEO_STUDIO_FFMPEG` → 已知安装位置（含 bilibili 客户端自带的 ffmpeg）→ `PATH`。只需要 `ffmpeg`，不需要 `ffprobe`。

## 数据位置

项目默认存在 `$DSH_HOME/dsh-video-studio/projects/<id>/`，可用环境变量 `DSH_VIDEO_STUDIO_HOME` 改到别处。每个项目目录下有 `sources/`（原始素材）、`work/`（中间文件）、`outputs/`（成片）。
