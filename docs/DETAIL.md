# 多订阅 AI 额度与重置监控

右上角可折叠悬浮胶囊，帮你判断「现在该用哪家订阅」，并在收到限流后快速对齐状态。

## 数据来源（v1.2）

| 订阅 | 数据来源 | 精度 |
|------|----------|------|
| **OpenCode Go** | 官方用量接口 `GET /inference/go/v1/usage`，由插件 Host 半在本机取回后同源转发给页面 | **实时**：5 小时滚动窗口、本周、本月三档，各带真实「已用百分比」与「重置时刻」 |
| **ChatGPT Plus** | Codex 每轮结束时写进 `~/.codex/sessions/**/rollout-*.jsonl` 的 `rate_limits` 服务端快照 | **接近实时**：5 小时窗口与周窗口的 `used_percent` / `resets_at` 均为服务端原值，随最后一次 Codex 使用更新 |
| **Gemini AI Pro** | 官方 `agy` CLI 的 `/usage`（两池 × 两窗口），CLI 不可用时读 Antigravity IDE 的本地快照 | **官方 CLI 快照**：周额度与 5 小时额度都是原值，最多缓存 10 分钟；IDE 快照会滞后数小时 |

### ChatGPT Plus 的真实额度从哪来

Codex 在每轮对话结束时会把服务端返回的限流信息写进会话记录：

```json
{"rate_limits":{"limit_id":"codex","primary":{"used_percent":48.0,"window_minutes":300,"resets_at":1795977542},
 "secondary":{"used_percent":23.0,"window_minutes":10080,"resets_at":1796543704},"plan_type":"plus"}}
```

`primary` 是 5 小时窗口（`window_minutes: 300`），`secondary` 是周窗口（10080 分钟）。

### 半自动窗口

- Host 每 20 秒（页面每 60 秒轮询）检查上述会话库的修改时间；检测到**新的**活动、且当前没有进行中的窗口时，把窗口起点设为那次活动的时间。
- 空闲时这些文件不会被动写入（实测 100 秒内零变化），所以不会凭空重置倒计时。
- 卡片上会显示「最近活动 01:14 · Codex 会话库 · 自动计时」，点「改手动」可关闭自动计时。

- OpenCode 的密钥只在 Host 进程内使用，**不会**出现在页面、日志或任何输出里。
- 页面每 60 秒自动向 Host 拉一次，Host 缓存 60 秒；也可点卡片上的「刷新」立即取数。
- 官方接口不可用（无密钥 / 网络异常）时，OpenCode 卡片自动退回手动校准模式，并显示失败原因。

> **注意**：OpenCode Go 是实时接口；Gemini 是官方 CLI 快照（10 分钟缓存，过期窗口标「待确认」）；ChatGPT Plus 是 Codex 会话里的服务端采样，只在有 Codex 活动时更新。三类数据都会带各自的采样/抓取时刻，不会假装实时。

### CLI 解析与回退规则（v1.9.3）

- 只认四个已知桶 ID：`gemini-weekly`、`gemini-5h`、`3p-weekly`、`3p-5h`。未知分组不会落进 Claude/GPT 池。
- 未知 ID 只在「分组名能确定是 Gemini 或 Claude/GPT」且 `window` 明确、且该窗口**还没有已知桶**时补位；已有已知桶的窗口不会被后来的未知桶覆盖。
- `remaining_fraction` 必须是 `number` 类型：布尔、`[]`、`" "`、字符串数字、`null`/缺失一律视为「无数据」；有限性检查通过后在 `0~1` 范围内的值才采用，真正的 `0` 会保留（`disabled: true` 同样视为无数据）。
- 每个窗口先判有效期（`reset_time` 已过即为过期），再按 CLI → IDE 快照 → 手动的顺序取第一个有效值；都过期就标「待确认」。
- 手动窗口同样带重置时刻：校准过的手动值一旦过了它记录的重置时间也会标「待确认」，不再以 100% 参与汇总；用户只填百分比、没有重置时刻时按「未过期」处理。
- 在已经过期的窗口上重新拖动滑杆时，会清掉那条已过期的重置时刻（仍有效的保留），新值立刻生效，不会刚填完就显示「待确认」。
- 卡片汇总只统计有效窗口，并且**剩余比例与限流状态分开聚合**：百分比取有效窗口里的最低值用于进度显示，只要任一有效窗口被标记 `rate-limited` 就报「限流中」。
- 手动校准各自记录 `*CalibratedAt`（校准时刻）与 `*At`（重置时刻），只拿校准时刻和采样时刻比大小，手动值不会被旧读数盖掉。
- 路由只返回预定义错误码（`cli-not-found`、`cli-invalid-json`、`cli-timeout`、`failed` 等），不把子进程 stderr 原样送到页面；CLI 每次运行使用独立临时目录，结束后整目录删除。
- 发版一致性：`node scripts/release-check.mjs --strict` 会检查「源码版本 = 索引版本」，`--registry` 再加查 npm 是否可安装；索引落后时该命令退出码为 1。

