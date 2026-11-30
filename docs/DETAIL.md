# 多订阅 AI 额度与重置监控

右上角可折叠悬浮胶囊，帮你判断「现在该用哪家订阅」，并在收到限流后快速对齐状态。

## 数据来源（当前实现）

| 订阅 | 5 小时 | 周 / 月 | 来源与精度 |
|------|--------|---------|-----------|
| **OpenCode Go** | 官方实时 | 周、月均实时 | `GET /quota-monitor/usage`，上游 `opencode.ai/.../go/v1/usage`（Host 进程带密钥请求，密钥不出进程） |
| **ChatGPT Plus** | 官方快照 | 周额度快照 | `GET /quota-monitor/codex`，读 `~/.codex/sessions/**/rollout-*.jsonl` 的服务端 `rate_limits` |
| **Gemini AI Pro** | 官方 CLI | 官方 CLI | `GET /quota-monitor/gemini-cli`（首选）→ `GET /quota-monitor/gemini`（IDE 缓存兜底）→ 手动校准 |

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

### 契约哨兵与请求来源校验（v1.9.6）

- **两份逆向契约都有金标样本**：`test/fixtures/userstatus.b64`（信封 → `UserStatus.33` → `ClientModelConfig.1/.15`）与 `test/fixtures/agy-usage.json`（`command.data.groups[].buckets[]` 四个桶 ID）。`test/contract.test.mjs` 断言解出的模型名、余量、重置时刻，上游改字段号或桶名会先让测试红。
- **运行期也留了哨兵**：`looksLikeFormatDrift()` 发现「有 field 33 却一条额度都解不出来」时报 `contract-mismatch`；`agy` 输出里有分组/桶却一个已知 ID 都对不上时报 `cli-format-mismatch`。两者都显示成明确错误码，而不是静默给 0。
- **跨站拒绝**：路由不带鉴权，但会读 `Sec-Fetch-Site`，`cross-site`/`same-site` 一律 403，且不触发加载；只有 `same-origin`、`none`（直接打开）与缺失该头的本机请求放行。这样外部页面即使猜到路径，也不能拿 `?force=1` 每 15 秒拉起一次 CLI 子进程。
- **子进程环境收敛**：只放行 `PATH`/`TEMP`/`LC_*`/`AGY_*` 等，`GEMINI_`/`GOOGLE_` 前缀不再整体放行；另有 `CLI_ENV_DENY` 兜底，`GOOGLE_API_KEY`、`GEMINI_API_KEY`、`GOOGLE_APPLICATION_CREDENTIALS`、`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`GITHUB_TOKEN` 永不透传。
- **扫描有上限**：`listRollouts` 跳过符号链接、只收普通文件，最多 400 个会话文件；`fetchCodexLimitsFromDir` 跳过超过 64 MiB 的文件。
- **按 mtime 排序后再截断**：候选文件先 `stat` 并按 mtime 倒序排，再取前 400 个，避免会话总数超过上限后就漏掉最近更新的那一个；目录枚举本身另设 4000 个条目的预算（按看过的目录项计，不只按收集到的 jsonl 计），防止塞满子目录的极端结构无限展开。
- **CLI 桶的禁用与补位**：出现的已知桶 ID 即视为「该槽位已被上游认领」，即使它被禁用或只返回 `remaining_amount`，同窗口的未知桶也不得越权补位；这种情况报 `cli-no-quota`，只有结构完全对不上才报 `cli-format-mismatch`。
- **平台相关的拼接**：`findAgyInPath` 用 `win32.join` / `posix.join` 按目标平台拼候选路径，POSIX 宿主上跑 Windows 用例也能通过。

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

- `index.js`（Host 半）：`inject: ['webServer']`，注册五条本机只读路由（详见下文「路由一览」），读 `process.env.OPENCODE_GO_API_KEY` 或 `~/.dsh/.credentials.yaml` 取密钥，统一做并发去重、过期缓存失效与短冷却强制刷新，返回 `{ ok, fetchedAt, data }`。
- `client.js`（Client 半）：挂在 `shell.overlay` 的悬浮胶囊与面板，同源轮询上述只读路由。
- `cordis.patch.yml`：把插件作为一行插入 profile 的插件树。

## 隐私

- 额度与计时状态只保存在本机浏览器的 localStorage。
- 密钥只在 Host 进程内存中使用，不写日志、不回传页面。
- 不读取、不展示任何 Token / Cookie 或凭证文件内容。

## Gemini 本地解析细节

Gemini IDE 快照路由只做只读解码：`state.vscdb` 的 `ItemTable` 里 key 为
`antigravityUnifiedStateSync.userStatus`，值是「base64 → protobuf 信封 → 内层 base64 → UserStatus」，
其中 `UserStatus.33` 是模型配置列表，每项的 `.15` 带显式 `float32` 剩余比例与重置时间戳（省略比例字段时不猜测为 `0%`，按未知跳过）。
Host 按模型名前缀分成 Gemini 池与 Claude/GPT 池，优先在未过期模型里取各池最差值并保留同条记录的重置时刻；结果缓存 30 秒，
同一信封里的账号名与邮箱不读、不外传。本地观测时间按池追踪解码后的额度字段（`remainPct` 与 `resetsAt`），仅在对应池的额度实际变化时推进（不受同库 WAL 或同行非额度元数据变化干扰），界面上标「IDE 缓存」，重置时刻已过期的记录不再参与汇总。

### Gemini 官方 CLI 周额度与离线刷新

官方 Antigravity CLI 的 `/usage` 已在本机实测通过，**Gemini 两个池的周额度与 5 小时额度都改为自动读取**。

```
agy -p "/usage" --output-format json --print-timeout 60s --log-file <临时文件>
```

返回 `command.data.groups[].buckets[]`，每桶带 `window`(`weekly`/`5h`)、`remaining_fraction`、`reset_time`。
本机实测（v1.5.20）：Gemini 池周剩 92.7%（2026-12-06 07:44:40Z 重置）、5 小时剩 77.3%（18:30:49Z 重置）；
Claude/GPT 池两项均 100%，`reset_time` 为 1970-01-01（表示未使用，界面显示「重置时间未知」而不是已过期）。

实现要点：

- CLI 路径按 `AGY_CLI_PATH` → `~/.dsh/quota-monitor.json` 的 `agyPath` → `~/.local/bin` → `~/bin` → `%LOCALAPPDATA%\agy\bin\agy.exe` / `%LOCALAPPDATA%\Programs\agy\agy.exe` → 显式绝对路径的 `PATH` 条目（排除当前工作目录与相对路径，Windows 仅匹配 `.exe`）顺序查找；子进程仅接收白名单环境变量，不继承 `OPENCODE_GO_API_KEY` 等无关密钥；
- `--log-file` 必须指向临时目录：CLI 默认往 `~/.gemini/antigravity-cli/log` 写，权限不足会直接退出；
- 一次调用约 5 秒（会拉起本地语言服务器），因此 Host 侧缓存 10 分钟（有窗口跨过重置点时缩短到 60 秒后重拉，手动刷新受 15 秒冷却保护）；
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

`HEAD` 只做存活探测，`204` 直接结束，不加载冷缓存、也不拉起 `agy`；除 `GET`/`HEAD` 外的方法回 `405` 并带 `allow: GET, HEAD`。需要绕过缓存时用 `GET ...?force=1` 或请求头 `x-quota-force: 1`，强制刷新受 15 秒冷却保护。

## 测试

```bash
npm test   # = node --test test/*.test.mjs
```

- `test/host.test.mjs`（25 条）：响应脱敏（CLI 分组名、桶窗口、状态、`resetsAt`、`planType` 不外泄原始文本）、凭证 YAML 解析边界、`requestJson` 流中断、`normalizeWindow` 类型、过期时间戳、反向尾扫跨块与 UTF-8、**尾扫预算**（闲聊超过预算时保留上一条有效额度、待扫区间续扫、分割写入补全、读取失败不缓存为永久 null、跨第 6 个文件找最新）、protobuf 解码与浮点边界、池的余量与重置配对、`observeGeminiPools` 观测时间、`agy` 路径（含目标平台拼接）与子进程环境白名单 + 凭证拒绝名单、缓存加载器单飞与失败冷却、**HEAD 不触发冷加载**、**跨站 403 且不加载**、**mtime 排序先于 400 文件截断**（日期目录从新到旧、扁平目录里名字排最后但最新）、**枚举预算按目录项计**、模块注册容错。
- `test/client.test.mjs`（9 条）：徽章显隐、剩余时长格式、过期窗口汇总与限流聚合、校准清理、CLI→IDE 回退、Gemini 状态序列（full → error → partial → full）不复活旧手动值、按池观测时间让新校准胜出、单窗口窗口过期不上聚合。
- `test/contract.test.mjs`（9 条）：UserStatus 金标样本、两池配对、契约漂移哨兵、`agy` 四桶样本（1970 归一为 null）、已知桶禁用或只有 `remaining_amount` 判 `cli-no-quota`、已知桶占位时未知桶不越权补位、桶名与 window 全改判 `cli-format-mismatch`、缺 groups 报 `cli-no-usage-data`、`cliWindowOf` 边界（真 0 保留）。

三份测试都不依赖外部服务，也不需要真实的订阅或 CLI：宿主测试注入假的 `ctx` 与临时目录，客户端测试用 `new Function` 切出纯函数段，契约测试只读合成样本。当前 **43/43 通过**，`node --check` 与 `git diff --check` 保持干净。CI（`.github/workflows/test.yml`）在 Ubuntu / Windows × Node 22 / 24 上矩阵执行 `npm test` 与索引一致性检查。

## 分支约定

- `main`：随时可装的版本，`plugin_manager` 与 npm 都以它为准。
- `test/1.9.6-review-fixes`：1.9.6 修复的评审分支（`5742b1c` Codex 会话 mtime 排序 + CLI 无额度区分，`f2d3d86` 未知桶不越权补位），已快进合并进 `main`，分支保留备查与回滚：回滚用 `git revert 18a9a92 f2d3d86 5742b1c`，或直接切回 `203208a` 的发布态。
