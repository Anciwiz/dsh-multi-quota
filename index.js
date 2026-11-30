/**
 * 多订阅额度监控 —— Host 半
 *
 * 注册五条本机只读路由（与页面同源，仅本机可达）：
 *   GET /quota-monitor/usage       OpenCode Go 官方用量（带密钥请求上游）
 *   GET /quota-monitor/activity    ChatGPT / Gemini 客户端的「最近一次活动时间」
 *   GET /quota-monitor/codex       ChatGPT Plus 真实额度（Codex 会话里保存的服务端快照）
 *   GET /quota-monitor/gemini      Gemini 两池的 5 小时剩余（Antigravity IDE 本地快照）
 *   GET /quota-monitor/gemini-cli  Gemini 两池的周/5 小时额度（官方 CLI 只读查询）
 *
 * 安全约束：
 *   - 密钥只在 Host 进程内存里使用，绝不写入日志、文件或响应体。
 *   - activity 只返回时间戳与一句来源说明，不返回路径、不返回文件内容。
 *   - 支持 ?force=1 触发带短冷却保护的主动刷新；缓存窗口跨过重置点后会自动失效重拉。
 */
import { open, readFile, readdir, stat } from 'node:fs/promises'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import https from 'node:https'

const execFileAsync = promisify(execFile)

export const inject = ['webServer']

function readPluginVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim()
  } catch (err) {
    /* 兜底版本号 */
  }
  return '0.0.0-unknown'
}

const USER_AGENT = 'dsh-multi-quota/' + readPluginVersion()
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
const MAX_HTTP_BODY_BYTES = 1024 * 1024
const CODEX_TAIL_BYTES = 256 * 1024
const CODEX_MAX_SCAN_BYTES = 4 * 1024 * 1024
// 扫描上限：单次最多解析这么多个最新修改的会话文件；目录枚举也设硬上限以防极端目录拖死面板
const CODEX_MAX_FILES = 400
const CODEX_MAX_ENUM_FILES = 4000
const CODEX_MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_DATE_MS = 8.64e15

const HOME = homedir()
const GEMINI_STATE_KEY = 'antigravityUnifiedStateSync.userStatus'

function geminiStateDbCandidates() {
  const names = ['Antigravity IDE', 'Antigravity']
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || ''
    if (!appData) return []
    return names.map((name) => join(appData, name, 'User', 'globalStorage', 'state.vscdb'))
  }
  if (process.platform === 'darwin') {
    return names.map((name) => join(HOME, 'Library', 'Application Support', name, 'User', 'globalStorage', 'state.vscdb'))
  }
  const configHome = process.env.XDG_CONFIG_HOME || join(HOME, '.config')
  return names.map((name) => join(configHome, name, 'User', 'globalStorage', 'state.vscdb'))
}

function resolveGeminiStateDb() {
  const candidates = geminiStateDbCandidates()
  if (!candidates.length && process.platform === 'win32') return { path: null, error: 'no-appdata' }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return { path: candidate, error: null }
  }
  return { path: null, error: 'no-snapshot-file' }
}

// ---- OpenCode Go 官方用量 ----

function safeIsoFromMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || ms > MAX_DATE_MS) return null
  const d = new Date(ms)
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}

function safeIsoFromString(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  const at = Date.parse(raw)
  return safeIsoFromMs(at)
}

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
    resetsAt: safeIsoFromString(raw.resetsAt),
  }
}

// 解析单行 YAML 标量：支持双引号（含 \" / \\ 转义）、单引号（含 '' 转义）与无引号值，
// 拒绝未闭合引号；无引号值只截断前面带空白的 # 注释，保留 abc#def。
function parseYamlScalar(raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return ''
  const first = trimmed[0]
  if (first === '"') {
    let out = ''
    let closed = false
    let rest = ''
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i]
      if (ch === '\\') {
        if (i + 1 >= trimmed.length) return ''
        const next = trimmed[i + 1]
        if (next === '"' || next === '\\') out += next
        else if (next === 'n') out += '\n'
        else if (next === 't') out += '\t'
        else out += next
        i += 1
      } else if (ch === '"') {
        closed = true
        rest = trimmed.slice(i + 1).trim()
        break
      } else {
        out += ch
      }
    }
    if (!closed) return ''
    if (rest && !rest.startsWith('#')) return ''
    return out.trim()
  }
  if (first === "'") {
    let out = ''
    let closed = false
    let rest = ''
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "'") {
        if (trimmed[i + 1] === "'") {
          out += "'"
          i += 1
        } else {
          closed = true
          rest = trimmed.slice(i + 1).trim()
          break
        }
      } else {
        out += trimmed[i]
      }
    }
    if (!closed) return ''
    if (rest && !rest.startsWith('#')) return ''
    return out.trim()
  }
  if (trimmed.startsWith('#')) return ''
  return trimmed.replace(/[ \t]+#.*$/, '').trim()
}

function parseApiKeyFromYaml(text, envObj) {
  const env = envObj || process.env
  // 限制在同一行内匹配，避免空的 OPENCODE_GO_API_KEY: 跨行吞入下一行配置
  const match = /^[ \t]*OPENCODE_GO_API_KEY[ \t]*:[ \t]*([^\r\n]*)$/m.exec(String(text || ''))
  if (!match) return null
  const value = parseYamlScalar(match[1])
  if (!value) return null
  if (value.startsWith('env:')) {
    const envVal = env[value.slice(4).trim()]
    return typeof envVal === 'string' && envVal.trim() ? envVal.trim() : null
  }
  return value
}

