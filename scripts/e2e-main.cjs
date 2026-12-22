/** Clicks through the real app (windows, preload, IPC, hub, helper scripts) on the demo data. Started by e2e.mjs. */
const { app, BrowserWindow, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Electron itself crashes in shell.beep() on a Linux machine without a desktop, such as a CI runner.
let beeps = 0;
if (process.platform === 'linux') shell.beep = () => beeps++;

process.env.AGENT_FLYOUT_DEMO_STEP_MS = '150';
const { home, project } = require('./demo-main.cjs');
const data = process.env.AGENT_FLYOUT_DATA_DIR;
const shots = process.env.E2E_SHOTS;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const problems = [];
let strip, deck, passed = 0;

const run = (w, fn, ...args) => w.webContents.executeJavaScript(`(${fn})(...${JSON.stringify(args)})`, true);
async function until(what, probe, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v) return v;
    if (Date.now() > end) throw new Error(`没有等到：${what}`);
    await sleep(60);
  }
}
const sees = (w, text) => until(text, () => run(w, t => document.body.innerText.includes(t), text));
const gone = (w, text) => until(`${text} 消失`, () => run(w, t => !document.body.innerText.includes(t), text));
const click = (w, selector, text = '') =>
  until(`可点击的 ${selector} ${text}`, () =>
    run(w, (s, t) => {
      const el = [...document.querySelectorAll(s)].find(e => !e.disabled && (e.textContent.includes(t) || e.getAttribute('aria-label')?.includes(t)));
      el?.click();
      return Boolean(el);
    }, selector, text)
  );
