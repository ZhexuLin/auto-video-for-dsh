/**
 * dsh-video-studio — Small HTTP helper for downloading a music bed.
 *
 * The plugin runs in the Host process, so plain `fetch` is available; keeping
 * the transfer here means the pipeline does not need the web-search service to
 * lay a track, and a slow or hostile URL cannot stall a render for long.
 */
import { createWriteStream } from 'node:fs'
import { stat, unlink } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline as streamPipeline } from 'node:stream/promises'

/** Wall-clock cap for one track download. */
const DEFAULT_TIMEOUT_MS = 90_000
/** Refuse anything larger than this: a music bed is never worth more. */
const DEFAULT_MAX_BYTES = 40_000_000

/**
 * Download a URL to a file.
 * @param {string} url
 * @param {string} target
 * @param {{ timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ bytes: number, contentType?: string } | undefined>}
 *   `undefined` when the transfer failed, was refused, or produced nothing usable.
 */
export async function downloadFile(url, target, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const onAbort = () => controller.abort()
  options.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'user-agent': 'dsh-video-studio/0.1 (+https://incompetech.com)' },
    })
    if (!response.ok || !response.body) return undefined
    const declared = Number(response.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > maxBytes) return undefined
    let bytes = 0
    const source = Readable.fromWeb(/** @type {any} */ (response.body))
    source.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > maxBytes) controller.abort()
    })
    await streamPipeline(source, createWriteStream(target))
    if (bytes < 4096) {
      await unlink(target).catch(() => {})
      return undefined
    }
    const info = await stat(target)
    return { bytes: info.size, contentType: response.headers.get('content-type') ?? undefined }
  } catch {
    await unlink(target).catch(() => {})
    return undefined
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onAbort)
  }
}
