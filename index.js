/**
 * 多订阅额度监控 —— Host 半
 *
 * 注册两条本机只读路由（与页面同源，仅本机可达）：
 *   GET /quota-monitor/usage     OpenCode Go 官方用量（带密钥请求上游）
 *   GET /quota-monitor/activity  ChatGPT / Gemini 客户端的「最近一次活动时间」
 *   GET /quota-monitor/codex     ChatGPT Plus 真实额度（Codex 会话里保存的服务端快照）
 *   GET /quota-monitor/gemini    Gemini 两池的 5 小时剩余（Antigravity IDE 本地快照）
 *   GET /quota-monitor/gemini-cli Gemini 两池的周/5 小时额度（官方 CLI 只读查询）
 *
 * 安全约束：
 *   - 密钥只在 Host 进程内存里使用，绝不写入日志、文件或响应体。
 *   - activity 只返回时间戳与一句来源说明，不返回路径、不返回文件内容。
 *   - usage 结果缓存 60 秒，activity 结果缓存 20 秒。
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import https from 'node:https'

const execFileAsync = promisify(execFile)

export const inject = ['webServer']

const USAGE_ROUTE = '/quota-monitor/usage'
const ACTIVITY_ROUTE = '/quota-monitor/activity'
const CODEX_ROUTE = '/quota-monitor/codex'
const GEMINI_ROUTE = '/quota-monitor/gemini'
const GEMINI_CLI_ROUTE = '/quota-monitor/gemini-cli'
const USAGE_ENDPOINT = 'https://opencode.ai/inference/go/v1/usage'
const USAGE_FALLBACK = 'https://opencode.ai/zen/go/v1/usage'
const USAGE_CACHE_MS = 60 * 1000
const ACTIVITY_CACHE_MS = 20 * 1000
const CODEX_CACHE_MS = 20 * 1000
const GEMINI_CACHE_MS = 30 * 1000
// 官方 CLI 一次调用约 5 秒，且会拉起本地语言服务器，所以缓存 10 分钟
const GEMINI_CLI_CACHE_MS = 10 * 60 * 1000
const CLI_TIMEOUT_MS = 90 * 1000
const TIMEOUT_MS = 15000

const usageCache = { at: 0, payload: null }
const activityCache = { at: 0, payload: null }
const codexCache = { at: 0, payload: null }
const geminiCache = { at: 0, payload: null }
let geminiInflight = null
const geminiCliCache = { at: 0, payload: null }
let geminiCliInflight = null

const HOME = homedir()
const GEMINI_STATE_DB = join(
  process.env.APPDATA || '',
  'Antigravity IDE',
  'User',
  'globalStorage',
  'state.vscdb',
)
const GEMINI_STATE_KEY = 'antigravityUnifiedStateSync.userStatus'

// ---- OpenCode Go 官方用量 ----

function toPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(100, Math.max(0, value))
}

function pickWindow(raw) {
  if (!raw || typeof raw !== 'object') return null
  const used = toPercent(raw.percent)
  if (used === null) return null
  return {
    used,
    status: raw.status === 'rate-limited' ? 'rate-limited' : 'ok',
    resetsAt: typeof raw.resetsAt === 'string' ? raw.resetsAt : null,
  }
}

async function readApiKey() {
  const fromEnv = process.env.OPENCODE_GO_API_KEY || process.env.OPENCODE_API_KEY
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  const text = await readFile(join(HOME, '.dsh', '.credentials.yaml'), 'utf8')
  const match = /^\s*OPENCODE_GO_API_KEY\s*:\s*(.+?)\s*$/m.exec(text)
  if (!match) return null
  const value = match[1].trim().replace(/^["']|["']$/g, '')
  if (!value) return null
  if (value.startsWith('env:')) return process.env[value.slice(4).trim()] || null
  return value
}

function requestJson(url, key) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: 'GET',
        headers: {
          authorization: 'Bearer ' + key,
          accept: 'application/json',
          'user-agent': 'dsh-multi-quota/1.3',
        },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          body += chunk
        })
        res.on('end', () => {
          if (res.statusCode !== 200) {
            reject(new Error('upstream ' + res.statusCode))
            return
          }
          try {
            resolve(JSON.parse(body))
          } catch (err) {
            reject(new Error('invalid json'))
          }
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.end()
  })
}

async function fetchUsage() {
  const key = await readApiKey()
  if (!key) throw new Error('no-key')
  let payload
  try {
    payload = await requestJson(USAGE_ENDPOINT, key)
  } catch (err) {
    payload = await requestJson(USAGE_FALLBACK, key)
  }
  const usage = payload && payload.usage
  if (!usage || typeof usage !== 'object') throw new Error('unexpected-payload')
  const result = {
    rolling: pickWindow(usage.rolling),
    weekly: pickWindow(usage.weekly),
    monthly: pickWindow(usage.monthly),
  }
  if (!result.rolling && !result.weekly && !result.monthly) throw new Error('empty-usage')
  return result
}

// ---- 本地客户端活动时间 ----

async function mtimeOf(path) {
  try {
    const info = await stat(path)
    return info.mtimeMs
  } catch (err) {
    return null
  }
}

async function newestIn(dir, pattern) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (err) {
    return null
  }
  let newest = null
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (pattern && !pattern.test(entry.name)) continue
    const at = await mtimeOf(join(dir, entry.name))
    if (at !== null && (newest === null || at > newest)) newest = at
  }
  return newest
}

// ChatGPT 侧：本机实际存在的是 OpenAI Codex 运行时与会话库
async function codexActivity() {
  const dir = join(HOME, '.codex')
  const thread = await newestIn(dir, /^thread_history_\d+\.sqlite$/)
  if (thread !== null) return { at: thread, source: 'Codex 会话库' }
  const sessions = await newestIn(join(dir, 'sessions'), null)
  if (sessions !== null) return { at: sessions, source: 'Codex 会话记录' }
  return { at: null, source: null }
}

// Gemini 侧：Antigravity 桌面端的会话库
async function geminiActivity() {
  const base = join(HOME, '.gemini', 'antigravity')
  const conversations = await newestIn(join(base, 'conversations'), /\.db(-wal|-shm)?$/)
  if (conversations !== null) return { at: conversations, source: 'Antigravity 会话库' }
  const summaries = await mtimeOf(join(base, 'conversation_summaries.db'))
  if (summaries !== null) return { at: summaries, source: 'Antigravity 摘要库' }
  return { at: null, source: null }
}

async function fetchActivity() {
  const [codex, gemini] = await Promise.all([codexActivity(), geminiActivity()])
  return { chatgpt: codex, gemini: gemini }
}

// ---- ChatGPT Plus 真实额度（来自 Codex 会话快照）----

// Codex 每轮结束时会把服务端返回的 rate_limits 写进 rollout jsonl：
//   primary = 5 小时窗口（window_minutes 300），secondary = 周窗口（10080）
//   used_percent 是「已用」，resets_at 是 Unix 秒。
async function listRollouts(dir, depth, out) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (err) {
    return out
  }
  for (const entry of entries) {
    const target = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth < 3) await listRollouts(target, depth + 1, out)
    } else if (entry.name.endsWith('.jsonl')) {
      out.push(target)
    }
  }
  return out
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null
  const used = toPercent(Number(raw.used_percent))
  if (used === null) return null
  const minutes = Number(raw.window_minutes)
  const reset = Number(raw.resets_at)
  return {
    usedPct: Math.round(used),
    windowMinutes: Number.isFinite(minutes) ? minutes : null,
    resetsAt: Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toISOString() : null,
  }
}

// 额度事件自身的时间戳（epoch ms）。旧版本会话可能没有，返回 null 由调用方退回 mtime。
function eventTimeOf(record) {
  if (!record || typeof record !== 'object') return null
  const nested = record.payload && typeof record.payload === 'object' ? record.payload.timestamp : null
  const raw = record.timestamp || nested
  if (typeof raw !== 'string') return null
  const at = Date.parse(raw)
  return Number.isFinite(at) ? at : null
}

async function fetchCodexLimits() {
  const files = await listRollouts(join(HOME, '.codex', 'sessions'), 0, [])
  if (!files.length) throw new Error('no-sessions')
  const timed = []
  for (const file of files) {
    const at = await mtimeOf(file)
    if (at !== null) timed.push({ file: file, at: at })
  }
  if (!timed.length) throw new Error('no-sessions')
  timed.sort((a, b) => b.at - a.at)

  // 每个会话文件里取最后一条 rate_limits，再跨文件比较「事件自身的时间戳」。
  // 文件 mtime 会因后续追加写入而前移，拿它排序会把旧额度事件当成最新采样。
  const candidates = []
  for (const item of timed.slice(0, 6)) {
    let text
    try {
      text = await readFile(item.file, 'utf8')
    } catch (err) {
      continue
    }
    const lines = text.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i].includes('"rate_limits"')) continue
      let record
      try {
        record = JSON.parse(lines[i])
      } catch (err) {
        continue
      }
      const limits = (record && record.payload && record.payload.rate_limits) || (record && record.rate_limits)
      if (!limits || typeof limits !== 'object') continue
      const primary = normalizeWindow(limits.primary)
      const secondary = normalizeWindow(limits.secondary)
      if (!primary && !secondary) break
      const eventAt = eventTimeOf(record)
      candidates.push({
        sampledAt: eventAt !== null ? eventAt : item.at,
        primary: primary,
        secondary: secondary,
        planType: typeof limits.plan_type === 'string' ? limits.plan_type : null,
      })
      break
    }
  }
  const best = chooseLatestRateLimits(candidates)
  if (!best) throw new Error('no-rate-limits')
  return best
}

// 跨会话比较：只看额度事件自己的时间戳，取最新那一条。
// 分开成纯函数，便于用合成数据验证「新文件里的旧事件不能赢过旧文件里的新事件」。
function chooseLatestRateLimits(candidates) {
  let best = null
  for (const candidate of candidates) {
    if (!candidate || !Number.isFinite(candidate.sampledAt)) continue
    if (!best || candidate.sampledAt > best.sampledAt) best = candidate
  }
  if (!best) return null
  return {
    planType: best.planType,
    primary: best.primary,
    secondary: best.secondary,
    sampledAt: new Date(best.sampledAt).toISOString(),
  }
}

// ---- Gemini AI Pro 额度（Antigravity IDE 的本地状态快照）----
//
// IDE 把一份 UserStatus 快照写进 state.vscdb 的 ItemTable：
//   base64 → envelope.f1.f2.f1(base64) → UserStatus
//   UserStatus.33 = CascadeModelConfigData，其 .1 是重复的 ClientModelConfig；
//   ClientModelConfig.1 = 模型名，.15 = QuotaInfo{ .1 float32 剩余比例, .2 Timestamp{ .1 秒 } }。
// 这份快照按「IDE 上次拿到状态」的频率刷新，可能滞后，界面上必须标成缓存。
// 只取模型名、剩余比例、重置时刻；同信封里的账号名与邮箱一律不读、不外传。

function readVarint(buf, offset) {
  let value = 0
  let shift = 1
  let i = offset
  while (i < buf.length) {
    const byte = buf[i]
    i += 1
    value += (byte & 0x7f) * shift
    if ((byte & 0x80) === 0) return { value, next: i }
    shift *= 128
    if (shift > 2 ** 56) return null
  }
  return null
}

function decodeMessage(buf) {
  const out = []
  let i = 0
  while (i < buf.length) {
    const key = readVarint(buf, i)
    if (!key) return null
    i = key.next
    const field = Math.floor(key.value / 8)
    const wire = key.value % 8
    if (field <= 0) return null
    if (wire === 0) {
      const val = readVarint(buf, i)
      if (!val) return null
      i = val.next
      out.push({ field, kind: 'varint', value: val.value })
    } else if (wire === 1) {
      if (i + 8 > buf.length) return null
      i += 8
      out.push({ field, kind: 'fixed64', value: null })
    } else if (wire === 5) {
      if (i + 4 > buf.length) return null
      out.push({ field, kind: 'float', value: buf.readFloatLE(i) })
      i += 4
    } else if (wire === 2) {
      const len = readVarint(buf, i)
      if (!len) return null
      const end = len.next + len.value
      if (end > buf.length) return null
      out.push({ field, kind: 'bytes', value: buf.subarray(len.next, end) })
      i = end
    } else {
      return null
    }
  }
  return out
}

function pickField(fields, number) {
  for (const item of fields) if (item.field === number) return item
  return null
}

function pickBytes(fields, number) {
  const item = pickField(fields, number)
  return item && item.kind === 'bytes' ? item.value : null
}

function decodeUserStatus(raw) {
  const outer = decodeMessage(Buffer.from(raw, 'base64'))
  if (!outer) return null
  const wrapper = pickBytes(outer, 1)
  if (!wrapper) return null
  const wrapped = decodeMessage(wrapper)
  const payload = wrapped && pickBytes(wrapped, 2)
  if (!payload) return null
  const payloadFields = decodeMessage(payload)
  const encoded = payloadFields && pickBytes(payloadFields, 1)
  if (!encoded) return null
  const text = encoded.toString('latin1')
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null
  return decodeMessage(Buffer.from(text, 'base64'))
}

function extractModelQuotas(statusFields) {
  const cascade = pickBytes(statusFields, 33)
  if (!cascade) return []
  const list = decodeMessage(cascade)
  if (!list) return []
  const models = []
  for (const entry of list) {
    if (entry.field !== 1 || entry.kind !== 'bytes') continue
    const config = decodeMessage(entry.value)
    if (!config) continue
    const nameItem = pickField(config, 1)
    const quotaBytes = pickBytes(config, 15)
    if (!nameItem || nameItem.kind !== 'bytes' || !quotaBytes) continue
    const quota = decodeMessage(quotaBytes)
    if (!quota) continue
    const fraction = pickField(quota, 1)
    if (!fraction || fraction.kind !== 'float') continue
    const resetBytes = pickBytes(quota, 2)
    let resetsAt = null
    if (resetBytes) {
      const stamped = decodeMessage(resetBytes)
      const seconds = stamped && pickField(stamped, 1)
      if (seconds && seconds.kind === 'varint' && seconds.value > 0) {
        resetsAt = new Date(seconds.value * 1000).toISOString()
      }
    }
    models.push({
      name: nameItem.value.toString('utf8'),
      remainPct: Math.round(fraction.value * 1000) / 10,
      resetsAt,
    })
  }
  return models
}

// Antigravity 把额度分成两个池：Gemini 模型池、Claude/GPT 模型池
function poolOfModel(name) {
  if (/^gemini/i.test(name)) return 'gemini'
  if (/^(claude|gpt)/i.test(name)) return 'gpt'
  return null
}

function groupPools(models) {
  const buckets = { gemini: [], gpt: [] }
  for (const model of models) {
    const key = poolOfModel(model.name)
    if (key) buckets[key].push(model)
  }
  const pools = {}
  for (const key of Object.keys(buckets)) {
    const list = buckets[key]
    if (!list.length) continue
    // 余量和重置时刻必须取自同一条记录：分别取「最低余量」和「最早重置」
    // 会拼出一条任何模型都没有的读数，前端还会拿那个假时刻把有效观测判成过期。
    let min = list[0]
    for (const model of list) {
      if (model.remainPct < min.remainPct) min = model
    }
    pools[key] = { remainPct: min.remainPct, resetsAt: min.resetsAt, models: list.length }
  }
  return Object.keys(pools).length ? pools : null
}

async function fetchGeminiSnapshot() {
  if (!process.env.APPDATA) throw new Error('no-appdata')
  let info
  try {
    info = await stat(GEMINI_STATE_DB)
  } catch (err) {
    throw new Error('no-snapshot-file')
  }

  let sqlite
  try {
    sqlite = await import('node:sqlite')
  } catch (err) {
    throw new Error('sqlite-unavailable')
  }

  let raw = null
  let db = null
  try {
    db = new sqlite.DatabaseSync(GEMINI_STATE_DB, { readOnly: true })
    const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get(GEMINI_STATE_KEY)
    raw = row && row.value
  } catch (err) {
    throw new Error('read-failed')
  } finally {
    if (db) {
      try {
        db.close()
      } catch (err) {
        /* 关闭失败不影响结果 */
      }
    }
  }

  if (typeof raw !== 'string' || !raw) throw new Error('no-status-row')
  const status = decodeUserStatus(raw)
  if (!status) throw new Error('decode-failed')
  const pools = groupPools(extractModelQuotas(status))
  if (!pools) throw new Error('no-quota')
  return {
    source: 'antigravity-ide',
    snapshotAt: new Date(info.mtimeMs).toISOString(),
    pools,
  }
}

