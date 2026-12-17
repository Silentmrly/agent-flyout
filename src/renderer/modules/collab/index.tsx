import React, { useEffect, useRef, useState } from 'react';
import { errorText, workspaceLabels } from '../../../shared/format';
import type { AgentId, CollabMessage } from '../../../shared/types';
import { AgentIcon } from '../../components/AgentIcon';
import { RichText } from '../../components/RichText';
import { ConfirmIconButton, ToggleSwitch, UiIcon } from '../../components/UiPrimitives';
import { usePersistentState } from '../../components/usePersistentState';
import { channelIdForWorkspace, clearQueuedCollabDraft, peekQueuedCollabDraft } from '../../components/collabHandoff';
import { registerWidgetModule, type WidgetModuleProps } from '../registry';

const SENDER_NAMES: Record<string, string> = {
  user: '我',
  system: '系统',
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
  dsh: 'DSH'
};

const senderName = (s: string) => SENDER_NAMES[s] || s;

const STATUS_CHIP: Partial<Record<CollabMessage['status'], { label: string; tone: string }>> = {
  waking: { label: '唤醒中', tone: 'ok' },
  paused_circuit_breaker: { label: '已熔断', tone: 'warn' },
  aborted: { label: '已中断', tone: '' },
  error: { label: '失败', tone: 'danger' }
};

function formatMsgTime(ms: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return time;
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `昨天 ${time}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${time}`;
}