async function readApiKey() {
  const fromEnv = process.env.OPENCODE_GO_API_KEY || process.env.OPENCODE_API_KEY
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  let text
  try {
    text = await readFile(join(HOME, '.dsh', '.credentials.yaml'), 'utf8')
  } catch (err) {
    return null
  }
  return parseApiKeyFromYaml(text, process.env)
}

function requestJson(url, key, transport) {
  const client = transport || https
  return new Promise((resolve, reject) => {
    let settled = false
    let ended = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const req = client.request(
      url,
      {
        method: 'GET',
        headers: {
          authorization: 'Bearer ' + key,
          accept: 'application/json',
          'user-agent': USER_AGENT,
        },
        timeout: TIMEOUT_MS,
      },
      (res) => {
        let body = ''
        let size = 0
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          if (settled) return
          size += Buffer.byteLength(chunk, 'utf8')
          if (size > MAX_HTTP_BODY_BYTES) {
            res.destroy()
            finish(reject, new Error('response-too-large'))
            return
          }
          body += chunk
        })
        res.on('end', () => {
          ended = true
          if (res.statusCode !== 200) {
            finish(reject, new Error('upstream-' + res.statusCode))
            return
          }
          try {
            finish(resolve, JSON.parse(body))
          } catch (err) {
            finish(reject, new Error('invalid-json'))
          }
        })
        res.on('aborted', () => finish(reject, new Error('stream-aborted')))
        res.on('error', () => finish(reject, new Error('stream-aborted')))
        res.on('close', () => {
          if (!ended) finish(reject, new Error('stream-aborted'))
        })
      },
    )
    req.on('timeout', () => {
      req.destroy()
      finish(reject, new Error('timeout'))
    })
    req.on('error', (err) => finish(reject, err))
    req.on('close', () => {
      if (!settled && !ended) finish(reject, new Error('stream-aborted'))
    })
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
  const files = await listRollouts(join(dir, 'sessions'), 0, [])
  let newest = null
  for (const file of files) {
    const at = await mtimeOf(file)
    if (at !== null && (newest === null || at > newest)) newest = at
  }
  if (newest !== null) return { at: newest, source: 'Codex 会话记录' }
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
function compareEntryNamesDesc(a, b) {
  return b.name.localeCompare(a.name, 'en', { numeric: true })
}

async function listRollouts(dir, depth, out, limit = CODEX_MAX_ENUM_FILES, budget = { left: CODEX_MAX_ENUM_FILES }) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (err) {
    return out
  }
  // 优先按目录/文件名倒序遍历（日期目录 YYYY/MM/DD 从新到旧），避免先扫满历史旧文件
  entries.sort(compareEntryNamesDesc)
  for (const entry of entries) {
    if (out.length >= limit) return out
    // 枚举预算按「看过的目录项」计，而不是按收集到的 jsonl 数：
    // 否则一个塞满子目录的极端目录仍能让枚举无限展开
    if (budget.left <= 0) return out
    budget.left -= 1
    // 不跟随符号链接：能写 ~/.codex 的进程不该借一个链接把扫描引到别处
    if (entry.isSymbolicLink()) continue
    const target = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (depth < 3) await listRollouts(target, depth + 1, out, limit, budget)
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push(target)
    }
  }
  return out
}

const KNOWN_PLAN_TYPES = new Set(['free', 'plus', 'pro', 'team', 'enterprise', 'edu', 'go'])

function normalizePlanType(raw) {
  if (typeof raw !== 'string') return null
  const lower = raw.trim().toLowerCase()
  return KNOWN_PLAN_TYPES.has(lower) ? lower : null
}

function safeIsoFromUnixSec(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0 || sec >= 1e11) return null
  return safeIsoFromMs(sec * 1000)
}

function normalizeWindow(raw) {
  if (!raw || typeof raw !== 'object') return null
  // 严格要求 number：Number(null/""/false/[]) 会变成 0，从而误报「剩余 100%」
  if (typeof raw.used_percent !== 'number') return null
  const used = toPercent(raw.used_percent)
  if (used === null) return null
  const minutes = typeof raw.window_minutes === 'number' ? raw.window_minutes : Number(raw.window_minutes)
  const reset = typeof raw.resets_at === 'number' ? raw.resets_at : Number(raw.resets_at)
  return {
    usedPct: Math.round(used),
    windowMinutes: Number.isFinite(minutes) ? minutes : null,
    resetsAt: safeIsoFromUnixSec(reset),
  }
}

// 额度事件自身的时间戳（epoch ms）。旧版本会话可能没有，返回 null 由调用方退回 mtime。
function eventTimeOf(record) {
  if (!record || typeof record !== 'object') return null
  const nested = record.payload && typeof record.payload === 'object' ? record.payload.timestamp : null
  const raw = record.timestamp ?? nested
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e11 ? raw * 1000 : raw
    return safeIsoFromMs(ms) ? ms : null
  }
  if (typeof raw !== 'string') return null
  const at = Date.parse(raw)
  return safeIsoFromMs(at) ? at : null
}

// 从 jsonl 文本里倒序找最后一条有效的 rate_limits；遇无效/空窗口继续向前找，不提前中止。
function extractLastRateLimits(text, fallbackAt) {
  const lines = String(text || '').split(/\r?\n/)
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
    if (!primary && !secondary) continue
    const eventAt = eventTimeOf(record)
    return {
      sampledAt: eventAt !== null ? eventAt : fallbackAt,
      primary: primary,
      secondary: secondary,
      planType: normalizePlanType(limits.plan_type),
    }
  }
  return null
}

