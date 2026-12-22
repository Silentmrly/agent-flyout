import { memo, type ReactNode } from 'react';
import { Copy } from 'lucide-react';
import { call } from '../lib/api';
import { IconButton, attempt } from './kit';

/** The subset agents actually use. Builds elements, never HTML, so nothing in a reply can run. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return <div className="md">{blocks(text)}</div>;
});

function blocks(text: string): ReactNode[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  const take = (test: RegExp) => {
    const got: string[] = [];
    while (i < lines.length && test.test(lines[i])) got.push(lines[i++]);
    return got;
  };
  while (i < lines.length) {
    const line = lines[i];
    const key = out.length;
    const fence = line.match(/^\s*(`{3,}|~{3,})\s*([\w+-]*)/);
    if (fence) {
      const body: string[] = [];
      for (i++; i < lines.length && !lines[i].trim().startsWith(fence[1]); i++) body.push(lines[i]);
      i++;
      out.push(<Code key={key} lang={fence[2]} text={body.join('\n')} />);
    } else if (!line.trim()) {
      i++;
    } else if (/^#{1,6}\s/.test(line)) {
      out.push(<h4 key={key}>{inline(line.replace(/^#+\s+/, ''))}</h4>);
      i++;
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push(<hr key={key} />);
      i++;
    } else if (/^\s*>/.test(line)) {
      out.push(<blockquote key={key}>{blocks(take(/^\s*>/).map(l => l.replace(/^\s*> ?/, '')).join('\n'))}</blockquote>);
    } else if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      const [head, , ...rows] = take(/^\s*\|.*\|\s*$/).map(l => l.trim().slice(1, -1).split('|').map(c => c.trim()));
      out.push(
        <table key={key}>
          <thead>
            <tr>{head.map((c, n) => <th key={n}>{inline(c)}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, n) => (
              <tr key={n}>{r.map((c, m) => <td key={m}>{inline(c)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      );
    } else if (/^\s*([-*+]|\d+[.)])\s/.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: Array<{ depth: number; text: string }> = [];
      while (i < lines.length && lines[i].trim() && !/^\s*(`{3,}|~{3,}|#{1,6}\s)/.test(lines[i])) {
        const m = lines[i].match(/^(\s*)(?:[-*+]|\d+[.)])\s+(.*)$/);
        if (m) items.push({ depth: Math.min(3, Math.floor(m[1].length / 2)), text: m[2] });
        else items[items.length - 1].text += ` ${lines[i].trim()}`;
        i++;
      }
      const List = ordered ? 'ol' : 'ul';
      out.push(
        <List key={key}>
          {items.map((it, n) => (
            <li key={n} data-depth={it.depth || undefined}>
              {inline(it.text)}
            </li>
          ))}
        </List>
      );
    } else {
      const para = take(/^(?!\s*$)(?!\s*(`{3,}|~{3,}|#{1,6}\s|>|[-*+]\s|\d+[.)]\s))/);
      if (para.length === 0) para.push(lines[i++]);
      out.push(<p key={key}>{para.flatMap((l, n) => (n ? [<br key={`b${n}`} />, ...inline(l)] : inline(l)))}</p>);
    }
  }
  return out;
}

const INLINE = /(`+)(.+?)\1|\*\*(.+?)\*\*|(?<![\w*])\*([^*\s][^*]*?)\*(?![\w*])|\[([^\]]+)\]\(([^)\s]+)\)/g;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const key = m.index;
    if (m[2] !== undefined) out.push(<code key={key}>{m[2]}</code>);
    else if (m[3] !== undefined) out.push(<strong key={key}>{inline(m[3])}</strong>);
    else if (m[4] !== undefined) out.push(<em key={key}>{m[4]}</em>);
    // Links are shown, not followed: replies come from models that read untrusted pages.
    else out.push(<span key={key} className="md-link" title={m[6]}>{m[5]}</span>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function Code({ lang, text }: { lang: string; text: string }) {
  const diff = lang === 'diff';
  return (
    <div className="md-code">
      <pre>
        <code>
          {diff
            ? text.split('\n').map((l, i) => (
                <span key={i} className={/^\+(?!\+\+)/.test(l) ? 'add' : /^-(?!--)/.test(l) ? 'del' : l.startsWith('@@') ? 'hunk' : undefined}>
                  {l || ' '}
                </span>
              ))
            : text}
        </code>
      </pre>
      <IconButton label="复制" onClick={() => attempt(() => call('app.copy', { text }), '已复制')}>
        <Copy size={13} />
      </IconButton>
    </div>
  );
}
