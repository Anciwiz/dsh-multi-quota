// 逆向出来的两份契约用「金标样本」锁住：
//   1. Antigravity IDE 的 UserStatus 快照（.33 = 模型配置，.15 = QuotaInfo）
//   2. agy CLI 的 /usage 输出（groups[].buckets[]，四个已知桶 ID）
// 上游一旦换字段号或桶名，这里的断言会先红，而不是在界面上静默显示错误的百分比。
// 样本是合成的（不含真实账号、邮箱与使用量），结构与真实数据一致。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { __test__ } from '../index.js'

const {
  decodeUserStatus,
  extractModelQuotas,
  looksLikeFormatDrift,
  groupPools,
  parseCliUsage,
  cliWindowOf,
} = __test__

const fixture = (name) =>
  readFileSync(fileURLToPath(new URL('./fixtures/' + name, import.meta.url)), 'utf8').trim()

test('UserStatus 金标样本解出三个模型，字段号未漂移', () => {
  const status = decodeUserStatus(fixture('userstatus.b64'))
  assert.ok(status, '信封三层解码应成功')

  const models = extractModelQuotas(status)
  assert.deepEqual(
    models.map((m) => [m.name, m.remainPct]),
    [
      ['Gemini 3 Pro (High)', 92.7],
      ['Claude Sonnet 5.5', 100],
      ['GPT-OSS 120B (Medium)', 100],
    ],
  )
  // .15.2.1 = 重置时刻（Unix 秒），必须解成可读 ISO
  assert.equal(models[0].resetsAt, '2026-12-05T07:04:40.000Z')
  assert.equal(looksLikeFormatDrift(status, models), false)
})

test('两池按模型名分组，余量与重置时刻取自同一条记录', () => {
  const status = decodeUserStatus(fixture('userstatus.b64'))
  const pools = groupPools(extractModelQuotas(status), Date.parse('2026-11-30T00:00:00Z'))
  assert.equal(pools.gemini.remainPct, 92.7)
  assert.equal(pools.gemini.resetsAt, '2026-12-05T07:04:40.000Z')
  assert.equal(pools.gpt.remainPct, 100)
  assert.equal(pools.gpt.resetsAt, '2026-12-05T07:16:55.000Z')
})

test('契约漂移哨兵：配置段还在但额度字段换了位置 → 判定为格式漂移', () => {
  const drifted = decodeUserStatus(fixture('userstatus-drifted.b64'))
  assert.ok(drifted)
  const models = extractModelQuotas(drifted)
  // 额度被挪到 field 16，旧的 .15 解析应当一条都读不到
  assert.equal(models.length, 0)
  assert.equal(looksLikeFormatDrift(drifted, models), true)
})

test('agy /usage 金标样本：两池四窗口，1970 当 null 而不是过期', () => {
  const parsed = parseCliUsage(JSON.parse(fixture('agy-usage.json')))
  assert.equal(parsed.source, 'antigravity-cli')
  assert.deepEqual(Object.keys(parsed.pools).sort(), ['gemini', 'gpt'])

  assert.equal(parsed.pools.gemini.weekly.remainPct, 92.7)
  assert.equal(parsed.pools.gemini.weekly.resetsAt, '2026-12-06T07:44:40.000Z')
  assert.equal(parsed.pools.gemini.fiveH.remainPct, 77.3)
  assert.equal(parsed.pools.gemini.fiveH.resetsAt, '2026-11-29T18:30:49.000Z')

  assert.equal(parsed.pools.gpt.weekly.remainPct, 100)
  assert.equal(parsed.pools.gpt.weekly.resetsAt, null)
  assert.equal(parsed.pools.gpt.fiveH.remainPct, 100)
  assert.equal(parsed.pools.gpt.fiveH.resetsAt, null)
})

test('agy 已知桶被禁用或只返回 remaining_amount → cli-no-quota（不误报 cli-format-mismatch）', () => {
  const disabledOnly = {
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [{ id: 'gemini-5h', window: '5h', disabled: true, remaining_fraction: 0.5 }],
          },
        ],
      },
    },
  }
  assert.throws(() => parseCliUsage(disabledOnly), /cli-no-quota/)

  const amountOnly = {
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_amount: 100 }],
          },
        ],
      },
    },
  }
  assert.throws(() => parseCliUsage(amountOnly), /cli-no-quota/)

  const fallbackWindowDisabled = {
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [{ id: 'gemini-custom', window: '5h', disabled: true }],
          },
        ],
      },
    },
  }
  assert.throws(() => parseCliUsage(fallbackWindowDisabled), /cli-no-quota/)
})

test('agy 已知桶明确禁用或仅有 remaining_amount 时，同窗口未知桶不得越权补位', () => {
  const disabledWithUnknownSibling = {
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { id: 'gemini-5h', window: '5h', disabled: true, remaining_fraction: 0.5 },
              { id: 'unknown-5h', window: '5h', remaining_fraction: 0.91 },
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.7 },
            ],
          },
        ],
      },
    },
  }
  const parsed = parseCliUsage(disabledWithUnknownSibling)
  assert.equal(parsed.pools.gemini.fiveH, null)
  assert.equal(parsed.pools.gemini.weekly.remainPct, 70)

  const amountOnlyWithUnknownSibling = {
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { id: 'gemini-5h', window: '5h', remaining_amount: 42 },
              { id: 'unknown-5h', window: '5h', remaining_fraction: 0.91 },
            ],
          },
        ],
      },
    },
  }
  assert.throws(() => parseCliUsage(amountOnlyWithUnknownSibling), /cli-no-quota/)
})

test('agy 桶名与 window 全部改名 → cli-format-mismatch（不是「没有额度」）', () => {
  const renamed = JSON.parse(fixture('agy-usage.json'))
  for (const group of renamed.command.data.groups) {
    for (const bucket of group.buckets) {
      // 只改 id 还能靠分组名 + window 兜住；两者都变说明上游换了整套格式
      bucket.id = bucket.id + '-v2'
      delete bucket.window
    }
  }
  assert.throws(() => parseCliUsage(renamed), /cli-format-mismatch/)
})

test('agy 输出缺 groups → cli-no-usage-data', () => {
  assert.throws(() => parseCliUsage({ status: 'SUCCESS', command: { name: 'usage', data: {} } }), /cli-no-usage-data/)
  assert.throws(() => parseCliUsage({}), /cli-no-usage-data/)
})

test('cliWindowOf 只认 [0, 1] 的有限数，缺字段与越界都算无数据', () => {
  // 真正的 0 是「用完了」，必须保留；缺字段才是不知情
  assert.equal(cliWindowOf({ remaining_fraction: 0 }).remainPct, 0)
  assert.equal(cliWindowOf({ remaining_fraction: 0.25, reset_time: '2026-12-06T07:44:40Z' }).remainPct, 25)
  assert.equal(cliWindowOf({ remaining_fraction: null }), null)
  assert.equal(cliWindowOf({ remaining_fraction: '0.5' }), null)
  assert.equal(cliWindowOf({ remaining_fraction: 1.2 }), null)
  assert.equal(cliWindowOf({ remaining_fraction: 0.5, disabled: true }), null)
})
