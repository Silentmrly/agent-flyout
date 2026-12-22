/**
 * Electron entry for `pnpm demo` and the end-to-end check: the real app on an invented home folder.
 * Quotas and runs are made up here, so nothing asks a vendor and nothing touches the user's files.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const home = process.env.AGENT_FLYOUT_HOME;
if (!home || !fs.existsSync(path.join(home, '.demo'))) throw new Error('start this through scripts/demo.mjs');
const dist = path.join(__dirname, '..', 'dist', 'main', 'main');
const load = p => require(path.join(dist, p));

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const now = Date.now();
const project = name => path.join(home, 'projects', name);

// The same numbers on every start.
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const between = (a, b) => a + rnd() * (b - a);

/* ------------------------------------------------------------- projects */

function makeProjects() {
  for (const name of ['payment-gateway', 'blog-next', 'data-pipeline']) fs.mkdirSync(project(name), { recursive: true });
  const dir = project('payment-gateway');
  const file = path.join(dir, 'src', 'refund.ts');
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=demo', '-c', 'user.email=demo@example.com', ...args], { stdio: 'ignore' });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `export async function refund(id: string, amount: number) {\n  const order = await orders.get(id);\n  await gateway.refund(order.paymentId, amount);\n  await orders.update(id, { refunded: amount });\n}\n`);
  try {
    git('init', '-b', 'fix/refund-idempotency');
    git('add', '.');
    git('commit', '-m', 'init');
  } catch {
    return; // no git: the app says so by itself
  }
  fs.writeFileSync(file, `export async function refund(id: string, amount: number, key: string) {\n  const order = await orders.lock(id);\n  if (order.refunds.has(key)) return order.refunds.get(key);\n  const result = await gateway.refund(order.paymentId, amount, { idempotencyKey: key });\n  await orders.addRefund(id, key, result);\n  return result;\n}\n`);
}

/* ----------------------------------------------------------------- logs */

const jsonl = (file, rows) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map(r => `${JSON.stringify(r)}\n`).join(''));
};
const iso = ms => new Date(ms).toISOString();

/** 75 days of somebody who works mostly on weekdays, late morning to evening. */
function makeLogs() {
  const names = ['payment-gateway', 'payment-gateway', 'payment-gateway', 'blog-next', 'data-pipeline', 'data-pipeline'];
  for (let d = 75; d >= 0; d--) {
    const day = new Date(now - d * DAY);
    day.setHours(0, 0, 0, 0);
    const weekend = day.getDay() % 6 === 0;
    if (weekend && rnd() < 0.6) continue;
    const growth = 0.55 + 0.45 * (1 - d / 75);
    for (const agent of ['claude', 'codex', 'antigravity']) {
      const share = { claude: 1, codex: 0.75, antigravity: 0.5 }[agent];
      if (rnd() > (agent === 'antigravity' ? 0.75 : 0.93)) continue;
      const cwd = project(names[Math.floor(rnd() * names.length)]);
      const turns = Math.round(between(14, 46) * share * growth * (weekend ? 0.4 : 1));
      const total = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
      const rows = [];
      if (agent === 'codex') rows.push({ timestamp: iso(+day), type: 'session_meta', payload: { id: `demo-codex-${d}`, cwd, model: 'gpt-5.5' } });
      for (let i = 0; i < turns; i++) {
        const hour = rnd() < 0.55 ? between(10, 12.4) : rnd() < 0.7 ? between(14, 18.6) : between(20.5, 23.5);
        const at = +day + hour * HOUR;
        if (at > now - 40 * MIN) continue;
        const input = Math.round(between(1500, 14_000));
        const cached = Math.round(between(40_000, 190_000));
        const output = Math.round(between(400, 5200));
        if (agent === 'claude') {
          rows.push({
            type: 'assistant', uuid: `u${d}-${i}`, sessionId: `demo-claude-${d}`, timestamp: iso(at), cwd,
            message: { id: `m${d}-${i}`, model: rnd() < 0.35 ? 'claude-opus-5' : 'claude-sonnet-5', stop_reason: 'end_turn', content: [], usage: { input_tokens: input, cache_read_input_tokens: cached, cache_creation_input_tokens: Math.round(input * 0.6), output_tokens: output } }
          });
        } else if (agent === 'codex') {
          total.input_tokens += input + cached;
          total.cached_input_tokens += cached;
          total.output_tokens += output;
          rows.push({ timestamp: iso(at), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { ...total }, last_token_usage: { input_tokens: input + cached, cached_input_tokens: cached, output_tokens: output } } } });
        } else {
          rows.push({ created_at: iso(at), workspace: cwd, model: 'gemini-3.1-pro', input_tokens: input, cache_read_tokens: cached, output_tokens: output });
        }
      }
      const file = {
        claude: ['.claude', 'projects', 'demo', `${d}.jsonl`],
        codex: ['.codex', 'sessions', `rollout-${d}.jsonl`],
        antigravity: ['.gemini', 'antigravity', 'brain', `d${d}`, '.system_generated', 'logs', 'transcript.jsonl']
      }[agent];
      jsonl(path.join(home, ...file), rows);
    }
  }
  const session = (id, name, text, minutesAgo, stop) =>
    jsonl(path.join(home, '.claude', 'projects', 'live', `${id}.jsonl`), [
      { type: 'user', sessionId: id, timestamp: iso(now - (minutesAgo + 12) * MIN), cwd: project(name), message: { content: text } },
      { type: 'assistant', sessionId: id, timestamp: iso(now - minutesAgo * MIN), cwd: project(name), message: { stop_reason: stop, content: stop === 'tool_use' ? [{ type: 'tool_use', name: 'Bash' }] : [] } }
    ]);
  session('live-a', 'payment-gateway', '给退款接口补上幂等键，重复请求直接返回第一次的结果', 1, 'tool_use');
  session('live-b', 'blog-next', '首页首屏图片换成 AVIF，并检查 LCP', 95, 'end_turn');
  jsonl(path.join(home, '.codex', 'sessions', 'live.jsonl'), [
    { timestamp: iso(now - 14 * MIN), type: 'session_meta', payload: { id: 'live-c', cwd: project('data-pipeline') } },
    { timestamp: iso(now - 13 * MIN), type: 'event_msg', payload: { type: 'user_message', message: '把每日汇总从全量重算改成增量' } },
    { timestamp: iso(now - 1 * MIN), type: 'event_msg', payload: { type: 'agent_message' } }
  ]);
}

