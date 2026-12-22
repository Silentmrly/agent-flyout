import type { AgentId } from '../../shared/agents';
import { AGENTS } from '../../shared/agents';

const RAYS = Array.from({ length: 12 }, (_, i) => {
  const a = ((i * 30 - 90) * Math.PI) / 180;
  const outer = i % 2 === 0 ? 10.3 : 8.1;
  const at = (r: number) => [12 + Math.cos(a) * r, 12 + Math.sin(a) * r].map(n => n.toFixed(2));
  return [...at(2.6), ...at(outer)];
});

/** Each agent's sign in its one colour. The same colour marks it in every chart. */
export function AgentIcon({ agent, size = 16 }: { agent: AgentId; size?: number }) {
  const { color } = AGENTS[agent];
  const box = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, className: 'agent-icon' };
  switch (agent) {
    case 'claude':
      return (
        <svg {...box}>
          <g stroke={color} strokeWidth="2.35" strokeLinecap="round">
            {RAYS.map(([x1, y1, x2, y2], i) => (
              <line key={i} x1={x1} y1={y1} x2={x2} y2={y2} />
            ))}
          </g>
          <circle cx="12" cy="12" r="2.6" fill={color} />
        </svg>
      );
    case 'codex':
      return (
        <svg {...box}>
          <g stroke={color} strokeWidth="2.05">
            {[0, 60, 120, 180, 240, 300].map(d => (
              <rect key={d} x="8.9" y="2.2" width="6.2" height="11" rx="3.1" transform={`rotate(${d} 12 12)`} />
            ))}
          </g>
        </svg>
      );
    case 'antigravity':
      return (
        <svg {...box}>
          <g fill={color}>
            <path d="M12 2.2C12.7 8.4 15.6 11.3 21.8 12 15.6 12.7 12.7 15.6 12 21.8 11.3 15.6 8.4 12.7 2.2 12 8.4 11.3 11.3 8.4 12 2.2Z" />
            <path d="M18.5 2.6C18.75 4.4 19.6 5.25 21.4 5.5 19.6 5.75 18.75 6.6 18.5 8.4 18.25 6.6 17.4 5.75 15.6 5.5 17.4 5.25 18.25 4.4 18.5 2.6Z" />
          </g>
        </svg>
      );
    case 'dsh':
      return (
        <svg {...box}>
          <path
            fill={color}
            fillRule="evenodd"
            d="M2.2 14C2.2 9.6 5.8 7.2 10.1 7.6 11.2 7.7 12.1 6.6 13.4 6 13.7 7.1 13.5 8.3 14.3 8.8 16.3 10 18.2 9.2 19.5 6.9 19.6 5 20.6 3.5 21.8 3.1 21.2 5.4 21.3 7.1 22 8.3 20.4 9.5 19.3 10.9 18.6 12.7 17.3 17.2 13.5 20.3 8.8 20.3 4.8 20.3 2.2 17.7 2.2 14ZM7.2 14.65a1.45 1.45 0 1 0 0-2.9 1.45 1.45 0 0 0 0 2.9Z"
          />
        </svg>
      );
  }
}
