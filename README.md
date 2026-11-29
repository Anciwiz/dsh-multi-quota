# dsh-quota-monitor

A collapsible floating capsule for [DeepSeek Harness](https://github.com/deepseek-ai) that shows the remaining quota of three AI subscriptions side by side.

| Subscription | 5-hour window | Weekly / monthly | Source |
|---|---|---|---|
| **OpenCode Go** | live | live | official usage endpoint, called from the Host process |
| **ChatGPT Plus** | live snapshot | weekly snapshot | `rate_limits` embedded in local Codex session logs |
| **Gemini AI Pro** | live | live | official Antigravity CLI `agy -p "/usage"` (two pools) |

Gemini falls back to the Antigravity IDE snapshot (`state.vscdb`, protobuf-decoded) and then to manual calibration.

## UI

- Collapsed: three status dots, OpenCode remaining %, shortest countdown to the next reset.
- Expanded: one row per subscription × model tier × window, with a progress bar and the reset time in local time.
- Thresholds: green above 40 %, amber 20–40 %, red below 20 % or rate-limited.
- Manual calibration with 1 %-precision sliders, and one-click 5-hour restart / mark-limited.

## Install

```
Plugins → Add plugin → local directory (this repository)
```

or via git:

```
git+https://github.com/<owner>/dsh-quota-monitor.git#<commit>
```

or through a plugin index (`Plugins → Discover → Add index source`):

```
https://raw.githubusercontent.com/<owner>/dsh-quota-monitor/main/market/index.json
```

## Configuration

- `AGY_CLI_PATH` / `~/.dsh/quota-monitor.json` (`{ "agyPath": "..." }`): Antigravity CLI location.
  The CLI must be logged in once interactively for `/usage` to return data.
- `OPENCODE_GO_API_KEY`: OpenCode Go key; otherwise read from `~/.dsh/.credentials.yaml`.

## Privacy

All files are parsed inside the Host process. No token, cookie, account name or e-mail is ever logged, rendered or sent back to the page. The local routes only listen on loopback and are same-origin with the page.

## Limitations

- Windows-first; macOS/Linux lookup paths are implemented but untested.
- Codex quota snapshots only refresh while a session is active.
- One `agy` call takes ~5 s and starts a local language server, so the Host caches it for 10 minutes.

## License

MIT
