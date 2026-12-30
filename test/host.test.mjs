// Unit tests for the Host half: URL sanitation, event validation, and the
// route's happy path over stubbed request/response objects.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEventLog, createHandler, normalizeEvent, normalizePortalUrls, sanitizeUrl } from '../index.js'
import * as host from '../index.js'

function fakeRequest({ url, method = 'GET', body, remoteAddress = '127.0.0.1' }) {
  const stream = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  stream.url = url
  stream.method = method
  stream.socket = { remoteAddress }
  stream.headers = { 'content-type': 'application/json' }
  return stream
}

function fakeResponse() {
  const captured = { status: 0, body: undefined, headers: undefined }
  return {
    captured,
    writeHead(status, headers) { captured.status = status; captured.headers = headers },
    end(payload) { captured.body = payload === undefined ? '' : JSON.parse(payload) },
  }
}

async function withLog(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rg-'))
  try {
    const log = {
      file: join(dir, 'events.log'),
      count: 0,
      appended: [],
      append(event) { this.appended.push(event); this.count += 1 },
      async tail() { return this.appended },
    }
    await run(log, dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('the launch token never reaches a log line', () => {
  assert.equal(
    sanitizeUrl('https://laptop.example.ts.net:8443/?token=SECRET#x'),
    'https://laptop.example.ts.net:8443/',
  )
  assert.equal(sanitizeUrl('   '), '   ')
  assert.equal(sanitizeUrl(undefined), undefined)
})

test('only the three known kinds are accepted', () => {
  for (const kind of ['armed', 'redirect', 'returned']) {
    assert.equal(normalizeEvent({ event: kind }).event, kind)
  }
  assert.throws(() => normalizeEvent({ event: 'boom' }), /one of/)
  assert.throws(() => normalizeEvent(null), /object/)
})

test('an event drops unknown fields and truncates nothing it cannot check', () => {
  const event = normalizeEvent({ event: 'redirect', tab: 'abc123', at: 1.9, from: 'http://h/?token=t', extra: 'x' })
  assert.deepEqual(event, { event: 'redirect', tab: 'abc123', at: 1, from: 'http://h/' })
  assert.equal(normalizeEvent({ event: 'armed', note: 'x'.repeat(500) }).note, undefined, 'oversized extras are dropped, not truncated')
})

test('the route refuses a non-loopback peer', async () => {
  await withLog(async (log) => {
    const handler = createHandler(log)
    const response = fakeResponse()
    await handler(fakeRequest({ url: '/dsh-reconnect-guard/health', remoteAddress: '10.0.0.2' }), response)
    assert.equal(response.captured.status, 403)
  })
})

test('health and event round-trip, and the event is normalized', async () => {
  await withLog(async (log) => {
    const handler = createHandler(log)
    const event = fakeResponse()
    await handler(fakeRequest({
      url: '/dsh-reconnect-guard/event',
      method: 'POST',
      body: { event: 'returned', tab: 'tab-1', ms: 4200, from: 'https://h:9443/' },
    }), event)
    assert.equal(event.captured.status, 200)
    assert.deepEqual(log.appended, [{ event: 'returned', tab: 'tab-1', from: 'https://h:9443/', ms: 4200 }])

    const health = fakeResponse()
    await handler(fakeRequest({ url: '/dsh-reconnect-guard/health' }), health)
    assert.deepEqual(health.captured.body, { ok: true, events: log.count, file: log.file })
  })
})

test('a malformed body is a 400, not a crash', async () => {
  await withLog(async (log) => {
    const handler = createHandler(log)
    const response = fakeResponse()
    await handler(fakeRequest({ url: '/dsh-reconnect-guard/event', method: 'POST', body: { event: 'nope' } }), response)
    assert.equal(response.captured.status, 400)
    assert.equal(log.appended.length, 0)
  })
})

test('the prefix is the one the client posts to', () => {
  assert.equal(host.API_PREFIX, '/dsh-reconnect-guard')
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, /LOG_PATH = '\/dsh-reconnect-guard\/event'/)
})

test('the real event log writes JSONL and reads it back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-rg-file-'))
  try {
    const log = createEventLog(dir)
    log.append({ event: 'armed', tab: 't1', from: 'http://127.0.0.1:7979/' })
    log.append({ event: 'returned', tab: 't1', ms: 3100 })
    // append() is fire-and-forget; wait for the file to show both lines.
    let lines = []
    let text = ''
    for (let i = 0; i < 50 && lines.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      try { text = await readFile(log.file, 'utf8') } catch { /* not created yet */ }
      const finished = text.split('\n').filter((line) => line !== '')
      lines = finished.length >= 2 ? finished.slice(0, 2).map((line) => JSON.parse(line)) : []
    }
    assert.equal(lines.length, 2)
    assert.equal(lines[0].event, 'armed')
    assert.match(lines[0].ts, /^\d{4}-\d{2}-\d{2}T/)
    assert.deepEqual((await log.tail(1)).map((e) => e.event), ['returned'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('portal URLs are trimmed, deduped in order, capped at 8 and filtered', () => {
  const a = 'https://box.example.ts.net:9443/?go=1'
  const b = 'http://127.0.0.1:8444/?go=1'
  assert.deepEqual(normalizePortalUrls([` ${a} `, a, b]), [a, b])
  assert.deepEqual(normalizePortalUrls([a, 'ftp://box.example.ts.net/', 'not a url', '', 42, null, 'https://']), [a])
  assert.deepEqual(normalizePortalUrls('https://box.example.ts.net/?go=1'), [])
  assert.deepEqual(normalizePortalUrls(undefined), [])
  assert.deepEqual(normalizePortalUrls(null), [])
  assert.deepEqual(normalizePortalUrls({ 0: a }), [])
  const many = Array.from({ length: 12 }, (_, i) => `http://127.0.0.1:${9000 + i}/?go=1`)
  assert.deepEqual(normalizePortalUrls([many[0], ...many]), many.slice(0, 8))
  assert.deepEqual(normalizePortalUrls([a, b]), [a, b], 'invalid entries do not consume the cap')
})

test('GET /config returns the normalized portal list', async () => {
  await withLog(async (log) => {
    const handler = createHandler(log, [' https://box.example.ts.net:9443/?go=1 ', 'nope', 'http://127.0.0.1:8444/?go=1'])
    const response = fakeResponse()
    await handler(fakeRequest({ url: '/dsh-reconnect-guard/config' }), response)
    assert.equal(response.captured.status, 200)
    assert.deepEqual(response.captured.body, { ok: true, portalUrls: ['https://box.example.ts.net:9443/?go=1', 'http://127.0.0.1:8444/?go=1'] })

    const bare = createHandler(log)
    const empty = fakeResponse()
    await bare(fakeRequest({ url: '/dsh-reconnect-guard/config' }), empty)
    assert.equal(empty.captured.status, 200, 'default config is an empty list')
    assert.deepEqual(empty.captured.body, { ok: true, portalUrls: [] })
  })
  await withLog(async (log) => {
    const handler = createHandler(log)
    const response = fakeResponse()
    await handler(fakeRequest({ url: '/dsh-reconnect-guard/config' }), response)
    assert.deepEqual(response.captured.body, { ok: true, portalUrls: [] })
    assert.equal(response.captured.headers['cache-control'], 'no-store')
  })
})

test('/config only accepts GET and only from loopback', async () => {
  await withLog(async (log) => {
    const handler = createHandler(log, ['https://box.example.ts.net:9443/?go=1'])
    const post = fakeResponse()
    await handler(fakeRequest({ url: '/dsh-reconnect-guard/config', method: 'POST' }), post)
    assert.equal(post.captured.status, 405)

    const remote = fakeResponse()
    await handler(fakeRequest({ url: '/dsh-reconnect-guard/config', remoteAddress: '10.0.0.2' }), remote)
    assert.equal(remote.captured.status, 403)
  })
})

test('apply() passes config.portalUrls to the route', async () => {
  const registered = []
  const ctx = {
    effect(run) { run() },
    webServer: { register(entry) { registered.push(entry); return () => {} } },
  }
  host.apply(ctx, { storagePath: join(tmpdir(), 'dsh-rg-apply'), portalUrls: ['https://box.example.ts.net:9443/?go=1', 'ftp://nope'] })
  assert.equal(registered.length, 1)
  const response = fakeResponse()
  await registered[0].handler(fakeRequest({ url: '/dsh-reconnect-guard/config' }), response)
  assert.deepEqual(response.captured.body, { ok: true, portalUrls: ['https://box.example.ts.net:9443/?go=1'] })

  const bare = []
  host.apply({ effect(run) { run() }, webServer: { register(entry) { bare.push(entry); return () => {} } } })
  const empty = fakeResponse()
  await bare[0].handler(fakeRequest({ url: '/dsh-reconnect-guard/config' }), empty)
  assert.deepEqual(empty.captured.body, { ok: true, portalUrls: [] })
})