// 使用同一文件句柄在 [minOffset, endOffset) 区间内从后向前按块扫描（带最大扫描预算），
// 在字节层面按 0x0a 换行切分，避免 UTF-8 多字节截断；同时记录最后一个完整换行位置 completeOffset，
// 防止半条 JSONL 补全后被跳过，并返回 stopPos 与 scannedBytes 以便下一轮续扫。
async function readLastRateLimitsFromFile(filePath, fallbackAt, opts) {
  const chunkSize = (opts && opts.chunkSize) || CODEX_TAIL_BYTES
  const maxScanBytes = (opts && opts.maxScanBytes) || CODEX_MAX_SCAN_BYTES
  const openFn = (opts && opts.openFn) || open
  let fh = null
  try {
    fh = await openFn(filePath, 'r')
    const info = await fh.stat()
    const size = info.size
    if (size <= 0) return { ok: true, exhausted: false, stopPos: 0, completeOffset: 0, scannedBytes: 0, record: null }
    const minOffset = Math.max(0, Math.min(size, (opts && opts.minOffset) || 0))
    const endOffset = opts && typeof opts.endOffset === 'number' ? Math.max(minOffset, Math.min(size, opts.endOffset)) : size
    if (endOffset <= minOffset) {
      return { ok: true, exhausted: false, stopPos: minOffset, completeOffset: minOffset, scannedBytes: 0, record: null }
    }

    let pos = endOffset
    let scanned = 0
    let carry = Buffer.alloc(0)
    let stopPos = endOffset
    let completeOffset = null
    while (pos > minOffset && scanned < maxScanBytes) {
      const want = Math.min(chunkSize, pos - minOffset, maxScanBytes - scanned)
      const start = pos - want
      const buf = Buffer.allocUnsafe(want)
      const { bytesRead } = await fh.read(buf, 0, want, start)
      if (bytesRead <= 0) break
      pos = start
      scanned += bytesRead
      const chunk = buf.subarray(0, bytesRead)
      if (completeOffset === null) {
        const lastNl = chunk.lastIndexOf(0x0a)
        if (lastNl >= 0) completeOffset = start + lastNl + 1
      }
      const combined = carry.length ? Buffer.concat([chunk, carry]) : chunk
      if (pos > minOffset) {
        const nl = combined.indexOf(0x0a)
        if (nl < 0) {
          carry = combined
          stopPos = pos
          continue
        }
        carry = combined.subarray(0, nl)
        stopPos = pos + nl + 1
        const hit = extractLastRateLimits(combined.subarray(nl + 1).toString('utf8'), fallbackAt)
        if (hit) {
          return {
            ok: true,
            exhausted: false,
            stopPos: pos,
            completeOffset: completeOffset !== null ? completeOffset : minOffset,
            scannedBytes: scanned,
            record: hit,
          }
        }
      } else {
        stopPos = minOffset
        const hit = extractLastRateLimits(combined.toString('utf8'), fallbackAt)
        if (hit) {
          return {
            ok: true,
            exhausted: false,
            stopPos: minOffset,
            completeOffset: completeOffset !== null ? completeOffset : minOffset,
            scannedBytes: scanned,
            record: hit,
          }
        }
      }
    }
    const exhausted = pos > minOffset
    return {
      ok: true,
      exhausted,
      stopPos: exhausted ? Math.min(stopPos, endOffset - 1) : minOffset,
      completeOffset: completeOffset !== null ? completeOffset : minOffset,
      scannedBytes: scanned,
      record: null,
    }
  } catch (err) {
    return { ok: false, exhausted: false, stopPos: 0, completeOffset: 0, scannedBytes: 0, record: null }
  } finally {
    if (fh) {
      try {
        await fh.close()
      } catch (err) {
        /* 忽略关闭失败 */
      }
    }
  }
}

// 按文件路径缓存 (mtimeMs, size, completeOffset, pendingStart, pendingEnd) → 最后一条有效 rate_limits：
// - 记录最后一个完整换行位置 completeOffset，半条 JSONL 补全后仍能完整扫描；
// - 文件持续追加且存在待扫区间时，每轮为待扫区间推进剩余预算，保证持续写入下也能追平新额度。
const codexFileCache = new Map()

function pickNewerRecord(a, b) {
  if (!a) return b || null
  if (!b) return a
  return b.sampledAt > a.sampledAt ? b : a
}