/* --------------------------------------------------------------- quotas */

/** Remaining percent now, percent burnt per hour, hours until the refill, window length. */
const TANKS = {
  claude: [
    { id: 'claude-5h', label: '5小时', left: 38, burn: 24, resetIn: 2.9, minutes: 300 },
    { id: 'claude-7d', label: '7天', left: 61, burn: 1.1, resetIn: 74, minutes: 10080 }
  ],
  codex: [
    { id: 'codex-primary-300', label: '5小时', left: 82, burn: 9, resetIn: 3.6, minutes: 300 },
    { id: 'codex-secondary-10080', label: '7天', left: 67, burn: 0.5, resetIn: 101, minutes: 10080 }
  ],
  antigravity: [
    { id: 'agy-gemini-5h', label: '5小时', pool: 'Gemini', left: 0, burn: 0, resetIn: 1.35, minutes: 300 },
    { id: 'agy-gemini-7d', label: '7天', pool: 'Gemini', left: 44, burn: 0.7, resetIn: 55, minutes: 10080 },
    { id: 'agy-other-5h', label: '5小时', pool: 'Claude / GPT', left: 91, burn: 3, resetIn: 4.1, minutes: 300 }
  ],
  dsh: [{ id: 'dsh-balance', label: '余额', left: 46, burn: 0.35, resetIn: null, minutes: null }]
};
const PLANS = { claude: 'Claude max', codex: 'Codex pro', antigravity: 'Google AI Pro', dsh: null };

const windowsAt = (agent, at) =>
  TANKS[agent].map(t => ({
    id: t.id,
    label: t.label,
    windowMinutes: t.minutes,
    remainingPercent: Math.round(Math.min(100, Math.max(0, t.left - (t.burn * (at - now)) / HOUR)) * 10) / 10,
    resetsAtMs: t.resetIn === null ? null : now + t.resetIn * HOUR,
    ...(t.pool ? { pool: t.pool } : {})
  }));

function fakeProviders() {
  const { PROVIDERS } = load('telemetry/service');
  for (const agent of Object.keys(PROVIDERS)) {
    PROVIDERS[agent] = {
      agent,
      activeEveryMs: 30_000,
      idleEveryMs: 30_000,
      read: async ({ nowMs }) => ({
        source: 'official',
        atMs: nowMs,
        planLabel: PLANS[agent],
        windows: windowsAt(agent, nowMs),
        balance: agent === 'dsh' ? { cny: 23.1, ceilingCny: 50 } : null
      })
    };
  }
}

/* ----------------------------------------------------------------- runs */

