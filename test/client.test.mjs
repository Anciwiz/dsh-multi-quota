// Client 半的回归测试：数据新鲜度汇总、来源回退顺序、手动校准与旧数据迁移。
// 运行：node --test test/client.test.mjs
// 切片后注入，只为验证纯逻辑，不渲染 React。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const CLIENT_SRC = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

function extract(body, names) {
  const factory = new Function(`${body}\nreturn { ${names.join(', ')} };`)
  return factory()
}

// 从常量区到第一个 React 组件之间，全是纯函数（readJson 之类只在调用时才碰 localStorage）
const HELPERS = (() => {
  const a = CLIENT_SRC.indexOf('const AMBER = 20;')
  const b = CLIENT_SRC.indexOf('function Dot(')
  assert.ok(a >= 0 && b > a, '找不到 client.js 的纯函数区')
  return extract(CLIENT_SRC.slice(a, b), [
    'buildLiveRows',
    'summarizeLiveRows',
    'manualPatch',
    'normalizePool',
    'evaluateSub',
  ])
})()

// mergePoolSources 在组件内部（第一个 React 组件之后），单独切一段，连带它要用的池常量
const MERGE = (() => {
  const a = CLIENT_SRC.indexOf('const GEMINI_POOLS')
  const b = CLIENT_SRC.indexOf('const POOL_WINDOWS')
  const c = CLIENT_SRC.indexOf('function mergePoolSources')
  const d = CLIENT_SRC.indexOf('function applyActivity')
  assert.ok(a >= 0 && b > a, '找不到 GEMINI_POOLS')
  assert.ok(c >= 0 && d > c, '找不到 mergePoolSources')
  return extract(CLIENT_SRC.slice(a, b) + CLIENT_SRC.slice(c, d), ['mergePoolSources'])
})()

const NOW = Date.parse('2026-11-30T10:00:00Z')
const future = '2026-12-06T07:44:40Z'
const past = '2026-11-30T09:30:00Z'
// mergePoolSources 内部用真实时钟判断有效期，这三条用相对当前时间的时刻
const realRecentPast = new Date(Date.now() - 3600 * 1000).toISOString()
const realFuture = new Date(Date.now() + 6 * 24 * 3600 * 1000).toISOString()

test('OpenCode：跨过重置点的缓存行标为过期', () => {
  const rows = HELPERS.buildLiveRows({
    status: 'ok',
    fetchedAt: '2026-11-30T09:59:00Z',
    data: {
      rolling: { status: 'rate-limited', used: 100, resetsAt: past },
      weekly: { status: 'ok', used: 40, resetsAt: future },
      monthly: { status: 'ok', used: 20, resetsAt: '2026-12-16T15:06:25Z' },
    },
  }, NOW)
  assert.deepEqual(rows.map((r) => r.stale), [true, false, false])
})

test('汇总忽略过期行：限流状态和最低值都不受污染', () => {
  const rows = HELPERS.buildLiveRows({
    status: 'ok',
    data: {
      rolling: { status: 'rate-limited', used: 100, resetsAt: past },
      weekly: { status: 'ok', used: 40, resetsAt: future },
      monthly: { status: 'ok', used: 20, resetsAt: '2026-12-16T15:06:25Z' },
    },
  }, NOW)
  const sum = HELPERS.summarizeLiveRows(rows, NOW)
  assert.equal(sum.quotaPct, 60)
  assert.equal(sum.status, 'ok')
  assert.equal(sum.nextAt, Date.parse(future))
})

test('汇总：全部过期时只能「待确认」', () => {
  const rows = HELPERS.buildLiveRows({
    status: 'ok',
    data: {
      rolling: { status: 'rate-limited', used: 100, resetsAt: '2026-11-30T09:00:00Z' },
      weekly: { status: 'ok', used: 70, resetsAt: past },
      monthly: { status: 'ok', used: 30, resetsAt: past },
    },
  }, NOW)
  const sum = HELPERS.summarizeLiveRows(rows, NOW)
  assert.equal(sum.status, 'pending')
  assert.equal(sum.quotaPct, null)
  assert.equal(sum.allStale, true)
})