async function fetchCodexLimitsFromDir(sessionsDir, fileCache, readFn) {
  const cache = fileCache || codexFileCache
  const reader = readFn || readLastRateLimitsFromFile
  const files = await listRollouts(sessionsDir, 0, [])
  if (!files.length) throw new Error('no-sessions')

  // 先对候选文件取 stat 并按 mtime 倒序排序，再施加 CODEX_MAX_FILES 扫描上限，
  // 避免会话总数超过上限后在排序前截断、漏掉最近更新的会话。
  const stated = []
  for (const file of files) {
    let info
    try {
      info = await stat(file)
    } catch (err) {
      cache.delete(file)
      continue
    }
    if (!info.isFile() || info.size > CODEX_MAX_FILE_BYTES) {
      cache.delete(file)
      continue
    }
    stated.push({ file, info })
  }
  if (!stated.length) throw new Error('no-sessions')
  stated.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || b.file.localeCompare(a.file, 'en', { numeric: true }))
  const selected = stated.slice(0, CODEX_MAX_FILES)

  const seen = new Set(selected.map((item) => item.file))
  for (const existing of cache.keys()) {
    if (!seen.has(existing)) cache.delete(existing)
  }

  const candidates = []
  for (const { file, info } of selected) {
    const cached = cache.get(file)
    const hasPending = !!(cached && cached.pendingEnd > cached.pendingStart)
    const unchanged = !!(cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size)

    let found = null
    if (unchanged && !hasPending) {
      found = cached.record
    } else if (unchanged && hasPending) {
      // 文件未再追加，继续消化上轮因预算未扫完的区间 [pendingStart, pendingEnd)
      const res = await reader(file, info.mtimeMs, {
        minOffset: cached.pendingStart,
        endOffset: cached.pendingEnd,
      })
      if (res && res.ok) {
        if (res.record) {
          found = pickNewerRecord(cached.record, res.record)
          cache.set(file, {
            mtimeMs: info.mtimeMs,
            size: info.size,
            completeOffset: cached.completeOffset,
            pendingStart: 0,
            pendingEnd: 0,
            record: found,
          })
        } else {
          found = cached.record
          const nextEnd = res.exhausted && res.stopPos > cached.pendingStart ? res.stopPos : 0
          cache.set(file, {
            mtimeMs: info.mtimeMs,
            size: info.size,
            completeOffset: cached.completeOffset,
            pendingStart: nextEnd > 0 ? cached.pendingStart : 0,
            pendingEnd: nextEnd,
            record: found,
          })
        }
      } else {
        found = cached.record
      }
    } else if (cached && info.size > cached.size) {
      // 文件仅追加：从上次最后一个完整换行 completeOffset 续读，确保半条 JSONL 补全后可被完整解析
      const resumeFrom = typeof cached.completeOffset === 'number' ? cached.completeOffset : cached.size
      const res = await reader(file, info.mtimeMs, { minOffset: resumeFrom, endOffset: info.size })
      if (res && res.ok) {
        const nextComplete = typeof res.completeOffset === 'number' ? Math.max(resumeFrom, res.completeOffset) : info.size
        if (res.record) {
          found = pickNewerRecord(cached.record, res.record)
          cache.set(file, {
            mtimeMs: info.mtimeMs,
            size: info.size,
            completeOffset: nextComplete,
            pendingStart: 0,
            pendingEnd: 0,
            record: found,
          })
        } else if (res.exhausted && res.stopPos > resumeFrom) {
          found = cached.record
          const nextStart = hasPending ? cached.pendingStart : resumeFrom
          cache.set(file, {
            mtimeMs: info.mtimeMs,
            size: info.size,
            completeOffset: nextComplete,
            pendingStart: nextStart,
            pendingEnd: res.stopPos,
            record: found,
          })
        } else if (hasPending) {
          // 新追加段已扫完但仍有历史待扫区间：即使文件持续增长，也在本轮推进一段待扫区间
          const pendRes = await reader(file, info.mtimeMs, {
            minOffset: cached.pendingStart,
            endOffset: cached.pendingEnd,
          })
          if (pendRes && pendRes.ok) {
            if (pendRes.record) {
              found = pickNewerRecord(cached.record, pendRes.record)
              cache.set(file, {
                mtimeMs: info.mtimeMs,
                size: info.size,
                completeOffset: nextComplete,
                pendingStart: 0,
                pendingEnd: 0,
                record: found,
              })
            } else {
              found = cached.record
              const nextEnd = pendRes.exhausted && pendRes.stopPos > cached.pendingStart ? pendRes.stopPos : 0
              cache.set(file, {
                mtimeMs: info.mtimeMs,
                size: info.size,
                completeOffset: nextComplete,
                pendingStart: nextEnd > 0 ? cached.pendingStart : 0,
                pendingEnd: nextEnd,
                record: found,
              })
            }
          } else {
            found = cached.record
            cache.set(file, {
              mtimeMs: info.mtimeMs,
              size: info.size,
              completeOffset: nextComplete,
              pendingStart: cached.pendingStart,
              pendingEnd: cached.pendingEnd,
              record: found,
            })
          }
        } else {
          found = cached.record
          cache.set(file, {
            mtimeMs: info.mtimeMs,
            size: info.size,
            completeOffset: nextComplete,
            pendingStart: 0,
            pendingEnd: 0,
            record: found,
          })
        }
      } else if (cached.record) {
        found = cached.record
      }
    } else {
      // 首次扫描或文件被截断/同大小重写：从头到尾按预算倒扫 [0, info.size)
      const res = await reader(file, info.mtimeMs, { minOffset: 0, endOffset: info.size })
      if (res && res.ok) {
        found = res.record
        const nextEnd = !res.record && res.exhausted && res.stopPos > 0 ? res.stopPos : 0
        const nextComplete = typeof res.completeOffset === 'number' ? res.completeOffset : info.size
        cache.set(file, {
          mtimeMs: info.mtimeMs,
          size: info.size,
          completeOffset: nextComplete,
          pendingStart: 0,
          pendingEnd: nextEnd,
          record: found,
        })
      } else if (cached && cached.record) {
        found = cached.record
      }
    }
    if (found) candidates.push(found)
  }
  const best = chooseLatestRateLimits(candidates)
  if (!best) throw new Error('no-rate-limits')
  return best
}

async function fetchCodexLimits() {
  return fetchCodexLimitsFromDir(join(HOME, '.codex', 'sessions'), codexFileCache)
}