const REPLIES = {
  claude:
    '改动方向是对的，**有一个会丢钱的缺口**：\n\n1. `orders.lock(id)` 之后如果 `gateway.refund` 超时，锁释放了但结果没有落库，重试会再退一次。先写入 `pending` 记录，再调网关。\n2. `refunds.has(key)` 没有校验金额。同一个键换了金额应该报错，而不是返回旧结果。\n\n```diff\n@@ src/refund.ts\n-  const result = await gateway.refund(order.paymentId, amount, { idempotencyKey: key });\n+  await orders.addRefund(id, key, { status: \'pending\', amount });\n+  const result = await gateway.refund(order.paymentId, amount, { idempotencyKey: key });\n```',
  codex:
    '我会先补两条测试再合并：\n\n- 并发发出两个相同 `key` 的请求，断言网关只被调用一次\n- 网关超时后重试，断言状态从 `pending` 变成 `done`\n\n`orders.lock` 的默认超时是 5 秒，而网关超时是 30 秒，**锁会先过期**。这一点比幂等键本身更急。',
  antigravity: '已在 Antigravity 里新开会话，回复请到 Antigravity 窗口查看。'
};
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), reject(new Error('已中止'))), { once: true });
  });

function fakeRunners() {
  const speed = Number(process.env.AGENT_FLYOUT_DEMO_STEP_MS || 900);
  const make = agent => async req => {
    for (const line of ['读取 src/refund.ts', '查找 orders.lock 的调用方，共 4 处', '对照网关文档里的幂等约定', '整理结论']) {
      req.onOutput(`${line}\n`);
      await sleep(speed, req.signal);
    }
    if (/演示失败/.test(req.prompt)) throw new Error("You've hit your usage limit. Try again later.");
    return { reply: REPLIES[agent], handoff: agent === 'antigravity' };
  };
  load('collab/runners').createRunners = () => ({ claude: make('claude'), codex: make('codex'), antigravity: make('antigravity') });
}

/* ------------------------------------------------------------- database */

function makeDatabase() {
  const { Database } = load('storage/database');
  const { SampleStore } = load('telemetry/samples');
  const { BoardStore } = load('collab/board');
  const { SettingsStore } = load('storage/settings');
  const db = new Database(process.env.AGENT_FLYOUT_DATA_DIR);
  const samples = new SampleStore(db);
  for (const agent of Object.keys(TANKS)) {
    for (let at = now - 80 * MIN; at < now; at += 5 * MIN) samples.record(agent, windowsAt(agent, at), at);
  }
  new SettingsStore(db, null).update({ activeWorkspace: project('payment-gateway').toLowerCase() });

  const board = new BoardStore(db);
  const place = name => board.resolve(project(name)).id;
  const age = db.sql.prepare('UPDATE collab_messages SET created_at_ms = ? WHERE id = ?');
  const thread = (name, minutesAgo, steps) => {
    const workspaceId = place(name);
    let threadId;
    steps.forEach((s, i) => {
      const msg = board.post({ workspaceId, threadId, ...s });
      threadId ??= msg.threadId;
      age.run(now - (minutesAgo - i) * MIN, msg.id);
    });
  };
  thread('payment-gateway', 34, [
    { sender: 'user', target: 'all', content: '退款接口加了幂等键，帮我看看还有没有会重复退款的情况', wantsReply: true },
    { sender: 'claude', content: REPLIES.claude },
    { sender: 'codex', content: REPLIES.codex }
  ]);
  thread('data-pipeline', 200, [
    { sender: 'user', target: 'codex', content: '每日汇总要跑 40 分钟，想改成增量。先说方案，不要动代码', wantsReply: true },
    { sender: 'codex', content: '按 `event_date` 分区重算最近 3 天，其余直接复用。\n\n| 方案 | 耗时 | 风险 |\n| --- | --- | --- |\n| 全量 | 40 分钟 | 无 |\n| 按天增量 | 约 3 分钟 | 迟到超过 3 天的数据要补跑 |' }
  ]);
  thread('blog-next', 1500, [
    { sender: 'user', target: 'claude', content: '首页 LCP 3.8 秒，先定位原因', wantsReply: true },
    { sender: 'claude', content: '首屏图没有声明尺寸，也没有 `fetchpriority="high"`，浏览器等 CSS 解析完才开始下载。' }
  ]);
  db.close();
}

/** A few MCP servers, so there is something to switch on and off. */
function makeConfigs() {
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ mcpServers: { github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' }, playwright: { command: 'npx', args: ['-y', '@playwright/mcp@latest'] } } }, null, 2)
  );
  fs.writeFileSync(
    path.join(home, '.codex', 'config.toml'),
    '# my settings\nmodel = "gpt-5.5"\n\n[mcp_servers.playwright]\ncommand = "npx"\nargs = ["-y", "@playwright/mcp@latest"]\n\n[mcp_servers.postgres]\ncommand = "uvx"\nargs = ["postgres-mcp", "--access-mode=restricted"]\n'
  );
}

require('electron').app.setVersion(require('../package.json').version);
makeProjects();
makeLogs();
makeConfigs();
makeDatabase();
fakeProviders();
fakeRunners();
require(path.join(dist, 'index.js'));
module.exports = { home, project };
