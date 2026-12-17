import React, { useEffect, useState } from 'react';
import { errorText } from '../../../shared/format';
import { formatCommandArgs, parseCommandArgs } from '../../../shared/args';
import type { UnifiedMcpEntry } from '../../../shared/types';
import { AgentIcon } from '../../components/AgentIcon';
import { ConfirmIconButton, ToggleSwitch, UiIcon } from '../../components/UiPrimitives';
import { registerWidgetModule, type WidgetModuleProps } from '../registry';

const MCP_AGENT_LABELS: Record<'claude' | 'codex' | 'antigravity', string> = {
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'AGY'
};

const McpSwitchboardModule: React.FC<WidgetModuleProps> = () => {
  const [entries, setEntries] = useState<UnifiedMcpEntry[]>([]);
  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [command, setCommand] = useState('npx');
  const [argsText, setArgsText] = useState('');
  const [envText, setEnvText] = useState('');
  const [targets, setTargets] = useState({ claude: true, codex: true, antigravity: true });
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    if (!errorMsg) return;
    const t = window.setTimeout(() => setErrorMsg(''), 4000);
    return () => window.clearTimeout(t);
  }, [errorMsg]);

  const guard = async (key: string, fn: () => Promise<UnifiedMcpEntry[]>) => {
    setPendingKey(key);
    setErrorMsg('');
    try {
      setEntries(await fn());
      return true;
    } catch (err) {
      setErrorMsg(`操作失败：${errorText(err)}`);
      return false;
    } finally {
      setPendingKey(null);
    }
  };

  const refresh = async () => {
    await guard('__refresh', () => window.agentFlyout.listMcpServers());
    setLoading(false);
  };

  const validName = /^[\w.@-]+$/.test(name.trim());
  const duplicate = !editingName && entries.some(e => e.name === name.trim());

  useEffect(() => {
    void refresh();
  }, []);

  const handleToggle = (agent: 'claude' | 'codex' | 'antigravity', srvName: string, enable: boolean) =>
    guard(`${srvName}:${agent}`, () => window.agentFlyout.toggleMcpServer(agent, srvName, enable));

  const handleEdit = (item: UnifiedMcpEntry) => {
    setEditingName(item.name);
    setName(item.name);
    setCommand(item.canonical.command || '');
    setArgsText(formatCommandArgs(item.canonical.args || []));
    setEnvText(
      Object.entries(item.canonical.env || {})
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
    );
    setTargets({
      claude: item.agents.claude.enabled,
      codex: item.agents.codex.enabled,
      antigravity: item.agents.antigravity.enabled
    });
    setShowAdd(true);
  };

  const handleDelete = (srvName: string) => guard(`${srvName}:delete`, () => window.agentFlyout.removeMcpServer(srvName));

  const handleSyncAdd = async () => {
    if (!name.trim() || !command.trim()) {
      setErrorMsg('请填写 MCP 名称与启动命令');
      return;
    }
    if (!validName && name.trim() !== editingName) {
      setErrorMsg('名称只能包含字母、数字、. _ - @（会写入 TOML/JSON 键名）');
      return;
    }
    if (!targets.claude && !targets.codex && !targets.antigravity) {
      setErrorMsg('请至少选择一个下发目标');
      return;
    }
    const args = parseCommandArgs(argsText);
    const env: Record<string, string> = {};
    for (const line of envText.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) {
        env[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
    const ok = await guard('__sync', () =>
      window.agentFlyout.upsertMcpSync({ name: name.trim(), command: command.trim(), args, env }, targets)
    );
    if (!ok) return;
    // Renaming during edit: drop the old entry so it doesn't linger as a duplicate.
    if (editingName && editingName !== name.trim()) {
      await guard(`${editingName}:delete`, () => window.agentFlyout.removeMcpServer(editingName));
    }
    resetForm();
  };

  const resetForm = () => {
    setShowAdd(false);
    setEditingName(null);
    setName('');
    setCommand('npx');
    setArgsText('');
    setEnvText('');
    setTargets({ claude: true, codex: true, antigravity: true });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
      <div className="card">
        <div className="card-title">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            三端 MCP 统一开关
            {!loading && <span className="badge-pill">{entries.length} 个</span>}
          </span>
          <div className="row-wrap" style={{ gap: 4 }}>
          <button
            className="icon-btn sm"
            title="重新读取三端配置"
            disabled={pendingKey === '__refresh'}
            onClick={() => void refresh()}
          >
            <UiIcon name="refresh" size={12} className={pendingKey === '__refresh' ? 'spin' : undefined} />
          </button>
          <button
            className={`btn sm ${showAdd ? '' : 'primary'}`}
            onClick={() => (showAdd ? resetForm() : setShowAdd(true))}
          >
            {showAdd ? '取消' : (
              <>
                <UiIcon name="plus" size={12} />
                三端同步录入
              </>
            )}
          </button>
          </div>
        </div>
        <div className="muted">
          停用时无损暂存原参数与环境变量，再次开启一键还原；支持带空格引号路径与三端同步编辑。
        </div>

        {errorMsg && <div className="inline-alert danger">{errorMsg}</div>}

        {showAdd && (
          <div className="recessed-box expand-enter" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {editingName && <div className="muted">正在编辑 <b>{editingName}</b></div>}
            {duplicate && <div className="muted" style={{ color: 'var(--warning)' }}>已存在同名 MCP，保存将覆盖其配置</div>}
            <input
              className="input-box"
              placeholder="MCP 名称（例如 filesystem / github）"
              value={name}
              onChange={e => setName(e.target.value)}
            />
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: 6 }}>
              <input
                className="input-box"
                placeholder="命令（如 npx / node）"
                value={command}
                onChange={e => setCommand(e.target.value)}
              />
              <input
                className="input-box"
                placeholder='参数（支持引号，如 "C:\My Path\srv.js" --flag）'
                value={argsText}
                onChange={e => setArgsText(e.target.value)}
              />
            </div>
            <textarea
              className="textarea-box"
              rows={2}
              placeholder="环境变量（每行 KEY=VALUE，可选）"
              value={envText}
              onChange={e => setEnvText(e.target.value)}
            />
            <div className="row-between">
              <div className="row-wrap" style={{ fontSize: 11, gap: 10 }}>
                {(['claude', 'codex', 'antigravity'] as const).map(ag => (
                  <label key={ag} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
                    <ToggleSwitch
                      size="sm"
                      checked={targets[ag]}
                      onChange={checked => setTargets(t => ({ ...t, [ag]: checked }))}
                    />
                    <span>{MCP_AGENT_LABELS[ag]}</span>
                  </label>
                ))}
              </div>
              <button className="btn sm primary" disabled={pendingKey === '__sync'} onClick={() => void handleSyncAdd()}>
                {pendingKey === '__sync' && <UiIcon name="refresh" size={11} className="spin" />}
                {editingName ? '保存并同步' : '同步下发'}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="card">
        {loading ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="skeleton" style={{ height: 58 }} />
            <div className="skeleton" style={{ height: 58 }} />
          </div>
        ) : entries.length === 0 ? (
          <div className="empty-state">三端暂未配置任何 MCP 服务。</div>
        ) : (
          <div className="stagger" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {entries.map(item => (
              <div key={item.name} className="recessed-box session-row" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="row-between">
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div style={{ fontWeight: 600 }}>{item.name}</div>
                    <div className="muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.canonical.url || `${item.canonical.command} ${item.canonical.args.join(' ')}`}
                    </div>
                  </div>
                  <div className="row-wrap" style={{ gap: 2, flexShrink: 0, flexWrap: 'nowrap' }}>
                    <button className="icon-btn sm" onClick={() => handleEdit(item)} title="编辑并重新同步">
                      <UiIcon name="edit" size={12} />
                    </button>
                    <ConfirmIconButton
                      icon="trash"
                      title="从三端配置与暂存彻底移除"
                      confirmLabel="确认移除"
                      disabled={pendingKey === `${item.name}:delete`}
                      onConfirm={() => handleDelete(item.name)}
                    />
                  </div>
                </div>
                <div className="row-wrap" style={{ gap: 5 }}>
                  {(['claude', 'codex', 'antigravity'] as const).map(ag => {
                    const st = item.agents[ag];
                    const pending = pendingKey === `${item.name}:${ag}`;
                    return (
                      <button
                        key={ag}
                        type="button"
                        disabled={pending}
                        className={`agent-chip ${st.enabled ? 'on' : ''} ${st.stashed && !st.enabled ? 'stashed' : ''} ${pending ? 'pending' : ''}`}
                        onClick={() => void handleToggle(ag, item.name, !st.enabled)}
                        title={`${ag}: ${st.enabled ? '已启用（点击无损停用）' : st.stashed ? '已无损暂存（点击一键恢复）' : '未配置（点击同步启用）'}`}
                      >
                        <AgentIcon agent={ag} size={11} />
                        <span>{MCP_AGENT_LABELS[ag]}</span>
                        {st.stashed && !st.enabled && <span className="chip-tag">暂存</span>}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

registerWidgetModule({
  meta: {
    id: 'mcp-switchboard',
    title: '三端 MCP 统一开关',
    shortTitle: 'MCP',
    description: '集中查看并无损启停三端 MCP，支持一处录入自动转换同步',
    defaultEnabled: true,
    placement: 'utility_tab'
  },
  Component: McpSwitchboardModule
});
