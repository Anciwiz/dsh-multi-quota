# dsh-multi-quota

[![npm](https://img.shields.io/npm/v/dsh-multi-quota?color=2f81f7)](https://www.npmjs.com/package/dsh-multi-quota)
[![license](https://img.shields.io/badge/license-MIT-3fb950)](LICENSE)
[![dsh](https://img.shields.io/badge/DeepSeek%20Harness-%E2%89%A50.2.2--rc.5-8b5cf6)](https://github.com/deepseek-ai)

给 [DeepSeek Harness](https://github.com/deepseek-ai) 用的**多订阅额度看板**：在界面右上角挂一个可折叠的悬浮胶囊，点开就能同时看到 OpenCode Go、ChatGPT Plus、Gemini AI Pro 三家的剩余额度和重置时间。

全中文、纯本地只读、不带任何遥测。密钥与凭证只在 Host 进程里用一次，不写日志、不回传页面。

**中文** · [English](README.en.md) · [实现细节](docs/DETAIL.md)

![界面预览](docs/preview.png)

## 为什么需要它

三家订阅的额度分散在三套完全不同的地方：OpenCode 有官方接口，ChatGPT 只在会话日志里留快照，Gemini 得靠本地 CLI 或 IDE 缓存。各自都要点进网页、翻设置、算时间，很容易在同一小时内把某个 5 小时窗口用穿。

这个插件把三家的读数收进同一个面板，并且把「**额度水位**」和「**窗口剩余时间**」当成两个独立的量——不会拿旧百分比冒充当前额度，也不会拿倒计时暗示额度还够。

## 能读到什么

| 订阅 | 5 小时窗口 | 周 / 月窗口 | 数据来源 | 新鲜度 |
|---|---|---|---|---|
| **OpenCode Go** | 实时 | 周、月均实时 | 官方用量接口 `/inference/go/v1/usage`，Host 进程带密钥请求 | 60 秒 |
| **ChatGPT Plus** | 采样 | 周采样 | 本机 Codex 会话日志里的服务端 `rate_limits` | 有新活动才更新 |
| **Gemini AI Pro** | 官方 CLI | 官方 CLI | Antigravity CLI `agy -p "/usage"`，两池分开算 | 10 分钟缓存 |

Gemini 有三级来源：**官方 CLI → IDE 本地快照 → 手动校准**。CLI 没登录或不可用时自动退到 IDE 快照（`state.vscdb` 里 protobuf 解码出来的 5 小时剩余比例），两者都过期就显示「待确认」，等你点「校准」补一次。

## 界面

- **折叠态**：三家状态点 + 各订阅剩余百分比 + 距最近一次重置的倒计时。
- **展开态**：一张卡片一个订阅，卡内按窗口列进度条、剩余百分比和重置时刻（当天显示 `HH:mm`，跨天补 `月/日`）。
- **来源徽章**：`官方`（OpenCode 接口）、`官方 CLI` / `IDE 缓存`（Gemini）、`Codex 采样`（ChatGPT），一眼看出这个数字有多新。
- **三色阈值**：`>40%` 绿、`20%~40%` 琥珀（提示分流）、`<20%` 或限流中 红。
- **手动校准**：滑杆 1% 精度，手动值会盖过自动读数；Gemini 分池支持逐池逐窗口校准与「归位 100%」。
- **刷新**：每 60 秒自动轮询；卡片右下角「刷新」带强制刷新标记，但有 15 秒冷却，避免反复拉起 CLI。

## 安装

**方式一：插件索引（推荐）**

「插件 → 发现 → 添加索引源」，填入：

```
https://raw.githubusercontent.com/Anciwiz/dsh-multi-quota/main/market/index.json
```

之后在「发现」里搜 `多订阅额度` 直接安装。

**方式二：npm**

```
插件 → 添加插件 → 填包名：dsh-multi-quota
```

**方式三：本地目录 / Git**

```
插件 → 添加插件 → 本地目录 → 选中本仓库根目录
插件 → 添加插件 → git+https://github.com/Anciwiz/dsh-multi-quota.git#v1.9.5
```

装完若面板没出现，按 `Ctrl+Shift+R` 硬刷新页面加载新的客户端 bundle。

## 配置

| 配置项 | 说明 |
|---|---|
| `OPENCODE_GO_API_KEY` | OpenCode Go 密钥。不填时从 `~/.dsh/.credentials.yaml` 读取 |
| `AGY_CLI_PATH` | Antigravity CLI 路径。不填时按 `~/.dsh/quota-monitor.json` 的 `agyPath` → `~/.local/bin/agy` → `~/bin/agy` → `%LOCALAPPDATA%\agy\bin\agy.exe` → `PATH` 顺序查找 |
| `~/.dsh/quota-monitor.json` | 可选，形如 `{ "agyPath": "C:\\path\\to\\agy.exe" }` |

`agy` 需要先在本机**交互式登录过一次**，`/usage` 才会返回数据；没登录时日志里是 `You are not logged into Antigravity`，插件会自动回落 IDE 快照。

## 工作原理

Host 侧注册五条只读路由，Client 侧用相对路径同源取数：

| 路由 | 缓存 | 内容 |
|---|---|---|
| `GET /quota-monitor/usage` | 60s | OpenCode Go 的 5 小时 / 周 / 月 |
| `GET /quota-monitor/codex` | 20s | ChatGPT Plus 的双窗口 + 采样时间 |
| `GET /quota-monitor/gemini` | 30s | Gemini 两池的 IDE 快照（含每池观测时间） |
| `GET /quota-monitor/gemini-cli` | 10min | Gemini 两池的周 + 5 小时（官方 CLI） |
| `GET /quota-monitor/activity` | 20s | 两家客户端最近活动时间（半自动起窗口用） |

几条固定规则：

- `HEAD` 只做存活探测，回 `204`，不加载缓存也不拉起 CLI；其余方法回 `405`。
- 需要绕过缓存用 `?force=1` 或请求头 `x-quota-force: 1`，同样受 15 秒冷却约束。
- 缓存里的窗口一旦跨过 `resetsAt` 就判定过期：不参与「最低值」和「是否限流」的汇总，只显示「待确认」。
- 失败不吞：错误码是固定短名（如 `cli-timeout`、`no-status-row`），不回传路径与凭证。

## 隐私与只读

- 所有本地文件只在 Host 进程内解析，不写日志、不落盘、不回传页面。
- 不读取、不展示任何 Token / Cookie / 账号名 / 邮箱。Gemini 的 `state.vscdb` 信封里同层确实带着账号名和邮箱，插件只解 `QuotaInfo` 字段，其余跳过。
- 请求只发往官方用量接口与本地 CLI，不经过第三方中转。
- 路由只监听本机回环，页面同源取数；跨站读取被 CORS 挡掉。另外 Host 会检查 `Sec-Fetch-Site`，跨站请求直接回 403，外部页面连 `?force=1` 反复拉起本地 CLI 的门都没有。
- 拉起 `agy` 子进程时按白名单重建环境变量，`GOOGLE_API_KEY`、`GEMINI_API_KEY`、`OPENAI_API_KEY` 这类凭证即使命中允许的前缀也不会透传。
- Codex 会话扫描不跟随符号链接，并有文件数与单文件大小上限（400 个 / 64 MiB），伪造的大文件或链接不会拖死面板。

## 已知限制

- **Windows 优先**：路径查找与 `where.exe` 按 Windows 写的，macOS / Linux 已兼顾但未实测。
- **ChatGPT 卡片读的是 Codex**：本机没有独立的 ChatGPT 桌面端，快照只随 Codex 活动刷新，长期不用的数字会停在最后一次。
- **Gemini CLI 每次约 5 秒**：会拉起本地语言服务器，所以 Host 侧缓存 10 分钟，短时间内刷新不会产生新调用。
- **额度不等于计费**：面板显示的是订阅窗口的剩余比例，不是账单金额。

## 常见问题

<details>
<summary>面板显示「待确认」是什么意思？</summary>

这份读数已经跨过了它的重置时刻，可能已经作废。插件不会拿它去算最低值或判定限流，你可以等下一次自动刷新，或点「校准」手动填一次。
</details>

<details>
<summary>Gemini 一直回落到「IDE 缓存」？</summary>

说明 `agy` 没登录或没找到。先在普通终端跑一次 `agy` 完成登录，再确认 `AGY_CLI_PATH` 或 `~/.dsh/quota-monitor.json` 指向可执行文件。
</details>

<details>
<summary>OpenCode 报 401？</summary>

`OPENCODE_GO_API_KEY` 失效或 `~/.dsh/.credentials.yaml` 里的记录过期。换一个有效密钥后重启客户端即可，插件不缓存密钥。
</details>

<details>
<summary>装好以后看不到面板？</summary>

客户端 bundle 需要硬刷新：`Ctrl+Shift+R`。如果仍不出现，看「插件」列表里 `dsh-multi-quota` 是否已启用。
</details>

## 开发与测试

```bash
npm test                                # 43 条测试，不依赖真实订阅与 CLI
npm run check:release -- --registry     # 源码 / 索引 / npm 版本一致性
```

`test/host.test.mjs` 覆盖路由注册与 HEAD 短路、跨站拒绝、子进程环境白名单、尾扫预算与续扫、凭证解析、protobuf 边界、响应脱敏；`test/client.test.mjs` 覆盖过期窗口汇总、来源回退顺序、手动校准与状态序列；`test/contract.test.mjs` 用金标样本锁住两份逆向契约（IDE 的 `UserStatus.33/.15` 与 `agy` 的四个桶 ID），上游一改字段号就先红，而不是在面板上静默显示错数。三份都只用假的 `ctx` 和临时目录，不联网。

CI 在 Ubuntu / Windows × Node 22 / 24 上矩阵跑一遍。

兼容性：`engines.dsh >= 0.2.2-rc.5`；宿主需要 Node 20+（内部用到 `node:sqlite`，DSH 自带运行时满足）。

## 更新日志

见 [Releases](https://github.com/Anciwiz/dsh-multi-quota/releases)。

## 许可

[MIT](LICENSE)