async function loadGeminiSnapshot() {
  const now = Date.now()
  if (geminiCache.payload !== null && now - geminiCache.at < GEMINI_CACHE_MS) return geminiCache
  if (!geminiInflight) {
    geminiInflight = fetchGeminiSnapshot()
      .then((payload) => {
        geminiCache.payload = payload
        geminiCache.at = now
        return payload
      })
      .finally(() => {
        geminiInflight = null
      })
  }
  await geminiInflight
  return geminiCache
}

// ---- 官方 Antigravity CLI（唯一能读到「周额度」的本地来源）----
//
// `agy -p "/usage" --output-format json` 在本机实测可用（v1.5.20），
// 返回 command.data.groups[].buckets[]，每个桶带 window(weekly|5h) /
// remaining_fraction / reset_time。CLI 需要本机已登录过一次（交互式 `agy` 授权）。
//
// 调用细节：
//   - --log-file 指向临时目录：CLI 默认要往 ~/.gemini/antigravity-cli/log 写，
//     权限不足或只读环境会直接报错退出。
//   - 只读：不带 --dangerously-skip-permissions，不传任何用户数据。

const AGY_CONFIG = join(HOME, '.dsh', 'quota-monitor.json')

function configuredAgyPath() {
  try {
    const text = readFileSync(AGY_CONFIG, 'utf8')
    const cfg = JSON.parse(text)
    if (cfg && typeof cfg.agyPath === 'string' && cfg.agyPath.trim()) return cfg.agyPath.trim()
  } catch (err) {
    /* 配置文件可以不存在，缺省时按下面的候选顺序查找 */
  }
  return ''
}

