import React, { useEffect, useRef, useState } from 'react';
import { errorText } from '../../../shared/format';
import type { AgentId, GitGlanceInfo } from '../../../shared/types';
import { UiIcon } from '../../components/UiPrimitives';
import { usePersistentState } from '../../components/usePersistentState';
import { registerWidgetModule, type WidgetModuleProps } from '../registry';

/** Map porcelain status codes (M, A, D, R, ??, …) to a badge tone. */
function gitStatusTone(status: string): string {
  const s = status.trim();
  if (s.startsWith('?')) return 'untracked';
  if (s.includes('D')) return 'deleted';
  if (s.includes('A')) return 'added';
  if (s.includes('R') || s.includes('C')) return 'renamed';
  if (s.includes('U')) return 'conflict';
  return 'modified';
}

const GitGlanceModule: React.FC<WidgetModuleProps> = ({ state, onSwitchModule }) => {
  const ws = state.settings.activeWorkspace || state.recentWorkspaces[0] || '';
  const [info, setInfo] = useState<GitGlanceInfo | null>(null);
  const [targetAgent, setTargetAgent] = usePersistentState<AgentId | 'all'>('git:reviewTarget', 'codex');
  const [sending, setSending] = useState(false);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const seqRef = useRef(0);

  const loadGit = async () => {
    const seq = ++seqRef.current;
    if (!ws) {
      setInfo(null);
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      const res = await window.agentFlyout.getGitGlance(ws);
      // Ignore late responses from a previously selected workspace.
      if (seq === seqRef.current) setInfo(res);
    } catch (err) {
      if (seq === seqRef.current) setErrorMsg(`读取 Git 状态失败：${errorText(err)}`);
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    setInfo(null);
    void loadGit();
    // Keep the glance fresh while the tab is open (cheap: git status only).
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void loadGit();
    }, 20_000);
    return () => window.clearInterval(t);
  }, [ws]);

  const sendToReview = async () => {
    if (!ws) return;
    setSending(true);
    setErrorMsg('');
    try {
      await window.agentFlyout.captureAndSendGitDiff(ws, ws, targetAgent);
      onSwitchModule('collab');
    } catch (err) {
      setErrorMsg(`送审失败：${errorText(err)}`);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="card">
      <div className="card-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <UiIcon name="git" size={14} />
          Git 变更速览
        </span>
        <div className="row-wrap" style={{ gap: 6 }}>
          {info?.isRepo && <span className="badge-pill ok">分支 {info.branch}</span>}
          <button className="btn sm" disabled={loading || !ws} onClick={() => void loadGit()}>
            <UiIcon name="refresh" size={12} className={loading ? 'spin' : undefined} />
            刷新
          </button>
        </div>
      </div>

      {ws && (
        <div className="muted" style={{ marginTop: -4, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={ws}>
          {state.settings.activeWorkspace ? '当前工作区' : '最近工作区'} · {ws}
        </div>
      )}

      {errorMsg && <div className="inline-alert danger">{errorMsg}</div>}

      {!ws ? (
        <div className="empty-state">请先在顶部下拉栏选择一个工作区目录。</div>
      ) : !info && loading ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="skeleton" style={{ height: 20, width: '60%' }} />
          <div className="skeleton" style={{ height: 72 }} />
        </div>
      ) : !info?.isRepo ? (
        <div className="recessed-box muted">{info?.error || '当前目录不是 Git 仓库。'}</div>
      ) : (
        <>
          <div className="row-wrap" style={{ fontSize: 11 }}>
            <span className="badge-pill">已暂存 {info.stagedCount}</span>
            <span className="badge-pill warn">已修改 {info.modifiedCount}</span>
            <span className="badge-pill">未跟踪 {info.untrackedCount}</span>
          </div>
          {info.diffStat && (
            <pre
              className="recessed-box selectable muted"
              style={{
                margin: 0,
                fontFamily: '"Cascadia Mono", Consolas, monospace',
                fontSize: 10.5,
                overflowX: 'auto'
              }}
            >
              {info.diffStat}
            </pre>
          )}
          {info.files.length > 0 ? (
            <div
              className="recessed-box"
              style={{
                maxHeight: 220,
                overflowY: 'auto',
                display: 'flex',
                flexDirection: 'column',
                gap: 2,
                padding: 4
              }}
            >
              {info.files.map((f, idx) => {
                const slash = Math.max(f.path.lastIndexOf('/'), f.path.lastIndexOf('\\'));
                const dir = slash >= 0 ? f.path.slice(0, slash + 1) : '';
                const file = f.path.slice(slash + 1);
                return (
                  <div key={`${f.path}-${idx}`} className="git-file" title={f.path}>
                    <span className={`git-status ${gitStatusTone(f.status)}`}>{f.status.trim() || '?'}</span>
                    <span className="git-path">
                      <span className="git-name">{file}</span>
                      {/* rtl + LRM marks: ellipsis trims the start of long dirs while keeping slashes in place */}
                      {dir && <span className="git-dir">{`‎${dir}‎`}</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="recessed-box muted">工作区干净，暂无未提交改动。</div>
          )}
          {(info.totalFileCount ?? info.files.length) > info.files.length && (
            <div className="muted">另有 {(info.totalFileCount ?? 0) - info.files.length} 个文件未列出</div>
          )}

          <div className="row-between">
            <select
              className="workspace-select"
              style={{ maxWidth: 132 }}
              value={targetAgent}
              onChange={e => setTargetAgent(e.target.value as AgentId | 'all')}
              aria-label="审查对象"
            >
              <option value="codex">@Codex 审查</option>
              <option value="antigravity">@Antigravity 审查</option>
              <option value="claude">@Claude 审查</option>
              <option value="all">@全部三端</option>
            </select>
            <button
              className="btn primary"
              disabled={sending || info.files.length === 0}
              title={info.files.length === 0 ? '没有未提交的改动，无需送审' : '把未提交的改动发给 @目标 做只读审查'}
              onClick={() => void sendToReview()}
            >
              <UiIcon name={sending ? 'refresh' : 'send'} size={12} className={sending ? 'spin' : undefined} />
              送交协作室审查 Diff
            </button>
          </div>
        </>
      )}
    </div>
  );
};

registerWidgetModule({
  meta: {
    id: 'git-glance',
    title: 'Git 变更速览',
    shortTitle: 'Git',
    description: '实时展示当前项目分支、未提交文件数，并一键送交协作室审查',
    defaultEnabled: true,
    placement: 'utility_tab'
  },
  Component: GitGlanceModule
});
