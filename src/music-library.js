/**
 * dsh-video-studio — Built-in royalty-free music catalog.
 *
 * A curated set of Kevin MacLeod tracks (incompetech.com) released under
 * Creative Commons Attribution 4.0. They are fetched straight from the
 * composer's CDN, so the plugin can lay a real music bed without depending on
 * a web search provider being configured.
 *
 * Every entry keeps its attribution: CC BY 4.0 requires credit, and the render
 * output carries `attribution` so the caller can put it in a description.
 */

/** License string reported alongside every downloaded track. */
export const LICENSE = 'CC BY 4.0'

/** Attribution credit line for the composer. */
export const ARTIST = 'Kevin MacLeod'

/** Base URL of the royalty-free MP3 files. */
const BASE = 'https://incompetech.com/music/royalty-free/mp3-royaltyfree/'

/**
 * Curated tracks per mood. Names must match the file name on the CDN exactly.
 * @type {Record<string, string[]>}
 */
const CATALOG = {
  calm: [
    'Dreamy Flashback',
    'Luminous Rain',
    'Tranquility',
    'Sincerely',
    'Private Reflection',
    'Local Forecast',
    'Winter Chimes',
    'Lotus',
  ],
  chill: [
    'Deep Haze',
    'Echoes of Time',
    'Jellyfish in Space',
    'Lightless Dawn',
    'River of Io',
    'Spy Glass',
    'Zanzibar',
    'Cloud Dancer',
    'Crinoline Dreams',
  ],
  warm: [
    'Bossa Antigua',
    'Jazz Brunch',
    'Lobby Time',
    'Mystery Sax',
    'Off to Osaka',
    'Simple Duet',
    'Tango de Manzana',
    'Happy Alley',
    'Cuban Sandwich',
  ],
  upbeat: [
    'Funky Chunk',
    'Groove Grove',
    'Laser Groove',
    'Big Mojo',
    'Digital Lemonade',
    'Take the Lead',
    'Shiny Tech',
    'Power Restored',
  ],
  epic: [
    'Five Armies',
    'Heroic Age',
    'Majestic Hills',
    'Impact Prelude',
    'Impending Boom',
    'Intrepid',
    'Iron Horse',
    'Mountain Emperor',
    'Noble Race',
    'The Descent',
    'Reign',
  ],
}

/** Moods the catalog can cover. */
export function catalogMoods() {
  return Object.keys(CATALOG)
}

/** Number of curated tracks in total. */
export function catalogSize() {
  return Object.values(CATALOG).reduce((total, list) => total + list.length, 0)
}

/** Encode one track title as its CDN URL. */
function trackUrl(title) {
  return `${BASE}${encodeURIComponent(title).replace(/%20/g, '%20')}.mp3`
}

/**
 * Pick a track for a mood. Deterministic for a given seed so re-rendering the
 * same project reuses the same music unless the seed changes.
 * @param {string} mood
 * @param {number} [seed]
 * @returns {{ title: string, mood: string, url: string, artist: string, license: string, attribution: string }}
 */
export function pickTrack(mood, seed = 1) {
  const pool = CATALOG[mood] ?? CATALOG.warm
  const index = Math.abs(Math.trunc(seed)) % pool.length
  const title = pool[index]
  return {
    title,
    mood: CATALOG[mood] ? mood : 'warm',
    url: trackUrl(title),
    artist: ARTIST,
    license: LICENSE,
    attribution: `"${title}" by ${ARTIST} (incompetech.com), licensed under ${LICENSE}`,
  }
}

/**
 * Pick a fallback track: when the requested mood has no match, walk the moods
 * from the closest one so a download failure never leaves the film silent.
 * @param {string} mood
 * @param {number} [seed]
 * @param {number} [attempt]
 */
export function pickFallback(mood, seed = 1, attempt = 0) {
  const moods = catalogMoods()
  const start = Math.max(0, moods.indexOf(mood))
  const order = [moods[start], ...moods.filter((_, index) => index !== start)]
  const target = order[Math.min(attempt, order.length - 1)]
  return pickTrack(target, seed)
}
