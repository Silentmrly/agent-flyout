import { useEffect, useRef, useState } from 'react';
import { BookmarkPlus, FolderOpen, SendHorizontal, Trash2 } from 'lucide-react';
import { AGENTS, WORKER_IDS } from '../../shared/agents';
import type { NewTask, PromptTemplate, ViewState } from '../../shared/domain';
import { call, useLoad } from '../lib/api';
import { AgentIcon } from '../ui/AgentIcon';
import { Button, IconButton, Segmented, Switch, attempt } from '../ui/kit';
import { useNav, type Draft } from './nav';

const DRAFT_KEY = 'draft';

function savedDraft(): Draft {
  try {
    return JSON.parse(sessionStorage.getItem(DRAFT_KEY) ?? '{}') as Draft;
  } catch {
    return {};
  }
}

export function Composer({ state, draft }: { state: ViewState; draft: Draft | null }) {
  const nav = useNav();
  const [form, setForm] = useState<Required<Draft>>(() => ({
    target: 'auto',
    mode: 'advise',
    content: '',
    attachDiff: false,
    workspaceId: state.settings.activeWorkspace ?? '#global',
    ...savedDraft(),
    ...draft
  }));
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const set = (patch: Draft) => setForm(f => ({ ...f, ...patch }));

  useEffect(() => {
    if (draft) set(draft);
    input.current?.focus();
  }, [draft]);
  useEffect(() => sessionStorage.setItem(DRAFT_KEY, JSON.stringify(form)), [form]);

  const workspace = state.workspaces.find(w => w.id === form.workspaceId) ?? state.workspaces.find(w => w.path === null)!;
  const git = useLoad(async () => (workspace.path ? call('git.glance', { path: workspace.path }) : null), [workspace.path]);
  const glance = git.value?.ok && git.value.path === workspace.path ? git.value : null;
  const changes = glance ? glance.files.length : 0;
  const canWrite = workspace.path !== null && form.target !== 'all';
  const mode = canWrite ? form.mode : 'advise';
  const attachDiff = form.attachDiff && changes > 0;
  const { best, ranked } = state.recommendation;
  const why = ranked.find(r => r.agent === (form.target === 'auto' ? best : form.target));

  const pickWorkspace = async (id: string) => {
    if (id === 'pick') {
      const picked = await call('workspace.pick').catch(() => null);
      if (!picked) return;
      id = picked.id;
    }
    set({ workspaceId: id });
    void call('settings.update', { activeWorkspace: id });
  };

  const submit = async () => {
    if (busy || (!form.content.trim() && !attachDiff)) return;
    setBusy(true);
    const task: NewTask = { ...form, workspaceId: workspace.id, mode, attachDiff };
    await attempt(async () => {
      const { threadId } = await call('task.submit', task);
      set({ content: '', attachDiff: false });
      sessionStorage.removeItem(DRAFT_KEY);
      nav.openThread(threadId);
    });
    setBusy(false);
  };

  return (
    <div className="composer">
      <h1>要做什么？</h1>
      <textarea
        ref={input}
        value={form.content}
        placeholder="描述任务、贴上报错，或者说说你拿不准的方案"
        aria-label="任务内容"
        onChange={e => set({ content: e.target.value })}
        onKeyDown={e => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) void submit();
        }}
      />
      <Templates onPick={body => set({ content: form.content.trim() ? `${body}\n${form.content}` : body })} content={form.content} />

      <dl className="options">
        <dt>交给</dt>
        <dd>
          <Segmented
            label="交给谁"
            value={form.target}
            onChange={target => set({ target })}
            options={[
              { value: 'auto', label: '自动', title: '按额度和忙闲挑一个，撞上限额时自动换人' },
              ...WORKER_IDS.filter(id => state.agents[id].enabled).map(id => ({
                value: id,
                label: (
                  <>
                    <AgentIcon agent={id} size={14} /> {AGENTS[id].name}
                  </>
                )
              })),
              { value: 'all' as const, label: '一起会诊', title: '同时问所有 Agent，对照答案' }
            ]}
          />
          <small>
            {form.target === 'all'
              ? '各自独立作答，互不影响，方便对照。'
              : form.target === 'auto'
                ? best
                  ? `现在会选 ${AGENTS[best].name}：${why?.reason}`
                  : '现在没有可用的 Agent'
                : why?.reason}
          </small>
        </dd>

        <dt>目录</dt>
        <dd>
          <span className="with-icon">
            <FolderOpen size={15} />
            <select value={workspace.id} title={workspace.path ?? undefined} aria-label="工作目录" onChange={e => void pickWorkspace(e.target.value)}>
              {state.workspaces.map(w => (
                <option key={w.id} value={w.id}>
                  {w.path ? w.name : '不指定目录'}
                </option>
              ))}
              <option value="pick">选择其他目录…</option>
            </select>
          </span>
          {workspace.path && (
            <small>
              {glance
                ? `${glance.branch} · ${changes ? `${changes}${changes >= 40 ? '+' : ''} 个文件有改动，+${glance.insertions} −${glance.deletions}` : '没有未提交的改动'}`
                : (git.value?.error ?? '…')}
            </small>
          )}
        </dd>

        <dt>权限</dt>
        <dd>
          <Segmented
            label="权限"
            value={mode}
            onChange={m => set({ mode: m })}
            options={[
              { value: 'advise', label: '只读，给建议' },
              { value: 'write', label: '可以改文件', disabled: !canWrite, title: canWrite ? undefined : '需要指定目录，并且只交给一个 Agent' }
            ]}
          />
          {mode === 'write' && <small>执行期间会锁住这个目录，不让其他 Agent 同时写。</small>}
        </dd>

        {changes > 0 && (
          <>
            <dt>附上改动</dt>
            <dd className="inline">
              <Switch label="附上未提交的改动" checked={attachDiff} onChange={v => set({ attachDiff: v })} />
              <small>把未提交的 Diff 一起发过去，其中的密钥会先去掉。</small>
            </dd>
          </>
        )}
      </dl>

      <footer>
        <kbd>Ctrl Enter</kbd>
        <Button tone="primary" className="btn-big" disabled={busy || (!form.content.trim() && !attachDiff)} onClick={() => void submit()}>
          派出去 <SendHorizontal size={15} />
        </Button>
      </footer>
    </div>
  );
}

