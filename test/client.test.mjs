// Unit tests for the client half. No browser: we stub the module loader, the
// document, location, and sessionStorage, then exercise the exported internals.
import test from 'node:test'
import assert from 'node:assert/strict'

// Placeholder hosts only. Never put a real tailnet name in a test or a fixture.
const BOX_HOST = 'box.example.ts.net'
const BOX_PORTAL = `https://${BOX_HOST}:9443/?go=1`
const LOCAL_PORTAL = 'http://127.0.0.1:8444/?go=1'

function installGlobals({ hostname, protocol = 'https', port = '8443' }) {
  const store = new Map()
  globalThis.sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)) },
    removeItem: (k) => { store.delete(k) },
    clear: () => store.clear(),
  }
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  const defaultPort = (protocol === 'https' && port === '443') || (protocol === 'http' && port === '80')
  globalThis.location = {
    hostname,
    protocol: `${protocol}:`,
    port,
    host: defaultPort ? hostname : `${hostname}:${port}`,
    origin: `${protocol}://${hostname}${defaultPort ? '' : `:${port}`}`,
    href: `${protocol}://${hostname}${defaultPort ? '' : `:${port}`}/`,
    replace() {},
  }
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: {
      load(spec) {
        globalThis.__captured = spec.factory()
      },
    },
  }
  return store
}

async function loadClient(options) {
  installGlobals(options)
  await import(`../client.js?case=${Math.random()}`)
  return globalThis.__captured.__test
}

test('a matching host picks the configured portal on another port', async () => {
  const api = await loadClient({ hostname: BOX_HOST, protocol: 'https', port: '8443' })
  api.setPortalUrls([BOX_PORTAL, 'https://other.example.ts.net:9443/?go=1'])
  assert.deepEqual(api.portalCandidates(), [BOX_PORTAL])
})

test('a loopback page only picks loopback portals from the config', async () => {
  const api = await loadClient({ hostname: '127.0.0.1', protocol: 'http', port: '7979' })
  api.setPortalUrls([BOX_PORTAL, LOCAL_PORTAL])
  assert.deepEqual(api.portalCandidates(), [LOCAL_PORTAL])

  const local = await loadClient({ hostname: 'localhost', protocol: 'http', port: '7979' })
  local.setPortalUrls([BOX_PORTAL, LOCAL_PORTAL])
  assert.deepEqual(local.portalCandidates(), [LOCAL_PORTAL])
})

test('an unknown origin stays inert instead of guessing a portal', async () => {
  const api = await loadClient({ hostname: 'some-lan-box', protocol: 'http', port: '7979' })
  api.setPortalUrls([BOX_PORTAL, LOCAL_PORTAL])
  assert.deepEqual(api.portalCandidates(), [])
})

test('without config the module is inert', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  assert.deepEqual(api.portalCandidates(), [])
})

test('config entries that do not match this host are ignored', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  api.setPortalUrls(['https://other.example.ts.net:9443/?go=1', 'https://bar.example.org:9443/?go=1'])
  assert.deepEqual(api.portalCandidates(), [])
})

test('malformed and non-http entries are ignored', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  api.setPortalUrls([
    ` ${BOX_PORTAL} `,
    'ftp://box.example.ts.net:9443/?go=1',
    'not a url',
    '',
    42,
    null,
    `https://${BOX_HOST}:9555/?go=1`,
    BOX_PORTAL,
  ])
  assert.deepEqual(api.portalCandidates(), [BOX_PORTAL, `https://${BOX_HOST}:9555/?go=1`])
})

test('portal candidates keep config order, dedupe and stop at eight', async () => {
  const api = await loadClient({ hostname: '127.0.0.1', protocol: 'http', port: '7979' })
  const many = Array.from({ length: 10 }, (_, i) => `http://127.0.0.1:${9000 + i}/?go=1`)
  api.setPortalUrls([many[0], many[0], ...many.slice(1)])
  assert.deepEqual(api.portalCandidates(), many.slice(0, 8))
})

test('a config fetch is used by portalCandidates and failures stay inert', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, portalUrls: [BOX_PORTAL] }),
  })
  await api.loadConfig()
  assert.deepEqual(api.portalCandidates(), [BOX_PORTAL])

  globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) })
  await api.loadConfig()
  assert.deepEqual(api.portalCandidates(), [])

  globalThis.fetch = async () => { throw new Error('offline') }
  await api.loadConfig()
  assert.deepEqual(api.portalCandidates(), [])

  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, portalUrls: 'nope' }) })
  await api.loadConfig()
  assert.deepEqual(api.portalCandidates(), [])
})

test('a fresh tab may redirect, a tab that just redirected may not', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  api.setPortalUrls([BOX_PORTAL])
  assert.equal(api.mayRedirect(), true)

  globalThis.sessionStorage.setItem('dsh-reconnect-guard.at', String(Date.now()))
  assert.equal(api.mayRedirect(), false, 'cooldown must block an immediate second hop')

  // Older than the cooldown -> allowed again, as long as the hourly cap is free.
  globalThis.sessionStorage.setItem('dsh-reconnect-guard.at', String(Date.now() - 120000))
  assert.equal(api.mayRedirect(), true)
})

test('three redirects in an hour exhaust the budget', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  api.setPortalUrls([BOX_PORTAL])
  const now = Date.now()
  globalThis.sessionStorage.setItem(
    'dsh-reconnect-guard.hits',
    JSON.stringify([now - 1000, now - 2000, now - 3000]),
  )
  assert.equal(api.mayRedirect(), false)
})

test('redirects older than an hour do not count against the budget', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  api.setPortalUrls([BOX_PORTAL])
  const old = Date.now() - 3 * 3600000
  globalThis.sessionStorage.setItem(
    'dsh-reconnect-guard.hits',
    JSON.stringify([old, old, old]),
  )
  assert.equal(api.mayRedirect(), true)
})

test('corrupt sessionStorage does not throw', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  api.setPortalUrls([BOX_PORTAL])
  globalThis.sessionStorage.setItem('dsh-reconnect-guard.hits', 'not json')
  assert.equal(api.readHits().length, 0)
  assert.equal(api.mayRedirect(), true)
})

test('a pending marker turns the next page load into a returned event', async () => {
  const api = await loadClient({ hostname: BOX_HOST, port: '8443' })
  const posted = []
  globalThis.fetch = async (url, init) => {
    posted.push({ url, body: JSON.parse(init.body) })
    return { ok: true, status: 200 }
  }
  const leftAt = Date.now() - 4200
  globalThis.sessionStorage.setItem('dsh-reconnect-guard.pending', JSON.stringify({
    at: leftAt,
    from: 'http://127.0.0.1:7979/',
    to: BOX_PORTAL,
    reason: '401',
  }))
  api.announceReturn()

  assert.equal(posted.length, 1)
  assert.equal(posted[0].url, `https://${BOX_HOST}:8443/dsh-reconnect-guard/event`)
  assert.equal(posted[0].body.event, 'returned')
  assert.equal(posted[0].body.from, 'http://127.0.0.1:7979/')
  assert.equal(posted[0].body.to, BOX_PORTAL)
  assert.ok(posted[0].body.ms >= 4000, 'the hop duration is reported')
  assert.equal(globalThis.sessionStorage.getItem('dsh-reconnect-guard.pending'), null, 'the marker is consumed once')
})
