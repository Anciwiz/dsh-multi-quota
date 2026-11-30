import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function runClientInSandbox(testHook) {
  let registered = false
  const mockReact = {
    createElement(type, props, ...children) {
      return { type, props, children }
    },
    useState(init) {
      return [typeof init === 'function' ? init() : init, () => {}]
    },
    useEffect() {},
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          const plugin = def.factory((name) => {
            if (name === 'react') return mockReact
            throw new Error('unexpected require: ' + name)
          })
          if (plugin && typeof plugin.apply === 'function') registered = true
        },
      },
      localStorage: {
        getItem() {
          return null
        },
        setItem() {},
      },
    },
    globalThis: null,
    Date,
    Math,
    Number,
    String,
    Object,
    Array,
    JSON,
    isFinite,
  }
  sandbox.globalThis = sandbox
  if (testHook !== undefined) sandbox.__DSH_MULTI_QUOTA_TEST__ = testHook
  const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  vm.runInNewContext(code, sandbox, { filename: 'client.js' })
  return { registered }
}

function loadClientHelpers() {
  let exported = null
  const { registered } = runClientInSandbox((api) => {
    exported = api
  })
  assert.equal(registered, true)
  assert.ok(exported, 'client test helpers should be exported')
  return exported
}

const client = loadClientHelpers()

test('non-function globalThis.__DSH_MULTI_QUOTA_TEST__ does not break module registration', () => {
  const { registered } = runClientInSandbox(true)
  assert.equal(registered, true)
})

test('SourceBadge hides badge for manual rows and renders CLI/IDE badges only', () => {
  assert.equal(client.SourceBadge({ source: null }), null)
  assert.equal(client.SourceBadge({ source: undefined }), null)
  assert.equal(client.SourceBadge({ source: 'manual' }), null)
  const cli = client.SourceBadge({ source: 'cli' })
  assert.equal(cli.children[0], '官方 CLI')
  const ide = client.SourceBadge({ source: 'ide' })
  assert.equal(ide.children[0], 'IDE 缓存')
})

test('fmtRemain formats multi-day reset durations cleanly', () => {
  assert.equal(client.fmtRemain(45 * 1000), '45 秒')
  assert.equal(client.fmtRemain(25 * 60 * 1000), '25 分')
  assert.equal(client.fmtRemain((3 * 3600 + 15 * 60) * 1000), '3 小时 15 分')
  assert.equal(client.fmtRemain(48 * 3600 * 1000), '2 天')
  assert.equal(client.fmtRemain((5 * 24 + 6) * 3600 * 1000), '5 天 6 小时')
})

test('buildLiveRows and summarizeLiveRows expire cached OpenCode windows and aggregate rate-limit separately', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')
  const live = {
    status: 'ok',
    data: {
      rolling: { used: 100, status: 'rate-limited', resetsAt: '2026-11-30T11:59:00Z' },
      weekly: { used: 30, status: 'ok', resetsAt: '2026-12-05T00:00:00Z' },
      monthly: { used: 20, status: 'rate-limited', resetsAt: '2026-12-30T00:00:00Z' },
    },
  }
  const rows = client.buildLiveRows(live, now)
  assert.equal(rows[0].stale, true)
  assert.equal(rows[1].stale, false)
  const sum = client.summarizeLiveRows(rows, now)
  assert.equal(sum.allStale, false)
  assert.equal(sum.quotaPct, 70)
  assert.equal(sum.status, 'limited')
})

test('manualPatch clears expired resetAt and keeps still-valid resetAt', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')
  const expired = client.manualPatch({ fiveH: 20, fiveHAt: now - 1000 }, 'fiveH', 65, now)
  assert.equal(expired.fiveH, 65)
  assert.equal(expired.fiveHAt, null)
  assert.equal(expired.fiveHCalibratedAt, now)

  const valid = client.manualPatch({ fiveH: 20, fiveHAt: now + 60_000 }, 'fiveH', 65, now)
  assert.equal(valid.fiveH, 65)
  assert.equal('fiveHAt' in valid, false)
})

