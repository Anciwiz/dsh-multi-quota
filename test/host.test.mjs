import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { __test__ as host } from '../index.js'

function encodeVarint(value) {
  let n = BigInt.asUintN(64, BigInt(value))
  const bytes = []
  do {
    let b = Number(n & 0x7fn)
    n >>= 7n
    if (n !== 0n) b |= 0x80
    bytes.push(b)
  } while (n !== 0n)
  return Buffer.from(bytes)
}

function encodeFieldBytes(field, buf) {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(buf.length), buf])
}

function encodeFieldVarint(field, val) {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(val)])
}

function encodeFieldFloat(field, num) {
  const f = Buffer.alloc(4)
  f.writeFloatLE(num, 0)
  return Buffer.concat([encodeVarint((field << 3) | 5), f])
}

test('response privacy: CLI group names, bucket windows, status, OpenCode resetsAt, and Codex planType never leak raw text', () => {
  const cli = host.parseCliUsage({
    command: {
      data: {
        groups: [
          {
            name: 'Gemini (alice@example.com)',
            buckets: [
              {
                id: 'gemini-5h',
                window: 'C:\\Users\\alice\\secret',
                remaining_fraction: 0.6,
                reset_time: '2026-11-30T18:00:00Z',
              },
            ],
          },
        ],
      },
    },
  })
  const cliJson = JSON.stringify(cli)
  assert.equal(cliJson.includes('alice@example.com'), false)
  assert.equal(cliJson.includes('secret'), false)
  assert.equal(cli.pools.gemini.name, 'Gemini')
  assert.equal(cli.pools.gemini.fiveH.window, null)

  // OpenCode resetsAt must be valid ISO date, never raw arbitrary string
  const badWin = host.pickWindow({ percent: 25, status: 'ok', resetsAt: 'secret-token-value' })
  assert.equal(badWin.resetsAt, null)
  const goodWin = host.pickWindow({ percent: 25, status: 'ok', resetsAt: '2026-11-30T18:00:00+09:00' })
  assert.equal(goodWin.resetsAt, '2026-11-30T09:00:00.000Z')

  // Codex plan_type must match allowlist
  assert.equal(host.normalizePlanType('alice@example.com'), null)
  assert.equal(host.normalizePlanType('PLUS'), 'plus')

  // CLI status & errorCode strictly map to fixed allowlisted codes
  assert.equal(host.mapCliStatusError('SECRET_TOKEN_LEAK'), 'cli-status-error')
  assert.equal(host.mapCliStatusError('AUTH_REQUIRED'), 'cli-not-logged-in')
  assert.equal(host.mapCliStatusError('DEADLINE_TIMEOUT'), 'cli-timeout')
  assert.equal(host.errorCode(new Error('arbitrary-external-message')), 'failed')
  assert.equal(host.errorCode(new Error('upstream-401')), 'upstream-401')
  assert.equal(host.errorCode(new Error('upstream-999')), 'failed')
  assert.equal(host.errorCode(new Error('cli-status-error')), 'cli-status-error')
})

test('parseYamlScalar and parseApiKeyFromYaml handle empty keys, escapes, comments, and reject unclosed quotes', () => {
  assert.equal(host.parseYamlScalar('"sk-live-123" # comment'), 'sk-live-123')
  assert.equal(host.parseYamlScalar('"sk-a\\"b"'), 'sk-a"b')
  assert.equal(host.parseYamlScalar("'sk-it''s'"), "sk-it's")
  assert.equal(host.parseYamlScalar('abc#def'), 'abc#def')
  assert.equal(host.parseYamlScalar('abc#def # trailing note'), 'abc#def')
  assert.equal(host.parseYamlScalar('"unterminated'), '')
  assert.equal(host.parseYamlScalar("'unterminated"), '')

  // Empty OPENCODE_GO_API_KEY: must NOT swallow the next line
  const yamlEmpty = 'OPENCODE_GO_API_KEY:\nOTHER_KEY: sk-other-secret\n'
  assert.equal(host.parseApiKeyFromYaml(yamlEmpty, {}), null)

  const yamlValid = 'OTHER: 1\nOPENCODE_GO_API_KEY: "sk-real-key" # inline\n'
  assert.equal(host.parseApiKeyFromYaml(yamlValid, {}), 'sk-real-key')
})

