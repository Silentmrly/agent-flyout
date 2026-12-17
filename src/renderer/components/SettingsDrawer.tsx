import React, { useEffect, useState } from 'react';
import { errorText } from '../../shared/format';
import { getVisibleAgentIds } from '../../shared/quotaRings';
import type { AgentId, FullStatePayload } from '../../shared/types';
import { getAllAvailableModules } from '../modules/registry';
import { AgentBadgeTile } from './AgentIcon';
import { ConfirmButton, SegmentedControl, ToggleSwitch, UiIcon } from './UiPrimitives';

const AGENT_TOGGLE_ITEMS: Array<{ id: AgentId; label: string; desc: string }> = [
  { id: 'claude', label: 'Claude', desc: '5h 与 7天双环监控 / 本地日志测算' },
  { id: 'codex', label: 'Codex (OpenAI)', desc: 'CLI RPC 速率窗口与会话状态' },
  { id: 'antigravity', label: 'Antigravity', desc: '本地守护进程多模型池与 5h/周双环' },
  { id: 'dsh', label: 'DSH (DeepSeek)', desc: '本地账户余额与消费阈值提醒' }
];

interface Props {
  state: FullStatePayload;
  onClose: () => void;
}

/** Numeric input that keeps a local draft and only commits on blur / Enter, so the user can clear and retype. */
const NumberField: React.FC<{ value: number; min?: number; onCommit: (n: number) => void }> = ({
  value,
  min = 1,
  onCommit
}) => {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const n = Number(draft);
    if (!draft.trim() || !Number.isFinite(n) || n < min) {
      setDraft(String(value));
      return;
    }
    if (n !== value) onCommit(n);
  };
  return (
    <input
      className="input-box"
      type="number"
      min={min}
      value={draft}
      onChange={e => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={e => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') {
          setDraft(String(value));
          (e.target as HTMLInputElement).blur();
        }
      }}
    />
  );
};

