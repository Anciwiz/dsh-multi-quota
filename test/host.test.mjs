// Host 半的回归测试：路由装配、HEAD 探活、Codex 事件时间、Gemini 池配对、CLI 解析、错误码。
// 运行：node --test test/host.test.mjs
// 只读：不碰网络、不跑 agy 子进程、不改用户数据。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readdir, stat, readFile } from 'node:fs/promises'
import { apply } from '../index.js'

const HOST_SRC = readFileSync(new URL('../index.js', import.meta.url), 'utf8')

// 内部函数没有导出，切片后用 new Function 注入依赖，避免为了测试改生产代码的导出面。
function sliceSource(from, to) {
  const a = HOST_SRC.indexOf(from)
  const b = HOST_SRC.indexOf(to)
  assert.ok(a >= 0 && b > a, `找不到切片标记：${from} / ${to}`)
  return HOST_SRC.slice(a, b)
}

function extract(body, names, params = {}) {
  const keys = Object.keys(params)
  const factory = new Function(...keys, `${body}\nreturn { ${names.join(', ')} };`)
  return factory(...keys.map((k) => params[k]))
}

function captureRoutes() {
  const handlers = new Map()
  const ctx = {
    effect(fn) {
      fn()
      return () => {}
    },
    webServer: {
      register(spec) {
        handlers.set(spec.path, spec.handler)
        return () => {}
      },
    },
  }
  apply(ctx)
  return handlers
}

function mockResponse() {
  return {
    statusCode: 200,
    headers: {},
    body: '',
    ended: false,
    setHeader(key, value) {
      this.headers[key.toLowerCase()] = value
    },
    end(chunk) {
      this.ended = true
      if (chunk) this.body += String(chunk)
    },
  }
}

test('五条路由都注册上了', () => {
  const handlers = captureRoutes()
  assert.deepEqual([...handlers.keys()].sort(), [
    '/quota-monitor/activity',
    '/quota-monitor/codex',
    '/quota-monitor/gemini',
    '/quota-monitor/gemini-cli',
    '/quota-monitor/usage',
  ])
})

test('HEAD 在空缓存时回 204，不启动取数', async () => {
  const handlers = captureRoutes()
  const res = mockResponse()
  const startedAt = Date.now()
  await handlers.get('/quota-monitor/gemini-cli')({ method: 'HEAD' }, res)
  const elapsed = Date.now() - startedAt
  assert.equal(res.statusCode, 204)
  assert.equal(res.body, '')
  assert.equal(res.ended, true)
  // 冷缓存跑 agy 要好几秒；这里必须几乎是瞬间
  assert.ok(elapsed < 500, `HEAD 用时 ${elapsed}ms，疑似触发了取数`)
})

test('HEAD 在 OpenCode 路由同样短路', async () => {
  const handlers = captureRoutes()
  for (const path of ['/quota-monitor/usage', '/quota-monitor/activity', '/quota-monitor/codex', '/quota-monitor/gemini']) {
    const res = mockResponse()
    await handlers.get(path)({ method: 'HEAD' }, res)
    assert.equal(res.statusCode, 204, `${path} 应回 204`)
    assert.equal(res.body, '', `${path} 不该有 body`)
  }
})

test('非 GET/HEAD 方法回 405 且带 JSON', async () => {
  const handlers = captureRoutes()
  const res = mockResponse()
  await handlers.get('/quota-monitor/usage')({ method: 'POST' }, res)
  assert.equal(res.statusCode, 405)
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8')
  assert.deepEqual(JSON.parse(res.body), {})
})

test('Codex：按额度事件时间选择，而不是文件修改时间', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-quota-codex-'))
  const codex = extract(
    sliceSource('function toPercent', 'function pickWindow') +
      sliceSource('async function mtimeOf', '// ---- Gemini AI Pro'),
    ['fetchCodexLimits', 'eventTimeOf'],
    { HOME: home, join, readdir, stat, readFile },
  )
  const sessions = join(home, '.codex', 'sessions', '2026', '11', '30')
  mkdirSync(sessions, { recursive: true })
  const rateLine = (ts, used) => JSON.stringify({
    timestamp: ts,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        limit_id: 'codex',
        primary: { used_percent: used, window_minutes: 300, resets_at: 1796000000 },
        secondary: { used_percent: 5, window_minutes: 10080, resets_at: 1797000000 },
        plan_type: 'plus',
      },
    },
  })
  // 旧文件的额度事件更旧，但文件因后续闲聊而拥有更新的 mtime
  writeFileSync(
    join(sessions, 'rollout-old.jsonl'),
    rateLine('2026-11-30T00:00:00Z', 10) + '\n' +
      JSON.stringify({ timestamp: '2026-11-30T05:00:00Z', type: 'message', payload: { text: 'chatter' } }) + '\n',
  )
  const newer = join(sessions, 'rollout-new.jsonl')
  writeFileSync(newer, rateLine('2026-11-30T01:00:00Z', 90) + '\n')
  const old = new Date('2026-11-29T00:00:00Z')
  utimesSync(newer, old, old)

  const got = await codex.fetchCodexLimits()
  assert.equal(got.primary.usedPct, 90, '应选中事件时间更新的那份')
  assert.equal(got.sampledAt, '2026-11-30T01:00:00.000Z', 'sampledAt 用事件时间')
  assert.equal(got.planType, 'plus')
  assert.equal(codex.eventTimeOf({ payload: {} }), null)
})