test('requestJson rejects cleanly when response stream aborts or closes before end', async () => {
  const fakeTransport = {
    request(_url, _opts, cb) {
      const req = new EventEmitter()
      req.destroy = () => {}
      req.end = () => {
        const res = new EventEmitter()
        res.statusCode = 200
        res.setEncoding = () => {}
        res.destroy = () => {}
        cb(res)
        queueMicrotask(() => {
          res.emit('data', '{"partial":')
          res.emit('aborted')
          res.emit('close')
        })
      }
      return req
    },
  }
  await assert.rejects(() => host.requestJson('https://example.invalid', 'k', fakeTransport), {
    message: 'stream-aborted',
  })
})

test('normalizeWindow rejects non-number used_percent and preserves real 0', () => {
  assert.equal(host.normalizeWindow({ used_percent: null, window_minutes: 300, resets_at: 1796000000 }), null)
  assert.equal(host.normalizeWindow({ used_percent: '', window_minutes: 300, resets_at: 1796000000 }), null)
  assert.equal(host.normalizeWindow({ used_percent: false, window_minutes: 300, resets_at: 1796000000 }), null)
  assert.equal(host.normalizeWindow({ used_percent: [], window_minutes: 300, resets_at: 1796000000 }), null)

  const zero = host.normalizeWindow({ used_percent: 0, window_minutes: 300, resets_at: 1796000000 })
  assert.equal(zero.usedPct, 0)
  assert.equal(zero.windowMinutes, 300)
  assert.equal(zero.resetsAt, new Date(1796000000 * 1000).toISOString())
})

test('eventTimeOf rejects out-of-range numeric timestamps like 1e20', () => {
  assert.equal(host.eventTimeOf({ timestamp: 1e20 }), null)
  assert.equal(host.chooseLatestRateLimits([{ sampledAt: 1e20, primary: { usedPct: 10 }, secondary: null }]), null)
  const valid = host.eventTimeOf({ timestamp: '2026-11-30T01:00:00Z' })
  assert.equal(valid, Date.parse('2026-11-30T01:00:00Z'))
})

test('extractLastRateLimits skips empty trailing rate_limits instead of breaking', () => {
  const validLine = JSON.stringify({
    timestamp: '2026-11-30T01:00:00.000Z',
    payload: {
      rate_limits: {
        plan_type: 'plus',
        primary: { used_percent: 42, window_minutes: 300, resets_at: 1796010000 },
        secondary: { used_percent: 15, window_minutes: 10080, resets_at: 1796500000 },
      },
    },
  })
  const emptyTrailing = JSON.stringify({
    timestamp: '2026-11-30T01:05:00.000Z',
    payload: {
      rate_limits: { primary: null, secondary: { used_percent: null } },
    },
  })
  const found = host.extractLastRateLimits(validLine + '\n' + emptyTrailing, 1234)
  assert.ok(found)
  assert.equal(found.primary.usedPct, 42)
  assert.equal(found.secondary.usedPct, 15)
  assert.equal(found.sampledAt, Date.parse('2026-11-30T01:00:00.000Z'))
})