### 数据新鲜度规则（v1.9.4）

- **Codex 采样按事件时间排序**：每个会话文件取最后一条 `rate_limits`，但跨文件比较的是记录自带的 `timestamp`（`record.timestamp` 或 `record.payload.timestamp`），不是文件修改时间。文件 mtime 会因后续追加普通消息而前移，拿它排序会把旧额度事件当成最新采样；只有记录没有时间戳时才退回 mtime。
- `sampledAt` 也用这个事件时间，面板上的「采样」时刻等于额度真正被读到的时刻。
- **Gemini 池的最低值与其重置时刻同源**：先选 `remainPct` 最小的那条模型记录，`resetsAt` 取同一条，不再出现「4% 配 01:00（另一个模型的重置）」这种拼接值。
- **OpenCode 缓存行跨过重置点即失效**：Host 缓存 60 秒，重置瞬间可能还留着重置前抓的响应；这种行的 `resetsAt` 已过，前端标 `stale`，既不参与最低值计算，也不会继续报「限流中」，重置后由下一次轮询刷新。

## 界面

- **折叠态（胶囊）**：三家订阅的状态色点、OpenCode Go 的剩余百分比（取三个窗口里最低的那档）、带订阅名的最近重置倒计时。
- **展开态**：三张订阅卡片。OpenCode 卡片显示三行真实水位；ChatGPT Plus 卡片显示 Codex 采样的 5 小时/周额度；Gemini 卡片按「Gemini 池 / Claude·GPT 池 × 5 小时/周」四行显示，并标注来源（官方 CLI / IDE 缓存）。
- 点击胶囊展开，点击面板外或按 `Esc` 收起；底部可切换「右上 / 右下」停靠位置。

## 状态说明

| 状态 | 含义 | 颜色 |
|------|------|------|
| 未校准 | 还没有额度数据，不猜测 | 灰 |
| 正常 | 剩余 > 40% | 绿 |
| 注意 | 20% ~ 40%，建议适度分流 | 琥珀 |
| 偏低 | < 20% | 红 |
| 限流中 | 官方窗口 `status` 为 `rate-limited`，或你点了「我收到限流」 | 红 |
| 待确认 | 5 小时窗口已走完，需要到官方用量页核实 | 灰 |

**额度与时间是两个独立的量**：窗口倒计时不会自动变成额度百分比。窗口走完只代表本地时间到了，不代表平台额度已恢复。

## 怎么用

1. **OpenCode**：无需操作，自动刷新；想立刻取数就点「刷新」。
2. **校准额度**（ChatGPT / Gemini，或 OpenCode 接口离线时）：拖动额度条下方的滑杆，精度 1%（聚焦后按方向键可逐 1% 微调）；`100% / 75% / 50% / 25% / 10%` 是快捷预设。
3. **收到限流提示**：点「我收到限流」，界面进入「限流中」并给出预计恢复时刻；恢复后点「解除限流标记」。
4. **重开窗口**：点「重开 5h 窗口」把本地倒计时从现在重新算。
5. **清除**：点「清除」清掉该订阅的全部本地校准与计时，回到「未校准」。

当某家处于「注意 / 偏低 / 限流中」，而另一家为「正常」时，后者会标上「可分流」，提示把复杂推理或长文本任务转过去。

## 官方用量页

每张卡片底部有直达链接：OpenCode 控制台、ChatGPT 网页端、Gemini 用量页。

## 架构

- `index.js`（Host 半）：`inject: ['webServer']`，注册 `GET /quota-monitor/usage`，用 `node:https` 请求上游，读 `process.env.OPENCODE_GO_API_KEY` 或 `~/.dsh/.credentials.yaml` 取密钥，返回 `{ ok, fetchedAt, data }`。
- `client.js`（Client 半）：挂在 `shell.overlay` 的悬浮胶囊与面板，`fetch('/quota-monitor/usage')` 同源取数。
- `cordis.patch.yml`：把插件作为一行插入 profile 的插件树。

## 隐私

- 额度与计时状态只保存在本机浏览器的 localStorage。
- 密钥只在 Host 进程内存中使用，不写日志、不回传页面。
- 不读取、不展示任何 Token / Cookie 或凭证文件内容。

## 数据来源（2026-11-30 更新，当前实现）

| 订阅 | 5 小时 | 周 / 月 | 来源与精度 |
|------|--------|---------|-----------|
| OpenCode Go | 官方实时 | 周、月均实时 | `GET /quota-monitor/usage`，上游 `opencode.ai/.../go/v1/usage` |
| ChatGPT Plus | 官方快照 | 周额度快照 | `GET /quota-monitor/codex`，读 `~/.codex/sessions/**/rollout-*.jsonl` 里的 `rate_limits` |
| Gemini AI Pro | 官方 CLI | 官方 CLI | `GET /quota-monitor/gemini-cli`（首选）→ `GET /quota-monitor/gemini`（IDE 缓存兜底）→ 手动校准 |

