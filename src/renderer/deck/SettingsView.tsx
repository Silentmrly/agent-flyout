import { useState, type ReactNode } from 'react';
import { AGENTS, AGENT_IDS } from '../../shared/agents';
import type { AppSettings, ViewState } from '../../shared/domain';
import { call } from '../lib/api';
import { AgentIcon } from '../ui/AgentIcon';
import { Button, Segmented, Switch, attempt } from '../ui/kit';

const update = (patch: Partial<AppSettings>) => void attempt(() => call('settings.update', patch));

function Row({ title, note, children }: { title: ReactNode; note?: string; children: ReactNode }) {
  return (
    <div className="setting">
      <div>
        <strong>{title}</strong>
        {note && <p>{note}</p>}
      </div>
      {children}
    </div>
  );
}

type Flag = 'edgeDockEnabled' | 'fullscreenAutoHide' | 'clickThrough' | 'pinned' | 'soundOnApproval' | 'autoStart' | 'failover';

export function SettingsView({ state }: { state: ViewState }) {
  const s = state.settings;
  const flag = (key: Flag, title: string, note?: string) => (
    <Row title={title} note={note}>
      <Switch label={title} checked={s[key]} onChange={v => update({ [key]: v })} />
    </Row>
  );
  return (
    <div className="page page-narrow">
      <header className="page-head">
        <h1>设置</h1>
        <span className="muted">版本 {state.version}</span>
      </header>

      <section>
        <h2>Agent</h2>
        {AGENT_IDS.map(id => (
          <Row
            key={id}
            title={
              <>
                <AgentIcon agent={id} size={16} /> {AGENTS[id].name}
              </>
            }
            note={state.agents[id].enabled ? (state.agents[id].error ?? undefined) : undefined}
          >
            <Switch label={`显示 ${AGENTS[id].name}`} checked={s.enabledAgents[id]} onChange={v => update({ enabledAgents: { ...s.enabledAgents, [id]: v } })} />
          </Row>
        ))}
        {flag('failover', '撞上限额自动换人', '目标选「自动」的任务，如果被选中的 Agent 额度用尽，就转给下一个。')}
      </section>

      <section>
        <h2>外观</h2>
        <Row title="主题">
          <Segmented
            label="主题"
            value={s.theme}
            options={[
              { value: 'system', label: '跟随系统' },
              { value: 'light', label: '浅色' },
              { value: 'dark', label: '深色' }
            ]}
            onChange={theme => update({ theme })}
          />
        </Row>
        <Row title="大小">
          <Segmented
            label="大小"
            value={s.scale}
            options={[0.85, 1, 1.15, 1.3, 1.5].map(v => ({ value: v, label: `${Math.round(v * 100)}%` }))}
            onChange={scale => update({ scale })}
          />
        </Row>
      </section>

      <section>
        <h2>悬浮条</h2>
        {flag('edgeDockEnabled', '拖到屏幕边缘时折叠', '折叠后仍能看到每家的余量，鼠标移上去就展开。')}
        {flag('fullscreenAutoHide', '全屏时隐藏', '看视频、打游戏和演示时不打扰。')}
        {flag('clickThrough', '鼠标穿透', '悬浮条不再响应鼠标。用 Alt+Shift+X 随时切换回来。')}
      </section>

      <section>
        <h2>主面板与提醒</h2>
        {flag('pinned', '始终在最前面')}
        {flag('soundOnApproval', '有 Agent 等你批准时响一声')}
        {flag('autoStart', '开机时启动')}
      </section>

      <section>
        <h2>额度来源</h2>
        <ClaudeToken set={s.claudeTokenSet} />
        <NumberRow title="Claude 5 小时预算" note="只在读不到官方额度时用来估算，单位是万 Token。" value={s.claude5hBudgetTokens / 1e4} onChange={v => update({ claude5hBudgetTokens: v * 1e4 })} />
        <NumberRow title="Claude 7 天预算" value={s.claude7dBudgetTokens / 1e4} onChange={v => update({ claude7dBudgetTokens: v * 1e4 })} />
        {s.enabledAgents.dsh && <NumberRow title="DSH 满额余额" note="余额达到这个数算 100%，单位是元。" value={s.dshCeilingCny} onChange={v => update({ dshCeilingCny: v })} />}
      </section>

      <section>
        <h2>快捷键</h2>
        <dl className="keys">
          <dt><kbd>Alt Shift A</kbd></dt><dd>打开或收起主面板</dd>
          <dt><kbd>Alt Shift D</kbd></dt><dd>派个新任务</dd>
          <dt><kbd>Alt Shift X</kbd></dt><dd>切换鼠标穿透</dd>
          <dt><kbd>Ctrl K</kbd></dt><dd>命令面板</dd>
          <dt><kbd>Ctrl 1</kbd> 到 <kbd>Ctrl 5</kbd></dt><dd>切换页面</dd>
        </dl>
      </section>

      <Button onClick={() => void call('app.quit')}>退出 Agent Flyout</Button>
    </div>
  );
}

function ClaudeToken({ set }: { set: boolean }) {
  const [value, setValue] = useState('');
  const save = (token: string | null, done: string) =>
    void attempt(async () => {
      await call('settings.setClaudeToken', { token });
      setValue('');
    }, done);
  return (
    <Row title="Claude 登录令牌" note={set ? '已保存，由系统加密。清除后改用本机 Claude Code 的登录。' : '一般不用填，会自动使用本机 Claude Code 的登录。'}>
      {set ? (
        <Button small onClick={() => save(null, '已清除')}>
          清除
        </Button>
      ) : (
        <form
          className="inline-form"
          onSubmit={e => {
            e.preventDefault();
            if (value.trim()) save(value, '已保存');
          }}
        >
          <input type="password" autoComplete="off" value={value} placeholder="sk-ant-oat…" aria-label="Claude 登录令牌" onChange={e => setValue(e.target.value)} />
          <Button small type="submit" disabled={!value.trim()}>
            保存
          </Button>
        </form>
      )}
    </Row>
  );
}

function NumberRow(props: { title: string; note?: string; value: number; onChange(v: number): void }) {
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    const n = Number(text);
    if (text !== null && Number.isFinite(n) && n > 0) props.onChange(n);
    setText(null);
  };
  return (
    <Row title={props.title} note={props.note}>
      <input
        className="number"
        inputMode="decimal"
        aria-label={props.title}
        value={text ?? String(props.value)}
        onChange={e => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()}
      />
    </Row>
  );
}
