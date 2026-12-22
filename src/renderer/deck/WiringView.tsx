import { useState } from 'react';
import { CircleAlert, CircleCheck, Minus, Pencil, Plus, RefreshCw } from 'lucide-react';
import { formatCommandArgs, parseCommandArgs } from '../../shared/args';
import { AGENTS, WORKER_IDS, type WorkerId } from '../../shared/agents';
import type { McpEntry, McpServerConfig, MountTarget, ViewState } from '../../shared/domain';
import { formatAgo } from '../../shared/format';
import { call, useLoad } from '../lib/api';
import { AgentIcon } from '../ui/AgentIcon';
import { Button, Dialog, Empty, IconButton, Segmented, Switch, attempt } from '../ui/kit';

export function WiringView({ state, now }: { state: ViewState; now: number }) {
  return (
    <div className="page">
      <header className="page-head">
        <h1>接线</h1>
      </header>
      <Mounts state={state} now={now} />
      <Servers />
      <Network state={state} now={now} />
    </div>
  );
}

const MOUNT_TEXT: Record<MountTarget['state'], string> = { mounted: '已接入', outdated: '需要修复', absent: '未接入', blocked: '配置文件有问题' };
const GAINS: Record<WorkerId, string> = {
  claude: 'MCP 工具，以及等待批准和完成时的提醒',
  codex: 'MCP 工具，以及每轮完成时的提醒',
  antigravity: 'MCP 工具'
};