function agyCandidates() {
  const exe = process.platform === 'win32' ? '.exe' : ''
  const localAppData = process.env.LOCALAPPDATA || ''
  return [
    process.env.AGY_CLI_PATH || '',
    configuredAgyPath(),
    join(HOME, '.local', 'bin', 'agy' + exe),
    join(HOME, 'bin', 'agy' + exe),
    // Google 官方 Windows 安装位置（antigravity.google/docs/cli/troubleshooting）
    process.platform === 'win32' && localAppData ? join(localAppData, 'agy', 'bin', 'agy.exe') : '',
    process.platform === 'win32' && localAppData ? join(localAppData, 'Programs', 'agy', 'agy.exe') : '',
  ]
}

async function resolveAgyPath() {
  for (const candidate of agyCandidates()) {
    if (candidate && existsSync(candidate)) return candidate
  }
  const locator = process.platform === 'win32' ? 'where.exe' : 'which'
  try {
    const { stdout } = await execFileAsync(locator, ['agy'], {
      timeout: 5000,
      windowsHide: true,
    })
    const first = String(stdout)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)[0]
    if (first && existsSync(first)) return first
  } catch (err) {
    /* 不在 PATH 里，正常 */
  }
  return null
}

function cliWindowOf(bucket) {
  if (!bucket || typeof bucket !== 'object') return null
  // 禁用、缺失、null 一律视为「无数据」：绝不当成 0%，否则会误报成额度耗尽
  if (bucket.disabled === true) return null
  const rawFraction = bucket.remaining_fraction
  // CLI 契约里这是数值；Number() 会把 [] 和 " " 变成 0，从而误报「额度耗尽」
  if (typeof rawFraction !== 'number') return null
  const fraction = rawFraction
  // 越界值拒绝（保留真正的 0：用户确实用光了）
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) return null
  const remainPct = Math.round(Math.min(1, Math.max(0, fraction)) * 1000) / 10
  let resetsAt = null
  if (typeof bucket.reset_time === 'string') {
    const at = Date.parse(bucket.reset_time)
    // 1970 表示「没有安排重置」（额度未动），不要当成已过期
    if (Number.isFinite(at) && new Date(at).getUTCFullYear() > 1970) {
      resetsAt = new Date(at).toISOString()
    }
  }
  return { remainPct, resetsAt, window: bucket.window || null }
}

