// dsh-reconnect-guard — Host half
//
// The behaviour lives in client.js (probe `/`, act on a confirmed 401). The Host
// half exists for one reason: **evidence**. Until it was added, the only trace of
// a redirect was a `console.warn` in a tab nobody was looking at, so "did the
// page really come back by itself?" was unanswerable after the fact.
//
// It appends JSONL to $DSH_HOME/logs/dsh-reconnect-guard/events.log, one line per
// `armed` (a tab loaded), `redirect` (the tab decided to leave), and `returned`
// (that same tab came back up on a fresh token). Two lines with the same `tab`
// id and a few seconds between them are the end-to-end proof.
//
// It never touches sessions, storages, or the token itself: URLs are stored with
// their query string removed, because the launch token lives there.
import { appendFile, mkdir, readFile, rename, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-reconnect-guard'

export const inject = ['webServer']

export const API_PREFIX = '/dsh-reconnect-guard'

const MAX_BODY_BYTES = 4096
const MAX_LOG_BYTES = 256 * 1024
const MAX_EVENTS_READ = 50
const MAX_PORTAL_URLS = 8
const EVENT_KINDS = new Set(['armed', 'redirect', 'returned'])

/**
 * Normalize the configured portal entry URLs.
 *
 * Every entry must be an absolute http(s) URL that `new URL()` can parse;
 * anything else is silently ignored, so an empty result simply means the
 * plugin is inert. Whitespace is trimmed, duplicates are dropped keeping the
 * first occurrence's position, and at most the first 8 entries are kept.
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizePortalUrls(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '') continue
    let url
    try {
      url = new URL(trimmed)
    } catch {
      continue
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
    if (!out.includes(trimmed)) out.push(trimmed)
    if (out.length === MAX_PORTAL_URLS) break
  }
  return out
}

/** @returns {string} the effective DSH home directory. */
export function resolveHome(env = process.env) {
  const configured = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (configured !== '') return resolve(configured)
  return join(homedir(), '.dsh')
}

/**
 * Strip the query string and fragment: `?token=...` must never reach the log.
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function sanitizeUrl(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const cut = value.search(/[?#]/)
  return cut === -1 ? value : value.slice(0, cut)
}

/**
 * Normalize a reported event. Unknown kinds and oversized strings are rejected
 * rather than truncated, so the file stays predictable.
 * @param {unknown} body
 * @returns {{event: string, tab?: string, at?: number, from?: string, to?: string, ms?: number, note?: string}}
 */
export function normalizeEvent(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new EventError('event body must be an object', 'invalid-body')
  }
  const kind = body.event
  if (typeof kind !== 'string' || !EVENT_KINDS.has(kind)) {
    throw new EventError(`event must be one of ${[...EVENT_KINDS].join(', ')}`, 'invalid-event')
  }
  const event = { event: kind }
  if (typeof body.tab === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(body.tab)) event.tab = body.tab
  if (typeof body.at === 'number' && Number.isFinite(body.at)) event.at = Math.trunc(body.at)
  const from = sanitizeUrl(body.from)
  if (from !== undefined) event.from = from
  const to = sanitizeUrl(body.to)
  if (to !== undefined) event.to = to
  if (typeof body.ms === 'number' && Number.isFinite(body.ms) && body.ms >= 0) event.ms = Math.trunc(body.ms)
  if (typeof body.note === 'string' && body.note.length <= 120) event.note = body.note
  return event
}

class EventError extends Error {
  /** @param {string} message @param {string} code */
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

/** Append-only JSONL sink; a write failure never disturbs the Host. */
export function createEventLog(directory) {
  const file = join(directory, 'events.log')
  let ready = false
  let rotating = false
  let written = 0

  function rotateIfNeeded() {
    if (rotating || written === 0) return
    rotating = true
    stat(file).then((info) => {
      if (info.size < MAX_LOG_BYTES) return
      return rename(file, `${file}.1`).catch(() => {})
    }).catch(() => {}).finally(() => { rotating = false })
  }

  return {
    file,
    get count() { return written },
    append(event) {
      const line = `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`
      written += 1
      const start = ready ? Promise.resolve() : mkdir(directory, { recursive: true }).then(() => { ready = true })
      start.then(rotateIfNeeded).then(() => appendFile(file, line, 'utf8')).catch(() => {})
    },
    async tail(limit = MAX_EVENTS_READ) {
      let text
      try {
        text = await readFile(file, 'utf8')
      } catch {
        return []
      }
      return text.trim().split('\n').slice(-limit).filter((line) => line !== '').map((line) => {
        try { return JSON.parse(line) } catch { return { raw: line } }
      })
    },
  }
}

function isLoopback(request) {
  const address = request?.socket?.remoteAddress
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  })
  response.end(payload)
}

async function readJsonBody(request) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) throw new EventError('body is too large', 'payload-too-large')
    chunks.push(chunk)
  }
  if (total === 0) throw new EventError('body is empty', 'invalid-body')
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new EventError('body is not valid JSON', 'invalid-body')
  }
}

/**
 * HTTP handler for the `/dsh-reconnect-guard` prefix route.
 * @param {ReturnType<typeof createEventLog>} log
 * @param {string[]} [portalUrls] normalized portal entry URLs; empty = inert
 */
export function createHandler(log, portalUrls = []) {
  const portals = normalizePortalUrls(portalUrls)
  return async function handler(request, response) {
    if (!isLoopback(request)) return sendJson(response, 403, { ok: false, error: 'forbidden' })
    try {
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      const route = url.pathname

      if (route === `${API_PREFIX}/config`) {
        if (request.method !== 'GET') return sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return sendJson(response, 200, { ok: true, portalUrls: portals })
      }

      if (route === `${API_PREFIX}/health`) {
        if (request.method !== 'GET') return sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return sendJson(response, 200, { ok: true, events: log.count, file: log.file })
      }

      if (route === `${API_PREFIX}/events`) {
        if (request.method !== 'GET') return sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        return sendJson(response, 200, { ok: true, file: log.file, events: await log.tail() })
      }

      if (route === `${API_PREFIX}/event`) {
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method-not-allowed' })
        const event = normalizeEvent(await readJsonBody(request))
        log.append(event)
        return sendJson(response, 200, { ok: true })
      }

      return sendJson(response, 404, { ok: false, error: 'not-found' })
    } catch (error) {
      if (error instanceof EventError) return sendJson(response, 400, { ok: false, error: error.code, message: error.message })
      return sendJson(response, 500, { ok: false, error: 'internal' })
    }
  }
}

/**
 * Host plugin entry. Registers the loopback route and nothing else.
 * @param {any} ctx
 * @param {{storagePath?: string, portalUrls?: string[]} | undefined} config
 */
export function apply(ctx, config = {}) {
  const configured = typeof config?.storagePath === 'string' ? config.storagePath.trim() : ''
  const directory = configured === ''
    ? join(resolveHome(), 'logs', 'dsh-reconnect-guard')
    : resolve(configured)
  const log = createEventLog(directory)
  const portalUrls = normalizePortalUrls(config?.portalUrls)

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'prefix',
      path: API_PREFIX,
      handler: createHandler(log, portalUrls),
    })
    return () => {
      try {
        if (typeof dispose === 'function') dispose()
      } catch { /* the Host is shutting down; nothing to report to */ }
    }
  }, 'dsh-reconnect-guard: event log route')
}
