# 多订阅额度监控 · dsh-multi-quota

一个挂在 DeepSeek Harness `shell.overlay` 右上角的**可折叠悬浮胶囊**，点开是三家订阅的额度矩阵。全中文，纯本地只读探测。

![预览占位](docs/preview.svg)

## 它能读什么

| 订阅 | 5 小时 | 周 / 月 | 数据来源 |
|---|---|---|---|
| **OpenCode Go** | 实时 | 周、月均实时 | 官方用量接口 `opencode.ai/.../go/v1/usage`（Host 进程带密钥请求，密钥不出进程） |
| **ChatGPT Plus** | Codex 采样 | Codex 采样 | 本机 Codex 会话里保存的服务端 `rate_limits`（只在有 Codex 活动时更新） |
| **Gemini AI Pro** | CLI 缓存（10 分钟） | CLI 缓存（10 分钟） | 官方 Antigravity CLI `agy -p "/usage"`，两个池分开算 |

Gemini 还带两级兜底：CLI 不可用时读 Antigravity IDE 的本地快照（`state.vscdb` 的 protobuf 解码），再不可用就退回手动校准。

## 界面

- **折叠态**：三家状态点 + 各订阅剩余百分比（OpenCode / GPT / GM）+ 距下次重置的最短倒计时。
- **展开态**：`订阅 × 模型层级 × 剩余进度条 × 重置时刻（HH:mm / 月日 HH:mm）`。
- **三色阈值**：>40% 绿、20%~40% 琥珀（提示分流）、<20% 或限流中 红（高亮仍可用的替代计划）。
- **手动校准**：单窗口模式提供「重开 5h 窗口 / 我收到限流 / 清除」，Gemini 分池支持逐池逐窗口 1% 精度滑杆与「归位 100%」。
- **刷新**：手动点卡片右下角「刷新」会带强制刷新标记（受短冷却保护，避免频繁拉起 CLI），后台每 60 秒轮询一次；缓存里的窗口一旦跨过重置点也会自动失效重拉，过期窗口会标「待确认」，不会拿旧数字冒充当前额度。

## 安装

**方式一：本地目录**

```
插件 → 添加插件 → 本地目录 → 选中本仓库根目录
```

**方式二：Git**

```
插件 → 添加插件 → 填 git+https://github.com/Anciwiz/dsh-multi-quota.git#<commit>
```

**方式三：走插件索引（发现标签页）**

在「插件 → 发现 → 添加索引源」里填入本仓库的索引地址：

```
https://raw.githubusercontent.com/Anciwiz/dsh-multi-quota/main/market/index.json
```

## 配置

| 项 | 说明 |
|---|---|
| `AGY_CLI_PATH` | Antigravity CLI 可执行文件路径。不填则按 `~/.dsh/quota-monitor.json` 的 `agyPath` → `~/.local/bin/agy` → `~/bin/agy` → `%LOCALAPPDATA%\agy\bin\agy.exe`（Google 官方 Windows 安装位置）→ `PATH` 顺序查找 |
| `~/.dsh/quota-monitor.json` | 可选，形如 `{ "agyPath": "C:\\path\\to\\agy.exe" }` |
| `OPENCODE_GO_API_KEY` | OpenCode Go 密钥。不填则从 `~/.dsh/.credentials.yaml` 读取 |

`agy` 需要先在本机**交互式登录过一次**，`/usage` 才会返回数据；未登录时插件会自动回落 IDE 快照。

## 只读与隐私

- 所有本地文件只在 Host 进程内解析，不写入日志、不回传页面。
- 不读取、不展示任何 Token / Cookie / 账号名 / 邮箱。
- Gemini 的 `state.vscdb` 信封里同层带着账号名和邮箱，插件只解 `QuotaInfo` 字段，其余跳过。
- 路由只监听本机回环（`127.0.0.1`），页面同源取数。

## 已知限制

- 优先支持 **Windows**（路径与 `where.exe` 查找），macOS / Linux 的 CLI 查找路径已兼顾但未实测。
- Codex 的额度快照只在**有会话活动**时刷新，长期不用的数字会停在最后一次；重置时刻已过的读数会标「待确认」，不再参与限流判断。
- ChatGPT 卡片读的是 **Codex** 的配额快照（本机没有独立的 ChatGPT 桌面端）。
- `agy` 每次调用约 5 秒并会拉起本地语言服务器，所以 Host 侧做了 10 分钟缓存。

## 许可

MIT