// 已知的四个桶 ID。按 ID 归类，避免未知分组被塞进 Claude/GPT 池并覆盖真实数值。
const CLI_BUCKETS = {
  'gemini-weekly': { pool: 'gemini', win: 'weekly' },
  'gemini-5h': { pool: 'gemini', win: 'fiveH' },
  '3p-weekly': { pool: 'gpt', win: 'weekly' },
  '3p-5h': { pool: 'gpt', win: 'fiveH' },
}

function parseCliUsage(payload) {
  const data = payload && payload.command && payload.command.data
  if (!data || !Array.isArray(data.groups)) throw new Error('cli-no-usage-data')
  const pools = {}
  const poolOf = (groupName) => {
    if (!groupName) return null
    if (/gemini/i.test(groupName)) return 'gemini'
    if (/(claude|gpt|3p)/i.test(groupName)) return 'gpt'
    return null
  }
  const ensure = (key, name) => {
    if (!pools[key]) pools[key] = { name: name || key, weekly: null, fiveH: null }
    else if (name && (!pools[key].name || pools[key].name === key)) pools[key].name = name
    return pools[key]
  }
  const accept = (groupName, bucket, target, onlyIfMissing) => {
    const value = cliWindowOf(bucket)
    if (!value) return
    const pool = ensure(target.pool, groupName)
    if (onlyIfMissing && pool[target.win]) return
    pool[target.win] = value
  }

  // 第一遍：只认四个已知桶 ID，它们的值永远优先
  for (const group of data.groups) {
    if (!group || typeof group !== 'object') continue
    const groupName = String(group.name || '')
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue
      const target = CLI_BUCKETS[String(bucket.id || '')]
      if (target) accept(groupName, bucket, target, false)
    }
  }
  // 第二遍：未知 ID 只在分组归属明确、window 明确，且该窗口还没有已知桶时补位，
  // 绝不覆盖已有数值（旧版会按出现顺序互相覆盖，导致假高读数）
  for (const group of data.groups) {
    if (!group || typeof group !== 'object') continue
    const groupName = String(group.name || '')
    const groupPool = poolOf(groupName)
    if (!groupPool) continue
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue
      if (CLI_BUCKETS[String(bucket.id || '')]) continue
      let win = null
      if (bucket.window === 'weekly') win = 'weekly'
      else if (bucket.window === '5h') win = 'fiveH'
      else continue
      accept(groupName, bucket, { pool: groupPool, win }, true)
    }
  }
  if (!Object.keys(pools).length) throw new Error('cli-no-quota')
  return { source: 'antigravity-cli', pools }
}

