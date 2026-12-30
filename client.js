// @local/dsh-reconnect-guard — Client half
//
// Problem: when the Host restarts, an already-open tab keeps the launch token of
// the dead process. Every request answers 401, the SPA renders nothing, and the
// tab stays black until the user closes it and re-enters through the portal.
//
// Fix: probe the Host with a cheap HEAD / every 15s. A 401 means "the page is
// authenticated as nobody" -> send the tab to the portal's ?go=1, which 302s to
// the current launch token, logs in, and returns to the app.
//
// Which portal URLs to try is configured on the Host side (`portalUrls`) and
// fetched from `/dsh-reconnect-guard/config`. Nothing is hardcoded: with no
// matching entry the module stays inert.
//
// Deliberately conservative:
//   - only 401 triggers; a network error (Host down) never redirects, because the
//     portal has no token then and the landing page would be the only thing shown;
//   - a second 401 1.5s later is required, so a single blip cannot bounce the tab;
//   - one redirect per 60s and at most 3 per hour per tab, so a broken token can
//     never turn into a redirect loop.
window.__ModuleLoader__.load({
  id: 'dsh-reconnect-guard',
  factory() {
    const FIRST_PROBE_MS = 800
    const PROBE_MS = 15000
    const CONFIRM_MS = 1500
    const COOLDOWN_MS = 60000
    const MAX_PER_HOUR = 3
    const MAX_PORTAL_URLS = 8
    const CONFIG_MS = 2000
    const K_AT = 'dsh-reconnect-guard.at'
    const K_HITS = 'dsh-reconnect-guard.hits'
    const K_TAB = 'dsh-reconnect-guard.tab'
    const K_PENDING = 'dsh-reconnect-guard.pending'
    const LOG_PATH = '/dsh-reconnect-guard/event'
    const CONFIG_PATH = '/dsh-reconnect-guard/config'

    /** Portal entry URLs from the Host config; empty means "inert". */
    let portalConfig = []
    let configLoaded = false
    let configPromise = null

    /** `?token=…` must never leave this module: the Host log stores paths only. */
    function stripQuery(value) {
      try {
        const url = new URL(String(value), location.href || location.origin)
        return url.origin + url.pathname
      } catch {
        return undefined
      }
    }

    /** Stable per-tab id, so a `redirect` line and its `returned` line can be paired. */
    function tabId() {
      try {
        let id = sessionStorage.getItem(K_TAB)
        if (id === null || !/^[A-Za-z0-9_-]{1,40}$/.test(id)) {
          id = Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
          sessionStorage.setItem(K_TAB, id)
        }
        return id
      } catch {
        return undefined
      }
    }

    /**
     * Best-effort audit line. Never awaited, never allowed to throw: losing a
     * log line must not cost the user their tab. A `sendBeacon` survives the
     * `location.replace` that follows it; `fetch(keepalive)` is the fallback.
     */
    function report(payload) {
      try {
        const body = JSON.stringify({ ...payload, tab: tabId(), at: Date.now() })
        const url = location.origin + LOG_PATH
        if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
          const blob = new Blob([body], { type: 'application/json' })
          if (navigator.sendBeacon(url, blob)) return
        }
        if (typeof fetch === 'function') {
          fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body,
            keepalive: true,
          }).catch(() => {})
        }
      } catch { /* diagnostics only */ }
    }

    /** Read the "I am leaving" marker, then announce the arrival. */
    function announceReturn() {
      let pending
      try {
        const raw = sessionStorage.getItem(K_PENDING)
        if (raw === null) return
        sessionStorage.removeItem(K_PENDING)
        pending = JSON.parse(raw)
      } catch {
        return
      }
      const leftAt = typeof pending?.at === 'number' ? pending.at : undefined
      report({
        event: 'returned',
        ms: leftAt === undefined ? undefined : Math.max(0, Date.now() - leftAt),
        from: pending?.from,
        to: pending?.to,
        note: typeof pending?.reason === 'string' ? pending.reason : undefined,
      })
    }

    /** Portal entries to try, most likely first. Order matters only for logging. */
    function portalCandidates() {
      const host = location.hostname
      const loopback = isLoopbackHost(host)
      const out = []
      for (const entry of portalConfig) {
        let parsed
        try {
          parsed = new URL(entry)
        } catch {
          continue
        }
        if (parsed.hostname !== host && !(loopback && isLoopbackHost(parsed.hostname))) continue
        if (!out.includes(entry)) out.push(entry)
        if (out.length === MAX_PORTAL_URLS) break
      }
      return out
    }

    function isLoopbackHost(hostname) {
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]'
    }

    /** Fetch the configured portal list from the Host. Never throws and never
     * blocks the page: any failure just leaves the module inert (empty list).
     */
    function loadConfig() {
      configLoaded = false
      configPromise = (async () => {
        let list = []
        try {
          const controller = typeof AbortController === 'function' ? new AbortController() : null
          const timer = controller ? setTimeout(() => controller.abort(), CONFIG_MS) : null
          try {
            const response = await fetch(location.origin + CONFIG_PATH, {
              credentials: 'same-origin',
              cache: 'no-store',
              signal: controller ? controller.signal : undefined,
            })
            if (response && response.ok && response.status === 200) {
              const body = await response.json()
              if (body && body.ok === true && Array.isArray(body.portalUrls)) {
                list = body.portalUrls
              }
            }
          } finally {
            if (timer) clearTimeout(timer)
          }
        } catch { /* Host unreachable or malformed: stay inert */ }
        portalConfig = sanitizePortalList(list)
        configLoaded = true
        return portalConfig
      })()
      return configPromise
    }

    /** Keep only absolute http(s) strings, trimmed, deduped, at most 8. */
    function sanitizePortalList(value) {
      if (!Array.isArray(value)) return []
      const out = []
      for (const raw of value) {
        if (typeof raw !== 'string') continue
        const trimmed = raw.trim()
        if (trimmed === '') continue
        let parsed
        try {
          parsed = new URL(trimmed)
        } catch {
          continue
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
        if (!out.includes(trimmed)) out.push(trimmed)
        if (out.length === MAX_PORTAL_URLS) break
      }
      return out
    }

    /** Test-only injection of the portal list (bypasses the Host fetch). */
    function setPortalUrls(list) {
      portalConfig = sanitizePortalList(list)
      configLoaded = true
      configPromise = Promise.resolve(portalConfig)
      return portalConfig
    }

    /** Resolve once the config fetch has finished or its timeout has passed. */
    function configReady() {
      if (configLoaded || configPromise === null) return Promise.resolve()
      return configPromise.then(() => {}, () => {})
    }

    /** First portal that actually answers. An unreachable one would be a worse screen than black. */
    async function pickPortal() {
      for (const url of portalCandidates()) {
        try {
          const controller = new AbortController()
          const timer = setTimeout(() => controller.abort(), 3000)
          try {
            await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: controller.signal })
            return url
          } finally {
            clearTimeout(timer)
          }
        } catch { /* try the next candidate */ }
      }
      return null
    }

    function readHits() {
      try {
        const raw = sessionStorage.getItem(K_HITS)
        const all = raw ? JSON.parse(raw) : []
        if (!Array.isArray(all)) return []
        return all.filter((t) => typeof t === 'number' && Date.now() - t < 3600000)
      } catch {
        return []
      }
    }

    function mayRedirect() {
      try {
        const at = Number(sessionStorage.getItem(K_AT) || 0)
        if (Number.isFinite(at) && at > 0 && Date.now() - at < COOLDOWN_MS) return false
      } catch { /* sessionStorage unavailable -> fall through */ }
      return readHits().length < MAX_PER_HOUR
    }

    function rememberRedirect() {
      try {
        const hits = readHits()
        hits.push(Date.now())
        sessionStorage.setItem(K_HITS, JSON.stringify(hits))
        sessionStorage.setItem(K_AT, String(Date.now()))
      } catch { /* ignore */ }
    }

    /** HEAD / -> 401 means this tab is no longer authenticated. Anything else is "fine". */
    async function probeOnce() {
      const response = await fetch(location.origin + '/', {
        method: 'HEAD',
        cache: 'no-store',
        credentials: 'same-origin',
        redirect: 'manual',
      })
      return response.status
    }

    async function check() {
      if (document.visibilityState === 'hidden') return
      if (portalCandidates().length === 0) return
      let status
      try {
        status = await probeOnce()
      } catch {
        return // Host unreachable: the watchdog's job, not ours.
      }
      if (status !== 401) return

      await new Promise((resolve) => setTimeout(resolve, CONFIRM_MS))
      try {
        status = await probeOnce()
      } catch {
        return
      }
      if (status !== 401) return
      if (!mayRedirect()) {
        console.warn('[dsh-rg] still 401 but redirect is rate-limited; staying put')
        return
      }
      const target = await pickPortal()
      if (!target) {
        console.warn('[dsh-rg] still 401 and no reachable portal; staying put')
        return
      }
      rememberRedirect()
      console.warn('[dsh-rg] 401 ->', target)
      try {
        sessionStorage.setItem(K_PENDING, JSON.stringify({ at: Date.now(), from: stripQuery(location.href), to: target, reason: '401' }))
      } catch { /* the marker is a nicety, not a requirement */ }
      report({ event: 'redirect', from: stripQuery(location.href), to: target })
      location.replace(target)
    }

    function apply() {
      let stopped = false
      const run = () => { if (!stopped) check().catch(() => {}) }

      // If the previous page load was this guard's redirect, say so now: this
      // line is the half of the proof that the redirect actually worked.
      announceReturn()

      // The config is fetched once at startup; the first probe waits for it (or
      // its timeout), so a slow answer cannot make the tab miss its first 401.
      const first = setTimeout(() => {
        Promise.resolve(configPromise).then(() => {
          // One line at startup so "is the module loaded?" is answerable from the
          // console without waiting for a failure.
          try { console.info('[dsh-rg] armed', location.href, '->', portalCandidates().join(' | ') || '(inert)') } catch { /* ignore */ }
          report({ event: 'armed', from: stripQuery(location.href), note: portalCandidates().length === 0 ? 'inert' : undefined })
          run()
        })
      }, FIRST_PROBE_MS)
      const timer = setInterval(run, PROBE_MS)

      const onVisible = () => {
        if (document.visibilityState === 'visible') run()
      }
      document.addEventListener('visibilitychange', onVisible)
      window.addEventListener('online', run)

      loadConfig()

      return () => {
        stopped = true
        clearTimeout(first)
        clearInterval(timer)
        document.removeEventListener('visibilitychange', onVisible)
        window.removeEventListener('online', run)
      }
    }

    return {
      inject: [],
      apply,
      __test: {
        portalCandidates,
        mayRedirect,
        readHits,
        stripQuery,
        tabId,
        announceReturn,
        report,
        setPortalUrls,
        loadConfig,
        configReady,
      },
    }
  },
})
