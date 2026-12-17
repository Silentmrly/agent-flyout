import React, { useEffect, useState } from 'react';
import { errorText } from '../../../shared/format';
import { UiIcon } from '../../components/UiPrimitives';
import { registerWidgetModule, type WidgetModuleProps } from '../registry';

function formatAgo(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 10) return '刚刚';
  if (s < 60) return `${s} 秒前`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} 分钟前`;
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
}

const NetHealthModule: React.FC<WidgetModuleProps> = ({ state }) => {
  const [probing, setProbing] = useState(false);
  const health = state.proxyHealth;

  const [errorMsg, setErrorMsg] = useState('');
  // Re-render periodically so "上次检测 N 秒前" stays accurate.
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick(x => x + 1), 15_000);
    return () => window.clearInterval(t);
  }, []);

  const handleProbe = async () => {
    setProbing(true);
    setErrorMsg('');
    try {
      await window.agentFlyout.probeNetHealth();
    } catch (err) {
      setErrorMsg(`测速失败：${errorText(err)}`);
    } finally {
      setProbing(false);
    }
  };

  const latencyTone = (ms: number) => (ms < 400 ? 'ok' : ms < 1000 ? 'warn' : 'danger');

  return (
    <div className="card">
      <div className="card-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <UiIcon name="radar" size={14} />
          代理与三端连接健康度
        </span>
        <button className="btn sm" disabled={probing} onClick={() => void handleProbe()}>
          <UiIcon name="refresh" size={12} className={probing ? 'spin' : undefined} />
          {probing ? '探测中…' : '立即测速'}
        </button>
      </div>

      <div className="recessed-box row-between">
        <span style={{ fontWeight: 500 }}>系统代理</span>
        <span className={`badge-pill ${health.proxyEnabled ? 'ok' : ''}`}>
          {health.proxyEnabled ? `已启用 (${health.proxyServer})` : '直连（未启用系统代理）'}
        </span>
      </div>

      {health.checkedAtMs > 0 && (
        <div className="muted" style={{ marginTop: -4 }}>
          上次检测 {formatAgo(health.checkedAtMs)}
          {health.endpoints.length > 0 &&
            ` · ${health.endpoints.filter(e => e.ok).length}/${health.endpoints.length} 可达`}
        </div>
      )}

      {errorMsg && <div className="inline-alert danger">{errorMsg}</div>}

      <div className={`stagger ${probing ? 'probing' : ''}`} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {health.endpoints.map(ep => {
          const tone = ep.ok && ep.latencyMs != null ? latencyTone(ep.latencyMs) : 'danger';
          return (
            <div key={ep.id} className="recessed-box session-row" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="row-between">
                <div>
                  <div style={{ fontWeight: 600 }}>{ep.label}</div>
                  <div className="muted">{ep.host}:443</div>
                </div>
                <span key={`${ep.latencyMs}-${ep.ok}`} className={`badge-pill pop-in ${tone}`}>
                  {ep.ok ? `${ep.latencyMs} ms` : ep.error || '不可达'}
                </span>
              </div>
              <div className="progress-track" style={{ height: 3 }}>
                <div
                  className={`progress-fill ${tone === 'ok' ? '' : tone}`}
                  style={{
                    width: ep.ok && ep.latencyMs != null ? `${Math.max(4, Math.min(100, (ep.latencyMs / 1500) * 100))}%` : '100%'
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

registerWidgetModule({
  meta: {
    id: 'net-health',
    title: '代理与连接健康度',
    shortTitle: '网络',
    description: '检测本机系统代理与 Anthropic/OpenAI/Google TLS 握手延迟',
    defaultEnabled: true,
    placement: 'utility_tab'
  },
  Component: NetHealthModule
});