test('汇总：有效窗口里只要有一个限流就报限流', () => {
  const rows = HELPERS.buildLiveRows({
    status: 'ok',
    data: {
      rolling: { status: 'rate-limited', used: 100, resetsAt: '2026-11-30T12:00:00Z' },
      weekly: { status: 'ok', used: 55, resetsAt: future },
    },
  }, NOW)
  const sum = HELPERS.summarizeLiveRows(rows, NOW)
  assert.equal(sum.status, 'limited')
  assert.equal(sum.quotaPct, 0)
})

test('Gemini：CLI 优先于 IDE 快照', () => {
  const cli = {
    status: 'ok',
    fetchedAt: Date.now() - 60000,
    data: { pools: { gemini: { weekly: { remainPct: 93, resetsAt: future }, fiveH: { remainPct: 80, resetsAt: future } } } },
  }
  const snap = {
    status: 'ok',
    data: { snapshotAt: new Date(Date.now() - 300000).toISOString(), pools: { gemini: { remainPct: 97.8, resetsAt: future } } },
  }
  const merged = MERGE.mergePoolSources(cli, snap)
  assert.equal(merged.gemini.fiveH.source, 'cli')
  assert.equal(merged.gemini.fiveH.remainPct, 80)
  assert.equal(merged.gemini.weekly.source, 'cli')
})

test('Gemini：CLI 的窗口过期后回落到 IDE 快照（仅 5 小时窗口）', () => {
  const cli = {
    status: 'ok',
    fetchedAt: Date.now() - 60000,
    data: { pools: { gemini: { weekly: { remainPct: 93, resetsAt: future }, fiveH: { remainPct: 80, resetsAt: realRecentPast } } } },
  }
  const snap = {
    status: 'ok',
    data: { snapshotAt: new Date(Date.now() - 300000).toISOString(), pools: { gemini: { remainPct: 97.8, resetsAt: realFuture } } },
  }
  const merged = MERGE.mergePoolSources(cli, snap)
  assert.equal(merged.gemini.fiveH.source, 'ide')
  assert.equal(merged.gemini.fiveH.remainPct, 97.8)
})

test('Gemini：两个来源都过期时保留线索但标 stale', () => {
  const cli = {
    status: 'ok',
    fetchedAt: Date.now() - 60000,
    data: { pools: { gemini: { weekly: { remainPct: 93, resetsAt: realRecentPast }, fiveH: { remainPct: 80, resetsAt: realRecentPast } } } },
  }
  const snap = {
    status: 'ok',
    data: { snapshotAt: new Date(Date.now() - 300000).toISOString(), pools: { gemini: { remainPct: 97.8, resetsAt: realRecentPast } } },
  }
  const merged = MERGE.mergePoolSources(cli, snap)
  assert.equal(merged.gemini.fiveH.stale, true)
  assert.equal(merged.gemini.weekly.stale, true)
  assert.equal(merged.gemini.fiveH.remainPct, 80)
})

test('手动校准：清掉已过期的重置时刻，保留仍有效的', () => {
  const cleared = HELPERS.manualPatch({ fiveH: 50, fiveHAt: Date.parse(past), fiveHCalibratedAt: 1 }, 'fiveH', 65, NOW)
  assert.equal(cleared.fiveH, 65)
  assert.equal(cleared.fiveHAt, null)
  assert.equal(cleared.fiveHCalibratedAt, NOW)

  const kept = HELPERS.manualPatch({ fiveH: 50, fiveHAt: Date.parse(future) }, 'fiveH', 65, NOW)
  assert.equal(kept.fiveHAt, undefined, '仍然有效的重置时刻不该被改写')

  // 字符串形式的重置时刻也要能判过期
  const fromString = HELPERS.manualPatch({ fiveH: 50, fiveHAt: past }, 'fiveH', 65, NOW)
  assert.equal(fromString.fiveHAt, null)
})

test('旧数据迁移：fiveHManualAt 变成校准时刻', () => {
  const pool = HELPERS.normalizePool({ fiveH: 50, fiveHManualAt: 1234, weekly: 60 })
  assert.equal(pool.fiveH, 50)
  assert.equal(pool.fiveHCalibratedAt, 1234)
  assert.equal(pool.fiveHAt, null)
  assert.equal(pool.weekly, 60)
  assert.equal(pool.weeklyCalibratedAt, null)
  assert.deepEqual(HELPERS.normalizePool(null), {
    fiveH: null, fiveHAt: null, fiveHCalibratedAt: null,
    weekly: null, weeklyAt: null, weeklyCalibratedAt: null,
  })
})