function Mounts({ state, now }: { state: ViewState; now: number }) {
  const { targets, nodeAvailable, lastBackupAtMs, chainedNotify } = state.mount;
  const missing = targets.filter(t => t.state === 'absent' || t.state === 'outdated').map(t => t.agent);
  return (
    <section>
      <header className="section-head">
        <div>
          <h2>让 Agent 认识彼此</h2>
          <p className="muted">接入后，它们能查额度、互相留言和请教，并在需要你时通知你。改动前自动备份，随时可以撤销。</p>
        </div>
        {missing.length > 1 && (
          <Button tone="primary" onClick={() => void attempt(() => call('mount.apply', { agents: missing }), '已接入，重启对应的 Agent 后生效')}>
            全部接入
          </Button>
        )}
      </header>
      {!nodeAvailable && (
        <p className="notice">
          <CircleAlert size={15} /> 没有找到 Node.js。接入用的脚本需要它，请先安装再接入。
        </p>
      )}
      <ul className="rows">
        {targets.map(t => (
          <li key={t.agent} className="row row-tall">
            <AgentIcon agent={t.agent} size={18} />
            <div className="row-main" title={t.files.join('\n')}>
              <strong>{AGENTS[t.agent].name}</strong>
              <span>{t.detail ?? GAINS[t.agent]}</span>
            </div>
            <span className="state" data-state={t.state}>
              {t.state === 'mounted' ? <CircleCheck size={14} /> : t.state === 'absent' ? null : <CircleAlert size={14} />}
              {MOUNT_TEXT[t.state]}
            </span>
            <div className="row-fixed">
              {t.state === 'mounted' ? (
                <Button small onClick={() => void attempt(() => call('mount.remove', { agents: [t.agent] }), '已撤销')}>
                  撤销
                </Button>
              ) : t.state === 'blocked' ? (
                <Button small onClick={() => void attempt(() => call('mount.refresh'))}>
                  重新检查
                </Button>
              ) : (
                <Button small onClick={() => void attempt(() => call('mount.apply', { agents: [t.agent] }), `已接入，重启 ${AGENTS[t.agent].name} 后生效`)}>
                  {t.state === 'outdated' ? '修复' : '接入'}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {(chainedNotify || lastBackupAtMs) && (
        <p className="muted footnote">
          {chainedNotify && `Codex 原来的通知程序（${chainedNotify[0]}）仍会照常调用。`}
          {lastBackupAtMs && ` 最近一次备份：${formatAgo(lastBackupAtMs, now)}，保存在 ~/.agent-flyout/backups。`}
        </p>
      )}
    </section>
  );
}

function Servers() {
  const { value, set } = useLoad(() => call('mcp.report'), []);
  const [editing, setEditing] = useState<McpEntry | 'new' | null>(null);
  if (!value) return null;
  const problems = Object.entries(value.problems) as Array<[WorkerId, string]>;
  const flip = (agent: WorkerId, name: string, on: boolean) => attempt(async () => set(await call('mcp.toggle', { agent, name, on })));
  return (
    <section>
      <header className="section-head">
        <div>
          <h2>MCP 服务</h2>
          <p className="muted">写一次，三家各按自己的格式生效。关掉时原样存起来，再打开一个字都不会少。</p>
        </div>
        <Button onClick={() => setEditing('new')}>
          <Plus size={14} /> 添加
        </Button>
      </header>
      {problems.map(([agent, text]) => (
        <p key={agent} className="notice">
          <CircleAlert size={15} /> {text}
        </p>
      ))}
      {value.entries.length === 0 ? (
        <Empty title="还没有 MCP 服务">添加一个，就能同时写进 Claude、Codex 和 Antigravity。</Empty>
      ) : (
        <table className="matrix">
          <thead>
            <tr>
              <th scope="col">服务</th>
              {WORKER_IDS.map(a => (
                <th key={a} scope="col">
                  <AgentIcon agent={a} size={14} /> {AGENTS[a].name}
                </th>
              ))}
              <th aria-label="操作" />
            </tr>
          </thead>
          <tbody>
            {value.entries.map(e => (
              <tr key={e.name}>
                <th scope="row">
                  <strong>{e.name}</strong>
                  <code title={summary(e.config)}>{summary(e.config)}</code>
                </th>
                {WORKER_IDS.map(a => (
                  <td key={a}>
                    {value.problems[a] ? (
                      <Minus size={14} aria-label="配置文件有问题" />
                    ) : (
                      <Switch label={`在 ${AGENTS[a].name} 中启用 ${e.name}`} checked={e.slots[a].state === 'on'} onChange={on => void flip(a, e.name, on)} />
                    )}
                  </td>
                ))}
                <td>
                  <IconButton label={`编辑 ${e.name}`} onClick={() => setEditing(e)}>
                    <Pencil size={14} />
                  </IconButton>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editing && <ServerDialog entry={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onSaved={set} />}
    </section>
  );
}

const summary = (c: McpServerConfig) => c.url ?? `${c.command} ${formatCommandArgs(c.args)}`.trim();
const pairs = (o: Record<string, string> = {}) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join('\n');
const unpairs = (text: string) =>
  Object.fromEntries(
    text
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.includes('='))
      .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()])
  );

function ServerDialog({ entry, onClose, onSaved }: { entry: McpEntry | null; onClose(): void; onSaved(r: Awaited<ReturnType<typeof load>>): void }) {
  const c = entry?.config;
  const [remote, setRemote] = useState(Boolean(c?.url));
  const [name, setName] = useState(c?.name ?? '');
  const [command, setCommand] = useState(c ? formatCommandArgs([c.command, ...c.args].filter(Boolean)) : '');
  const [url, setUrl] = useState(c?.url ?? '');
  const [extra, setExtra] = useState(pairs(c?.url ? c.headers : c?.env));
  const [targets, setTargets] = useState<WorkerId[]>(entry ? WORKER_IDS.filter(a => entry.slots[a].state === 'on') : WORKER_IDS);
  const [confirming, setConfirming] = useState(false);

  const save = () => {
    const [cmd = '', ...args] = parseCommandArgs(command);
    const config: McpServerConfig = remote
      ? { name, command: '', args: [], env: {}, url: url.trim(), headers: unpairs(extra) }
      : { name, command: cmd, args, env: unpairs(extra) };
    void attempt(async () => {
      onSaved(await call('mcp.save', { config, targets }));
      onClose();
    }, '已保存，重启对应的 Agent 后生效');
  };

  return (
    <Dialog title={entry ? `编辑 ${entry.name}` : '添加 MCP 服务'} onClose={onClose}>
      <div className="form">
        <Segmented
          label="类型"
          value={remote ? 'remote' : 'local'}
          options={[
            { value: 'local', label: '本机命令' },
            { value: 'remote', label: '远程网址' }
          ]}
          onChange={v => {
            setRemote(v === 'remote');
            setExtra('');
          }}
        />
        <label>
          名称
          <input value={name} disabled={entry !== null} placeholder="例如 github" onChange={e => setName(e.target.value)} />
        </label>
        {remote ? (
          <label>
            网址
            <input value={url} placeholder="https://…" onChange={e => setUrl(e.target.value)} />
          </label>
        ) : (
          <label>
            启动命令
            <input className="mono" value={command} placeholder="npx -y @scope/server --flag" onChange={e => setCommand(e.target.value)} />
          </label>
        )}
        <label>
          {remote ? '请求头' : '环境变量'}
          <textarea className="mono" rows={3} value={extra} placeholder={'每行一个，名称=值'} onChange={e => setExtra(e.target.value)} />
        </label>
        <fieldset>
          <legend>写入</legend>
          {WORKER_IDS.map(a => (
            <label key={a} className="check">
              <input type="checkbox" checked={targets.includes(a)} onChange={e => setTargets(t => (e.target.checked ? [...t, a] : t.filter(x => x !== a)))} />
              <AgentIcon agent={a} size={14} /> {AGENTS[a].name}
            </label>
          ))}
        </fieldset>
      </div>
      <footer>
        {entry && (
          <Button
            tone="danger"
            onClick={() =>
              confirming
                ? void attempt(async () => {
                    onSaved(await call('mcp.remove', { name: entry.name }));
                    onClose();
                  }, '已删除')
                : setConfirming(true)
            }
          >
            {confirming ? '确认从三家删除' : '删除'}
          </Button>
        )}
        <span className="grow" />
        <Button onClick={onClose}>取消</Button>
        <Button tone="primary" disabled={!name.trim() || targets.length === 0 || !(remote ? url : command).trim()} onClick={save}>
          保存
        </Button>
      </footer>
    </Dialog>
  );
}
const load = () => call('mcp.report');

function Network({ state, now }: { state: ViewState; now: number }) {
  const [busy, setBusy] = useState(false);
  const { net } = state;
  const probe = async () => {
    setBusy(true);
    await attempt(() => call('net.probe'));
    setBusy(false);
  };
  return (
    <section>
      <header className="section-head">
        <div>
          <h2>网络</h2>
          <p className="muted">
            {net.checkedAtMs ? `${net.proxy ? `经系统代理 ${net.proxy}` : '没有使用代理'}，${formatAgo(net.checkedAtMs, now)}检查` : '看看各家服务能不能连上，走的是不是代理。'}
          </p>
        </div>
        <Button disabled={busy} onClick={() => void probe()}>
          <RefreshCw size={14} className={busy ? 'spin' : ''} /> {net.checkedAtMs ? '再测一次' : '检查连接'}
        </Button>
      </header>
      {net.endpoints.length > 0 && (
        <ul className="endpoints">
          {net.endpoints.map(e => (
            <li key={e.id} title={e.error ?? e.host}>
              <span>{e.label}</span>
              <strong data-bad={!e.ok || undefined}>{e.ok ? `${e.latencyMs} ms` : '连不上'}</strong>
              <small>{e.ok ? e.host : e.error}</small>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