export const SettingsDrawer: React.FC<Props> = ({ state, onClose }) => {
  const { settings, mountStatus } = state;
  const allModules = getAllAvailableModules();
  const [oauthInput, setOauthInput] = useState(settings.claudeOAuthToken || '');
  const [mountBusy, setMountBusy] = useState(false);
  const [mountResult, setMountResult] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    if (!mountResult) return;
    const t = window.setTimeout(() => setMountResult(null), 5000);
    return () => window.clearTimeout(t);
  }, [mountResult]);
  // Mount / restore used to swallow failures: a failed write looked exactly like success.
  const runMount = async (action: 'mount' | 'restore') => {
    setMountBusy(true);
    setMountResult(null);
    try {
      if (action === 'mount') {
        const st = await window.agentFlyout.mountConfigs();
        const missing = [
          !st.claudeMounted && 'Claude',
          !st.codexMounted && 'Codex',
          !st.antigravityMounted && 'Antigravity'
        ].filter(Boolean);
        setMountResult(
          missing.length === 0
            ? { ok: true, text: '三端都已挂载，原配置已自动备份。' }
            : { ok: false, text: `${missing.join('、')} 没有挂载成功，可能未安装或配置文件不可写。` }
        );
      } else {
        await window.agentFlyout.restoreConfigs();
        setMountResult({ ok: true, text: '已还原为挂载前的原始配置。' });
      }
    } catch (err) {
      setMountResult({
        ok: false,
        text: `${action === 'mount' ? '挂载' : '还原'}失败：${errorText(err)}`
      });
    } finally {
      setMountBusy(false);
    }
  };
  const [scaleDraft, setScaleDraft] = useState(settings.scale);

  useEffect(() => {
    setScaleDraft(settings.scale);
  }, [settings.scale]);

  const commitScale = (nextScale: number) => {
    const clamped = Math.max(0.7, Math.min(1.8, Number(nextScale.toFixed(2))));
    setScaleDraft(clamped);
    if (Math.abs(clamped - settings.scale) >= 0.005) {
      void window.agentFlyout.updateSettings({ scale: clamped });
    }
  };

  const visibleAgentIds = getVisibleAgentIds(settings);

  const toggleAgent = (id: AgentId, enabled: boolean) => {
    const next = { ...settings.enabledAgents, [id]: enabled };
    const count = Object.values(next).filter(Boolean).length;
    if (count === 0) return;
    void window.agentFlyout.updateSettings({ enabledAgents: next });
  };

  const toggleModule = (id: string, enabled: boolean) => {
    const next = enabled
      ? Array.from(new Set([...settings.enabledModules, id]))
      : settings.enabledModules.filter(m => m !== id);
    if (next.length === 0) return;
    void window.agentFlyout.updateSettings({ enabledModules: next });
  };

  const moveModule = (id: string, dir: -1 | 1) => {
    const base = [...settings.moduleOrder];
    for (const m of allModules) {
      if (!base.includes(m.meta.id)) base.push(m.meta.id);
    }
    const idx = base.indexOf(id);
    const swapIdx = idx + dir;
    if (idx < 0 || swapIdx < 0 || swapIdx >= base.length) return;
    [base[idx], base[swapIdx]] = [base[swapIdx], base[idx]];
    void window.agentFlyout.updateSettings({ moduleOrder: base });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
      <div className="settings-header">
        <span className="settings-heading">设置与偏好</span>
        <button className="btn sm" onClick={onClose}>
          <UiIcon name="arrow-left" size={12} />
          返回面板
        </button>
      </div>

      {/* Appearance & Behavior */}
      <div className="settings-section-label">
        <span>外观与桌面交互</span>
        <span className="row-wrap" style={{ gap: 3 }} title="Alt+Shift+A 展开/收起 · Alt+Shift+X 鼠标穿透">
          <span className="kbd">Alt+Shift+A</span>
          <span className="kbd">Alt+Shift+X</span>
        </span>
      </div>
      <div className="settings-group">
        <div className="settings-row">
          <div className="settings-row-main">
            <span className="settings-row-title">主题外观</span>
          </div>
          <SegmentedControl
            options={[
              { value: 'system', label: '跟随系统' },
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '深色' }
            ]}
            value={settings.theme}
            onChange={theme => void window.agentFlyout.updateSettings({ theme })}
          />
        </div>

        <div className="settings-row">
          <div className="settings-row-main">
            <span className="settings-row-title">
              界面缩放
              <span className="scale-value">{Math.round(scaleDraft * 100)}%</span>
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              className="ui-range"
              type="range"
              min={0.7}
              max={1.8}
              step={0.05}
              value={scaleDraft}
              style={{ '--pct': `${((scaleDraft - 0.7) / 1.1) * 100}%` } as React.CSSProperties}
              onChange={e => setScaleDraft(Number(e.target.value))}
              onPointerUp={() => commitScale(scaleDraft)}
              onKeyUp={() => commitScale(scaleDraft)}
              aria-label="界面缩放"
            />
            <div className="segmented-control">
              {[0.85, 1.0, 1.25].map(preset => (
                <button
                  key={preset}
                  type="button"
                  className={`seg-btn ${Math.abs(scaleDraft - preset) < 0.02 ? 'active' : ''}`}
                  style={{ padding: '3px 6px' }}
                  onClick={() => commitScale(preset)}
                >
                  {preset}x
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="settings-row">
          <div className="settings-row-main">
            <span className="settings-row-title">靠近屏幕边缘自动贴边收起</span>
            <span className="settings-row-sub">关闭后拖拽至屏幕边角不会再自动隐藏</span>
          </div>
          <ToggleSwitch
            checked={settings.edgeDockEnabled}
            onChange={edgeDockEnabled => void window.agentFlyout.updateSettings({ edgeDockEnabled })}
          />
        </div>

        <div className="settings-row">
          <div className="settings-row-main">
            <span className="settings-row-title">权限审批与完结提示音</span>
          </div>
          <ToggleSwitch
            checked={settings.soundOnApproval}
            onChange={soundOnApproval => void window.agentFlyout.updateSettings({ soundOnApproval })}
          />
        </div>

        <div className="settings-row">
          <div className="settings-row-main">
            <span className="settings-row-title">全屏应用自动隐身</span>
          </div>
          <ToggleSwitch
            checked={settings.fullscreenAutoHide}
            onChange={fullscreenAutoHide => void window.agentFlyout.updateSettings({ fullscreenAutoHide })}
          />
        </div>

        <div className="settings-row">
          <div className="settings-row-main">
            <span className="settings-row-title">随 Windows 开机静默自启</span>
          </div>
          <ToggleSwitch
            checked={settings.autoStart}
            onChange={autoStart => void window.agentFlyout.updateSettings({ autoStart })}
          />
        </div>
      </div>

      {/* Agent Visibility */}
      <div className="settings-section-label">
        <span>显示的 Agent 监控项</span>
        <span className="muted">
          已显示 {visibleAgentIds.length}/{AGENT_TOGGLE_ITEMS.length} · 至少保留 1 项
        </span>
      </div>
      <div className="settings-group">
        {AGENT_TOGGLE_ITEMS.map(item => {
          const enabled = Boolean(settings.enabledAgents?.[item.id]);
          const disableLast = enabled && visibleAgentIds.length <= 1;
          return (
            <div key={item.id} className={`settings-row ${enabled ? '' : 'off'}`}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                <AgentBadgeTile agent={item.id} size={26} />
                <div className="settings-row-main">
                  <span className="settings-row-title">{item.label}</span>
                  <span className="settings-row-sub">{item.desc}</span>
                </div>
              </div>
              <ToggleSwitch
                checked={enabled}
                disabled={disableLast}
                title={disableLast ? '至少需要保留 1 个 Agent' : undefined}
                onChange={checked => toggleAgent(item.id, checked)}
              />
            </div>
          );
        })}
      </div>

      {/* Hooks & MCP Safe Mount */}
      <div className="settings-section-label">
        <span>三端 Hooks & MCP 无损托管</span>
        {mountStatus.hasBackup && <span className="badge-pill ok">已建备份</span>}
      </div>
      <div className="card">
        <div className="row-wrap" style={{ fontSize: 11 }}>
          <span className={`badge-pill ${mountStatus.claudeMounted ? 'ok' : ''}`}>
            Claude {mountStatus.claudeMounted ? '已挂载' : '未挂载'}
          </span>
          <span className={`badge-pill ${mountStatus.codexMounted ? 'ok' : ''}`}>
            Codex {mountStatus.codexMounted ? '已链式挂载' : '未挂载'}
          </span>
          <span className={`badge-pill ${mountStatus.antigravityMounted ? 'ok' : ''}`}>
            AGY {mountStatus.antigravityMounted ? '已挂载' : '未挂载'}
          </span>
        </div>
        <div className="muted">
          自动备份原配置并链式保留 Codex 现有 <code>computer-use</code> notify 钩子，可随时无损还原。
        </div>
        <div className="row-wrap">
          <button className="btn sm primary" disabled={mountBusy} onClick={() => void runMount('mount')}>
            一键安全挂载
          </button>
          <ConfirmButton
            label="无损还原配置"
            confirmLabel="确认还原?"
            title="把 Claude / Codex / Antigravity 配置还原为挂载前的备份"
            disabled={mountBusy}
            onConfirm={() => runMount('restore')}
          />
        </div>
        {mountResult && <div className={`inline-alert ${mountResult.ok ? '' : 'danger'}`}>{mountResult.text}</div>}
      </div>

      {/* Optional Claude OAuth Token & Local Budget Thresholds */}
      <div className="settings-section-label">
        <span>额度测算参考参数</span>
      </div>
      <div className="card">
        <div className="row-between">
          <input
            className="input-box"
            type="password"
            placeholder="可选：Claude OAuth Token（留空则按预算测算）"
            value={oauthInput}
            onChange={e => setOauthInput(e.target.value)}
          />
          <button
            className="btn sm"
            onClick={() => void window.agentFlyout.updateSettings({ claudeOAuthToken: oauthInput.trim() || undefined })}
          >
            保存
          </button>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6, fontSize: 11 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span className="muted">Claude 5h (M)</span>
            <NumberField
              value={Math.round(settings.claude5hBudgetTokens / 1_000_000)}
              onCommit={n => void window.agentFlyout.updateSettings({ claude5hBudgetTokens: n * 1_000_000 })}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span className="muted">Claude 7d (M)</span>
            <NumberField
              value={Math.round(settings.claude7dBudgetTokens / 1_000_000)}
              onCommit={n => void window.agentFlyout.updateSettings({ claude7dBudgetTokens: n * 1_000_000 })}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
            <span className="muted">DSH 上限 (¥)</span>
            <NumberField
              value={settings.dshCeilingCny}
              onCommit={n => void window.agentFlyout.updateSettings({ dshCeilingCny: n })}
            />
          </label>
        </div>
      </div>

      {/* Modular Widget Registry */}
      <div className="settings-section-label">
        <span>模块化页签顺序</span>
      </div>
      <div className="settings-group">
        {allModules
          .slice()
          .sort((a, b) => {
            const ia = settings.moduleOrder.indexOf(a.meta.id);
            const ib = settings.moduleOrder.indexOf(b.meta.id);
            return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
          })
          .map(mod => {
            const enabled = settings.enabledModules.includes(mod.meta.id);
            return (
              <div key={mod.meta.id} className={`settings-row ${enabled ? '' : 'off'}`} style={{ padding: '6px 10px 6px 12px', minHeight: 36 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <ToggleSwitch
                    size="sm"
                    checked={enabled}
                    onChange={checked => toggleModule(mod.meta.id, checked)}
                  />
                  <span className="settings-row-title">{mod.meta.title}</span>
                </div>
                <div className="row-wrap" style={{ gap: 2 }}>
                  <button className="icon-btn sm" onClick={() => moveModule(mod.meta.id, -1)} title="上移">
                    <UiIcon name="up" size={13} />
                  </button>
                  <button className="icon-btn sm" onClick={() => moveModule(mod.meta.id, 1)} title="下移">
                    <UiIcon name="down" size={13} />
                  </button>
                </div>
              </div>
            );
          })}
      </div>

      <div className="row-between" style={{ paddingTop: 2 }}>
        <span className="muted">Agent Flyout v0.1.0</span>
        <ConfirmButton
          label="退出程序"
          confirmLabel="确认退出?"
          title="退出后悬浮胶囊和 MCP 协作中心都会停止"
          onConfirm={() => window.agentFlyout.quitApp()}
        />
      </div>
    </div>
  );
};