function Templates({ onPick, content }: { onPick(body: string): void; content: string }) {
  const { value, set } = useLoad(() => call('prompts.list'), []);
  const [naming, setNaming] = useState<string | null>(null);
  const save = (next: PromptTemplate[]) => attempt(async () => set(await call('prompts.save', next)));
  if (!value) return null;
  return (
    <div className="templates">
      {value.map(p => (
        <span key={p.id} className="chip">
          <button type="button" title={p.body} onClick={() => onPick(p.body)}>
            {p.title}
          </button>
          <IconButton label={`删除模板「${p.title}」`} onClick={() => void save(value.filter(x => x.id !== p.id))}>
            <Trash2 size={12} />
          </IconButton>
        </span>
      ))}
      {naming !== null ? (
        <input
          autoFocus
          value={naming}
          placeholder="模板名称，回车保存"
          aria-label="模板名称"
          onChange={e => setNaming(e.target.value)}
          onBlur={() => setNaming(null)}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              setNaming(null);
            }
            if (e.key !== 'Enter' || !naming.trim()) return;
            void save([...value, { id: crypto.randomUUID(), title: naming.trim(), body: content.trim() }]);
            setNaming(null);
          }}
        />
      ) : (
        content.trim().length > 8 && (
          <Button tone="ghost" small onClick={() => setNaming('')}>
            <BookmarkPlus size={13} /> 存为模板
          </Button>
        )
      )}
    </div>
  );
}