// 跨会话比较：只看额度事件自己的时间戳，取最新那一条。
// 分开成纯函数，便于用合成数据验证「新文件里的旧事件不能赢过旧文件里的新事件」。
function chooseLatestRateLimits(candidates) {
  let best = null
  for (const candidate of candidates) {
    if (!candidate || !safeIsoFromMs(candidate.sampledAt)) continue
    if (!best || candidate.sampledAt > best.sampledAt) best = candidate
  }
  if (!best) return null
  return {
    planType: normalizePlanType(best.planType),
    primary: best.primary,
    secondary: best.secondary,
    sampledAt: safeIsoFromMs(best.sampledAt),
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

// Protobuf 64 位 varint 最多占 10 字节（包含负数 int32/int64 的 10 字节补码编码）。
// 第 10 字节仅承载第 64 位（bit 63），故合法值只允许 0x00 或 0x01。
function readVarint(buf, offset) {
  let value = 0n
  let shift = 0n
  let i = offset
  let count = 0
  while (i < buf.length && count < 10) {
    const byte = buf[i]
    i += 1
    count += 1
    if (count === 10 && ((byte & 0x80) !== 0 || byte > 0x01)) return null
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: Number(value), big: value, next: i }
    shift += 7n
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
    const field = Number(key.big >> 3n)
    const wire = Number(key.big & 7n)
    if (!Number.isSafeInteger(field) || field <= 0) return null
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
      if (!len || !Number.isSafeInteger(len.value) || len.value < 0) return null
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
    const resetBytes = pickBytes(quota, 2)
    let resetsAt = null
    if (resetBytes) {
      const stamped = decodeMessage(resetBytes)
      const seconds = stamped && pickField(stamped, 1)
      if (seconds && seconds.kind === 'varint') {
        resetsAt = safeIsoFromUnixSec(seconds.value)
      }
    }
    const fraction = pickField(quota, 1)
    // 仅采信显式存在的 float 比例（保留显式 0.0）；省略 field 1 时无法区分「未提供」与「真 0%」，视为未知
    if (!fraction || fraction.kind !== 'float') continue
    if (!Number.isFinite(fraction.value) || fraction.value < 0 || fraction.value > 1) continue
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

function isModelFresh(model, now) {
  if (!model || !model.resetsAt) return true
  const at = Date.parse(model.resetsAt)
  return !Number.isFinite(at) || at > now
}

function groupPools(models, nowArg) {
  const now = typeof nowArg === 'number' ? nowArg : Date.now()
  const buckets = { gemini: [], gpt: [] }
  for (const model of models) {
    const key = poolOfModel(model.name)
    if (key) buckets[key].push(model)
  }
  const pools = {}
  for (const key of Object.keys(buckets)) {
    const list = buckets[key]
    if (!list.length) continue
    // 优先在未过期的模型里取最低余量，防止单条已过期旧模型污染整池。
    // 余量和重置时刻必须取自同一条记录，不跨模型拼接。
    const fresh = list.filter((m) => isModelFresh(m, now))
    const pool = fresh.length ? fresh : list
    let min = pool[0]
    for (let i = 1; i < pool.length; i += 1) {
      const model = pool[i]
      if (model.remainPct < min.remainPct) {
        min = model
      } else if (model.remainPct === min.remainPct && !min.resetsAt && model.resetsAt) {
        min = model
      }
    }
    pools[key] = { remainPct: min.remainPct, resetsAt: min.resetsAt, models: list.length }
  }
  return Object.keys(pools).length ? pools : null
}

// 按池追踪「过滤前」的原始模型额度签名（[name, remainPct, resetsAt] 排序列表）：
// 仅因时间流逝导致某模型跨过重置点、聚合结果切到另一模型时，IDE 数据并未更新，observedAt 保持不变；
// 同库 WAL 写入或同行无关元数据变化也不会误推进观测时间。
const geminiPoolObs = {}

function poolRawSignature(key, models, fallbackPool) {
  if (Array.isArray(models)) {
    const entries = []
    for (const m of models) {
      if (!m || poolOfModel(m.name) !== key) continue
      entries.push([String(m.name || ''), m.remainPct, m.resetsAt || null])
    }
    if (entries.length) {
      entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]))
      return JSON.stringify(entries)
    }
  }
  return JSON.stringify([[fallbackPool.remainPct, fallbackPool.resetsAt || null]])
}

function observeGeminiPools(pools, models, dbMtime, state, nowFn) {
  const tracker = state || geminiPoolObs
  const now = (nowFn || Date.now)()
  const annotated = {}
  let latestMs = null
  for (const [key, pool] of Object.entries(pools)) {
    const sig = poolRawSignature(key, models, pool)
    const prev = tracker[key]
    let observedAt
    if (!prev) {
      observedAt = typeof dbMtime === 'number' && Number.isFinite(dbMtime) ? dbMtime : now
      tracker[key] = { sig, observedAt }
    } else if (prev.sig !== sig) {
      observedAt = now
      tracker[key] = { sig, observedAt }
    } else {
      observedAt = prev.observedAt
    }
    if (latestMs === null || observedAt > latestMs) latestMs = observedAt
    annotated[key] = {
      remainPct: pool.remainPct,
      resetsAt: pool.resetsAt,
      models: pool.models,
      observedAt: safeIsoFromMs(observedAt),
    }
  }
  return { pools: annotated, snapshotAt: safeIsoFromMs(latestMs) }
}

// 版本哨兵：快照里确实有模型配置段（field 33），却一条额度都解不出来，
// 说明 IDE 换了字段号/结构而不是「没有额度」。宁可显示「契约变了」也不要静默给 0。
function looksLikeFormatDrift(statusFields, models) {
  return Boolean(pickBytes(statusFields, 33)) && !models.length
}

