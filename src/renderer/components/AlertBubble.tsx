import React, { useEffect, useRef } from 'react';
import type { AlertToast } from '../../shared/types';
import { AgentIcon } from './AgentIcon';
import { UiIcon } from './UiPrimitives';

function playSoftApprovalChime() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.05, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    // Chromium caps live AudioContexts; close each one once the chime ends.
    osc.onended = () => {
      void ctx.close().catch(() => undefined);
    };
    osc.start();
    osc.stop(ctx.currentTime + 0.26);
  } catch {
    // ignore audio block
  }
}

export const AlertBubble: React.FC<{ alert: AlertToast; soundEnabled: boolean }> = ({ alert, soundEnabled }) => {
  const lastPlayedId = useRef<string>('');

  useEffect(() => {
    if (soundEnabled && alert.kind === 'waiting_approval' && lastPlayedId.current !== alert.id) {
      lastPlayedId.current = alert.id;
      playSoftApprovalChime();
    }
  }, [alert.id, alert.kind, soundEnabled]);

  const handleJump = async () => {
    let focused = false;
    try {
      focused = await window.agentFlyout.focusWindow({
        hwnd: alert.hwnd,
        agent: alert.agent,
        workspacePath: alert.workspacePath
      });
    } catch {
      focused = false;
    }
    await window.agentFlyout.dismissAlert();
    // The agent window may be gone or minimised to tray; open the panel so the click still leads somewhere.
    if (!focused) await window.agentFlyout.setWindowMode('flyout');
  };

  return (
    <div className={`alert-bubble kind-${alert.kind}`} role="status" key={alert.id}>
      <div className="alert-header">
        <span className="alert-title">
          <span className="alert-icon" key={alert.id}>
            <AgentIcon agent={alert.agent} size={14} />
          </span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{alert.title}</span>
        </span>
        <button
          className="icon-btn sm"
          style={{ width: 20, height: 20, flexShrink: 0 }}
          onClick={() => void window.agentFlyout.dismissAlert()}
          title="关闭提醒"
          aria-label="关闭提醒"
        >
          <UiIcon name="close" size={12} />
        </button>
      </div>
      <div className="alert-msg" title={alert.message}>
        {alert.message}
      </div>
      <div className="alert-actions">
        <button
          className="btn sm primary"
          onClick={() => void handleJump()}
          title="切到对应的 Agent 窗口；找不到窗口时打开面板"
        >
          跳转窗口
        </button>
        <button
          className="btn sm"
          onClick={() => void window.agentFlyout.setWindowMode('flyout')}
        >
          打开面板
        </button>
      </div>
    </div>
  );
};