const CollabModule: React.FC<WidgetModuleProps> = ({ state }) => {
  // Open where the attention is: active workspace channel, else the channel with unread messages, else #global.
  const defaultChannel =
    (state.settings.activeWorkspace &&
      state.channels.find(c => c.workspacePath === state.settings.activeWorkspace)?.id) ||
    state.channels.find(c => c.unreadCount > 0)?.id ||
    '#global';

  // Text handed over from another tab (e.g. a prompt template) opens in its channel's composer.
  const queuedRef = useRef(peekQueuedCollabDraft());
  const [channelId, setChannelId] = useState<string>(() =>
    queuedRef.current ? channelIdForWorkspace(state.channels, queuedRef.current.workspacePath) : defaultChannel
  );
  const [messages, setMessages] = useState<CollabMessage[]>([]);
  // Draft (per channel) and target survive switching tabs or collapsing the panel.
  const [targetAgent, setTargetAgent] = usePersistentState<AgentId | 'all'>('collab:target', 'codex');
  const [requestReply, setRequestReply] = useState(true);
  // Write permission is one-shot: it applies to the next message only and resets after sending,
  // so a message sent later never silently inherits write access.
  const [allowWrite, setAllowWrite] = useState(false);
  const [draft, setDraft] = usePersistentState<string>(`collab:draft:${channelId}`, '');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const loadSeqRef = useRef(0);

  const loadMsgs = async (chId: string) => {
    const seq = ++loadSeqRef.current;
    try {
      const list = await window.agentFlyout.listMessages(chId);
      // Drop stale responses when the user switches channels quickly.
      if (seq !== loadSeqRef.current) return;
      const sig = (arr: CollabMessage[]) => arr.map(m => `${m.id}:${m.status}:${m.content.length}`).join(',');
      setMessages(prev => (sig(prev) === sig(list) ? prev : list));
    } catch (err) {
      if (seq === loadSeqRef.current) setErrorMsg(`读取消息失败：${errorText(err)}`);
    }
  };

  useEffect(() => {
    const queued = queuedRef.current;
    if (!queued) return;
    queuedRef.current = null;
    clearQueuedCollabDraft();
    setDraft(draft.trim() ? `${draft.trimEnd()}\n\n${queued.text}` : queued.text);
    setNotice('模板已放入输入框，确认 @目标 后再发送。');
    window.setTimeout(() => textareaRef.current?.focus(), 0);
  }, []);

  const skipWorkspaceSyncRef = useRef(Boolean(queuedRef.current));
  useEffect(() => {
    // Don't yank a handed-over draft away to the header's workspace channel on open.
    if (skipWorkspaceSyncRef.current) {
      skipWorkspaceSyncRef.current = false;
      return;
    }
    if (state.settings.activeWorkspace) {
      const matched = state.channels.find(c => c.workspacePath === state.settings.activeWorkspace);
      if (matched) setChannelId(matched.id);
    }
  }, [state.settings.activeWorkspace]);

  // Refetch on each broadcast (message status changes don't always bump channel metadata),
  // but only mark-read when there is something unread so we never trigger a broadcast loop.
  const activeUnread = state.channels.find(c => c.id === channelId)?.unreadCount ?? 0;

  useEffect(() => {
    void loadMsgs(channelId);
  }, [channelId, state.channels]);

  useEffect(() => {
    if (activeUnread > 0) void window.agentFlyout.markChannelRead(channelId);
  }, [channelId, activeUnread]);

  useEffect(() => {
    stickToBottomRef.current = true;
    seenIdsRef.current = new Set();
    setConfirmClear(false);
    setAllowWrite(false);
  }, [channelId]);

  // Write access only means something when an agent is actually woken.
  useEffect(() => {
    if (!requestReply) setAllowWrite(false);
  }, [requestReply]);

  // Auto-scroll only when the user is already reading the latest messages.
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTo({ top: el.scrollHeight, behavior: seenIdsRef.current.size ? 'smooth' : 'auto' });
    }
    const t = window.setTimeout(() => {
      seenIdsRef.current = new Set(messages.map(m => m.id));
    }, 400);
    return () => window.clearTimeout(t);
  }, [messages]);

  useEffect(() => {
    if (!confirmClear) return;
    const t = window.setTimeout(() => setConfirmClear(false), 3000);
    return () => window.clearTimeout(t);
  }, [confirmClear]);

  useEffect(() => {
    if (!errorMsg) return;
    const t = window.setTimeout(() => setErrorMsg(''), 4000);
    return () => window.clearTimeout(t);
  }, [errorMsg]);

  const [notice, setNotice] = useState('');
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(''), 3000);
    return () => window.clearTimeout(t);
  }, [notice]);

  const runBusy = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErrorMsg('');
    try {
      await fn();
    } catch (err) {
      setErrorMsg(`操作失败：${errorText(err)}`);
    } finally {
      setBusy(false);
    }
  };

  const handleSend = () =>
    runBusy(async () => {
      if (!draft.trim()) return;
      await window.agentFlyout.postCollabMessage({
        channelId,
        targetAgent,
        kind: 'chat',
        content: draft.trim(),
        requestReply,
        allowWrite: requestReply && allowWrite
      });
      setDraft('');
      setAllowWrite(false);
      stickToBottomRef.current = true;
      await loadMsgs(channelId);
    });

  const handleHandoff = async (kind: 'diff' | 'error' | 'consult') => {
    const activeCh = state.channels.find(c => c.id === channelId);
    const ws = activeCh?.workspacePath || state.settings.activeWorkspace || '';
    // Check preconditions before touching the board: these used to post a placeholder
    // message (and for errors even wake an agent) with nothing for it to work on.
    if (kind === 'diff' && !ws) {
      setErrorMsg('还没有绑定工作区：先在顶部选择项目工作区，或切到该项目的频道，再抓 Diff。');
      return;
    }
    if (kind === 'error' && !draft.trim()) {
      setNotice('先把报错日志粘贴到下方输入框，再点「打包报错排错」。');
      textareaRef.current?.focus();
      return;
    }
    // Consult wakes all three agents at once; without a question it only burns three quotas.
    if (kind === 'consult' && !draft.trim()) {
      setNotice('先在下方输入框写下要会诊的问题，再点「多端会诊」。');
      textareaRef.current?.focus();
      return;
    }
    await runBusy(async () => {
      if (kind === 'diff') {
        await window.agentFlyout.captureAndSendGitDiff(channelId, ws, targetAgent);
      } else if (kind === 'error') {
        await window.agentFlyout.postCollabMessage({
          channelId,
          targetAgent,
          kind: 'handoff_error',
          content: `[报错排错请求]\n${draft.trim()}`,
          requestReply,
          allowWrite: false
        });
        setDraft('');
      } else {
        const topic = draft.trim();
        await window.agentFlyout.postCollabMessage({
          channelId,
          targetAgent: 'all',
          kind: 'handoff_consult',
          content: `[多端会诊]\n${topic}`,
          requestReply: true,
          allowWrite: false
        });
        setDraft('');
      }
      stickToBottomRef.current = true;
      await loadMsgs(channelId);
    });
  };

  const activeChannel = state.channels.find(c => c.id === channelId);
  // Same disambiguation as the header: two "#app" channels show their parent folder.
  const channelPaths = state.channels.map(c => c.workspacePath).filter((p): p is string => Boolean(p));
  const channelLabels = workspaceLabels(channelPaths);
  const channelLabel = (ch: { name: string; workspacePath: string | null }) =>
    ch.workspacePath ? `#${channelLabels.get(ch.workspacePath) || ch.name.replace(/^#/, '')}` : ch.name;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {/* Channel & Emergency Stop Bar */}
      <div className="card">
        <div className="row-between">
          <select
            className="workspace-select"
            style={{ maxWidth: 210 }}
            value={channelId}
            onChange={e => setChannelId(e.target.value)}
            title={activeChannel?.workspacePath || '全局频道'}
            aria-label="协作频道"
          >
            {!activeChannel && channelId !== '#global' && (
              <option value={channelId}>#{channelId.split(/[\\/]/).filter(Boolean).pop() || channelId}</option>
            )}
            {state.channels.map(ch => (
              <option key={ch.id} value={ch.id} title={ch.workspacePath || undefined}>
                {channelLabel(ch)}
                {ch.unreadCount > 0 ? ` (${ch.unreadCount})` : ''}
              </option>
            ))}
          </select>
          <div className="row-wrap" style={{ gap: 4 }}>
            <button
              className="btn sm danger"
              onClick={() =>
                void runBusy(async () => {
                  const n = await window.agentFlyout.abortAllWakes();
                  setNotice(n > 0 ? `已中断 ${n} 个后台唤醒任务` : '当前没有正在执行的唤醒任务');
                })
              }
              title="立即中断所有正在执行的后台唤醒进程"
            >
              <UiIcon name="stop" size={12} />
              一键急停
            </button>
            <button
              className={`btn sm ${confirmClear ? 'danger' : ''}`}
              disabled={busy || messages.length === 0}
              onClick={() => {
                if (!confirmClear) {
                  setConfirmClear(true);
                  return;
                }
                setConfirmClear(false);
                void runBusy(async () => {
                  await window.agentFlyout.clearChannel(channelId);
                  await loadMsgs(channelId);
                });
              }}
              title={confirmClear ? '再次点击确认清空（不可恢复）' : '清空当前频道记录'}
            >
              {confirmClear ? '确认清空?' : '清空'}
            </button>
          </div>
        </div>

        {/* 3 Quick Handoff Cards */}
        <div className="row-wrap" style={{ gap: 6 }}>
          <button
            className="btn sm"
            disabled={busy}
            onClick={() => void handleHandoff('diff')}
            title="抓取当前工作区未提交的 Git Diff，发给 @目标 做只读审查"
          >
            <UiIcon name="git" size={12} />
            抓 Diff 求审查
          </button>
          <button
            className="btn sm"
            disabled={busy}
            onClick={() => void handleHandoff('error')}
            title="把输入框里粘贴的报错发给 @目标 排查"
          >
            <UiIcon name="radar" size={12} />
            打包报错排错
          </button>
          <button
            className="btn sm"
            disabled={busy}
            onClick={() => void handleHandoff('consult')}
            title="同时唤醒三端，就输入框里写的问题各自给出意见（会消耗三端额度）"
          >
            <UiIcon name="sparkle" size={12} />
            多端会诊
          </button>
        </div>

        {state.writeLocks.length > 0 && (
          <div className="row-wrap" style={{ fontSize: 11, gap: 6 }}>
            <span className="muted">写互斥锁占用中：</span>
            {state.writeLocks.map(l => (
              <span key={l.workspacePath} className="badge-pill warn">
                {l.holderAgent}@{l.workspacePath.split(/[\\/]/).pop()}
                <ConfirmIconButton
                  icon="close"
                  title={`强制释放 ${l.workspacePath} 的写锁（${l.holderAgent} 可能仍在改文件）`}
                  confirmLabel="确认释放"
                  onConfirm={() => window.agentFlyout.forceUnlockWorkspace(l.workspacePath)}
                />
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Blackboard / Group Chat Stream */}
      {errorMsg && <div className="inline-alert danger">{errorMsg}</div>}
      {notice && !errorMsg && <div className="inline-alert">{notice}</div>}

      <div
        ref={listRef}
        className="card"
        onScroll={e => {
          const el = e.currentTarget;
          stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
        style={{
          minHeight: 200,
          maxHeight: 280,
          overflowY: 'auto',
          gap: 7
        }}
      >
        {messages.length === 0 ? (
          <div className="empty-state" style={{ margin: 'auto 0', border: 'none' }}>
            <UiIcon name="sparkle" size={18} />
            <span>
              当前频道暂无协作消息。可通过下方输入 @ 呼叫目标端，或由活跃会话调用 MCP <code>board_post_message</code>。
            </span>
          </div>
        ) : (
          messages.map(m => {
            const isNew = seenIdsRef.current.size > 0 && !seenIdsRef.current.has(m.id);
            if (m.sender === 'system') {
              return (
                <div key={m.id} className={`msg-system ${isNew ? 'msg-enter' : ''}`}>
                  <span>{m.content}</span>
                  <span className="msg-time">{formatMsgTime(m.createdAtMs)}</span>
                </div>
              );
            }
            const isUser = m.sender === 'user';
            const status = STATUS_CHIP[m.status];
            return (
            <div
              key={m.id}
              className={`msg-bubble ${isUser ? 'from-user' : ''} ${isNew ? `msg-enter ${isUser ? 'from-user' : ''}` : ''}`}
            >
              <div className="row-between" style={{ marginBottom: 4, gap: 6 }}>
                <span className="msg-sender">
                  {!isUser && <AgentIcon agent={m.sender as AgentId} size={13} />}
                  <span>{senderName(m.sender)}</span>
                  {m.targetAgent && (
                    <span className="msg-target">→ @{m.targetAgent === 'all' ? '全部' : senderName(m.targetAgent)}</span>
                  )}
                </span>
                <div className="row-wrap" style={{ gap: 4, flexShrink: 0 }}>
                  {m.redactedCount > 0 && (
                    <span className="badge-pill warn" title="发送前已自动替换疑似密钥">已脱敏 {m.redactedCount}</span>
                  )}
                  {status && (
                    <span className={`badge-pill ${status.tone}`}>
                      {m.status === 'waking' && <span className="live-dot" />}
                      {status.label}
                    </span>
                  )}
                  <span className="msg-time">{formatMsgTime(m.createdAtMs)}</span>
                </div>
              </div>
              <RichText text={m.content} />
              {m.status === 'paused_circuit_breaker' && (
                <div style={{ marginTop: 6 }}>
                  <button
                    className="btn sm primary"
                    disabled={busy}
                    onClick={() =>
                      void runBusy(async () => {
                        await window.agentFlyout.resumeCircuitBreaker(m.id, activeChannel?.workspacePath);
                        await loadMsgs(channelId);
                      })
                    }
                  >
                    继续放行 2 轮
                  </button>
                </div>
              )}
              {m.sender === 'claude' && m.content.includes('拉起 Claude 桌面端') && (
                <div style={{ marginTop: 6 }}>
                  <button
                    className="btn sm primary"
                    onClick={async () => {
                      const prevUser = [...messages]
                        .reverse()
                        .find(x => x.sender === 'user' && x.chainId === m.chainId);
                      if (prevUser) {
                        await window.agentFlyout.copyText(prevUser.content);
                      }
                      const focused = await window.agentFlyout.focusWindow({
                        agent: 'claude',
                        workspacePath: activeChannel?.workspacePath
                      });
                      if (!focused) {
                        await window.agentFlyout.launchAgent('claude', activeChannel?.workspacePath);
                      }
                    }}
                  >
                    复制上下文并拉起 Claude 桌面端
                  </button>
                </div>
              )}
            </div>
            );
          })
        )}
      </div>

      {/* Composer */}
      <div className="card">
        <div className="row-between" style={{ fontSize: 11 }}>
          <div className="row-wrap" style={{ gap: 6 }}>
            <span>@目标:</span>
            <select
              className="workspace-select"
              style={{ width: 96 }}
              value={targetAgent}
              onChange={e => setTargetAgent(e.target.value as AgentId | 'all')}
            >
              <option value="codex">Codex</option>
              <option value="antigravity">Antigravity</option>
              <option value="claude">Claude</option>
              <option value="all">全部三端</option>
            </select>
          </div>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <ToggleSwitch size="sm" checked={requestReply} onChange={setRequestReply} />
            <span>自动唤醒回复</span>
          </label>
          <label
            className={`write-toggle ${allowWrite ? 'armed' : ''}`}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: requestReply ? 'pointer' : 'not-allowed' }}
            title={
              requestReply
                ? '默认只读参谋。打开后仅对下一条消息生效：目标端拿到目录写锁时可以改代码，发送后自动关闭。'
                : '需先打开「自动唤醒回复」'
            }
          >
            <ToggleSwitch size="sm" checked={allowWrite} onChange={setAllowWrite} disabled={!requestReply} />
            <span>允许改代码</span>
          </label>
        </div>

        <textarea
          ref={textareaRef}
          className="textarea-box"
          rows={3}
          placeholder="输入指令或粘贴报错日志（发送前自动脱敏密钥；最多自动往返 2 轮熔断）..."
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              void handleSend();
            }
          }}
        />
        <div className="row-between">
          <span className={allowWrite ? 'write-hint' : 'muted'}>
            {allowWrite ? '本条消息将授权改代码，发送后自动恢复只读' : 'Ctrl+Enter 发送 · 默认只读参谋'}
          </span>
          <button
            className={`btn ${allowWrite ? 'danger' : 'primary'}`}
            disabled={busy || !draft.trim()}
            onClick={() => void handleSend()}
          >
            <UiIcon name="send" size={12} />
            {!requestReply ? '写入黑板' : allowWrite ? '发送并授权改代码' : '发送并呼叫'}
          </button>
        </div>
      </div>
    </div>
  );
};

registerWidgetModule({
  meta: {
    id: 'collab',
    title: 'Agent 协作室',
    shortTitle: '协作室',
    description: '按项目分频道的 MCP 共享黑板、2 轮熔断按需唤醒及一键上下文交接',
    defaultEnabled: true,
    placement: 'primary_tab'
  },
  Component: CollabModule
});