async function fetchGeminiSnapshot() {
  const located = resolveGeminiStateDb()
  if (!located.path) throw new Error(located.error)
  const dbPath = located.path
  const dbMtime = await mtimeOf(dbPath)
  if (dbMtime === null) throw new Error('no-snapshot-file')

  let sqlite
  try {
    sqlite = await import('node:sqlite')
  } catch (err) {
    throw new Error('sqlite-unavailable')
  }

  let raw = null
  let db = null
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
    try {
      db.exec('PRAGMA busy_timeout = 2000')
    } catch (err) {
      /* 某些只读环境不支持设置 PRAGMA，不阻断后续读取 */
    }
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
  const models = extractModelQuotas(status)
  if (looksLikeFormatDrift(status, models)) throw new Error('contract-mismatch')
  const pools = groupPools(models)
  if (!pools) throw new Error('no-quota')
  const observed = observeGeminiPools(pools, models, dbMtime)
  return {
    source: 'antigravity-ide',
    snapshotAt: observed.snapshotAt,
    pools: observed.pools,
  }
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
//   - 不调用 where.exe（避免把当前工作目录纳入搜索），也不把 OpenCode 等无关密钥透传给子进程。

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

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile()
  } catch (err) {
    return false
  }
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

// 仅扫描显式绝对路径的 PATH 条目，明确排除空项、"." 与相对路径，避免 Windows CWD 劫持。
function findAgyInPath(pathEnv, platform, fileExists) {
  const checkFile = fileExists || isRegularFile
  const plat = platform || process.platform
  const sep = plat === 'win32' ? ';' : ':'
  const binName = plat === 'win32' ? 'agy.exe' : 'agy'
  const entries = String(pathEnv || '').split(sep)
  for (const rawEntry of entries) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, '$1')
    if (!dir || dir === '.') continue
    // 在任意平台单测里同时校验 Windows 与 POSIX 绝对路径规则
    const abs = plat === 'win32' ? /^[a-zA-Z]:[\\/]/.test(dir) || dir.startsWith('\\\\') : dir.startsWith('/')
    if (!abs) continue
    // 用目标平台的路径拼接，避免在 POSIX 上把 Windows 绝对路径拼成 C:\Tools/agy.exe
    const candidate = plat === 'win32' ? win32.join(dir, binName) : posix.join(dir, binName)
    if (checkFile(candidate)) return candidate
  }
  return null
}

async function resolveAgyPath() {
  for (const candidate of agyCandidates()) {
    if (candidate && isAbsolute(candidate) && isRegularFile(candidate)) return candidate
  }
  return findAgyInPath(process.env.PATH, process.platform, isRegularFile)
}

const CLI_ENV_ALLOW = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_RUNTIME_DIR',
  'LANG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
])

// 只透传 Antigravity 自己的开关与本地化变量。GEMINI_/GOOGLE_ 前缀曾经整体放行，
// 但宿主机上真存在 GOOGLE_API_KEY 时会被原样带进子进程，与「隔离无关凭证」的承诺不符，
// 因此改成默认拒绝、必要时用 CLI_ENV_EXTRA_ALLOW 精确追加。
const CLI_ENV_PREFIXES = ['LC_', 'AGY_']

// 即使将来有人往允许列表里加前缀，这些名字也永不透传。
const CLI_ENV_DENY = new Set([
  'GOOGLE_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENCODE_GO_API_KEY',
  'OPENCODE_API_KEY',
  'GITHUB_TOKEN',
])

// 构造最小化的 CLI 子进程环境：只透传系统/代理/目录与 Antigravity 相关变量，
// 隔离 OPENCODE_GO_API_KEY、OPENAI_API_KEY 等无关敏感凭证。
function buildCliEnv(baseEnv, workDir) {
  const out = {}
  const src = baseEnv || {}
  for (const [key, val] of Object.entries(src)) {
    if (typeof val !== 'string') continue
    const upper = key.toUpperCase()
    if (CLI_ENV_DENY.has(upper)) continue
    if (CLI_ENV_ALLOW.has(key) || CLI_ENV_ALLOW.has(upper) || CLI_ENV_PREFIXES.some((p) => upper.startsWith(p))) {
      out[key] = val
    }
  }
  out.AGY_LOG_DIR = workDir
  return out
}

function normalizeCliWindow(raw) {
  if (raw === 'weekly') return 'weekly'
  if (raw === '5h') return '5h'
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
    if (Number.isFinite(at) && safeIsoFromMs(at) && new Date(at).getUTCFullYear() > 1970) {
      resetsAt = new Date(at).toISOString()
    }
  }
  return { remainPct, resetsAt, window: normalizeCliWindow(bucket.window) }
}

// 已知的四个桶 ID。按 ID 归类，避免未知分组被塞进 Claude/GPT 池并覆盖真实数值。
const CLI_BUCKETS = {
  'gemini-weekly': { pool: 'gemini', win: 'weekly' },
  'gemini-5h': { pool: 'gemini', win: 'fiveH' },
  '3p-weekly': { pool: 'gpt', win: 'weekly' },
  '3p-5h': { pool: 'gpt', win: 'fiveH' },
}