test('mergePoolSources falls back to fresh IDE when CLI window is expired', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')
  const cli = {
    status: 'ok',
    fetchedAt: now - 300_000,
    data: {
      pools: {
        gemini: {
          fiveH: { remainPct: 10, resetsAt: '2026-11-30T11:30:00Z' },
          weekly: { remainPct: 80, resetsAt: '2026-12-06T00:00:00Z' },
        },
      },
    },
  }
  const snap = {
    status: 'ok',
    data: {
      snapshotAt: '2026-11-30T11:55:00Z',
      pools: {
        gemini: { remainPct: 90, resetsAt: '2026-11-30T16:30:00Z' },
      },
    },
  }
  const merged = client.mergePoolSources(cli, snap, now)
  assert.equal(merged.gemini.fiveH.source, 'ide')
  assert.equal(merged.gemini.fiveH.remainPct, 90)
  assert.equal(merged.gemini.fiveH.stale, false)
  assert.equal(merged.gemini.weekly.source, 'cli')
  assert.equal(merged.gemini.weekly.remainPct, 80)
})

test('Gemini state sequence (full -> error -> partial ok -> full recovery) never resurrects older manual values', () => {
  const st = client.emptySub()
  // Manual weekly = 81% calibrated at 10:30, manual fiveH = 81% calibrated at 11:30
  st.pools.gemini.weekly = 81
  st.pools.gemini.weeklyCalibratedAt = Date.parse('2026-11-30T10:30:00Z')
  st.pools.gemini.fiveH = 81
  st.pools.gemini.fiveHCalibratedAt = Date.parse('2026-11-30T11:30:00Z')

  let cliState = { status: 'loading', data: null, fetchedAt: null, error: null, lastSeen: {} }
  let snapState = { status: 'loading', data: null, fetchedAt: null, error: null, lastSeen: {} }

  // Step 1: Initial full CLI (fiveH resets 11:00, weekly resets 11:00) + newer IDE (fiveH resets 13:00)
  cliState = client.applyGeminiCliResponse(cliState, {
    ok: true,
    fetchedAt: Date.parse('2026-11-30T10:40:00Z'),
    data: {
      pools: {
        gemini: {
          fiveH: { remainPct: 20, resetsAt: '2026-11-30T11:00:00Z' },
          weekly: { remainPct: 55, resetsAt: '2026-11-30T11:00:00Z' },
        },
      },
    },
  })
  snapState = client.applyGeminiSnapResponse(snapState, {
    ok: true,
    fetchedAt: Date.parse('2026-11-30T12:05:00Z'),
    data: {
      snapshotAt: '2026-11-30T12:00:00Z',
      pools: {
        gemini: { remainPct: 45, resetsAt: '2026-11-30T13:00:00Z', observedAt: '2026-11-30T12:00:00Z' },
      },
    },
  })

  // At 14:00 both sources are expired -> fiveH picks newer IDE 13:00 boundary, weekly keeps 11:00 boundary
  const t14 = Date.parse('2026-11-30T14:00:00Z')
  const merged1 = client.mergePoolSources(cliState, snapState, t14)
  assert.equal(merged1.gemini.fiveH.stale, true)
  assert.equal(merged1.gemini.fiveH.resetsAt, '2026-11-30T13:00:00Z')
  const res1 = client.evaluateSub(st, t14, merged1, null, true)
  assert.equal(res1.pools[0].rows[0].stale, true)
  assert.equal(res1.pools[0].rows[1].stale, true)
  assert.equal(res1.status, 'pending')

  // Step 2: Both CLI & IDE fail -> neither fiveH nor weekly manual 81% resurrects
  cliState = client.applyGeminiCliResponse(cliState, { ok: false, error: 'cli-timeout' })
  snapState = client.applyGeminiSnapResponse(snapState, { ok: false, error: 'read-failed' })
  const merged2 = client.mergePoolSources(cliState, snapState, t14)
  const res2 = client.evaluateSub(st, t14, merged2, null, true)
  assert.equal(res2.pools[0].rows[0].stale, true)
  assert.equal(res2.pools[0].rows[1].stale, true)
  assert.equal(res2.status, 'pending')

  // Step 3: Partial CLI recovery returning ONLY fresh fiveH (weekly omitted!) -> old weekly 81% STILL stays hidden
  cliState = client.applyGeminiCliResponse(cliState, {
    ok: true,
    fetchedAt: Date.parse('2026-11-30T14:05:00Z'),
    data: {
      pools: {
        gemini: {
          fiveH: { remainPct: 92, resetsAt: '2026-11-30T19:00:00Z' },
          weekly: null,
        },
      },
    },
  })
  const merged3 = client.mergePoolSources(cliState, snapState, Date.parse('2026-11-30T14:06:00Z'))
  assert.equal(merged3.gemini.fiveH.stale, false)
  assert.equal(merged3.gemini.fiveH.remainPct, 92)
  assert.equal(merged3.gemini.weekly.stale, true)
  const res3 = client.evaluateSub(st, Date.parse('2026-11-30T14:06:00Z'), merged3, null, true)
  assert.equal(res3.pools[0].rows[0].remain, 92)
  assert.equal(res3.pools[0].rows[1].stale, true)

  // Step 4: Full CLI recovery returning both fresh fiveH & weekly
  cliState = client.applyGeminiCliResponse(cliState, {
    ok: true,
    fetchedAt: Date.parse('2026-11-30T14:10:00Z'),
    data: {
      pools: {
        gemini: {
          fiveH: { remainPct: 90, resetsAt: '2026-11-30T19:00:00Z' },
          weekly: { remainPct: 95, resetsAt: '2026-12-07T11:00:00Z' },
        },
      },
    },
  })
  const merged4 = client.mergePoolSources(cliState, snapState, Date.parse('2026-11-30T14:11:00Z'))
  const res4 = client.evaluateSub(st, Date.parse('2026-11-30T14:11:00Z'), merged4, null, true)
  assert.equal(res4.pools[0].rows[0].remain, 90)
  assert.equal(res4.pools[0].rows[1].remain, 95)
  assert.equal(res4.pools[0].rows[1].stale, false)
  assert.equal(res4.status, 'ok')
})

