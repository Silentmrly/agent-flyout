import React, { useState } from 'react';
import { UiIcon } from './UiPrimitives';

/** Renders inline `code` spans inside a plain-text line. */
function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const parts = text.split(/(`[^`\n]+`)/g);
  return parts.map((p, i) =>
    p.length > 2 && p.startsWith('`') && p.endsWith('`') ? (
      <code key={`${keyPrefix}-${i}`}>{p.slice(1, -1)}</code>
    ) : (
      <React.Fragment key={`${keyPrefix}-${i}`}>{p}</React.Fragment>
    )
  );
}

const CodeBlock: React.FC<{ lang: string; code: string }> = ({ lang, code }) => {
  const [copied, setCopied] = useState(false);
  return (
    <div className="code-block">
      <div className="code-block-head">
        <span>{lang || 'code'}</span>
        <button
          type="button"
          className="icon-btn sm"
          title={copied ? '已复制' : '复制代码'}
          onClick={() => {
            void window.agentFlyout.copyText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1400);
          }}
        >
          <UiIcon name={copied ? 'check' : 'copy'} size={11} />
        </button>
      </div>
      <pre className="selectable">
        <code>{code}</code>
      </pre>
    </div>
  );
};

/**
 * Minimal, safe markdown-ish renderer for collab messages:
 * ``` fenced blocks ``` (with copy button) and `inline code`. Everything else stays plain text.
 * No HTML injection: all content goes through React text nodes.
 */
export const RichText: React.FC<{ text: string }> = ({ text }) => {
  const nodes: React.ReactNode[] = [];
  const re = /```([\w+-]*)[ \t]*\n?([\s\S]*?)(?:```|$)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(
        <span key={`t${idx}`} className="rich-text-run">
          {renderInline(text.slice(last, m.index).replace(/\n$/, ''), `t${idx}`)}
        </span>
      );
    }
    nodes.push(<CodeBlock key={`c${idx}`} lang={m[1]} code={m[2].replace(/\n$/, '')} />);
    last = re.lastIndex;
    idx++;
    if (m[0].length === 0) break;
  }
  if (last < text.length) {
    nodes.push(
      <span key="tail" className="rich-text-run">
        {renderInline(text.slice(last).replace(/^\n/, ''), 'tail')}
      </span>
    );
  }
  return <div className="rich-text selectable">{nodes}</div>;
};