Gemini 这条路由只做只读解码：`state.vscdb` 的 `ItemTable` 里 key 为
`antigravityUnifiedStateSync.userStatus`，值是「base64 → protobuf 信封 → 内层 base64 → UserStatus」，
其中 `UserStatus.33` 是模型配置列表，每项的 `.15` 带 `float32` 剩余比例与重置时间戳。
Host 按模型名前缀分成 Gemini 池与 Claude/GPT 池，取各池最差值；结果缓存 30 秒，
同一信封里的账号名与邮箱不读、不外传。该快照只在 IDE 打开并同步时更新，
所以界面上标「IDE 缓存」，重置时刻已过期的记录会自动退回手动校准值。

### Gemini 周额度与离线刷新（2026-11-30 已接通）

官方 Antigravity CLI 的 `/usage` 已在本机实测通过，**Gemini 两个池的周额度与 5 小时额度都改为自动读取**。

```
agy -p "/usage" --output-format json --print-timeout 60s --log-file <临时文件>
```

返回 `command.data.groups[].buckets[]`，每桶带 `window`(`weekly`/`5h`)、`remaining_fraction`、`reset_time`。
本机实测（v1.5.20）：Gemini 池周剩 92.7%（2026-12-06 07:44:40Z 重置）、5 小时剩 77.3%（18:30:49Z 重置）；
Claude/GPT 池两项均 100%，`reset_time` 为 1970-01-01（表示未使用，界面显示「重置时间未知」而不是已过期）。

实现要点：

- CLI 路径按 `AGY_CLI_PATH` → 协作中枢 `bin/agy.exe` → `~/.local/bin` → `~/bin` → `PATH` 顺序查找；
- `--log-file` 必须指向临时目录：CLI 默认往 `~/.gemini/antigravity-cli/log` 写，权限不足会直接退出；
- 一次调用约 5 秒（会拉起本地语言服务器），因此 Host 侧缓存 10 分钟，不跟页面的 60 秒轮询；
- **需要本机先交互式登录过一次 `agy`**，否则返回 `You are not logged into Antigravity`，此时路由回落 IDE 快照；
- 优先级：官方 CLI > IDE 快照 > 手动校准；用户在校准后手动改过的值仍然覆盖自动读数（带时间戳比较）。

已排除：读取 `AppData\Roaming\Antigravity\credential-user-scope`（加密）、逆向 `v1internal` 端点（第一方 OAuth，会触发 TOS_VIOLATION）、常驻 CDP 调试端口。

## 路由一览

| 路由 | 缓存 | 说明 |
|------|------|------|
| `GET /quota-monitor/usage` | 60s | OpenCode Go 三个窗口 |
| `GET /quota-monitor/codex` | 20s | ChatGPT Plus 两窗口 |
| `GET /quota-monitor/gemini` | 30s | Gemini 两池的 5 小时快照（IDE 本地库解码） |
| `GET /quota-monitor/gemini-cli` | 10min | Gemini 两池的周 + 5 小时额度（官方 CLI `agy -p "/usage"`） |
| `GET /quota-monitor/activity` | 20s | 两家客户端最近一次活动时间（半自动起窗口） |

五条路由都只在本机回环可达，返回 `{ ok, fetchedAt, data }` 或 `{ ok:false, error }`；错误码是固定短名，不含路径与凭证。

`HEAD` 请求在拿到第一份数据之前直接回 `204`，不会为了响应头部去抓取额度；缓存热了以后 `HEAD` 与 `GET` 共用同一份缓存。除 `GET`/`HEAD` 外的其余方法回 `405`。

## 测试

```bash
npm test   # = node --test test/host.test.mjs test/client.test.mjs
```

- `test/host.test.mjs`：五条路由注册、`HEAD` 冷缓存短路、非 GET/HEAD 回 405、Codex 按额度事件时间选快照并回退 mtime、Gemini 池的最低余量与重置时刻配对、CLI 窗口类型与边界、未知分桶不污染 Claude/GPT 池、错误码白名单。
- `test/client.test.mjs`：缓存行跨过重置点标为过期、汇总忽略过期行、全部过期判「待确认」、限流标记独立聚合、CLI → IDE → 手动回退、双源过期保留 `stale` 线索、重新校准清掉过期重置时刻、旧数据字段迁移。

两份测试都不依赖外部服务：宿主测试用假 `ctx`（只实现 `webServer.register`、`effect`、`logger`），客户端测试把纯函数段用 `new Function` 切出来跑。`node --check` 与 `git diff --check` 也应保持干净。
