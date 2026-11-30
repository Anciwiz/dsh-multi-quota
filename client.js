/*
 * 多订阅 AI 额度与重置监控 —— 客户端模块
 *
 * 挂载在 shell.overlay 的可折叠悬浮胶囊。
 *
 * 状态模型（重要）：
 *   「额度水位」与「5 小时窗口剩余时间」是两个独立的量，绝不互相冒充。
 *   - 额度水位：默认「未知」，只能由用户手动校准或标记「限流」得到。
 *   - 窗口时间：用户点「重开 5h 窗口」后的本地倒计时，只用于提示何时可能恢复。
 *
 * 状态机：unknown(未校准) / ok(正常) / caution(注意) / low(偏低)
 *         / limited(限流中) / pending(待确认)
 *
 * 兼容性：此模块只用 React 的 useState 与 useEffect，
 * 不依赖 useMemo / useCallback / useRef，以确保在受限运行时里也能渲染。
 *
 * 数据仅存本机 localStorage；不读取、不展示任何 Token / Cookie。
 */
window.__ModuleLoader__.load({
  id: 'dsh-multi-quota',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;

    // ---- 常量 ----
    const WINDOW_MS = 5 * 60 * 60 * 1000;
    const STORAGE_KEY = 'dsh.quota-monitor.v2';
    const LEGACY_KEY = 'dsh.quota-monitor.v1';
    const TICK_MS = 1000;
    const AMBER = 20;
    const GREEN = 40;
    const CALIBRATION_PRESETS = [100, 75, 50, 25, 10];
    const ROOT_ATTR = 'data-dsh-multi-quota-root';

    // 官方用量接口：由插件 Host 半在本机同源转发，密钥不出 Host 进程
    const LIVE_ROUTE = '/quota-monitor/usage';
    // 本机客户端活动探测：用于半自动起 5 小时窗口
    const ACTIVITY_ROUTE = '/quota-monitor/activity';
    // ChatGPT 侧：Codex 会话中保存的服务端额度快照
    const CODEX_ROUTE = '/quota-monitor/codex';
    // Gemini 侧：Antigravity IDE 落盘的状态快照（含两池的 5 小时剩余比例与重置时刻）
    const GEMINI_ROUTE = '/quota-monitor/gemini';
    // Gemini 侧：官方 CLI 只读查询（唯一能拿到「周额度」的来源，10 分钟缓存）
    const GEMINI_CLI_ROUTE = '/quota-monitor/gemini-cli';
    const LIVE_POLL_MS = 60 * 1000;
    const LIVE_LABELS = [
      ['rolling', '5 小时'],
      ['weekly', '本周'],
      ['monthly', '本月'],
    ];
    const CODEX_LABELS = [
      ['primary', '5 小时窗口'],
      ['secondary', '本周'],
    ];

    // Gemini AI Pro（Antigravity）在「设置 → 模型」里把额度拆成两个池、各两个窗口，
    // 所以这里按池 × 窗口建模，共四个手工校准通道。
    const GEMINI_POOLS = [
      ['gemini', 'Gemini 池'],
      ['gpt', 'Claude / GPT 池'],
    ];
    const POOL_WINDOWS = [
      ['fiveH', '剩余 5 小时限额'],
      ['weekly', '剩余周额度'],
    ];
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

    const SUBSCRIPTIONS = [
      {
        id: 'opencode-go',
        name: 'OpenCode Go',
        short: 'OC',
        role: '主力底座 · 跨模型推理',
        linkLabel: 'OpenCode 控制台',
        url: 'https://opencode.ai/console',
      },
      {
        id: 'chatgpt-plus',
        name: 'ChatGPT Plus',
        short: 'GPT',
        role: '高阶推理与审查池',
        linkLabel: 'ChatGPT 网页端',
        url: 'https://chatgpt.com',
      },
      {
        id: 'gemini-ai-pro',
        name: 'Gemini AI Pro',
        short: 'GM',
        role: '长上下文与多模态池',
        linkLabel: 'Gemini 用量页',
        url: 'https://gemini.google.com/usage',
      },
    ];

    // 六态统一定义：文案与颜色 token 只在这里出现一次
    const STATUS = {
      unknown: { text: '未校准', token: 'var(--dsw-alias-state-idle-primary)' },
      ok: { text: '正常', token: 'var(--dsw-alias-state-success-primary)' },
      caution: { text: '注意', token: 'var(--dsw-alias-state-warn-primary)' },
      low: { text: '偏低', token: 'var(--dsw-alias-state-error-primary)' },
      limited: { text: '限流中', token: 'var(--dsw-alias-state-error-primary)' },
      pending: { text: '待确认', token: 'var(--dsw-alias-state-idle-primary)' },
    };
    const PROBLEM_STATUSES = ['caution', 'low', 'limited'];

    // ---- 工具 ----
    function clamp(n, lo, hi) {
      return Math.min(hi, Math.max(lo, n));
    }
    function pad2(n) {
      return String(n).padStart(2, '0');
    }
    function fmtClock(ts) {
      const d = new Date(ts);
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    function parseIso(raw) {
      if (typeof raw !== 'string' || !raw) return null;
      const at = Date.parse(raw);
      return Number.isFinite(at) ? at : null;
    }
    function fmtRemain(ms) {
      if (ms === null || ms === undefined) return null;
      if (ms <= 0) return '已到 5 小时';
      const totalSec = Math.floor(ms / 1000);
      const hr = Math.floor(totalSec / 3600);
      const min = Math.floor((totalSec % 3600) / 60);
      if (totalSec < 60) return totalSec + ' 秒';
      if (hr >= 24) {
        const days = Math.floor(hr / 24);
        const remHr = hr % 24;
        return remHr > 0 ? days + ' 天 ' + remHr + ' 小时' : days + ' 天';
      }
      if (hr > 0) return hr + ' 小时 ' + min + ' 分';
      return min + ' 分';
    }
    // 官方重置时刻：当天只显示 HH:mm，跨天补上「月/日」
    function fmtDayClock(ts) {
      if (!ts || !isFinite(ts)) return '—';
      const d = new Date(ts);
      const t = new Date();
      const sameDay = d.getFullYear() === t.getFullYear()
        && d.getMonth() === t.getMonth()
        && d.getDate() === t.getDate();
      return sameDay ? fmtClock(ts) : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + fmtClock(ts);
    }
    // 官方响应 → 展示行；percent 是「已用」，这里转成「剩余」。
    // 已跨过重置点的缓存行（Host 缓存 60 秒，重置那一刻可能还留着旧响应）标为过期，
    // 否则重置前的「限流中」会继续挂在卡片上。
    function buildLiveRows(live, nowArg) {
      if (!live || live.status !== 'ok' || !live.data) return null;
      const now = typeof nowArg === 'number' ? nowArg : Date.now();
      const rows = [];
      for (let i = 0; i < LIVE_LABELS.length; i += 1) {
        const key = LIVE_LABELS[i][0];
        const win = live.data[key];
        if (!win) continue;
        const resetAt = parseIso(win.resetsAt);
        rows.push({
          key: key,
          label: LIVE_LABELS[i][1],
          remain: clamp(100 - win.used, 0, 100),
          resetAt: resetAt,
          rateLimited: win.status === 'rate-limited',
          stale: !!(resetAt && resetAt <= now),
        });
      }
      return rows.length ? rows : null;
    }

    // Codex 快照 → 展示行；usedPct 同样是「已用」。
    // 快照是「上一次请求时」写下的，重置时刻已过就说明这份读数过期了，不能继续拿它报限流。
    function buildCodexRows(codex, nowArg) {
      if (!codex || codex.status !== 'ok' || !codex.data) return null;
      const now = typeof nowArg === 'number' ? nowArg : Date.now();
      const rows = [];
      for (let i = 0; i < CODEX_LABELS.length; i += 1) {
        const win = codex.data[CODEX_LABELS[i][0]];
        if (!win || typeof win.usedPct !== 'number') continue;
        const resetAt = parseIso(win.resetsAt);
        rows.push({
          key: CODEX_LABELS[i][0],
          label: CODEX_LABELS[i][1],
          remain: clamp(100 - win.usedPct, 0, 100),
          resetAt: resetAt,
          rateLimited: win.usedPct >= 100,
          stale: !!(resetAt && resetAt <= now),
        });
      }
      return rows.length ? rows : null;
    }

    // 汇总一组实时行（OpenCode / Codex 共用）。
    // 过期行（重置时刻已过）不代表当前额度：既不能拿去报限流，也不能取最小值，
    // 只有全部窗口都过期时才显示「待确认」。
    function summarizeLiveRows(rows, now) {
      const fresh = rows.filter(function (r) {
        return r.stale !== true && typeof r.remain === 'number';
      });
      const allStale = fresh.length === 0;
      let quotaPct = null;
      let status = 'pending';
      if (!allStale) {
        let worst = fresh[0];
        let limited = fresh[0].rateLimited === true;
        for (let i = 1; i < fresh.length; i += 1) {
          if (fresh[i].remain < worst.remain) worst = fresh[i];
          if (fresh[i].rateLimited === true) limited = true;
        }
        quotaPct = Math.round(worst.remain);
        // 限流和剩余比例分开看：某窗口明确限流、但另一窗口剩得更多时，仍然是限流
        if (limited) status = 'limited';
        else if (worst.remain > GREEN) status = 'ok';
        else if (worst.remain >= AMBER) status = 'caution';
        else status = 'low';
      }
      // 下一次重置：取各窗口里最近的未来时刻
      let nextAt = null;
      for (let i = 0; i < rows.length; i += 1) {
        const at = rows[i].resetAt;
        if (at && at > now && (nextAt === null || at < nextAt)) nextAt = at;
      }
      return { status: status, quotaPct: quotaPct, nextAt: nextAt, allStale: allStale };
    }

    // 拖动滑杆写入手动值。顺带清掉「已经过期」的重置时刻：
    // 否则用户在新窗口里拖出 65%，旧的重置时间还在，新值会立刻被判过期、只显示「待确认」。
    // 仍然有效的重置时刻保留，不动它。
    function manualPatch(cur, winKey, v, now) {
      const patch = {};
      patch[winKey] = v;
      patch[winKey + 'CalibratedAt'] = now;
      let prevAt = cur ? cur[winKey + 'At'] : null;
      if (typeof prevAt === 'string') {
        const parsed = Date.parse(prevAt);
        prevAt = Number.isFinite(parsed) ? parsed : null;
      }
      if (typeof prevAt === 'number' && prevAt <= now) patch[winKey + 'At'] = null;
      return patch;
    }

    // ---- 状态存取（带校验与 v1 迁移）----
    // fiveHAt / weeklyAt = 该窗口的「重置时刻」；fiveHCalibratedAt / weeklyCalibratedAt = 用户亲手校准的时刻。
    // 两者必须分开：拿重置时刻去和采样时间比大小，会让手动校准永远输给旧读数。
    function emptyPool() {
      return {
        fiveH: null, fiveHAt: null, fiveHCalibratedAt: null,
        weekly: null, weeklyAt: null, weeklyCalibratedAt: null,
      };
    }
    function emptyPools() {
      return { gemini: emptyPool(), gpt: emptyPool() };
    }
    function emptySub() {
      return {
        windowStartedAt: null, quotaPct: null, limitedAt: null, calibratedAt: null,
        autoAt: null, autoTrack: true, pools: emptyPools(),
      };
    }
    function positiveNumber(v) {
      return typeof v === 'number' && isFinite(v) && v > 0 ? v : null;
    }
    function pctNumber(v) {
      return typeof v === 'number' && isFinite(v) ? clamp(v, 0, 100) : null;
    }
    function normalizePool(raw) {
      const out = emptyPool();
      if (!raw || typeof raw !== 'object') return out;
      out.fiveH = pctNumber(raw.fiveH);
      out.fiveHAt = positiveNumber(raw.fiveHAt);
      out.weekly = pctNumber(raw.weekly);
      out.weeklyAt = positiveNumber(raw.weeklyAt);
      // 旧版本只记了 fiveHManualAt，迁移成 5 小时窗口的校准时刻
      out.fiveHCalibratedAt = positiveNumber(raw.fiveHCalibratedAt) || positiveNumber(raw.fiveHManualAt);
      out.weeklyCalibratedAt = positiveNumber(raw.weeklyCalibratedAt);
      // 没有校准时刻却有数值：退回 v1 迁移时刻，避免旧数据被当成「刚校准」
      return out;
    }
    function normalizeSub(raw) {
      if (!raw || typeof raw !== 'object') return emptySub();
      const pools = emptyPools();
      const src = raw.pools && typeof raw.pools === 'object' ? raw.pools : {};
      for (let i = 0; i < GEMINI_POOLS.length; i += 1) {
        pools[GEMINI_POOLS[i][0]] = normalizePool(src[GEMINI_POOLS[i][0]]);
      }
      return {
        windowStartedAt: positiveNumber(raw.windowStartedAt),
        quotaPct: pctNumber(raw.quotaPct),
        limitedAt: positiveNumber(raw.limitedAt),
        calibratedAt: positiveNumber(raw.calibratedAt),
        autoAt: positiveNumber(raw.autoAt),
        autoTrack: raw.autoTrack === false ? false : true,
        pools: pools,
      };
    }
    function readJson(key) {
      try {
        const raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : null;
      } catch (e) {
        return null;
      }
    }
    function normalizeState(raw) {
      const out = { v: 2, position: 'top', subs: {} };
      if (!raw || typeof raw !== 'object') return out;
      if (raw.position === 'bottom') out.position = 'bottom';
      const source = raw.subs && typeof raw.subs === 'object' ? raw.subs : raw;
      for (let i = 0; i < SUBSCRIPTIONS.length; i += 1) {
        out.subs[SUBSCRIPTIONS[i].id] = normalizeSub(source[SUBSCRIPTIONS[i].id]);
      }
      return out;
    }
    function migrateLegacy() {
      const migrated = { v: 2, position: 'top', subs: {} };
      const legacy = readJson(LEGACY_KEY);
      for (let i = 0; i < SUBSCRIPTIONS.length; i += 1) {
        const id = SUBSCRIPTIONS[i].id;
        const raw = legacy && typeof legacy === 'object' ? legacy[id] : null;
        if (!raw || typeof raw !== 'object') {
          migrated.subs[id] = emptySub();
          continue;
        }
        let quotaPct = null;
        if (raw.lowMarked === true) quotaPct = 19;
        else if (typeof raw.levelPct === 'number' && raw.levelPct < 100) quotaPct = clamp(raw.levelPct, 0, 100);
        migrated.subs[id] = {
          windowStartedAt: positiveNumber(raw.startedAt),
          quotaPct: quotaPct,
          limitedAt: null,
          calibratedAt: quotaPct === null ? null : Date.now(),
        };
      }
      return migrated;
    }
    function loadState() {
      const saved = readJson(STORAGE_KEY);
      if (saved && typeof saved === 'object') return normalizeState(saved);
      return normalizeState(migrateLegacy());
    }
    function saveState(next) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch (e) {
        /* 持久化失败不阻断界面 */
      }
    }

    // ---- 派生：单订阅评估 ----
    // livePools（可选）= 两池的实时数值，每个窗口形如
    //   { remainPct, resetsAt, at, source: 'cli' | 'ide' }
    // 官方 CLI 优先于 IDE 快照；两者都没有时退回手动校准值。
    // 若用户手动校准的时间晚于实时值的采样时间，以手动值为准（数据可能滞后，得让人能纠正）。
    function evaluateSub(st, now, livePools, livePoolsAt, isPoolSub) {
      let windowRemainingMs = null;
      let windowEnded = false;
      if (!isPoolSub && st.windowStartedAt !== null) {
        const elapsed = now - st.windowStartedAt;
        if (elapsed >= WINDOW_MS) {
          windowEnded = true;
          windowRemainingMs = 0;
        } else {
          windowRemainingMs = WINDOW_MS - elapsed;
        }
      }
      let coolRemainingMs = null;
      if (!isPoolSub && st.limitedAt !== null) {
        coolRemainingMs = Math.max(0, st.limitedAt + WINDOW_MS - now);
      }

      // 分池额度（Gemini AI Pro）：两池 × 两窗口，取最差的一项作为整体状态
      const pools = [];
      let poolQuota = null;
      let poolNextAt = null;
      let hasCached = false;
      let hasCli = false;
      let staleWindows = 0;
      for (let i = 0; i < GEMINI_POOLS.length; i += 1) {
        const key = GEMINI_POOLS[i][0];
        const src = st.pools && st.pools[key] ? st.pools[key] : emptyPool();
        const livePool = livePools && livePools[key] ? livePools[key] : null;
        const rows = [];
        for (let j = 0; j < POOL_WINDOWS.length; j += 1) {
          const wk = POOL_WINDOWS[j][0];
          const calibratedAt = src[wk + 'CalibratedAt'];
          let remain = src[wk];
          let at = src[wk + 'At'];
          if (typeof at === 'string') at = parseIso(at);
          let source = remain === null ? null : 'manual';
          let stale = false;
          // 手动值也带重置时刻：已知且已过，就是过期，不能继续显示成有效额度
          if (remain !== null && at && at <= now) stale = true;
          // 该窗口的实时候选值：优先新结构（按窗口分），兼容旧的扁平结构（只有 5 小时）
          let cand = null;
          if (livePool) {
            if (livePool[wk] && typeof livePool[wk].remainPct === 'number') cand = livePool[wk];
            else if (wk === 'fiveH' && typeof livePool.remainPct === 'number') {
              cand = { remainPct: livePool.remainPct, resetsAt: livePool.resetsAt, at: livePoolsAt, source: 'ide' };
            }
          }
          if (cand) {
            const liveAt = parseIso(cand.resetsAt);
            const candAt = cand.at || livePoolsAt || 0;
            if (cand.stale === true) {
              // 来源已过期：只有用户在这条过期观测之后重新校准过且未过期，才保留手动值；
              // 否则不能「复活」更早之前的旧手动值，应标记为待确认。
              const candRefAt = Math.max(candAt, liveAt || 0);
              const manualNewer = !stale && remain !== null && (candRefAt === 0 || !!(calibratedAt && calibratedAt > candRefAt));
              if (!manualNewer) {
                stale = true;
                source = cand.source || source;
                at = liveAt || at;
              }
            } else {
              // 只在「用户校准时刻晚于这次采样时刻」且手动值本身没过期时让手动值赢
              const manualWins = !stale && remain !== null && !!(calibratedAt && calibratedAt > candAt);
              if (!manualWins) {
                remain = Math.round(cand.remainPct * 10) / 10;
                at = liveAt;
                source = cand.source || 'ide';
                stale = false;
                if (source === 'cli') hasCli = true;
                else hasCached = true;
              }
            }
          }
          if (stale) {
            staleWindows += 1;
          } else {
            if (remain !== null && (poolQuota === null || remain < poolQuota)) poolQuota = remain;
            if (at && at > now && (poolNextAt === null || at < poolNextAt)) poolNextAt = at;
          }
          rows.push({ key: wk, label: POOL_WINDOWS[j][1], remain: remain, resetAt: at, source: source, stale: stale });
        }
        pools.push({ key: key, label: GEMINI_POOLS[i][1], rows: rows });
      }

      const quotaPct = isPoolSub ? poolQuota : (poolQuota !== null ? poolQuota : st.quotaPct);
      if (isPoolSub || poolQuota !== null) {
        windowEnded = false;
        windowRemainingMs = poolNextAt !== null ? poolNextAt - now : null;
      }

      let status;
      if (!isPoolSub && st.limitedAt !== null && coolRemainingMs > 0) status = 'limited';
      else if ((!isPoolSub && st.limitedAt !== null) || windowEnded) status = 'pending';
      else if (quotaPct === null) status = staleWindows > 0 ? 'pending' : 'unknown';
      else if (quotaPct > GREEN) status = 'ok';
      else if (quotaPct >= AMBER) status = 'caution';
      else status = 'low';
      return {
        status: status,
        windowRemainingMs: windowRemainingMs,
        windowEnded: windowEnded,
        coolRemainingMs: coolRemainingMs,
        quotaPct: quotaPct,
        calibratedAt: st.calibratedAt,
        pools: pools,
        geminiCached: hasCached,
        geminiCli: hasCli,
        staleWindows: staleWindows,
      };
    }

    // ---- 呈现组件（纯展示，不持有状态）----
    function Dot(props) {
      const size = props.size || 8;
      return h('span', {
        'aria-hidden': 'true',
        style: {
          display: 'inline-block', width: size, height: size, borderRadius: '50%',
          background: props.token, flexShrink: 0,
        },
      });
    }

    function Hidden(props) {
      return h('span', {
        style: {
          position: 'absolute', width: 1, height: 1, padding: 0, margin: -1,
          overflow: 'hidden', clip: 'rect(0,0,0,0)', whiteSpace: 'nowrap', border: 0,
        },
      }, props.children);
    }

    function QuotaBar(props) {
      if (props.pct === null || props.pct === undefined) {
        return h('div', {
          style: {
            height: 6, borderRadius: 3, background: 'transparent', width: '100%',
            border: '1px dashed var(--dsw-alias-border-l2)', boxSizing: 'border-box',
          },
        });
      }
      return h('div', {
        style: {
          height: 6, borderRadius: 3, background: 'var(--dsw-alias-border-l1)',
          overflow: 'hidden', width: '100%',
        },
      }, h('div', {
        style: {
          width: props.pct + '%', height: '100%', borderRadius: 3, background: props.token,
        },
      }));
    }

    // 数据来源徽章：官方 CLI（最准）> IDE 缓存（可能滞后）> 无徽章（手动校准）
    function SourceBadge(props) {
      if (props.source !== 'cli' && props.source !== 'ide') return null;
      const isCli = props.source === 'cli';
      return h('span', {
        style: {
          fontSize: 9, padding: '1px 4px', borderRadius: 4,
          background: isCli ? 'rgba(56,160,120,0.14)' : 'var(--dsw-alias-bg-layer-2)',
          color: isCli ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-label-secondary)',
          border: '1px solid ' + (isCli ? 'rgba(56,160,120,0.45)' : 'var(--dsw-alias-border-l2)'),
        },
      }, isCli ? '官方 CLI' : 'IDE 缓存');
    }

    // 分池额度的一行：标签 + 进度条 + 重置时刻（编辑态额外给滑杆与「归位」）
    function PoolRow(props) {
      const stale = props.stale === true;
      const remain = props.remain;
      const tone = stale
        ? 'var(--dsw-alias-state-warn-primary)'
        : remain === null
          ? 'var(--dsw-alias-state-idle-primary)'
          : remain > GREEN ? STATUS.ok.token : remain >= AMBER ? STATUS.caution.token : STATUS.low.token;
      const parts = [
        h('div', {
          key: 'head',
          style: {
            display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
            fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 3,
          },
        },
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4 } },
            props.label,
            h(SourceBadge, { source: props.source })),
          h('span', { style: { fontSize: 12, fontWeight: 600, color: tone } },
            stale ? '待确认' : remain === null ? '—' : '剩 ' + remain + '%'),
        ),
        h(QuotaBar, { key: 'bar', pct: stale ? null : remain, token: tone }),
        h('div', {
          key: 'foot',
          style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginTop: 3 },
        },
          h('span', { style: { fontSize: 10, color: stale ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)' } },
            stale
              ? '数据已过期，等新快照或手动校准'
              : props.resetAt ? fmtDayClock(props.resetAt) + ' 重置' : '重置时间未知'),
          props.editing ? h('button', {
            type: 'button',
            onClick: props.onReset,
            title: '按这个窗口的长度从现在重新计时，并把额度置为 100%',
            style: {
              font: 'inherit', fontSize: 10, padding: '1px 7px', borderRadius: 99, cursor: 'pointer',
              background: 'transparent', color: 'var(--dsw-alias-brand-primary)',
              border: '1px solid var(--dsw-alias-brand-primary)',
            },
          }, '归位 100%') : null,
        ),
      ];
      if (props.editing) {
        parts.push(h('input', {
          key: 'slider',
          type: 'range', min: 0, max: 100, step: 1,
          value: remain === null ? 50 : remain,
          'aria-label': props.label + ' 剩余额度，步进 1%',
          onChange: function (ev) { props.onSet(Number(ev.target.value)); },
          style: {
            width: '100%', marginTop: 4, cursor: 'pointer', minHeight: 18,
            accentColor: 'var(--dsw-alias-brand-primary)',
            background: 'transparent', border: 'none', padding: 0,
          },
        }));
      }
      return h('div', { style: { marginTop: 6 } }, parts);
    }

    function ActionButton(props) {
      const base = {
        font: 'inherit', fontSize: 12, minHeight: 28, padding: '4px 10px',
        borderRadius: 6, cursor: 'pointer', lineHeight: 1.3,
        border: '1px solid transparent',
      };
      let skin;
      if (props.kind === 'primary') {
        skin = { background: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-bg-base)' };
      } else if (props.kind === 'danger') {
        skin = {
          background: 'var(--dsw-alias-bg-layer-2)',
          color: 'var(--dsw-alias-state-error-primary)',
          borderColor: 'var(--dsw-alias-state-error-primary)',
        };
      } else {
        skin = {
          background: 'transparent',
          color: 'var(--dsw-alias-label-secondary)',
          borderColor: 'var(--dsw-alias-border-l1)',
        };
      }
      return h('button', {
        type: 'button',
        onClick: props.onClick,
        title: props.title,
        'aria-label': props.ariaLabel,
        style: Object.assign({}, base, skin),
      }, props.children);
    }

    function CalibrationChip(props) {
      return h('button', {
        type: 'button',
        onClick: props.onClick,
        'aria-pressed': props.active ? 'true' : 'false',
        'aria-label': props.ariaLabel,
        style: {
          font: 'inherit', fontSize: 11, minHeight: 26, minWidth: 40, padding: '2px 6px',
          borderRadius: 99, cursor: 'pointer',
          background: props.active ? 'var(--dsw-alias-brand-primary)' : 'transparent',
          color: props.active ? 'var(--dsw-alias-bg-base)' : 'var(--dsw-alias-label-secondary)',
          border: '1px solid ' + (props.active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'),
        },
      }, props.children);
    }

    function SubscriptionCard(props) {
      const meta = props.meta;
      const result = props.result;
      const status = STATUS[result.status];
      const pct = result.quotaPct;
      const now = props.now;
      // Gemini AI Pro 走分池模型：两个池 × 两个窗口
      const usesPools = meta.id === 'gemini-ai-pro' && result.pools && result.pools.length > 0;

      let windowText;
      if (result.status === 'limited' && result.coolRemainingMs !== null) {
        windowText = '预计 ' + fmtClock(now + result.coolRemainingMs) + ' 恢复（还剩 ' + fmtRemain(result.coolRemainingMs) + '）';
      } else if (result.windowEnded) {
        windowText = '窗口已走完，请到官方用量页确认是否已重置';
      } else if (result.windowRemainingMs !== null) {
        windowText = '还剩 ' + fmtRemain(result.windowRemainingMs) + '（' + fmtClock(now + result.windowRemainingMs) + ' 重置）';
      } else {
        windowText = '窗口未启动';
      }

      const chips = CALIBRATION_PRESETS.map(function (v) {
        return h(CalibrationChip, {
          key: v,
          active: pct === v,
          ariaLabel: '把额度校准为 ' + v + '%',
          onClick: function () { props.onRecalibrate(v); },
        }, v + '%');
      });

      function badge(text, token, title) {
        return h('span', {
          title: title,
          style: {
            fontSize: 11, fontWeight: 600, padding: '1px 7px', borderRadius: 99,
            color: token, background: 'var(--dsw-alias-bg-layer-1)',
            border: '1px solid ' + token,
          },
        }, text);
      }

      const headerLine = h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' } },
        h(Dot, { token: status.token, size: 9 }),
        h('span', { style: { fontWeight: 600, fontSize: 13, color: 'var(--dsw-alias-label-primary)' } }, meta.name),
        badge(status.text, status.token),
        result.live ? badge('官方', 'var(--dsw-alias-brand-primary)', '来自官方用量接口，不是本地估算') : null,
        props.isRecommended ? badge('可分流', 'var(--dsw-alias-state-success-primary)', '依据当前可用的额度判断') : null,
      );

      // 官方数据：直接展示各窗口的真实剩余与重置时刻
      const liveBody = result.live ? h('div', { style: { marginTop: 9 } },
        result.liveRows.map(function (row) {
          const stale = row.stale === true;
          const tone = stale
            ? 'var(--dsw-alias-state-warn-primary)'
            : row.rateLimited
              ? STATUS.limited.token
              : row.remain > GREEN
                ? STATUS.ok.token
                : row.remain >= AMBER
                  ? STATUS.caution.token
                  : STATUS.low.token;
          return h('div', { key: row.key, style: { marginTop: 8 } },
            h('div', {
              style: {
                display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
                fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4,
              },
            },
              h('span', null, row.label + (row.rateLimited && !stale ? ' · 限流中' : '')),
              h('span', { style: { fontSize: 12, fontWeight: 600, color: tone } },
                stale ? '待确认' : '剩 ' + Math.round(row.remain) + '%'),
            ),
            h(QuotaBar, { pct: stale ? null : row.remain, token: tone }),
            h('div', { style: { fontSize: 10, color: stale ? 'var(--dsw-alias-state-warn-primary)' : 'var(--dsw-alias-label-secondary)', marginTop: 3 } },
              stale
                ? '这条读数已过期（' + fmtDayClock(row.resetAt) + ' 已重置），等新快照更新'
                  + (result.allStale ? '，也可点右下角「手动校准」' : '')
                : row.resetAt ? fmtDayClock(row.resetAt) + ' 重置' : '重置时间未知'),
          );
        }),
        h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', marginTop: 8 } },
          (result.liveSource || '官方接口') + ' · ' +
          (result.liveFetchedAt ? fmtDayClock(result.liveFetchedAt) : '—') +
          (result.liveSampled ? ' 采样（不是实时，隔一阵才有新值）' : ' 更新 · 每 60 秒自动拉取')),
      ) : null;

      // 分池额度：优先官方 CLI（周额度也能读），其次 IDE 缓存快照，最后手动校准
      const poolBody = usesPools ? h('div', null,
        result.pools.map(function (pool) {
          let poolNote = '未校准';
          let hasManual = false;
          for (let i = 0; i < pool.rows.length; i += 1) {
            if (pool.rows[i].source === 'cli') { poolNote = '官方 CLI 读取'; break; }
            if (pool.rows[i].source === 'ide') poolNote = '5 小时读 IDE 缓存';
            else if (pool.rows[i].source === 'manual') hasManual = true;
          }
          if (poolNote === '未校准' && hasManual) poolNote = '手动校准';
          return h('div', { key: pool.key, style: { marginTop: 9 } },
            h('div', {
              style: {
                fontSize: 11, fontWeight: 600, color: 'var(--dsw-alias-label-primary)',
                display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
              },
            },
              h('span', null, pool.label),
              h('span', { style: { fontSize: 10, fontWeight: 400, color: 'var(--dsw-alias-label-secondary)' } },
                poolNote),
            ),
            pool.rows.map(function (row) {
              return h(PoolRow, {
                key: row.key,
                label: row.label,
                remain: row.remain,
                resetAt: row.resetAt,
                source: row.source,
                stale: row.stale === true,
                editing: props.editing,
                onSet: function (v) { props.onSetPool(pool.key, row.key, v); },
                onReset: function () { props.onResetPool(pool.key, row.key); },
              });
            }),
          );
        }),
        h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', marginTop: 8 } },
          props.editing
            ? '拖动滑杆即时保存（1% 精度），手动值会盖过自动读数；「归位 100%」会按窗口长度从现在重新计时。'
            : '两个窗口都优先读 Antigravity 官方 CLI；CLI 不可用时退回 IDE 本地快照（可能滞后）；都对不上就点「校准」手动填一次覆盖。'),
        props.geminiCliAt ? h('div', {
          style: { marginTop: 4, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' },
        }, 'CLI 抓取于 ' + fmtDayClock(props.geminiCliAt) + '（10 分钟缓存）') : null,
        !props.geminiCliAt && props.geminiLive && props.geminiSnapshotAt ? h('div', {
          style: { marginTop: 4, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' },
        }, '快照时间 ' + fmtDayClock(props.geminiSnapshotAt) + '（IDE 上次取到状态的时刻，不是实时）') : null,
        !props.geminiCliAt && props.geminiCliError ? h('div', {
          style: { marginTop: 6, fontSize: 10, color: 'var(--dsw-alias-state-warn-primary)' },
        }, '官方 CLI 暂不可用（' + props.geminiCliError + '），先按现有值显示') : null,
        !props.geminiCliAt && !props.geminiLive && props.geminiSnapError ? h('div', {
          style: { marginTop: 4, fontSize: 10, color: 'var(--dsw-alias-state-warn-primary)' },
        }, 'IDE 快照暂不可用（' + props.geminiSnapError + '），可点「校准」手动录入') : null,
      ) : null;

      // 手动校准：没有官方数据时（ChatGPT / Gemini，或接口不可用）才显示
      const manualBody = h('div', null,
        h('div', { style: { marginTop: 9 } },
          h('div', {
            style: {
              display: 'flex', justifyContent: 'space-between', alignItems: 'baseline',
              fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginBottom: 4,
            },
          },
            h('span', null, '额度（手动校准 · 拖到 1% 精度）'),
            h('span', {
              style: {
                fontSize: 13, fontWeight: 600,
                color: pct === null ? 'var(--dsw-alias-label-secondary)' : status.token,
              },
            }, pct === null ? '—' : pct + '%'),
          ),
          h(QuotaBar, { pct: pct, token: status.token }),
          h('input', {
            type: 'range',
            min: 0,
            max: 100,
            step: 1,
            value: pct === null ? 50 : pct,
            'aria-label': '精确校准 ' + meta.name + ' 的剩余额度，步进 1%',
            onChange: function (ev) { props.onRecalibrate(Number(ev.target.value)); },
            style: {
              width: '100%', marginTop: 6, cursor: 'pointer', minHeight: 20,
              accentColor: 'var(--dsw-alias-brand-primary)',
              background: 'transparent', border: 'none', padding: 0,
            },
          }),
        ),

        h('div', {
          style: {
            marginTop: 7, fontSize: 11, color: 'var(--dsw-alias-label-secondary)',
            display: 'flex', justifyContent: 'space-between', gap: 8,
          },
        },
          h('span', { style: { flexShrink: 0 } }, '5 小时窗口'),
          h('span', { style: { color: 'var(--dsw-alias-label-primary)', textAlign: 'right' } }, windowText),
        ),

        props.liveError ? h('div', {
          style: { marginTop: 6, fontSize: 10, color: 'var(--dsw-alias-state-warn-primary)' },
        }, '官方接口暂不可用（' + props.liveError + '），先按手动校准值显示') : null,

        props.autoInfo ? h('div', {
          style: { marginTop: 6, fontSize: 10, color: 'var(--dsw-alias-label-secondary)' },
        }, '最近活动 ' + fmtDayClock(props.autoInfo.at) + ' · ' + (props.autoInfo.source || '本机记录')
          + (props.autoTrack ? ' · 自动计时' : ' · 自动计时已关闭')) : null,

        h('div', { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
          h(ActionButton, {
            kind: 'primary',
            title: '把 5 小时窗口从现在开始重新计时',
            onClick: props.onRestartWindow,
          }, '重开 5h 窗口'),
          result.status === 'limited'
            ? h(ActionButton, { kind: 'danger', title: '解除限流标记', onClick: props.onClearLimited }, '解除限流标记')
            : h(ActionButton, { kind: 'danger', title: '记录刚才收到了限流提示', onClick: props.onMarkLimited }, '我收到限流'),
        ),

        h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, marginTop: 7, flexWrap: 'wrap' } },
          h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)' } }, '快捷预设'),
          chips,
          h(ActionButton, {
            kind: 'ghost',
            title: props.autoTrack ? '关闭自动计时，只用手动按钮' : '恢复自动计时',
            onClick: props.onToggleAuto,
          }, props.autoTrack ? '改手动' : '改自动'),
          h(ActionButton, {
            kind: 'ghost',
            title: '清除本订阅的全部本地校准与计时',
            onClick: props.onClearCalibration,
          }, '清除'),
        ),
      );

      return h('div', {
        style: {
          padding: '10px 12px', borderRadius: 10,
          background: 'var(--dsw-alias-bg-layer-2)',
          border: '1px solid ' + (props.isRecommended ? 'var(--dsw-alias-state-success-primary)' : 'var(--dsw-alias-border-l1)'),
        },
      },
        headerLine,
        h('div', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', marginTop: 3 } }, meta.role),
        result.live ? liveBody : (usesPools ? poolBody : manualBody),

        h('div', {
          style: {
            marginTop: 8, display: 'flex', alignItems: 'center',
            justifyContent: 'space-between', gap: 8, flexWrap: 'wrap',
          },
        },
          h('a', {
            href: meta.url,
            target: '_blank',
            rel: 'noopener noreferrer',
            'aria-label': meta.linkLabel + '（在浏览器中打开）',
            style: { fontSize: 11, color: 'var(--dsw-alias-brand-primary)', textDecoration: 'none' },
          }, meta.linkLabel + ' ↗'),
          h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
            !usesPools && (result.allStale || result.hasStaleLive) && props.onToggleManualFallback ? h(ActionButton, {
              kind: result.hasStaleLive ? 'primary' : 'ghost',
              title: result.hasStaleLive ? '切回查看过期快照' : '快照已过期，改用手动校准',
              onClick: props.onToggleManualFallback,
            }, result.hasStaleLive ? '返回快照' : '手动校准') : null,
            usesPools && !result.live ? h(ActionButton, {
              kind: props.editing ? 'primary' : 'ghost',
              title: props.editing ? '完成校准' : '逐项校准两个池的额度',
              onClick: props.onToggleEditing,
            }, props.editing ? '完成' : '校准') : null,
            props.onRefreshLive ? h(ActionButton, {
              kind: 'ghost',
              title: '立即重新拉取当前订阅数据',
              onClick: props.onRefreshLive,
            }, '刷新') : null,
          ),
        ),
      );
    }

    function candidateBound(cand) {
      if (!cand) return 0;
      const resetAt = parseIso(cand.resetsAt) || 0;
      const at = typeof cand.at === 'number' && isFinite(cand.at) ? cand.at : 0;
      return Math.max(at, resetAt);
    }

    function mergeLastSeen(prevSeen, incoming) {
      const next = {};
      for (let i = 0; i < GEMINI_POOLS.length; i += 1) {
        const pk = GEMINI_POOLS[i][0];
        const prevPool = prevSeen && prevSeen[pk] ? prevSeen[pk] : null;
        const incPool = incoming && incoming[pk] ? incoming[pk] : null;
        if (!prevPool && !incPool) continue;
        const entry = {};
        const windows = ['fiveH', 'weekly'];
        for (let j = 0; j < windows.length; j += 1) {
          const wk = windows[j];
          const p = prevPool ? prevPool[wk] : null;
          const inc = incPool ? incPool[wk] : null;
          if (inc && (!p || candidateBound(inc) >= candidateBound(p))) {
            entry[wk] = inc;
          } else if (p) {
            entry[wk] = p;
          }
        }
        if (entry.fiveH || entry.weekly) next[pk] = entry;
      }
      return next;
    }

    function applyGeminiCliResponse(prev, body, fallbackErr) {
      const prevSeen = prev && prev.lastSeen ? prev.lastSeen : {};
      if (body && body.ok) {
        const incoming = {};
        const pools = body.data && body.data.pools ? body.data.pools : null;
        if (pools) {
          for (let i = 0; i < GEMINI_POOLS.length; i += 1) {
            const pk = GEMINI_POOLS[i][0];
            const src = pools[pk];
            if (!src) continue;
            const entry = {};
            const windows = ['fiveH', 'weekly'];
            for (let j = 0; j < windows.length; j += 1) {
              const wk = windows[j];
              if (src[wk] && typeof src[wk].remainPct === 'number') {
                entry[wk] = {
                  remainPct: src[wk].remainPct,
                  resetsAt: src[wk].resetsAt,
                  at: body.fetchedAt,
                  source: 'cli',
                };
              }
            }
            if (entry.fiveH || entry.weekly) incoming[pk] = entry;
          }
        }
        return {
          status: 'ok',
          data: body.data,
          fetchedAt: body.fetchedAt,
          error: null,
          lastSeen: mergeLastSeen(prevSeen, incoming),
        };
      }
      return {
        status: 'error',
        data: null,
        fetchedAt: null,
        error: (body && body.error) || fallbackErr || 'unknown',
        lastSeen: prevSeen,
      };
    }

    function applyGeminiSnapResponse(prev, body, fallbackErr) {
      const prevSeen = prev && prev.lastSeen ? prev.lastSeen : {};
      if (body && body.ok) {
        const incoming = {};
        const pools = body.data && body.data.pools ? body.data.pools : null;
        const snapAt = body.data && body.data.snapshotAt ? parseIso(body.data.snapshotAt) : null;
        if (pools) {
          for (let i = 0; i < GEMINI_POOLS.length; i += 1) {
            const pk = GEMINI_POOLS[i][0];
            const src = pools[pk];
            if (src && typeof src.remainPct === 'number') {
              const poolAt = parseIso(src.observedAt) || snapAt;
              incoming[pk] = {
                fiveH: {
                  remainPct: src.remainPct,
                  resetsAt: src.resetsAt,
                  at: poolAt,
                  source: 'ide',
                },
              };
            }
          }
        }
        return {
          status: 'ok',
          data: body.data,
          fetchedAt: body.fetchedAt,
          error: null,
          lastSeen: mergeLastSeen(prevSeen, incoming),
        };
      }
      return {
        status: 'error',
        data: null,
        fetchedAt: null,
        error: (body && body.error) || fallbackErr || 'unknown',
        lastSeen: prevSeen,
      };
    }

    // 把两个来源合并成「每池 × 每窗口」的实时值：CLI → IDE 快照 → 手动。
    // 每个候选先判有效期（重置时刻已过就是过期），过期的一律不参与选择；
    // 若某个窗口没有新鲜值（两来源都过期、部分响应缺该窗口或请求失败），
    // 按池 × 窗口从 lastSeen 取边界最晚的那条作为过期线索，防止更早之前的旧手动校准值被复活。
    function mergePoolSources(cliState, snapState, nowArg) {
      const now = typeof nowArg === 'number' ? nowArg : Date.now();
      const cliPools = cliState && cliState.status === 'ok' && cliState.data ? cliState.data.pools : null;
      const snapPools = snapState && snapState.status === 'ok' && snapState.data ? snapState.data.pools : null;
      const snapAt = snapState && snapState.status === 'ok' && snapState.data && snapState.data.snapshotAt
        ? parseIso(snapState.data.snapshotAt)
        : null;
      const cliSeen = cliState && cliState.lastSeen ? cliState.lastSeen : null;
      const snapSeen = snapState && snapState.lastSeen ? snapState.lastSeen : null;
      function fresh(cand) {
        if (!cand || typeof cand.remainPct !== 'number') return false;
        const resetAt = parseIso(cand.resetsAt);
        return !resetAt || resetAt > now;
      }
      function pickNewestDead(list) {
        let best = null;
        let bestBound = -1;
        for (let k = 0; k < list.length; k += 1) {
          const item = list[k];
          if (!item) continue;
          const b = candidateBound(item);
          if (best === null || b > bestBound) {
            best = item;
            bestBound = b;
          }
        }
        return best;
      }
      const out = {};
      for (let i = 0; i < GEMINI_POOLS.length; i += 1) {
        const key = GEMINI_POOLS[i][0];
        const cli = cliPools && cliPools[key] ? cliPools[key] : null;
        const snap = snapPools && snapPools[key] ? snapPools[key] : null;
        const entry = {};
        const windows = ['fiveH', 'weekly'];
        for (let j = 0; j < windows.length; j += 1) {
          const wk = windows[j];
          const c = cli && cli[wk] && typeof cli[wk].remainPct === 'number'
            ? { remainPct: cli[wk].remainPct, resetsAt: cli[wk].resetsAt, at: cliState.fetchedAt, source: 'cli' }
            : null;
          // IDE 快照只有 5 小时窗口一个池值，优先采用单池观测时刻 observedAt
          const s = wk === 'fiveH' && snap && typeof snap.remainPct === 'number'
            ? { remainPct: snap.remainPct, resetsAt: snap.resetsAt, at: parseIso(snap.observedAt) || snapAt, source: 'ide' }
            : null;
          const picked = fresh(c) ? c : fresh(s) ? s : null;
          if (picked) {
            entry[wk] = {
              remainPct: picked.remainPct,
              resetsAt: picked.resetsAt,
              at: picked.at,
              source: picked.source,
              stale: false,
            };
          } else {
            const lc = cliSeen && cliSeen[key] ? cliSeen[key][wk] : null;
            const ls = snapSeen && snapSeen[key] ? snapSeen[key][wk] : null;
            const dead = pickNewestDead([c, s, lc, ls]);
            if (dead) {
              entry[wk] = {
                remainPct: dead.remainPct,
                resetsAt: dead.resetsAt,
                at: dead.at,
                source: dead.source,
                stale: true,
              };
            }
          }
        }
        if (entry.fiveH || entry.weekly) out[key] = entry;
      }
      return out;
    }

    function fetchJson(route, force) {
      const headers = force
        ? { accept: 'application/json', 'x-quota-force': '1' }
        : { accept: 'application/json' };
      return fetch(route, { headers: headers }).then(function (res) { return res.json(); });
    }

    // ---- 主组件 ----
    function QuotaMonitorPanel() {
      const initialExpanded = useState(false);
      const expanded = initialExpanded[0];
      const setExpanded = initialExpanded[1];

      const initialState = useState(loadState);
      const state = initialState[0];
      const setState = initialState[1];

      const initialNow = useState(Date.now());
      const now = initialNow[0];
      const setNow = initialNow[1];

      // 官方用量：status = loading | ok | error
      const initialLive = useState({ status: 'loading', data: null, fetchedAt: null, error: null });
      const live = initialLive[0];
      const setLive = initialLive[1];

      // 按订阅分组的手动刷新计数：>0 时首轮带 x-quota-force 主动跳过 Host 短缓存
      const initialUsageTick = useState(0);
      const usageTick = initialUsageTick[0];
      const setUsageTick = initialUsageTick[1];

      const initialCodexTick = useState(0);
      const codexTick = initialCodexTick[0];
      const setCodexTick = initialCodexTick[1];

      const initialGeminiTick = useState(0);
      const geminiTick = initialGeminiTick[0];
      const setGeminiTick = initialGeminiTick[1];

      // 正在编辑分池额度的订阅 id
      const initialEditing = useState(null);
      const editing = initialEditing[0];
      const setEditing = initialEditing[1];

      // 全窗口过期时用户主动切到手动校准模式的订阅表
      const initialManualFallback = useState({});
      const manualFallback = initialManualFallback[0];
      const setManualFallback = initialManualFallback[1];

      // 秒级时钟
      useEffect(function () {
        const timer = window.setInterval(function () { setNow(Date.now()); }, TICK_MS);
        return function () { window.clearInterval(timer); };
      }, []);

      // 官方额度轮询：挂载即拉一次，之后每 60 秒一次；手动刷新首轮带强制标记
      useEffect(function () {
        let alive = true;
        function pull(force) {
          fetchJson(LIVE_ROUTE, force)
            .then(function (body) {
              if (!alive) return;
              if (body && body.ok && body.data) {
                setLive({ status: 'ok', data: body.data, fetchedAt: body.fetchedAt || Date.now(), error: null });
              } else {
                setLive({ status: 'error', data: null, fetchedAt: null, error: (body && body.error) || '未知错误' });
              }
            })
            .catch(function (err) {
              if (!alive) return;
              setLive({ status: 'error', data: null, fetchedAt: null, error: String((err && err.message) || err) });
            });
        }
        pull(usageTick > 0);
        const timer = window.setInterval(function () { pull(false); }, LIVE_POLL_MS);
        return function () {
          alive = false;
          window.clearInterval(timer);
        };
      }, [usageTick]);

      // 本机活动探测：ChatGPT 最近一次真实使用时间（用于无快照时的半自动 5h 计时）
      const initialActivity = useState(null);
      const activity = initialActivity[0];
      const setActivity = initialActivity[1];

      useEffect(function () {
        let alive = true;
        function pullActivity(force) {
          fetchJson(ACTIVITY_ROUTE, force)
            .then(function (body) {
              if (!alive || !body || !body.ok || !body.data) return;
              const mapped = {
                'chatgpt-plus': body.data.chatgpt || null,
                'gemini-ai-pro': body.data.gemini || null,
              };
              setActivity(mapped);
              applyActivity(mapped);
            })
            .catch(function () {
              /* 活动探测失败不影响主界面 */
            });
        }
        pullActivity(codexTick > 0);
        const timer = window.setInterval(function () { pullActivity(false); }, LIVE_POLL_MS);
        return function () {
          alive = false;
          window.clearInterval(timer);
        };
      }, [codexTick]);

      // ChatGPT 侧：Codex 会话里的服务端额度快照（真实 5h / 周窗口）
      const initialCodex = useState({ status: 'loading', data: null, fetchedAt: null, error: null });
      const codex = initialCodex[0];
      const setCodex = initialCodex[1];

      useEffect(function () {
        let alive = true;
        function pullCodex(force) {
          fetchJson(CODEX_ROUTE, force)
            .then(function (body) {
              if (!alive) return;
              if (body && body.ok) {
                setCodex({ status: 'ok', data: body.data, fetchedAt: body.fetchedAt, error: null });
              } else {
                setCodex({ status: 'error', data: null, fetchedAt: null, error: (body && body.error) || 'unknown' });
              }
            })
            .catch(function () {
              if (alive) setCodex({ status: 'error', data: null, fetchedAt: null, error: 'network' });
            });
        }
        pullCodex(codexTick > 0);
        const timer = window.setInterval(function () { pullCodex(false); }, LIVE_POLL_MS);
        return function () {
          alive = false;
          window.clearInterval(timer);
        };
      }, [codexTick]);

      // Gemini 侧：Antigravity IDE 落盘的额度快照（只读，可能滞后，界面上标「缓存」）
      const initialGemini = useState({
        status: 'loading', data: null, fetchedAt: null, error: null, lastSeen: {},
      });
      const gemini = initialGemini[0];
      const setGemini = initialGemini[1];

      useEffect(function () {
        let alive = true;
        function pullGemini(force) {
          fetchJson(GEMINI_ROUTE, force)
            .then(function (body) {
              if (!alive) return;
              setGemini(function (prev) { return applyGeminiSnapResponse(prev, body, 'unknown'); });
            })
            .catch(function () {
              if (alive) setGemini(function (prev) { return applyGeminiSnapResponse(prev, null, 'network'); });
            });
        }
        pullGemini(geminiTick > 0);
        const timer = window.setInterval(function () { pullGemini(false); }, LIVE_POLL_MS);
        return function () {
          alive = false;
          window.clearInterval(timer);
        };
      }, [geminiTick]);

      // Gemini 侧：官方 CLI 只读查询（两池 × 周/5 小时，Host 侧缓存 10 分钟）
      const initialGeminiCli = useState({
        status: 'loading', data: null, fetchedAt: null, error: null, lastSeen: {},
      });
      const geminiCli = initialGeminiCli[0];
      const setGeminiCli = initialGeminiCli[1];

      useEffect(function () {
        let alive = true;
        function pullGeminiCli(force) {
          fetchJson(GEMINI_CLI_ROUTE, force)
            .then(function (body) {
              if (!alive) return;
              setGeminiCli(function (prev) { return applyGeminiCliResponse(prev, body, 'unknown'); });
            })
            .catch(function () {
              if (alive) setGeminiCli(function (prev) { return applyGeminiCliResponse(prev, null, 'network'); });
            });
        }
        pullGeminiCli(geminiTick > 0);
        const timer = window.setInterval(function () { pullGeminiCli(false); }, LIVE_POLL_MS);
        return function () {
          alive = false;
          window.clearInterval(timer);
        };
      }, [geminiTick]);

      function applyActivity(snapshot) {
        setState(function (prev) {
          let changed = false;
          const draft = { v: 2, position: prev.position, subs: {} };
          for (let i = 0; i < SUBSCRIPTIONS.length; i += 1) {
            const key = SUBSCRIPTIONS[i].id;
            draft.subs[key] = prev.subs[key] ? Object.assign({}, emptySub(), prev.subs[key]) : emptySub();
          }
          // 仅给单窗口模型的订阅自动起 5h 计时；Gemini 走分池模型，不写 windowStartedAt 以免卡进待确认
          const targets = ['chatgpt-plus'];
          for (let i = 0; i < targets.length; i += 1) {
            const id = targets[i];
            const entry = snapshot[id];
            const at = entry && entry.at;
            if (!at) continue;
            const cur = draft.subs[id];
            if (cur.autoTrack === false) continue;
            if (cur.autoAt !== null && at <= cur.autoAt) continue;
            draft.subs[id].autoAt = at;
            const running = cur.windowStartedAt !== null && Date.now() - cur.windowStartedAt < WINDOW_MS;
            const fresh = Date.now() - at < WINDOW_MS;
            if (!running && fresh) draft.subs[id].windowStartedAt = at;
            changed = true;
          }
          if (!changed) return prev;
          saveState(draft);
          return draft;
        });
      }

      // 点击外部 / Esc 收起
      useEffect(function () {
        if (!expanded) return undefined;
        const onDown = function (ev) {
          const target = ev.target;
          if (target && typeof target.closest === 'function' && target.closest('[' + ROOT_ATTR + ']')) return;
          setExpanded(false);
        };
        const onKey = function (ev) {
          if (ev.key === 'Escape') setExpanded(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return function () {
          document.removeEventListener('mousedown', onDown);
          document.removeEventListener('keydown', onKey);
        };
      }, [expanded]);

      // 状态写入
      function patchSub(id, patch) {
        setState(function (prev) {
          const draft = { v: 2, position: prev.position, subs: {} };
          for (let i = 0; i < SUBSCRIPTIONS.length; i += 1) {
            const key = SUBSCRIPTIONS[i].id;
            draft.subs[key] = prev.subs[key] ? Object.assign({}, emptySub(), prev.subs[key]) : emptySub();
          }
          const current = draft.subs[id] ? draft.subs[id] : emptySub();
          draft.subs[id] = Object.assign({}, current, patch);
          saveState(draft);
          return draft;
        });
      }
      // 分池额度写入：只作用于 Gemini AI Pro
      function patchPools(poolKey, patch) {
        setState(function (prev) {
          const draft = { v: 2, position: prev.position, subs: {} };
          for (let i = 0; i < SUBSCRIPTIONS.length; i += 1) {
            const key = SUBSCRIPTIONS[i].id;
            draft.subs[key] = prev.subs[key] ? Object.assign({}, emptySub(), prev.subs[key]) : emptySub();
          }
          const target = 'gemini-ai-pro';
          const cur = draft.subs[target];
          const pools = {
            gemini: normalizePool(cur.pools ? cur.pools.gemini : null),
            gpt: normalizePool(cur.pools ? cur.pools.gpt : null),
          };
          pools[poolKey] = Object.assign({}, pools[poolKey], patch);
          draft.subs[target] = Object.assign({}, cur, { pools: pools, calibratedAt: Date.now() });
          saveState(draft);
          return draft;
        });
      }
      function togglePosition() {
        setState(function (prev) {
          const draft = { v: 2, position: prev.position === 'bottom' ? 'top' : 'bottom', subs: prev.subs };
          saveState(draft);
          return draft;
        });
      }

      // 派生数据（不使用 useMemo）
      const liveRows = buildLiveRows(live, now);
      const codexRows = buildCodexRows(codex, now);
      const liveBySub = { 'opencode-go': liveRows, 'chatgpt-plus': codexRows };
      const geminiPools = mergePoolSources(geminiCli, gemini, now);
      const hasGeminiLive = geminiCli.status === 'ok' || gemini.status === 'ok';
      const geminiSnapshotAt =
        gemini.status === 'ok' && gemini.data && gemini.data.snapshotAt
          ? parseIso(gemini.data.snapshotAt)
          : null;
      const geminiCliAt = geminiCli.status === 'ok' ? geminiCli.fetchedAt : null;

      const evals = SUBSCRIPTIONS.map(function (meta) {
        const isPoolSub = meta.id === 'gemini-ai-pro';
        const st = state.subs[meta.id] ? Object.assign({}, emptySub(), state.subs[meta.id]) : emptySub();
        const base = evaluateSub(
          st,
          now,
          isPoolSub ? geminiPools : null,
          isPoolSub ? (geminiCliAt || geminiSnapshotAt) : null,
          isPoolSub,
        );
        // OpenCode 走官方接口，ChatGPT 走 Codex 会话快照；拿到数据就以官方为准
        const rows = liveBySub[meta.id];
        if (!rows) return { meta: meta, result: base };

        // 汇总只看还有效的窗口：过期的那条（重置时刻已过）不能代表当前额度
        const sum = summarizeLiveRows(rows, now);
        if (sum.allStale && manualFallback[meta.id]) {
          return {
            meta: meta,
            result: Object.assign({}, base, {
              live: false,
              allStale: true,
              hasStaleLive: true,
              liveRows: rows,
            }),
          };
        }
        const status = sum.status;
        const nextAt = sum.nextAt;
        const isCodex = meta.id === 'chatgpt-plus';
        // Codex 的时效用「源快照采样时刻」，不是 Host 刚读文件的时刻
        const codexSampledAt = isCodex && codex.data && codex.data.sampledAt
          ? parseIso(codex.data.sampledAt)
          : null;

        return {
          meta: meta,
          result: Object.assign({}, base, {
            status: status,
            quotaPct: sum.quotaPct,
            live: true,
            allStale: sum.allStale,
            hasStaleLive: false,
            liveRows: rows,
            liveFetchedAt: isCodex ? (codexSampledAt || codex.fetchedAt) : live.fetchedAt,
            liveSampled: isCodex,
            liveSource: isCodex ? 'Codex 会话快照' : '官方接口',
            windowRemainingMs: nextAt ? nextAt - now : null,
            windowEnded: false,
            coolRemainingMs: null,
          }),
        };
      });

      let hasProblem = false;
      for (let i = 0; i < evals.length; i += 1) {
        if (PROBLEM_STATUSES.indexOf(evals[i].result.status) >= 0) { hasProblem = true; break; }
      }
      let recommendedId = null;
      if (hasProblem) {
        for (let i = 0; i < evals.length; i += 1) {
          if (evals[i].result.status === 'ok') { recommendedId = evals[i].meta.id; break; }
        }
      }

      let nextReset = null;
      for (let i = 0; i < evals.length; i += 1) {
        const r = evals[i].result;
        if (r.windowRemainingMs !== null && r.windowRemainingMs > 0) {
          if (nextReset === null || r.windowRemainingMs < nextReset.result.windowRemainingMs) nextReset = evals[i];
        }
      }

      let lastCalibrated = null;
      for (let i = 0; i < evals.length; i += 1) {
        const t = evals[i].result.calibratedAt;
        if (t !== null && (lastCalibrated === null || t > lastCalibrated)) lastCalibrated = t;
      }

      const parts = [];
      for (let i = 0; i < evals.length; i += 1) {
        parts.push(evals[i].meta.name + ' ' + STATUS[evals[i].result.status].text);
      }
      const liveSummary = parts.join('；');

      const opencode = evals[0];
      const opencodeStatus = STATUS[opencode.result.status];
      const opencodeQuota = opencode.result.quotaPct;
      const chatgptQuota = evals[1] ? evals[1].result.quotaPct : null;
      const geminiQuota = evals[2] ? evals[2].result.quotaPct : null;
      const anchorTop = state.position !== 'bottom';

      const shellStyle = {
        position: 'fixed',
        right: 12,
        zIndex: 1200,
        display: 'flex',
        flexDirection: anchorTop ? 'column' : 'column-reverse',
        alignItems: 'flex-end',
        gap: 8,
        fontFamily: 'inherit',
      };
      shellStyle[anchorTop ? 'top' : 'bottom'] = anchorTop
        ? 'calc(var(--dsh-windows-titlebar-height, 0px) + 12px)'
        : '16px';

      const dots = [];
      for (let i = 0; i < evals.length; i += 1) {
        dots.push(h(Dot, { key: evals[i].meta.id, token: STATUS[evals[i].result.status].token, size: 8 }));
      }

      const pill = h('button', {
        type: 'button',
        onClick: function () { setExpanded(!expanded); },
        'aria-expanded': expanded ? 'true' : 'false',
        'aria-controls': 'dsh-multi-quota-panel',
        title: expanded ? '收起额度监控面板' : '展开额度监控面板',
        style: {
          display: 'flex', alignItems: 'center', gap: 8, minHeight: 36,
          padding: '7px 12px', borderRadius: 99,
          background: 'var(--dsw-alias-bg-overlay)',
          border: '1px solid var(--dsw-alias-border-l2)',
          boxShadow: '0 3px 14px rgba(0,0,0,0.16)',
          cursor: 'pointer', userSelect: 'none', font: 'inherit',
        },
      },
        h('span', { style: { display: 'flex', gap: 4, alignItems: 'center' } },
          dots,
          h(Hidden, null, liveSummary),
        ),
        h('span', { style: { fontSize: 12, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', whiteSpace: 'nowrap' } },
          opencodeQuota === null ? 'OpenCode ' + opencodeStatus.text : 'OpenCode ' + opencodeQuota + '%'),
        chatgptQuota !== null ? h('span', { style: { fontSize: 12, fontWeight: 600, color: STATUS[evals[1].result.status].token, whiteSpace: 'nowrap' } },
          'GPT ' + chatgptQuota + '%') : null,
        geminiQuota !== null ? h('span', { style: { fontSize: 12, fontWeight: 600, color: STATUS[evals[2].result.status].token, whiteSpace: 'nowrap' } },
          'GM ' + geminiQuota + '%') : null,
        h('span', { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' } },
          nextReset ? nextReset.meta.short + ' 重置 ' + fmtRemain(nextReset.result.windowRemainingMs) : '无计时'),
        h('span', { style: { fontSize: 10, fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' } },
          expanded ? '收起' : '展开'),
      );

      function refreshSub(id) {
        if (id === 'opencode-go') setUsageTick(function (t) { return t + 1; });
        else if (id === 'chatgpt-plus') setCodexTick(function (t) { return t + 1; });
        else if (id === 'gemini-ai-pro') setGeminiTick(function (t) { return t + 1; });
      }
      function toggleManualFallback(id) {
        setManualFallback(function (prev) {
          const next = Object.assign({}, prev);
          next[id] = !prev[id];
          return next;
        });
      }

      const cards = evals.map(function (e) {
        const isGemini = e.meta.id === 'gemini-ai-pro';
        return h(SubscriptionCard, {
          key: e.meta.id,
          meta: e.meta,
          result: e.result,
          now: now,
          isRecommended: recommendedId === e.meta.id,
          liveError: e.meta.id === 'opencode-go' && live.status === 'error'
            ? live.error
            : e.meta.id === 'chatgpt-plus' && codex.status === 'error'
              ? codex.error
              : null,
          geminiCliError: isGemini && geminiCli.status === 'error' ? geminiCli.error : null,
          geminiSnapError: isGemini && gemini.status === 'error' ? gemini.error : null,
          geminiSnapshotAt: geminiSnapshotAt,
          geminiCliAt: geminiCliAt,
          geminiLive: isGemini && hasGeminiLive,
          onRefreshLive: function () { refreshSub(e.meta.id); },
          onToggleManualFallback: function () { toggleManualFallback(e.meta.id); },
          autoInfo: activity ? activity[e.meta.id] : null,
          autoTrack: !(state.subs[e.meta.id] && state.subs[e.meta.id].autoTrack === false),
          onToggleAuto: function () {
            const cur = state.subs[e.meta.id] ? state.subs[e.meta.id].autoTrack !== false : true;
            patchSub(e.meta.id, { autoTrack: !cur });
          },
          onRestartWindow: function () { patchSub(e.meta.id, { windowStartedAt: Date.now(), limitedAt: null }); },
          onMarkLimited: function () { patchSub(e.meta.id, { limitedAt: Date.now() }); },
          onClearLimited: function () { patchSub(e.meta.id, { limitedAt: null }); },
          onRecalibrate: function (v) { patchSub(e.meta.id, { quotaPct: v, calibratedAt: Date.now() }); },
          onClearCalibration: function () { patchSub(e.meta.id, emptySub()); },
          editing: editing === e.meta.id,
          onToggleEditing: function () { setEditing(editing === e.meta.id ? null : e.meta.id); },
          onSetPool: function (poolKey, winKey, v) {
            const cur = state.subs[e.meta.id] && state.subs[e.meta.id].pools
              && state.subs[e.meta.id].pools[poolKey]
              ? state.subs[e.meta.id].pools[poolKey]
              : null;
            patchPools(poolKey, manualPatch(cur, winKey, v, Date.now()));
          },
          onResetPool: function (poolKey, winKey) {
            const now = Date.now();
            const patch = {};
            patch[winKey] = 100;
            patch[winKey + 'At'] = now + (winKey === 'fiveH' ? WINDOW_MS : WEEK_MS);
            patch[winKey + 'CalibratedAt'] = now;
            patchPools(poolKey, patch);
          },
        });
      });

      const panel = expanded ? h('div', {
        id: 'dsh-multi-quota-panel',
        role: 'region',
        'aria-label': '多订阅额度监控面板',
        style: {
          width: 'min(380px, calc(100vw - 24px))',
          maxHeight: 'min(640px, calc(100vh - 140px))',
          overflowY: 'auto',
          borderRadius: 14,
          background: 'var(--dsw-alias-bg-layer-1)',
          border: '1px solid var(--dsw-alias-border-l2)',
          boxShadow: '0 10px 34px rgba(0,0,0,0.20)',
          padding: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 9,
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 } },
          h('div', null,
            h('div', { style: { fontSize: 14, fontWeight: 700, color: 'var(--dsw-alias-label-primary)' } }, '多订阅额度监控'),
            h('div', { style: { fontSize: 10, color: 'var(--dsw-alias-label-secondary)', marginTop: 2 } },
              (liveRows ? 'OpenCode 官方实时' : live.status === 'error' ? 'OpenCode 接口离线' : '正在读取 OpenCode…')
              + ' · '
              + (codexRows ? 'ChatGPT 官方快照' : codex.status === 'error' ? 'ChatGPT 快照缺失' : '正在读取 ChatGPT…')),
          ),
          h(ActionButton, {
            kind: 'ghost',
            title: '收起面板',
            ariaLabel: '收起面板',
            onClick: function () { setExpanded(false); },
          }, '关闭'),
        ),

        lastCalibrated === null && !liveRows && !codexRows && !hasGeminiLive ? h('div', {
          style: {
            fontSize: 11, lineHeight: 1.5, padding: '7px 9px', borderRadius: 8,
            background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)',
          },
        }, '尚未校准：额度显示为「—」。请用卡片里的百分比按钮校准，或在收到限流时点「我收到限流」。') : null,

        cards,

        h('div', { style: { fontSize: 10, lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary)' } },
          '状态：正常（>40%）、注意（20%~40%）、偏低（<20%）、限流中、待确认（窗口走完待你核实）、未校准。'),
        h('div', { style: { fontSize: 10, lineHeight: 1.55, color: 'var(--dsw-alias-label-secondary)' } },
          'OpenCode Go 与 ChatGPT Plus 为官方数据（前者实时接口、后者 Codex 会话快照）。Gemini AI Pro 在 Antigravity 里分「Gemini 池」与「Claude/GPT 池」，优先通过官方 CLI 自动读取，不可用时依次退回 IDE 本地快照与手动校准。数据仅存本机，密钥不出本机进程。'),

        h('div', { style: { display: 'flex', justifyContent: 'flex-end' } },
          h(ActionButton, {
            kind: 'ghost',
            title: '切换悬浮胶囊停靠的位置',
            onClick: togglePosition,
          }, anchorTop ? '移到右下' : '移到右上'),
        ),
      ) : null;

      return h('div', { style: shellStyle, [ROOT_ATTR]: '1' },
        pill,
        panel,
        h('div', {
          'aria-live': 'polite',
          style: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0,0,0,0)' },
        }, liveSummary),
      );
    }

    if (typeof globalThis !== 'undefined' && typeof globalThis.__DSH_MULTI_QUOTA_TEST__ === 'function') {
      globalThis.__DSH_MULTI_QUOTA_TEST__({
        fmtRemain: fmtRemain,
        fmtDayClock: fmtDayClock,
        parseIso: parseIso,
        buildLiveRows: buildLiveRows,
        buildCodexRows: buildCodexRows,
        summarizeLiveRows: summarizeLiveRows,
        manualPatch: manualPatch,
        emptySub: emptySub,
        emptyPool: emptyPool,
        applyGeminiCliResponse: applyGeminiCliResponse,
        applyGeminiSnapResponse: applyGeminiSnapResponse,
        mergePoolSources: mergePoolSources,
        evaluateSub: evaluateSub,
        SourceBadge: SourceBadge,
      });
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({
            name: 'shell.overlay',
            id: 'dsh-multi-quota',
            order: 500,
            label: '多订阅额度监控',
          }, QuotaMonitorPanel);
        });
      },
    };
  },
});