async function fetchGeminiCli() {
  const exe = await resolveAgyPath()
  if (!exe) throw new Error('cli-not-found')
  // 每次调用给一个独立临时目录：CLI 的日志与崩溃报告都落在这里，
  // 无论成功、超时还是失败都整目录删掉，既避免沙盒写权限问题，也不留痕迹。
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-multi-quota-agy-'))
  const logFile = join(workDir, 'agy.log')
  try {
    const { stdout } = await execFileAsync(
      exe,
      ['-p', '/usage', '--output-format', 'json', '--print-timeout', '60s', '--log-file', logFile],
      {
        timeout: CLI_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: Object.assign({}, process.env, { AGY_LOG_DIR: workDir }),
      },
    )
    let parsed
    try {
      parsed = JSON.parse(String(stdout || '').trim())
    } catch (err) {
      throw new Error('cli-invalid-json')
    }
    if (parsed && parsed.status && parsed.status !== 'SUCCESS') throw new Error('cli-status-' + parsed.status)
    return parseCliUsage(parsed)
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch (err) {
      /* 清理失败不影响结果 */
    }
  }
}

// 只回传预定义错误码：execFile 的 message 里可能带子进程 stderr（路径、账号信息），
// 不能原样送到页面。
function errorCode(err) {
  const message = String((err && err.message) || '')
  if (/^[a-z][a-z0-9-]{0,40}$/.test(message)) return message
  if (err && err.killed) return 'cli-timeout'
  return 'failed'
}

