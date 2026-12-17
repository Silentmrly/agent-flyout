import React, { useEffect, useRef, useState } from 'react';
import { errorText, workspaceLabels } from '../../../shared/format';
import { queueCollabDraft } from '../../components/collabHandoff';
import type { AgentId, PromptTemplate } from '../../../shared/types';
import { AgentBadgeTile } from '../../components/AgentIcon';
import { ConfirmIconButton, UiIcon } from '../../components/UiPrimitives';
import { registerWidgetModule, type WidgetModuleProps } from '../registry';

const LAUNCH_LABELS: Record<AgentId, string> = {
  claude: 'Claude 桌面端',
  codex: 'Codex 终端',
  antigravity: 'Antigravity',
  dsh: 'DSH'
};

const LauncherModule: React.FC<WidgetModuleProps> = ({ state, onSwitchModule }) => {
  const [prompts, setPrompts] = useState<PromptTemplate[]>([]);
  const [newTitle, setNewTitle] = useState('');
  const [newBody, setNewBody] = useState('');
  const [status, setStatus] = useState<{ text: string; tone: 'ok' | 'danger' } | null>(null);
  const [launching, setLaunching] = useState<AgentId | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [selectedWs, setSelectedWs] = useState(state.settings.activeWorkspace || state.recentWorkspaces[0] || '');
  const statusTimer = useRef<number | undefined>(undefined);
  const wsLabels = workspaceLabels(state.recentWorkspaces);
  const unsavedNewRef = useRef<{ title: string; body: string }>({ title: '', body: '' });

  /** Leave edit mode and bring back whatever new template was being typed before. */
  const exitEdit = () => {
    setEditingId(null);
    setNewTitle(unsavedNewRef.current.title);
    setNewBody(unsavedNewRef.current.body);
    unsavedNewRef.current = { title: '', body: '' };
  };

  // One shared timer: a newer message is never cleared early by an older timeout.
  const flash = (text: string, tone: 'ok' | 'danger' = 'ok', ms = 2600) => {
    window.clearTimeout(statusTimer.current);
    setStatus({ text, tone });
    statusTimer.current = window.setTimeout(() => setStatus(null), ms);
  };

  useEffect(() => () => window.clearTimeout(statusTimer.current), []);

  useEffect(() => {
    window.agentFlyout
      .getPrompts()
      .then(setPrompts)
      .catch(err => flash(`读取模板失败：${errorText(err)}`, 'danger'));
  }, []);

  useEffect(() => {
    if (!selectedWs && (state.settings.activeWorkspace || state.recentWorkspaces[0])) {
      setSelectedWs(state.settings.activeWorkspace || state.recentWorkspaces[0]);
    }
  }, [state.settings.activeWorkspace, state.recentWorkspaces, selectedWs]);

  const handleLaunch = async (agent: AgentId) => {
    if (launching) return;
    setLaunching(agent);
    try {
      const res = await window.agentFlyout.launchAgent(agent, selectedWs || null);
      flash(res.ok ? `已拉起 ${LAUNCH_LABELS[agent]}` : `启动失败：${res.error || '未知错误'}`, res.ok ? 'ok' : 'danger', 3200);
    } catch (err) {
      flash(`启动失败：${errorText(err)}`, 'danger', 3200);
    } finally {
      setLaunching(null);
    }
  };

  const handleAddPrompt = async () => {
    if (!newTitle.trim() || !newBody.trim()) {
      flash('请填写模板标题与内容', 'danger');
      return;
    }
    try {
      const updated = editingId
        ? prompts.map(p => (p.id === editingId ? { ...p, title: newTitle.trim(), body: newBody.trim() } : p))
        : [...prompts, { id: `p-${Date.now()}`, title: newTitle.trim(), category: 'Custom', body: newBody.trim() }];
      setPrompts(await window.agentFlyout.savePrompts(updated));
      flash(editingId ? '已保存修改' : '已添加模板');
      if (editingId) {
        exitEdit();
      } else {
        setNewTitle('');
        setNewBody('');
      }
    } catch (err) {
      flash(`保存失败：${errorText(err)}`, 'danger');
    }
  };

  const handleDeletePrompt = async (id: string) => {
    if (editingId === id) exitEdit();
    try {
      setPrompts(await window.agentFlyout.savePrompts(prompts.filter(p => p.id !== id)));
    } catch (err) {
      flash(`删除失败：${errorText(err)}`, 'danger');
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
      <div className="card">
        <div className="card-title">
          <span>快捷拉起 Agent</span>
          {status && (
            <span key={status.text} className={`badge-pill pop-in ${status.tone}`}>
              {status.text}
            </span>
          )}
        </div>
        <select
          className="input-box"
          value={selectedWs}
          onChange={e => setSelectedWs(e.target.value)}
          title={selectedWs || '在用户主目录启动'}
          aria-label="启动目录"
        >
          <option value="">默认用户目录</option>
          {state.recentWorkspaces.map(ws => (
            <option key={ws} value={ws} title={ws}>
              {wsLabels.get(ws) || ws}
            </option>
          ))}
        </select>
        <div className="launch-grid stagger">
          {(['claude', 'codex', 'antigravity'] as const).map(agent => (
            <button
              key={agent}
              type="button"
              className={`launch-tile ${launching === agent ? 'launching' : ''}`}
              disabled={Boolean(launching) && launching !== agent}
              onClick={() => void handleLaunch(agent)}
            >
              <AgentBadgeTile agent={agent} size={30} />
              <span style={{ fontWeight: 600, fontSize: 11 }}>{LAUNCH_LABELS[agent]}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          <span>常用 Prompt 模板库</span>
          <span className="badge-pill">{prompts.length} 条</span>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {prompts.length === 0 && <div className="empty-state">还没有模板，在下方添加一条常用 Prompt。</div>}
          {prompts.map(p => (
            <div
              key={p.id}
              className={`recessed-box session-row ${editingId === p.id ? 'editing' : ''}`}
              style={{ display: 'flex', flexDirection: 'column', gap: 5 }}
            >
              <div className="row-between">
                <span style={{ fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {p.title}
                </span>
                <div className="row-wrap" style={{ gap: 4, flexShrink: 0, flexWrap: 'nowrap' }}>
                  <button
                    className="icon-btn sm"
                    title="编辑模板"
                    aria-label={`编辑模板「${p.title}」`}
                    onClick={() => {
                      // Keep a half-typed new template aside instead of overwriting it.
                      if (!editingId) unsavedNewRef.current = { title: newTitle, body: newBody };
                      setEditingId(p.id);
                      setNewTitle(p.title);
                      setNewBody(p.body);
                    }}
                  >
                    <UiIcon name="edit" size={12} />
                  </button>
                  <button
                    className="btn sm"
                    onClick={() => {
                      void window.agentFlyout.copyText(p.body);
                      flash(`已复制「${p.title}」`);
                    }}
                    title="复制模板"
                  >
                    <UiIcon name="copy" size={11} />
                    复制
                  </button>
                  <button
                    className="btn sm primary"
                    title="放进协作室输入框，选好 @目标 再发送（不会直接发出或唤醒 Agent）"
                    onClick={() => {
                      // Used to post straight to the board as a 3-agent consult; now it lands in the
                      // composer so the user can edit it and pick who to ask first.
                      queueCollabDraft(selectedWs || null, p.body);
                      onSwitchModule('collab');
                    }}
                  >
                    <UiIcon name="send" size={11} />
                    放入协作室
                  </button>
                  <ConfirmIconButton icon="trash" title="删除模板" onConfirm={() => handleDeletePrompt(p.id)} />
                </div>
              </div>
              <div className="muted selectable clamp-2" title={p.body}>{p.body}</div>
            </div>
          ))}
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 6, borderTop: '1px solid var(--border-hairline)' }}>
          {editingId && (
            <div className="muted">
              正在编辑「{prompts.find(p => p.id === editingId)?.title}」
            </div>
          )}
          <input
            className="input-box"
            placeholder={editingId ? '模板标题' : '新增 Prompt 标题...'}
            value={newTitle}
            onChange={e => setNewTitle(e.target.value)}
          />
          <textarea
            className="textarea-box"
            rows={editingId ? 4 : 2}
            placeholder="Prompt 内容...（Ctrl+Enter 保存）"
            value={newBody}
            onChange={e => setNewBody(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void handleAddPrompt();
              }
            }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            {editingId && (
              <button
                className="btn sm ghost"
                onClick={exitEdit}
              >
                取消
              </button>
            )}
            <button
              className={`btn sm ${editingId ? 'primary' : ''}`}
              disabled={!newTitle.trim() || !newBody.trim()}
              onClick={() => void handleAddPrompt()}
            >
              <UiIcon name={editingId ? 'check' : 'plus'} size={12} />
              {editingId ? '保存修改' : '添加模板'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

registerWidgetModule({
  meta: {
    id: 'launcher',
    title: '快捷启动与 Prompt 库',
    shortTitle: '启动器',
    description: '按最近工作区一键启动各 Agent，管理常用 Prompt 模板并直发协作室',
    defaultEnabled: true,
    placement: 'primary_tab'
  },
  Component: LauncherModule
});
