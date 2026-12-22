import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { Services } from '../src/main/app/services';
import type { Runners } from '../src/main/collab/runners';
import { onCleanup, silentProviders, tempDir, until, win, HOUR } from './helpers';

const scriptsDir = path.resolve(__dirname, '..', 'scripts');

async function setup() {
  const home = tempDir();
  const dataDir = path.join(home, '.agent-flyout');
  const project = path.join(home, 'project');
  fs.mkdirSync(project);
  const reply = async () => ({ reply: '回复' });
  const s = new Services({
    homeDir: home,
    dataDir,
    scriptsDir,
    runners: { claude: reply, codex: reply, antigravity: reply } as Runners,
    providers: silentProviders({
      claude: [win(8, { resetsAtMs: Date.now() + HOUR })],
      codex: [win(90)]
    })
  });
  await s.start(0);
  onCleanup(() => s.stop());
  const { port, token } = JSON.parse(fs.readFileSync(path.join(dataDir, 'hub.json'), 'utf8'));
  const call = async (method: string, url: string, body?: unknown, auth = `Bearer ${token}`) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { method, headers: { Authorization: auth }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  return { s, home, dataDir, project, call };
}

function script(name: string, args: string[], dataDir: string, cwd: string) {
  return spawn(process.execPath, [path.join(scriptsDir, name), ...args], {
    cwd,
    env: { ...process.env, AGENT_FLYOUT_HUB_FILE: path.join(dataDir, 'hub.json'), AGENT_FLYOUT_BASE_DIR: dataDir }
  });
}

describe('hub', () => {
  it('needs the token for everything but health', async () => {
    const t = await setup();
    expect((await t.call('GET', '/api/health', undefined, '')).status).toBe(200);
    expect((await t.call('GET', '/api/quota/summary', undefined, 'Bearer nope')).status).toBe(401);
    expect((await t.call('GET', '/api/nothing')).status).toBe(404);
  });

  it('does not let a caller pose as the user or grant itself write access', async () => {
    const t = await setup();
    const post = (over: object) => t.call('POST', '/api/board/messages', { channel: t.project, content: 'hi', sender: 'claude', ...over });
    expect((await post({ sender: 'user' })).status).toBe(400);
    expect((await post({ sender: 'system' })).status).toBe(400);
    const r = await post({ allowWrite: true, autoTurnCount: -50 });
    expect(r.body.message).toMatchObject({ allowWrite: false, autoTurnCount: 1 });
    expect((await t.call('POST', '/api/board/messages', { sender: 'claude' })).status).toBe(400);
  });

  it('tells agents how long quota lasts and who should go next', async () => {
    const t = await setup();
    await t.s.telemetry.refreshAll();
    const { body } = await t.call('GET', '/api/quota/summary');
    expect(body.agents.map((a: { agent: string }) => a.agent)).toEqual(['claude', 'codex', 'antigravity']);
    expect(body.agents[0].windows[0].remainingPercent).toBe(8);
    expect((await t.call('GET', '/api/recommend')).body.best).toBe('codex');
    expect((await t.call('GET', '/api/recommend?exclude=codex')).body.best).not.toBe('codex');
  });

  it('warns about low quota once per cycle, even after it was dismissed', async () => {
    const t = await setup();
    await t.s.telemetry.refreshAll();
    const low = () => t.s.attention.list().filter(a => a.kind === 'quota_low');
    await until(() => low().length === 1);
    t.s.attention.dismiss(low()[0].id);
    await t.s.telemetry.refreshAll();
    await new Promise(r => setTimeout(r, 250));
    expect(low()).toEqual([]);
  });
});

describe('scripts', () => {
  it('serves MCP over stdio and knows who is calling', async () => {
    const t = await setup();
    const child = script('mcp-server.mjs', [], t.dataDir, t.project);
    onCleanup(() => child.kill());
    const answers = new Map<number, Record<string, any>>();
    readline.createInterface({ input: child.stdout }).on('line', l => {
      const m = JSON.parse(l);
      answers.set(m.id, m);
    });
    let id = 0;
    const rpc = async (method: string, params?: unknown) => {
      const n = ++id;
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
      return until(() => answers.get(n));
    };
    const tool = async (name: string, args = {}) => {
      const r = (await rpc('tools/call', { name, arguments: args })).result;
      return { error: Boolean(r.isError), data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
    };

    const init = await rpc('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code' } });
    expect(init.result.protocolVersion).toBe('2025-06-18');
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    expect((await rpc('tools/list')).result.tools.map((x: { name: string }) => x.name)).toEqual([
      'quota_read_summary',
      'agent_recommend',
      'board_read_messages',
      'board_post_message',
      'board_share_context',
      'board_acquire_write_lock',
      'board_release_write_lock'
    ]);

    const posted = await tool('board_post_message', { content: '帮我看看', targetAgent: 'codex', requestReply: true, sender: 'antigravity' });
    expect(posted.data.message.sender).toBe('claude');
    await until(() => t.s.board.threads()[0]?.messageCount === 2);
    const read = await tool('board_read_messages', { chainId: posted.data.message.chainId });
    expect(read.data.messages.map((m: { sender: string }) => m.sender)).toEqual(['claude', 'codex']);
    expect(read.data.channel.path).toBe(t.project);

    expect((await tool('board_acquire_write_lock')).data).toEqual({ ok: true, holder: 'claude' });
    expect(t.s.locks.list()).toMatchObject([{ holder: 'claude', workspacePath: t.project }]);
    await tool('board_release_write_lock');
    expect(t.s.locks.list()).toEqual([]);
    expect((await tool('board_post_message', { content: '' })).error).toBe(true);
    expect((await rpc('tools/call', { name: 'constructor' })).error.code).toBe(-32602);
  });

  it('turns Claude hooks into an approval request that clears itself', async () => {
    const t = await setup();
    const hook = async (arg: string, extra = {}) => {
      const child = script('hook-relay.mjs', [arg], t.dataDir, t.project);
      child.stdin.end(JSON.stringify({ session_id: 's1', cwd: t.project, ...extra }));
      await new Promise(r => child.on('close', r));
    };
    await hook('prompt', { prompt: '修一下登录' });
    expect(t.s.sessions.list()[0]).toMatchObject({ agent: 'claude', status: 'running', title: '修一下登录' });
    await hook('notification', { message: 'Claude needs your permission to use Bash' });
    expect(t.s.attention.popup()).toMatchObject({ kind: 'approval', severity: 'act', message: expect.stringContaining('Bash') });
    await hook('stop', { last_assistant_message: '好了' });
    expect(t.s.attention.list().filter(a => a.kind === 'approval')).toEqual([]);
    expect(t.s.sessions.activity('claude')).toBe('idle');
  });

  it('calls the original Codex notify program first', async () => {
    const t = await setup();
    const marker = path.join(t.home, 'called.json');
    fs.mkdirSync(path.join(t.dataDir, 'backups'), { recursive: true });
    fs.writeFileSync(
      path.join(t.dataDir, 'backups', 'codex-chained-notify.json'),
      JSON.stringify({ notify: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, process.argv.at(-1))`] })
    );
    const payload = JSON.stringify({ type: 'agent-turn-complete', 'thread-id': 'c9', cwd: t.project });
    const child = script('codex-notify-chain.mjs', [payload], t.dataDir, t.project);
    await new Promise(r => child.on('close', r));
    expect(await until(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8'))).toBe(payload);
    expect(t.s.sessions.list()[0]).toMatchObject({ agent: 'codex', id: 'c9', status: 'idle' });
  });
});