test('readLastRateLimitsFromFile scans backward across chunk boundaries with UTF-8 safely', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-tail-'))
  try {
    const file = join(dir, 'rollout.jsonl')
    const target = JSON.stringify({
      timestamp: '2026-11-30T05:00:00.000Z',
      payload: {
        rate_limits: {
          plan_type: 'plus',
          primary: { used_percent: 61, window_minutes: 300, resets_at: 1796020000 },
        },
      },
    })
    // Trailing UTF-8 multi-byte chatter spanning multiple small chunks
    const padLine = JSON.stringify({ msg: '中文填充'.repeat(400) })
    const content = [target, padLine, padLine, padLine].join('\n') + '\n'
    writeFileSync(file, content, 'utf8')

    const found = await host.readLastRateLimitsFromFile(file, 1000, { chunkSize: 1024, maxScanBytes: 64 * 1024 })
    assert.equal(found.ok, true)
    assert.equal(found.exhausted, false)
    assert.ok(found.record)
    assert.equal(found.record.primary.usedPct, 61)

    // Respects maxScanBytes budget and reports exhausted: true
    const capped = await host.readLastRateLimitsFromFile(file, 1000, { chunkSize: 512, maxScanBytes: 1024 })
    assert.equal(capped.ok, true)
    assert.equal(capped.exhausted, true)
    assert.equal(capped.record, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchCodexLimitsFromDir preserves earlier valid record when append-only chatter exceeds tail scan budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-budget-'))
  try {
    const file = join(dir, 'session.jsonl')
    const initialLine =
      JSON.stringify({
        timestamp: '2026-11-30T09:00:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 44, window_minutes: 300, resets_at: 1796050000 } } },
      }) + '\n'
    writeFileSync(file, initialLine, 'utf8')

    const cache = new Map()
    const reader = (p, fallbackAt, opts) =>
      host.readLastRateLimitsFromFile(p, fallbackAt, Object.assign({}, opts, { chunkSize: 512, maxScanBytes: 1024 }))

    const first = await host.fetchCodexLimitsFromDir(dir, cache, reader)
    assert.equal(first.primary.usedPct, 44)
    assert.equal(first.sampledAt, '2026-11-30T09:00:00.000Z')

    // Append > 1024 bytes of non-quota chatter to the same file
    const chatter = (JSON.stringify({ msg: 'x'.repeat(300) }) + '\n').repeat(10)
    writeFileSync(file, initialLine + chatter, 'utf8')

    // Tail scan hits budget (exhausted: true), must keep the earlier valid record & original sampledAt
    const second = await host.fetchCodexLimitsFromDir(dir, cache, reader)
    assert.equal(second.primary.usedPct, 44)
    assert.equal(second.sampledAt, '2026-11-30T09:00:00.000Z')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchCodexLimitsFromDir resumes pending appended range and finds new quota buried behind >budget chatter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-resume-'))
  try {
    const file = join(dir, 'session.jsonl')
    const line10 =
      JSON.stringify({
        timestamp: '2026-11-30T09:00:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 10, window_minutes: 300, resets_at: 1796050000 } } },
      }) + '\n'
    writeFileSync(file, line10, 'utf8')

    const cache = new Map()
    let readCalls = 0
    const reader = (p, fallbackAt, opts) => {
      readCalls += 1
      return host.readLastRateLimitsFromFile(p, fallbackAt, Object.assign({}, opts, { chunkSize: 512, maxScanBytes: 1024 }))
    }

    const r1 = await host.fetchCodexLimitsFromDir(dir, cache, reader)
    assert.equal(r1.primary.usedPct, 10)

    // Between polls: append a new 80% quota event FOLLOWED by > 2.5 KiB of chatter (exceeding 1 KiB budget)
    const line80 =
      JSON.stringify({
        timestamp: '2026-11-30T09:30:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 80, window_minutes: 300, resets_at: 1796060000 } } },
      }) + '\n'
    const chatter = (JSON.stringify({ msg: 'y'.repeat(300) }) + '\n').repeat(9)
    writeFileSync(file, line10 + line80 + chatter, 'utf8')

    // Subsequent polls resume through the pending appended range until the 80% event is discovered
    let latest = null
    for (let i = 0; i < 6; i += 1) {
      latest = await host.fetchCodexLimitsFromDir(dir, cache, reader)
      if (latest.primary.usedPct === 80) break
    }
    assert.equal(latest.primary.usedPct, 80)
    assert.equal(latest.sampledAt, '2026-11-30T09:30:00.000Z')

    // Once caught up and pending gap cleared, further polls hit cache with zero disk reads
    const callsAfterCaughtUp = readCalls
    const rStable = await host.fetchCodexLimitsFromDir(dir, cache, reader)
    assert.equal(rStable.primary.usedPct, 80)
    assert.equal(readCalls, callsAfterCaughtUp)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchCodexLimitsFromDir advances pending range even while new log lines keep appending each poll', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-growing-'))
  try {
    const file = join(dir, 'session.jsonl')
    const line10 =
      JSON.stringify({
        timestamp: '2026-11-30T09:00:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 10, window_minutes: 300, resets_at: 1796050000 } } },
      }) + '\n'
    let content = line10
    writeFileSync(file, content, 'utf8')

    const cache = new Map()
    const reader = (p, fallbackAt, opts) =>
      host.readLastRateLimitsFromFile(p, fallbackAt, Object.assign({}, opts, { chunkSize: 512, maxScanBytes: 1024 }))

    const r1 = await host.fetchCodexLimitsFromDir(dir, cache, reader)
    assert.equal(r1.primary.usedPct, 10)

    // Bury 80% behind > 2.5 KiB of chatter
    const line80 =
      JSON.stringify({
        timestamp: '2026-11-30T09:30:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 80, window_minutes: 300, resets_at: 1796060000 } } },
      }) + '\n'
    content += line80 + (JSON.stringify({ msg: 'z'.repeat(300) }) + '\n').repeat(9)
    writeFileSync(file, content, 'utf8')

    // Every single poll appends one more normal log line while polling
    let latest = null
    for (let i = 0; i < 8; i += 1) {
      content += JSON.stringify({ tick: i, msg: 'ongoing chatter' }) + '\n'
      writeFileSync(file, content, 'utf8')
      latest = await host.fetchCodexLimitsFromDir(dir, cache, reader)
      if (latest.primary.usedPct === 80) break
    }
    assert.equal(latest.primary.usedPct, 80)
    assert.equal(latest.sampledAt, '2026-11-30T09:30:00.000Z')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchCodexLimitsFromDir resumes from last complete newline so a split JSONL write is not missed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-partial-'))
  try {
    const file = join(dir, 'session.jsonl')
    const line10 =
      JSON.stringify({
        timestamp: '2026-11-30T09:00:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 10, window_minutes: 300, resets_at: 1796050000 } } },
      }) + '\n'
    const line80 =
      JSON.stringify({
        timestamp: '2026-11-30T09:30:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 80, window_minutes: 300, resets_at: 1796060000 } } },
      }) + '\n'
    const mid = Math.floor(line80.length / 2)

    const cache = new Map()
    // Poll 1: file ends with half-written line80 (no trailing newline)
    writeFileSync(file, line10 + line80.slice(0, mid), 'utf8')
    const r1 = await host.fetchCodexLimitsFromDir(dir, cache)
    assert.equal(r1.primary.usedPct, 10)

    // Poll 2: remaining half of line80 completes with trailing newline
    writeFileSync(file, line10 + line80, 'utf8')
    const r2 = await host.fetchCodexLimitsFromDir(dir, cache)
    assert.equal(r2.primary.usedPct, 80)
    assert.equal(r2.sampledAt, '2026-11-30T09:30:00.000Z')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchCodexLimitsFromDir does not cache transient read errors as permanent null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-retry-'))
  try {
    const file = join(dir, 'session.jsonl')
    writeFileSync(
      file,
      JSON.stringify({
        timestamp: '2026-11-30T09:00:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 33, window_minutes: 300, resets_at: 1796050000 } } },
      }) + '\n',
    )
    const cache = new Map()
    let attempts = 0
    const flakyReader = async (p, fallbackAt) => {
      attempts += 1
      if (attempts === 1) return { ok: false, record: null }
      return host.readLastRateLimitsFromFile(p, fallbackAt)
    }

    // First call hits transient read failure -> throws no-rate-limits, must NOT poison cache
    await assert.rejects(() => host.fetchCodexLimitsFromDir(dir, cache, flakyReader), { message: 'no-rate-limits' })
    assert.equal(attempts, 1)
    assert.equal(cache.size, 0)

    // Second call with identical file mtime & size retries and succeeds
    const res = await host.fetchCodexLimitsFromDir(dir, cache, flakyReader)
    assert.equal(attempts, 2)
    assert.equal(res.primary.usedPct, 33)
    assert.equal(cache.size, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fetchCodexLimitsFromDir finds newest rate_limits even beyond the 6th file by mtime', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-codex-'))
  try {
    const baseMs = Date.parse('2026-11-30T08:00:00Z')
    // 6 newer-mtime files containing older rate_limits (08:00)
    for (let i = 0; i < 6; i += 1) {
      const f = join(dir, `newer-${i}.jsonl`)
      writeFileSync(
        f,
        JSON.stringify({
          timestamp: '2026-11-30T08:00:00.000Z',
          payload: { rate_limits: { primary: { used_percent: 10 + i, window_minutes: 300, resets_at: 1796040000 } } },
        }) + '\n',
      )
      const t = new Date(baseMs + (10 + i) * 60_000)
      utimesSync(f, t, t)
    }
    // 7th file has older mtime (08:05) but a NEWER rate_limits event (09:30)
    const seventh = join(dir, 'seventh.jsonl')
    writeFileSync(
      seventh,
      JSON.stringify({
        timestamp: '2026-11-30T09:30:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 77, window_minutes: 300, resets_at: 1796050000 } } },
      }) + '\n',
    )
    const olderT = new Date(baseMs + 5 * 60_000)
    utimesSync(seventh, olderT, olderT)

    const cache = new Map()
    const best = await host.fetchCodexLimitsFromDir(dir, cache)
    assert.equal(best.primary.usedPct, 77)
    assert.equal(best.sampledAt, '2026-11-30T09:30:00.000Z')
    assert.equal(cache.size, 7)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('protobuf decoder handles 10-byte negative varint and rejects 64-bit overflow (10th byte > 0x01)', () => {
  const msg = Buffer.concat([encodeFieldVarint(1, -1), encodeFieldBytes(2, Buffer.from('ok'))])
  const decoded = host.decodeMessage(msg)
  assert.ok(decoded)
  assert.equal(decoded.length, 2)
  assert.equal(decoded[1].value.toString('utf8'), 'ok')

  // 10th byte = 0x02 overflows 64 bits
  const overflow = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x02])
  assert.equal(host.readVarint(overflow, 0), null)
})

test('extractModelQuotas keeps explicit 0.0 float, ignores omitted field 1, and rejects out-of-range floats', () => {
  const resetTs = encodeFieldVarint(1, 1796020000)
  // Omitted field 1 with reset_time only -> treated as unknown (NOT 0%)
  const quotaOmitted = encodeFieldBytes(2, resetTs)
  const cfgOmitted = Buffer.concat([
    encodeFieldBytes(1, Buffer.from('gemini-omitted')),
    encodeFieldBytes(15, quotaOmitted),
  ])
  // Explicit 0.0 float -> preserved as 0%
  const quotaZero = Buffer.concat([encodeFieldFloat(1, 0.0), encodeFieldBytes(2, resetTs)])
  const cfgZero = Buffer.concat([
    encodeFieldBytes(1, Buffer.from('gemini-2.5-pro')),
    encodeFieldBytes(15, quotaZero),
  ])
  // Out-of-range float > 1 -> rejected
  const quotaBad = Buffer.concat([encodeFieldFloat(1, 1.5), encodeFieldBytes(2, resetTs)])
  const cfgBad = Buffer.concat([
    encodeFieldBytes(1, Buffer.from('gemini-bad')),
    encodeFieldBytes(15, quotaBad),
  ])
  // Normal model with negative varint sibling field
  const quotaOk = Buffer.concat([encodeFieldFloat(1, 0.75), encodeFieldBytes(2, resetTs)])
  const cfgOk = Buffer.concat([
    encodeFieldBytes(1, Buffer.from('claude-sonnet')),
    encodeFieldVarint(9, -42),
    encodeFieldBytes(15, quotaOk),
  ])
  const cascade = Buffer.concat([
    encodeFieldBytes(1, cfgOmitted),
    encodeFieldBytes(1, cfgZero),
    encodeFieldBytes(1, cfgBad),
    encodeFieldBytes(1, cfgOk),
  ])
  const statusBuf = encodeFieldBytes(33, cascade)
  const models = host.extractModelQuotas(host.decodeMessage(statusBuf))
  assert.equal(models.length, 2)
  assert.equal(models[0].name, 'gemini-2.5-pro')
  assert.equal(models[0].remainPct, 0)
  assert.equal(models[1].name, 'claude-sonnet')
  assert.equal(models[1].remainPct, 75)
})

test('groupPools prefers fresh models over expired low-remaining models and pairs reset time', () => {
  const now = Date.parse('2026-11-30T12:00:00Z')
  const pools = host.groupPools(
    [
      { name: 'gemini-old', remainPct: 5, resetsAt: '2026-11-30T10:00:00Z' },
      { name: 'gemini-a', remainPct: 60, resetsAt: '2026-11-30T15:00:00Z' },
      { name: 'gemini-b', remainPct: 40, resetsAt: '2026-11-30T16:00:00Z' },
    ],
    now,
  )
  assert.equal(pools.gemini.remainPct, 40)
  assert.equal(pools.gemini.resetsAt, '2026-11-30T16:00:00Z')
})

test('observeGeminiPools uses pre-filter model quotas so expiry switching alone does not advance observedAt', () => {
  const t10 = Date.parse('2026-11-30T10:00:00Z')
  const t1110 = Date.parse('2026-11-30T11:10:00Z')
  const t1120 = Date.parse('2026-11-30T11:20:00Z')
  const state = {}

  const rawModels = [
    { name: 'gemini-a', remainPct: 4, resetsAt: '2026-11-30T11:00:00Z' },
    { name: 'gemini-b', remainPct: 93, resetsAt: '2026-11-30T15:00:00Z' },
    { name: 'claude-sonnet', remainPct: 80, resetsAt: '2026-11-30T17:00:00Z' },
  ]

  // At 10:00: gemini aggregates to 4%, observedAt = dbMtime (10:00)
  const poolsAt10 = host.groupPools(rawModels, t10)
  assert.equal(poolsAt10.gemini.remainPct, 4)
  const obs1 = host.observeGeminiPools(poolsAt10, rawModels, t10, state, () => t10)
  assert.equal(obs1.pools.gemini.observedAt, new Date(t10).toISOString())

  // At 11:10: IDE data did NOT change, but gemini-a passed 11:00 so groupPools switches to 93%.
  // Because pre-filter rawModels for gemini pool is unchanged, observedAt MUST stay 10:00!
  const poolsAt1110 = host.groupPools(rawModels, t1110)
  assert.equal(poolsAt1110.gemini.remainPct, 93)
  const obs2 = host.observeGeminiPools(poolsAt1110, rawModels, t1110, state, () => t1110)
  assert.equal(obs2.pools.gemini.observedAt, new Date(t10).toISOString())

  // Only when gpt pool updates does gpt observedAt move; gemini STILL stays at 10:00
  const rawModelsGptChanged = [
    rawModels[0],
    rawModels[1],
    { name: 'claude-sonnet', remainPct: 60, resetsAt: '2026-11-30T17:00:00Z' },
  ]
  const obs3 = host.observeGeminiPools(host.groupPools(rawModelsGptChanged, t1120), rawModelsGptChanged, t1120, state, () => t1120)
  assert.equal(obs3.pools.gemini.observedAt, new Date(t10).toISOString())
  assert.equal(obs3.pools.gpt.observedAt, new Date(t1120).toISOString())
})

test('findAgyInPath ignores CWD/relative entries and buildCliEnv scrubs unrelated secrets', () => {
  const existing = new Set(['C:\\Tools\\agy.exe'])
  const picked = host.findAgyInPath('.;relative\\dir;;C:\\Tools', 'win32', (p) => existing.has(p))
  assert.equal(picked, 'C:\\Tools\\agy.exe')

  const relativeOnly = host.findAgyInPath('.;.\\bin', 'win32', () => true)
  assert.equal(relativeOnly, null)

  const env = host.buildCliEnv(
    {
      PATH: 'C:\\Windows\\System32',
      OPENCODE_GO_API_KEY: 'sk-secret-opencode',
      OPENAI_API_KEY: 'sk-secret-openai',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      AGY_PROFILE: 'default',
    },
    'C:\\Temp\\work',
  )
  assert.equal(env.OPENCODE_GO_API_KEY, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890')
  assert.equal(env.AGY_PROFILE, 'default')
  assert.equal(env.AGY_LOG_DIR, 'C:\\Temp\\work')
})

test('findAgyInPath 用目标平台拼接候选，POSIX 宿主也能正确识别 Windows 绝对路径', () => {
  const existing = new Set(['C:\\Tools\\agy.exe', '/opt/agy/bin/agy'])
  assert.equal(host.findAgyInPath('C:\\Tools', 'win32', (p) => existing.has(p)), 'C:\\Tools\\agy.exe')
  // 关键回归：宿主是 POSIX 时不能用 posix.join 去拼 Windows 路径
  assert.equal(host.findAgyInPath('/opt/agy/bin', 'linux', (p) => existing.has(p)), '/opt/agy/bin/agy')
})

test('buildCliEnv 拒绝凭证类变量，即使名字命中允许的前缀', () => {
  const env = host.buildCliEnv(
    {
      PATH: '/usr/bin',
      LC_ALL: 'zh_CN.UTF-8',
      AGY_PROFILE: 'default',
      // 以下都命中「绝不放行」名单，或根本不在允许列表里
      GOOGLE_API_KEY: 'AIza-should-not-leak',
      GEMINI_API_KEY: 'gm-should-not-leak',
      GOOGLE_APPLICATION_CREDENTIALS: '/home/u/sa.json',
      GITHUB_TOKEN: 'ghp_should_not_leak',
      LC_CREDENTIAL: 'lc-should-not-matter',
    },
    '/tmp/work',
  )
  assert.equal(env.GOOGLE_API_KEY, undefined)
  assert.equal(env.GEMINI_API_KEY, undefined)
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined)
  assert.equal(env.GITHUB_TOKEN, undefined)
  assert.equal(env.LC_ALL, 'zh_CN.UTF-8')
  assert.equal(env.AGY_PROFILE, 'default')
})

test('createRouteHandler rejects cross-site fetches with 403 before touching the loader', async () => {
  let calls = 0
  const handler = host.createRouteHandler(async () => {
    calls += 1
    return { at: 1, payload: { rolling: null, weekly: null, monthly: null } }
  })

  function makeRes() {
    return {
      statusCode: 200,
      headers: {},
      body: '',
      setHeader(k, v) { this.headers[k.toLowerCase()] = v },
      end(chunk) { if (chunk) this.body += chunk },
    }
  }

  // 跨站页面：被挡，且绝不触发加载（否则外部页面能拿 ?force=1 反复拉起 CLI）
  const crossRes = makeRes()
  await handler({ method: 'GET', url: '/quota-monitor/gemini-cli?force=1', headers: { 'sec-fetch-site': 'cross-site' } }, crossRes)
  assert.equal(crossRes.statusCode, 403)
  assert.deepEqual(JSON.parse(crossRes.body), { ok: false, error: 'cross-site' })
  assert.equal(calls, 0)

  // 同源页面与直接打开（none）都放行
  for (const site of ['same-origin', undefined]) {
    const res = makeRes()
    await handler({ method: 'GET', url: '/quota-monitor/usage', headers: site ? { 'sec-fetch-site': site } : {} }, res)
    assert.equal(res.statusCode, 200)
    assert.equal(JSON.parse(res.body).ok, true)
  }
  assert.equal(calls, 2)

  assert.equal(host.isCrossSiteRequest({ headers: { 'sec-fetch-site': 'same-site' } }), true)
  assert.equal(host.isCrossSiteRequest({ headers: { 'sec-fetch-site': 'none' } }), false)
  assert.equal(host.isCrossSiteRequest({ headers: {} }), false)
})

test('createCachedLoader deduplicates inflight, honors failure cooldown, and preserves last success timestamp', async () => {
  let now = 1_000_000
  let calls = 0
  let shouldFail = false
  const load = host.createCachedLoader({
    ttlMs: 60_000,
    minRefreshMs: 5_000,
    staleRetryMs: 15_000,
    failCooldownMs: 5_000,
    nowFn: () => now,
    isExpired: host.hasExpiredUsage,
    loader: async () => {
      calls += 1
      if (shouldFail) throw new Error('upstream-502')
      return { rolling: { used: 10 * calls, status: 'ok', resetsAt: new Date(1_020_000).toISOString() } }
    },
  })

  // Concurrent calls coalesce into 1 fetch
  const [a, b] = await Promise.all([load(false), load(false)])
  assert.equal(calls, 1)
  assert.equal(a.at, 1_000_000)
  assert.equal(b.payload.rolling.used, 10)

  // Force after minRefreshMs fails -> enters failure cooldown
  now = 1_006_000
  shouldFail = true
  await assert.rejects(() => load(true), { message: 'upstream-502' })
  assert.equal(calls, 2)

  // Repeated forced calls within failCooldownMs (same ms) reuse failure without calling loader
  await assert.rejects(() => load(true), { message: 'upstream-502' })
  await assert.rejects(() => load(true), { message: 'upstream-502' })
  assert.equal(calls, 2)

  // Non-force call within TTL still serves cached success with original success timestamp
  const cached = await load(false)
  assert.equal(cached.at, 1_000_000)
  assert.equal(cached.payload.rolling.used, 10)

  // After failCooldownMs and staleRetryMs + window expiry, recovers cleanly
  now = 1_022_000
  shouldFail = false
  const recovered = await load(false)
  assert.equal(calls, 3)
  assert.equal(recovered.at, 1_022_000)
  assert.equal(recovered.payload.rolling.used, 30)
})

test('route handler probes HEAD without invoking cold loader, denies force on HEAD, and returns 405 on POST', async () => {
  let loaderCalls = 0
  const cachedLoad = host.createCachedLoader({
    ttlMs: 60_000,
    minRefreshMs: 5_000,
    loader: async () => {
      loaderCalls += 1
      return { ok: loaderCalls }
    },
  })
  const handler = host.createRouteHandler(cachedLoad)

  async function invoke(req) {
    const headers = {}
    let body = undefined
    const res = {
      statusCode: 200,
      setHeader(k, v) {
        headers[k.toLowerCase()] = v
      },
      end(v) {
        body = v
      },
    }
    await handler(req, res)
    return { statusCode: res.statusCode, headers, body }
  }

  // Cold cache HEAD must NOT trigger loader or spawn CLI
  const headRes = await invoke({ method: 'HEAD', url: '/quota-monitor/gemini-cli?force=1', headers: { 'x-quota-force': '1' } })
  assert.equal(headRes.statusCode, 204)
  assert.equal(headRes.body, undefined)
  assert.equal(loaderCalls, 0)

  const getRes = await invoke({ method: 'GET', url: '/quota-monitor/gemini-cli', headers: { 'x-quota-force': '1' } })
  assert.equal(getRes.statusCode, 200)
  assert.equal(JSON.parse(getRes.body).data.ok, 1)
  assert.equal(loaderCalls, 1)

  const postRes = await invoke({ method: 'POST', url: '/quota-monitor/gemini-cli', headers: {} })
  assert.equal(postRes.statusCode, 405)
  assert.equal(postRes.headers.allow, 'GET, HEAD')
})

test('fetchCodexLimitsFromDir sorts candidates by mtime before applying the 400-file scan cap and traverses date dirs newest-first', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-cap400-'))
  try {
    const oldDay = join(dir, '2025', '01', '01')
    const newDay = join(dir, '2026', '11', '30')
    mkdirSync(oldDay, { recursive: true })
    mkdirSync(newDay, { recursive: true })

    const baseMs = Date.parse('2026-11-29T00:00:00Z')
    // Create 405 older rollout files in 2025/01/01 (exceeds CODEX_MAX_FILES = 400)
    for (let i = 0; i < 405; i += 1) {
      const f = join(oldDay, `session-${String(i).padStart(4, '0')}.jsonl`)
      writeFileSync(
        f,
        JSON.stringify({
          timestamp: '2026-11-29T01:00:00.000Z',
          payload: { rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: 1796040000 } } },
        }) + '\n',
      )
      const t = new Date(baseMs + i * 1000)
      utimesSync(f, t, t)
    }

    // 406th file: lives in newer date dir 2026/11/30 with alphabetically-early name & newest mtime/event
    const latestFile = join(newDay, 'aaa-latest.jsonl')
    writeFileSync(
      latestFile,
      JSON.stringify({
        timestamp: '2026-11-30T15:00:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 88, window_minutes: 300, resets_at: 1796060000 } } },
      }) + '\n',
    )
    const newestTime = new Date(Date.parse('2026-11-30T15:00:00Z'))
    utimesSync(latestFile, newestTime, newestTime)

    // listRollouts traverses 2026/11/30 before 2025/01/01 even under a tight limit
    const headOnly = await host.listRollouts(dir, 0, [], 1)
    assert.equal(headOnly.length, 1)
    assert.equal(headOnly[0], latestFile)

    // Full scan discovers the 406th newest file while keeping the cache bounded at 400 files
    const cache = new Map()
    const best = await host.fetchCodexLimitsFromDir(dir, cache)
    assert.equal(best.primary.usedPct, 88)
    assert.equal(best.sampledAt, '2026-11-30T15:00:00.000Z')
    assert.equal(cache.size, 400)

    // Flat-directory regression: even when 406 files live in one folder and the newest-mtime file
    // sorts LAST by reverse filename ('000-newest.jsonl'), sorting by mtime before capping still finds it
    const flatNewest = join(oldDay, '000-newest.jsonl')
    writeFileSync(
      flatNewest,
      JSON.stringify({
        timestamp: '2026-11-30T16:00:00.000Z',
        payload: { rate_limits: { primary: { used_percent: 91, window_minutes: 300, resets_at: 1796070000 } } },
      }) + '\n',
    )
    const evenNewer = new Date(Date.parse('2026-11-30T16:00:00Z'))
    utimesSync(flatNewest, evenNewer, evenNewer)

    const flatCache = new Map()
    const flatBest = await host.fetchCodexLimitsFromDir(oldDay, flatCache)
    assert.equal(flatBest.primary.usedPct, 91)
    assert.equal(flatBest.sampledAt, '2026-11-30T16:00:00.000Z')
    assert.equal(flatCache.size, 400)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listRollouts spends its enumeration budget on visited entries, not on collected jsonl files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mq-budget-'))
  try {
    // 一个塞满子目录的极端结构：每个子目录都没有 jsonl，旧实现会一路枚举下去
    for (let i = 0; i < 30; i += 1) {
      mkdirSync(join(dir, `d${String(i).padStart(2, '0')}`, 'nested'), { recursive: true })
    }
    const budgeted = await host.listRollouts(dir, 0, [], 1000, { left: 5 })
    assert.deepEqual(budgeted, [])
    // 预算耗尽后不再继续枚举：把预算对象传进来应被原地扣减
    const spend = { left: 5 }
    await host.listRollouts(dir, 0, [], 1000, spend)
    assert.equal(spend.left, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