// 固定本地池标签：绝不透传外部 group.name（可能包含账号或邮箱信息）
const CLI_POOL_LABELS = {
  gemini: 'Gemini',
  gpt: 'Claude / GPT',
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
  const ensure = (key) => {
    if (!pools[key]) pools[key] = { name: CLI_POOL_LABELS[key] || key, weekly: null, fiveH: null }
    return pools[key]
  }
  const accept = (bucket, target, onlyIfMissing) => {
    const value = cliWindowOf(bucket)
    if (!value) return
    const pool = ensure(target.pool)
    if (onlyIfMissing && pool[target.win]) return
    pool[target.win] = value
  }

  let matchedKnownBucket = false
  // 按「池:窗口」记录已出现的已知桶：只要规范已知桶存在（即便禁用或无百分比），就不允许未知桶越权补位
  const seenKnownSlots = new Set()

  // 第一遍：只认四个已知桶 ID，它们的值永远优先
  for (const group of data.groups) {
    if (!group || typeof group !== 'object') continue
    const buckets = Array.isArray(group.buckets) ? group.buckets : []
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue
      const target = CLI_BUCKETS[String(bucket.id || '')]
      if (target) {
        matchedKnownBucket = true
        seenKnownSlots.add(target.pool + ':' + target.win)
        accept(bucket, target, false)
      }
    }
  }
  // 第二遍：未知 ID 只在分组归属明确、window 明确，且对应已知桶完全缺席时补位，
  // 绝不覆盖已有数值，也不替代已明确禁用或无百分比的已知桶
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
      matchedKnownBucket = true
      if (seenKnownSlots.has(groupPool + ':' + win)) continue
      accept(bucket, { pool: groupPool, win }, true)
    }
  }
  if (!Object.keys(pools).length) {
    // 区分「识别到已知桶但当前无可用百分比（禁用 / 仅返回 remaining_amount）」与「桶结构完全对不上」
    const hasBuckets = data.groups.some((g) => g && Array.isArray(g.buckets) && g.buckets.length)
    throw new Error(hasBuckets && !matchedKnownBucket ? 'cli-format-mismatch' : 'cli-no-quota')
  }
  return { source: 'antigravity-cli', pools }
}

function mapCliStatusError(status) {
  const upper = String(status || '').toUpperCase()
  if (upper.includes('TIMEOUT')) return 'cli-timeout'
  if (upper.includes('AUTH') || upper.includes('LOGIN') || upper.includes('UNAUTH')) return 'cli-not-logged-in'
  return 'cli-status-error'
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
        env: buildCliEnv(process.env, workDir),
      },
    )
    let parsed
    try {
      parsed = JSON.parse(String(stdout || '').trim())
    } catch (err) {
      throw new Error('cli-invalid-json')
    }
    if (parsed && parsed.status && parsed.status !== 'SUCCESS') {
      throw new Error(mapCliStatusError(parsed.status))
    }
    return parseCliUsage(parsed)
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch (err) {
      /* 清理失败不影响结果 */
    }
  }
}

// 严格白名单错误码：只允许代码中明确定义的固定错误码与 upstream-NNN，
// 防止任意外部异常消息、路径或账号信息进入响应体。
const KNOWN_ERROR_CODES = new Set([
  'no-key',
  'timeout',
  'response-too-large',
  'stream-aborted',
  'invalid-json',
  'unexpected-payload',
  'empty-usage',
  'no-sessions',
  'no-rate-limits',
  'no-appdata',
  'no-snapshot-file',
  'sqlite-unavailable',
  'read-failed',
  'no-status-row',
  'decode-failed',
  'no-quota',
  'contract-mismatch',
  'cli-not-found',
  'cli-invalid-json',
  'cli-status-error',
  'cli-not-logged-in',
  'cli-no-usage-data',
  'cli-no-quota',
  'cli-format-mismatch',
  'cli-timeout',
  'failed',
])

function errorCode(err) {
  const message = String((err && err.message) || '')
  if (KNOWN_ERROR_CODES.has(message)) return message
  if (/^upstream-[1-5]\d{2}$/.test(message)) return message
  if (err && err.killed) return 'cli-timeout'
  return 'failed'
}

// ---- 缓存与失效控制 ----

function isIsoExpired(iso, now) {
  if (typeof iso !== 'string' || !iso) return false
  const at = Date.parse(iso)
  return Number.isFinite(at) && at <= now
}

function hasExpiredUsage(payload, now) {
  if (!payload || typeof payload !== 'object') return false
  for (const key of ['rolling', 'weekly', 'monthly']) {
    if (payload[key] && isIsoExpired(payload[key].resetsAt, now)) return true
  }
  return false
}

function hasExpiredGeminiCli(payload, now) {
  const pools = payload && payload.pools
  if (!pools || typeof pools !== 'object') return false
  for (const pool of Object.values(pools)) {
    if (!pool || typeof pool !== 'object') continue
    if (pool.fiveH && isIsoExpired(pool.fiveH.resetsAt, now)) return true
    if (pool.weekly && isIsoExpired(pool.weekly.resetsAt, now)) return true
  }
  return false
}

function createCachedLoader(opts) {
  const ttlMs = opts.ttlMs
  const minRefreshMs = opts.minRefreshMs || 0
  const staleRetryMs = opts.staleRetryMs || ttlMs
  const failCooldownMs = opts.failCooldownMs != null ? opts.failCooldownMs : minRefreshMs
  const isExpired = opts.isExpired || null
  const loader = opts.loader
  const nowFn = opts.nowFn || Date.now
  const cache = { at: 0, payload: null }
  let lastAttemptAt = 0
  let lastError = null
  let inflight = null

  return async function load(force) {
    const now = nowFn()
    if (!inflight && cache.payload !== null) {
      const age = now - cache.at
      const forceBypass = force === true && age >= minRefreshMs
      const staleBypass = !!(isExpired && age >= staleRetryMs && isExpired(cache.payload, now))
      if (!forceBypass && !staleBypass && age < ttlMs) {
        return { at: cache.at, payload: cache.payload }
      }
    }
    if (!inflight) {
      // 上游失败后在冷却期内复用失败结果，避免强刷或过期重试在短时间内反复打爆上游
      if (lastError !== null && now - lastAttemptAt < failCooldownMs) {
        throw lastError
      }
      inflight = Promise.resolve()
        .then(() => loader())
        .then((payload) => {
          cache.payload = payload
          cache.at = nowFn()
          lastAttemptAt = cache.at
          lastError = null
          return payload
        })
        .catch((err) => {
          lastAttemptAt = nowFn()
          lastError = err
          throw err
        })
        .finally(() => {
          inflight = null
        })
    }
    await inflight
    return { at: cache.at, payload: cache.payload }
  }
}