test('Codex：记录没有时间戳时退回文件 mtime', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-quota-codex-'))
  const codex = extract(
    sliceSource('function toPercent', 'function pickWindow') +
      sliceSource('async function mtimeOf', '// ---- Gemini AI Pro'),
    ['fetchCodexLimits'],
    { HOME: home, join, readdir, stat, readFile },
  )
  const sessions = join(home, '.codex', 'sessions')
  mkdirSync(sessions, { recursive: true })
  const noTs = JSON.stringify({
    payload: { rate_limits: { primary: { used_percent: 42, window_minutes: 300, resets_at: 1796000000 }, plan_type: 'plus' } },
  })
  const file = join(sessions, 'rollout-legacy.jsonl')
  writeFileSync(file, noTs + '\n')
  const future = new Date(Date.now() + 60000)
  utimesSync(file, future, future)

  const got = await codex.fetchCodexLimits()
  assert.equal(got.primary.usedPct, 42)
  assert.equal(got.sampledAt, future.toISOString())
})

test('Gemini 池：最低余量和它的重置时刻来自同一条记录', () => {
  const pools = extract(sliceSource('function poolOfModel', 'async function fetchGeminiSnapshot'), ['groupPools'])
  const grouped = pools.groupPools([
    { name: 'Gemini 3.8 Flash High', remainPct: 4, resetsAt: '2026-11-30T04:00:00.000Z' },
    { name: 'Gemini 4 Neon High', remainPct: 93, resetsAt: '2026-11-30T01:00:00.000Z' },
  ])
  assert.deepEqual(Object.keys(grouped), ['gemini'])
  assert.equal(grouped.gemini.remainPct, 4)
  assert.equal(grouped.gemini.resetsAt, '2026-11-30T04:00:00.000Z')
  assert.equal(grouped.gemini.models, 2)
})

test('CLI 窗口：只接受真正的数值比例，保留 0，1970 归一为 null', () => {
  const cli = extract(sliceSource('function cliWindowOf', 'function errorCode'), ['cliWindowOf', 'parseCliUsage'])
  const of = cli.cliWindowOf
  assert.equal(of({ remaining_fraction: null }), null)
  assert.equal(of({ remaining_fraction: [] }), null)
  assert.equal(of({ remaining_fraction: ' ' }), null)
  assert.equal(of({ remaining_fraction: '0.5' }), null)
  assert.equal(of({ remaining_fraction: true }), null)
  assert.equal(of({ remaining_fraction: 1.7 }), null)
  assert.equal(of({ remaining_fraction: Number.NaN }), null)
  assert.equal(of({ remaining_fraction: 0.5, disabled: true }), null)
  assert.equal(of({ remaining_fraction: 0 }).remainPct, 0)
  const hit = of({ remaining_fraction: 0.7730078, reset_time: '2026-11-29T18:30:49Z', window: '5h' })
  assert.equal(hit.remainPct, 77.3)
  assert.equal(hit.resetsAt, '2026-11-29T18:30:49.000Z')
  assert.equal(of({ remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }).resetsAt, null)
})

test('CLI 解析：未知分组不污染 Claude/GPT 池，已知桶优先', () => {
  const cli = extract(sliceSource('function cliWindowOf', 'function errorCode'), ['parseCliUsage'])
  const payload = {
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.936, reset_time: '2026-12-06T07:44:40Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: 'mystery', window: 'weekly', remaining_fraction: 0.1 },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-weekly', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h', window: '5h', remaining_fraction: 0.6 },
            ],
          },
          {
            name: 'Something Else',
            buckets: [{ id: 'unknown-bucket', window: 'weekly', remaining_fraction: 0.01 }],
          },
        ],
      },
    },
  }
  const parsed = cli.parseCliUsage(payload)
  assert.equal(parsed.pools.gemini.weekly.remainPct, 93.6)
  assert.equal(parsed.pools.gemini.fiveH.remainPct, 100)
  assert.equal(parsed.pools.gpt.weekly.remainPct, 100)
  assert.equal(parsed.pools.gpt.fiveH.remainPct, 60)
  assert.equal(Object.keys(parsed.pools).sort().join(','), 'gemini,gpt', '未知分组不该新建池')
  assert.throws(() => cli.parseCliUsage({}), /cli-no-usage-data/)
  assert.throws(() => cli.parseCliUsage({ command: { data: { groups: [] } } }), /cli-no-quota/)
})

test('错误码只放行固定形状的字符串', () => {
  const { errorCode } = extract(sliceSource('function errorCode', 'function loadGeminiCli'), ['errorCode'])
  assert.equal(errorCode(new Error('cli-not-found')), 'cli-not-found')
  assert.equal(errorCode(new Error('ENOENT: no such file, open C:\\Users\\secret')), 'failed')
  const killed = new Error('Command failed')
  killed.killed = true
  assert.equal(errorCode(killed), 'cli-timeout')
  assert.equal(errorCode(null), 'failed')
})