const type = async (w, selector, text) => {
  await until(selector, () => run(w, s => (document.querySelector(s)?.focus(), Boolean(document.querySelector(s))), selector));
  await run(w, (s, t) => {
    const el = document.querySelector(s);
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, t);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, selector, text);
};
const invoke = (name, input) => run(deck, (n, i) => window.flyout.invoke(n, i), name, input);
const shot = async (w, name) => {
  if (!shots) return;
  await sleep(350);
  fs.writeFileSync(path.join(shots, `${name}.png`), (await w.webContents.capturePage()).toPNG());
};
const node = (script, args, input) =>
  new Promise((resolve, reject) => {
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
    const child = spawn(process.execPath, [script, ...args], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', d => (out += d));
    child.on('error', reject);
    child.on('close', () => resolve(out));
    child.stdin.end(input);
  });
const hook = (name, extra) =>
  node(path.join(data, 'bin', 'hook-relay.mjs'), [name], JSON.stringify({ cwd: project('blog-next'), session_id: 'e2e', ...extra }));

const steps = {
  async '悬浮条按内容调整大小'() {
    await until('悬浮条显示', () => strip.isVisible());
    await sees(strip, '后见底');
    const [w, h] = strip.getSize();
    if (w < 200 || w > 420 || h < 40) throw new Error(`尺寸不对 ${w}×${h}`);
  },
  async '点悬浮条打开主面板'() {
    await run(strip, () => {
      const bar = document.querySelector('.bar');
      const at = { bubbles: true, button: 0, pointerId: 1, screenX: 5, screenY: 5 };
      bar.setPointerCapture = () => {};
      bar.dispatchEvent(new PointerEvent('pointerdown', at));
      bar.dispatchEvent(new PointerEvent('pointerup', at));
    });
    await until('主面板', () => deck.isVisible());
    await sees(deck, '下一个活');
    await sees(deck, '照现在的速度跑下去');
    await shot(deck, 'now');
  },
  async '接入三家并复制脚本'() {
    await click(deck, '.rail button', '接线');
    await click(deck, '.btn', '全部接入');
    await until('三家已接入', () => run(deck, () => document.querySelectorAll('.state[data-state=mounted]').length === 3));
    const toml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
    if (!toml.startsWith('# my settings') || !toml.includes('agent-flyout')) throw new Error('config.toml 不对');
    await run(deck, () => document.querySelectorAll('.toast').forEach(t => (t.style.display = 'none')));
    await shot(deck, 'wiring');
  },
  async 'MCP 开关来回一次，配置不丢'() {
    const file = path.join(home, '.claude.json');
    const servers = () => JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers;
    const before = JSON.stringify(servers().github);
    await click(deck, '.switch', '在 Claude 中启用 github');
    await until('github 关闭', () => !servers().github);
    await until('开关关闭', () => run(deck, () => document.querySelector('.switch[aria-label="在 Claude 中启用 github"]').ariaChecked === 'false'));
    await click(deck, '.switch', '在 Claude 中启用 github');
    await until('github 恢复', () => JSON.stringify(servers().github) === before);
  },
  async 'Claude 等待批准时弹出提醒，继续后收起'() {
    const calm = strip.getSize()[1];
    await hook('Notification', { message: 'Claude needs your permission to use Bash' });
    await sees(strip, '在等你批准');
    await until('悬浮条变高', () => strip.getSize()[1] > calm || strip.getSize()[1] > 100);
    if (process.platform === 'linux' && beeps !== 1) throw new Error(`提示音响了 ${beeps} 次`);
    await shot(strip, 'strip-popup');
    await hook('UserPromptSubmit', { prompt: '继续' });
    await gone(strip, '在等你批准');
  },
  async '派任务，看到过程和回复，密钥被去掉'() {
    await click(deck, '.rail button', '任务');
    await click(deck, '.tasks aside .btn', '新任务');
    await shot(deck, 'compose');
    await type(deck, '.composer > textarea', `帮我审查退款接口的改动 token=ghp_${'a1B2'.repeat(9)}`);
    await click(deck, '.composer .segmented button', 'Codex');
    await click(deck, '.composer .btn-primary', '派出去');
    await sees(deck, '查找 orders.lock 的调用方');
    await shot(deck, 'running');
    await sees(deck, '锁会先过期');
    await sees(deck, '去掉 1 处密钥');
    if (await run(deck, () => document.body.innerText.includes('ghp_'))) throw new Error('密钥出现在界面上');
  },
  async '附带 Diff 会诊'() {
    await click(deck, '.tasks aside .btn', '新任务');
    await type(deck, '.composer > textarea', '这些改动可以合并吗？');
    await click(deck, '.composer .segmented button', '一起会诊');
    await click(deck, '.composer .switch', '附上未提交的改动');
    await click(deck, '.composer .btn-primary', '派出去');
    await sees(deck, '有一个会丢钱的缺口');
    await sees(deck, 'idempotencyKey');
  },
  async '撞上限额自动换人，都不行时可以重试'() {
    await click(deck, '.tasks aside .btn', '新任务');
    await type(deck, '.composer > textarea', '演示失败');
    await click(deck, '.composer .segmented button', '自动');
    await click(deck, '.composer .btn-primary', '派出去');
    await until('失败与重试', () => run(deck, () => document.querySelectorAll('.run-failed .btn').length > 0));
    const { value: state } = await invoke('state.get');
    const thread = state.threads.find(t => t.title === '演示失败');
    const { value } = await invoke('thread.get', { threadId: thread.id });
    if (new Set(value.runs.map(r => r.agent)).size < 2) throw new Error('没有换人');
    await shot(deck, 'failed');
  },
  async '停止正在执行的任务'() {
    await click(deck, '.tasks aside .btn', '新任务');
    await type(deck, '.composer > textarea', '这个会被停止');
    await click(deck, '.composer .segmented button', 'Claude');
    await click(deck, '.composer .btn-primary', '派出去');
    await click(deck, '.run .btn', '停止');
    await sees(deck, '已停止');
  },
  async 'Agent 通过 MCP 脚本查额度'() {
    const calls = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code', version: '1' }, capabilities: {} } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_recommend', arguments: {} } }
    ];
    const out = await node(path.join(data, 'bin', 'mcp-server.mjs'), [], calls.map(c => `${JSON.stringify(c)}\n`).join(''));
    const replies = out.trim().split('\n').map(l => JSON.parse(l));
    if (replies.find(r => r.id === 2).result.tools.length !== 7) throw new Error('工具数量不对');
    const answer = replies.find(r => r.id === 3).result;
    if (answer.isError || !/codex/i.test(answer.content[0].text)) throw new Error(JSON.stringify(answer));
  },
  async '账本读出历史日志'() {
    await click(deck, '.rail button', '账本');
    await sees(deck, 'payment-gateway');
    await until('柱状图', () => run(deck, () => document.querySelectorAll('.daily path').length > 30));
    await shot(deck, 'ledger');
  },
  async '命令面板'() {
    await run(deck, () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true })));
    await type(deck, '.palette input', '深色');
    await click(deck, '.palette li', '深色');
    await until('深色主题', () => run(deck, () => matchMedia('(prefers-color-scheme: dark)').matches));
    await click(deck, '.rail button', '此刻');
    await shot(deck, 'now-dark');
    await invoke('settings.update', { theme: 'light' });
  },
  async '缩放同时作用于悬浮条'() {
    await invoke('attention.dismissAll');
    await gone(strip, '忽略');
    const [w] = strip.getSize();
    await invoke('settings.update', { scale: 1.5 });
    await until('变大', () => strip.getSize()[0] > w * 1.4);
    await invoke('settings.update', { scale: 1 });
    await until('还原', () => Math.abs(strip.getSize()[0] - w) <= 2);
    await shot(strip, 'strip');
  },
  async '贴边折叠，移上去展开'() {
    await invoke('settings.update', { edgeDocked: 'right' });
    const hover = over => run(strip, o => window.flyout.invoke('strip.hover', { over: o }), over);
    await hover(false);
    await until('折叠', () => strip.getSize()[0] < 40);
    await shot(strip, 'tab');
    await hover(true);
    await until('展开', () => strip.getSize()[0] > 200);
  },
  async '界面拿不到令牌原文'() {
    await invoke('settings.setClaudeToken', { token: 'sk-ant-oat01-e2e-secret' });
    const text = JSON.stringify(await invoke('state.get'));
    if (text.includes('e2e-secret') || !text.includes('"claudeTokenSet":true')) throw new Error('令牌泄露');
    await invoke('settings.setClaudeToken', { token: null });
  }
};

app.whenReady().then(async () => {
  [strip, deck] = await until('两个窗口', () => {
    const all = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
    return all.length === 2 && all;
  });
  for (const w of [strip, deck]) {
    w.webContents.on('console-message', (_e, level, message) => level >= 3 && problems.push(`界面报错：${message}`));
    w.webContents.on('render-process-gone', () => problems.push('界面进程崩溃'));
  }
  for (const [name, step] of Object.entries(steps)) {
    try {
      await step();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      problems.push(`${name}：${err.message}`);
      console.log(`  ✗ ${name}：${err.message}`);
      await shot(deck, `failed-step-${problems.length}`);
    }
  }
  fs.writeFileSync(path.join(home, 'result.json'), JSON.stringify({ passed, total: Object.keys(steps).length, problems }));
  app.quit();
});