test('IDE per-pool observedAt lets newer manual calibration on unchanged pool win even when another pool advances snapshotAt', () => {
  const now = Date.parse('2026-11-30T14:00:00Z')
  const st = client.emptySub()
  st.pools.gemini.fiveH = 66
  st.pools.gemini.fiveHCalibratedAt = Date.parse('2026-11-30T12:30:00Z')

  const snapState = client.applyGeminiSnapResponse(
    { status: 'loading', data: null, fetchedAt: null, error: null, lastSeen: {} },
    {
      ok: true,
      fetchedAt: now,
      data: {
        snapshotAt: '2026-11-30T13:55:00Z',
        pools: {
          gemini: { remainPct: 4, resetsAt: '2026-11-30T16:00:00Z', observedAt: '2026-11-30T11:00:00Z' },
          gpt: { remainPct: 70, resetsAt: '2026-11-30T17:00:00Z', observedAt: '2026-11-30T13:55:00Z' },
        },
      },
    },
  )
  const merged = client.mergePoolSources({ status: 'error', lastSeen: {} }, snapState, now)
  const res = client.evaluateSub(st, now, merged, null, true)
  assert.equal(res.pools[0].rows[0].remain, 66)
  assert.equal(res.pools[0].rows[0].source, 'manual')
  assert.equal(res.pools[1].rows[0].remain, 70)
  assert.equal(res.pools[1].rows[0].source, 'ide')
})

test('evaluateSub ignores stale single-window windowStartedAt on pool subscriptions (Gemini)', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')
  const st = client.emptySub()
  st.windowStartedAt = now - 6 * 3600 * 1000 // > 5h ago
  const res = client.evaluateSub(st, now, {}, null, true)
  assert.equal(res.status, 'unknown')
  assert.equal(res.windowEnded, false)
  assert.equal(res.windowRemainingMs, null)
})