function loadGeminiCli() {
  const now = Date.now()
  if (geminiCliCache.payload !== null && now - geminiCliCache.at < GEMINI_CLI_CACHE_MS) {
    return Promise.resolve({ at: geminiCliCache.at, payload: geminiCliCache.payload })
  }
  if (!geminiCliInflight) {
    geminiCliInflight = fetchGeminiCli()
      .then((payload) => {
        geminiCliCache.payload = payload
        geminiCliCache.at = Date.now()
        return payload
      })
      .finally(() => {
        geminiCliInflight = null
      })
  }
  return geminiCliInflight.then(() => ({ at: geminiCliCache.at, payload: geminiCliCache.payload }))
}

// ---- 路由 ----

// HEAD 只用来探活，不该触发昂贵的取数（尤其 Gemini CLI 要起 agy 子进程）。
// 缓存为空时回 204：「服务在，但还没值」，也不去加载。
function headWithoutPayload(req, res, cache) {
  if (req.method !== 'HEAD') return false
  if (cache.payload !== null) return false
  res.statusCode = 204
  res.end()
  return true
}

function sendJson(res, body) {
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(body))
}

export function apply(ctx) {
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: USAGE_ROUTE,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405
          sendJson(res, {})
          return
        }
        if (headWithoutPayload(req, res, usageCache)) return
        try {
          const now = Date.now()
          if (usageCache.payload === null || now - usageCache.at >= USAGE_CACHE_MS) {
            usageCache.payload = await fetchUsage()
            usageCache.at = now
          }
          sendJson(res, { ok: true, fetchedAt: usageCache.at, data: usageCache.payload })
        } catch (err) {
          sendJson(res, { ok: false, error: errorCode(err) })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: ACTIVITY_ROUTE,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405
          sendJson(res, {})
          return
        }
        if (headWithoutPayload(req, res, activityCache)) return
        try {
          const now = Date.now()
          if (activityCache.payload === null || now - activityCache.at >= ACTIVITY_CACHE_MS) {
            activityCache.payload = await fetchActivity()
            activityCache.at = now
          }
          sendJson(res, { ok: true, fetchedAt: activityCache.at, data: activityCache.payload })
        } catch (err) {
          sendJson(res, { ok: false, error: errorCode(err) })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: CODEX_ROUTE,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405
          sendJson(res, {})
          return
        }
        if (headWithoutPayload(req, res, codexCache)) return
        try {
          const now = Date.now()
          if (codexCache.payload === null || now - codexCache.at >= CODEX_CACHE_MS) {
            codexCache.payload = await fetchCodexLimits()
            codexCache.at = now
          }
          sendJson(res, { ok: true, fetchedAt: codexCache.at, data: codexCache.payload })
        } catch (err) {
          sendJson(res, { ok: false, error: errorCode(err) })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: GEMINI_ROUTE,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405
          sendJson(res, {})
          return
        }
        if (headWithoutPayload(req, res, geminiCache)) return
        try {
          const cache = await loadGeminiSnapshot()
          sendJson(res, { ok: true, fetchedAt: cache.at, data: cache.payload })
        } catch (err) {
          sendJson(res, { ok: false, error: errorCode(err) })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: GEMINI_CLI_ROUTE,
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.statusCode = 405
          sendJson(res, {})
          return
        }
        if (headWithoutPayload(req, res, geminiCliCache)) return
        try {
          const cache = await loadGeminiCli()
          sendJson(res, { ok: true, fetchedAt: cache.at, data: cache.payload })
        } catch (err) {
          sendJson(res, { ok: false, error: errorCode(err) })
        }
      },
    }),
  )
}