const loadUsage = createCachedLoader({
  ttlMs: USAGE_CACHE_MS,
  minRefreshMs: 5 * 1000,
  staleRetryMs: 15 * 1000,
  failCooldownMs: 5 * 1000,
  isExpired: hasExpiredUsage,
  loader: fetchUsage,
})
const loadActivity = createCachedLoader({
  ttlMs: ACTIVITY_CACHE_MS,
  minRefreshMs: 3 * 1000,
  failCooldownMs: 3 * 1000,
  loader: fetchActivity,
})
const loadCodex = createCachedLoader({
  ttlMs: CODEX_CACHE_MS,
  minRefreshMs: 3 * 1000,
  failCooldownMs: 3 * 1000,
  loader: fetchCodexLimits,
})
const loadGeminiSnapshot = createCachedLoader({
  ttlMs: GEMINI_CACHE_MS,
  minRefreshMs: 3 * 1000,
  failCooldownMs: 3 * 1000,
  loader: fetchGeminiSnapshot,
})
const loadGeminiCli = createCachedLoader({
  ttlMs: GEMINI_CLI_CACHE_MS,
  minRefreshMs: 15 * 1000,
  staleRetryMs: 60 * 1000,
  failCooldownMs: 15 * 1000,
  isExpired: hasExpiredGeminiCli,
  loader: fetchGeminiCli,
})

// ---- 路由 ----

function isForceRequest(req) {
  if (req && req.method && req.method !== 'GET') return false
  const headers = req && req.headers
  if (headers && String(headers['x-quota-force'] || '') === '1') return true
  const url = String((req && req.url) || '')
  const q = url.indexOf('?')
  if (q < 0) return false
  return new URLSearchParams(url.slice(q + 1)).get('force') === '1'
}

// 只接受同源页面（或直接打开/地址栏访问，sec-fetch-site: none）发起的请求。
// 路由本身不带鉴权，任何本机页面都能 fetch；加上这条以后，外部站点即使猜到路径也读不到，
// 更不能借 ?force=1 反复触发起 CLI 子进程。
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none'])

function isCrossSiteRequest(req) {
  const headers = req && req.headers
  if (!headers) return false
  const raw = headers['sec-fetch-site']
  if (raw === undefined || raw === null) return false
  return !ALLOWED_FETCH_SITES.has(String(raw).trim().toLowerCase())
}

function sendJson(req, res, body) {
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  if (req && req.method === 'HEAD') {
    res.end()
    return
  }
  res.end(JSON.stringify(body))
}

function createRouteHandler(load) {
  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405
      res.setHeader('allow', 'GET, HEAD')
      sendJson(req, res, {})
      return
    }
    if (isCrossSiteRequest(req)) {
      res.statusCode = 403
      sendJson(req, res, { ok: false, error: 'cross-site' })
      return
    }
    // HEAD 仅做路由存活探测，不触发冷缓存加载或拉起外部 CLI
    if (req.method === 'HEAD') {
      res.statusCode = 204
      res.setHeader('cache-control', 'no-store')
      res.end()
      return
    }
    try {
      const cache = await load(isForceRequest(req))
      sendJson(req, res, { ok: true, fetchedAt: cache.at, data: cache.payload })
    } catch (err) {
      sendJson(req, res, { ok: false, error: errorCode(err) })
    }
  }
}

function registerCachedRoute(ctx, path, load) {
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path,
      handler: createRouteHandler(load),
    }),
  )
}

export function apply(ctx) {
  registerCachedRoute(ctx, USAGE_ROUTE, loadUsage)
  registerCachedRoute(ctx, ACTIVITY_ROUTE, loadActivity)
  registerCachedRoute(ctx, CODEX_ROUTE, loadCodex)
  registerCachedRoute(ctx, GEMINI_ROUTE, loadGeminiSnapshot)
  registerCachedRoute(ctx, GEMINI_CLI_ROUTE, loadGeminiCli)
}

export const __test__ = {
  pickWindow,
  parseYamlScalar,
  parseApiKeyFromYaml,
  requestJson,
  normalizePlanType,
  normalizeWindow,
  eventTimeOf,
  extractLastRateLimits,
  readLastRateLimitsFromFile,
  listRollouts,
  fetchCodexLimitsFromDir,
  chooseLatestRateLimits,
  readVarint,
  decodeMessage,
  decodeUserStatus,
  extractModelQuotas,
  looksLikeFormatDrift,
  groupPools,
  observeGeminiPools,
  findAgyInPath,
  buildCliEnv,
  cliWindowOf,
  parseCliUsage,
  mapCliStatusError,
  errorCode,
  hasExpiredUsage,
  hasExpiredGeminiCli,
  createCachedLoader,
  isForceRequest,
  isCrossSiteRequest,
  sendJson,
  createRouteHandler,
}
