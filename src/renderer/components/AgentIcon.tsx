import React, { useId } from 'react';
import type { AgentId } from '../../shared/types';

export const AGENT_BRAND_COLORS: Record<AgentId, { color: string; tintLight: string; tintDark: string }> = {
  claude: {
    color: '#d97757',
    tintLight: 'rgba(217, 119, 87, 0.12)',
    tintDark: 'rgba(217, 119, 87, 0.18)'
  },
  codex: {
    color: '#10a37f',
    tintLight: 'rgba(16, 163, 127, 0.12)',
    tintDark: 'rgba(16, 163, 127, 0.18)'
  },
  antigravity: {
    color: '#4f6ef7',
    tintLight: 'rgba(79, 110, 247, 0.12)',
    tintDark: 'rgba(124, 92, 255, 0.20)'
  },
  dsh: {
    color: '#4d6bfe',
    tintLight: 'rgba(77, 107, 254, 0.12)',
    tintDark: 'rgba(77, 107, 254, 0.20)'
  }
};

interface Props {
  agent: AgentId;
  size?: number;
}

const CLAUDE_RAYS: Array<[number, number, number, number]> = Array.from({ length: 12 }, (_, idx) => {
  const angle = ((idx * 30 - 90) * Math.PI) / 180;
  const outer = idx % 2 === 0 ? 10.3 : 8.1;
  const inner = 2.6;
  return [
    Number((12 + Math.cos(angle) * inner).toFixed(2)),
    Number((12 + Math.sin(angle) * inner).toFixed(2)),
    Number((12 + Math.cos(angle) * outer).toFixed(2)),
    Number((12 + Math.sin(angle) * outer).toFixed(2))
  ];
});

export const AgentIcon: React.FC<Props> = ({ agent, size = 14 }) => {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const agyGradId = `agy-grad-${uid}`;

  if (agent === 'claude') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        {CLAUDE_RAYS.map(([x1, y1, x2, y2], idx) => (
          <line
            key={idx}
            x1={x1}
            y1={y1}
            x2={x2}
            y2={y2}
            stroke="#d97757"
            strokeWidth="2.35"
            strokeLinecap="round"
          />
        ))}
        <circle cx="12" cy="12" r="2.6" fill="#d97757" />
      </svg>
    );
  }

  if (agent === 'codex') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <g stroke="#10a37f" strokeWidth="2.05" strokeLinecap="round" strokeLinejoin="round">
          {[0, 60, 120, 180, 240, 300].map(deg => (
            <rect
              key={deg}
              x="8.9"
              y="2.2"
              width="6.2"
              height="11.0"
              rx="3.1"
              transform={`rotate(${deg} 12 12)`}
            />
          ))}
        </g>
      </svg>
    );
  }

  if (agent === 'antigravity') {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <defs>
          <linearGradient id={agyGradId} x1="2.2" y1="2.2" x2="21.8" y2="21.8" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#3b82f6" />
            <stop offset="55%" stopColor="#4f6ef7" />
            <stop offset="100%" stopColor="#7c3aed" />
          </linearGradient>
        </defs>
        <path
          d="M12 2.2 C12.7 8.4 15.6 11.3 21.8 12 C15.6 12.7 12.7 15.6 12 21.8 C11.3 15.6 8.4 12.7 2.2 12 C8.4 11.3 11.3 8.4 12 2.2 Z"
          fill={`url(#${agyGradId})`}
        />
        <path
          d="M18.5 2.6 C18.75 4.4 19.6 5.25 21.4 5.5 C19.6 5.75 18.75 6.6 18.5 8.4 C18.25 6.6 17.4 5.75 15.6 5.5 C17.4 5.25 18.25 4.4 18.5 2.6 Z"
          fill={`url(#${agyGradId})`}
          opacity="0.88"
        />
      </svg>
    );
  }

  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M2.2 14.0 C2.2 9.6 5.8 7.2 10.1 7.6 C11.2 7.7 12.1 6.6 13.4 6.0 C13.7 7.1 13.5 8.3 14.3 8.8 C16.3 10.0 18.2 9.2 19.5 6.9 C19.6 5.0 20.6 3.5 21.8 3.1 C21.2 5.4 21.3 7.1 22.0 8.3 C20.4 9.5 19.3 10.9 18.6 12.7 C17.3 17.2 13.5 20.3 8.8 20.3 C4.8 20.3 2.2 17.7 2.2 14.0 Z"
        fill="#4d6bfe"
      />
      <circle cx="7.2" cy="13.2" r="1.45" fill="var(--bg-solid)" />
    </svg>
  );
};

export const AgentBadgeTile: React.FC<{ agent: AgentId; size?: number }> = ({ agent, size = 28 }) => (
  <span
    className={`agent-tile agent-tile-${agent}`}
    style={{ width: size, height: size }}
  >
    <AgentIcon agent={agent} size={Math.round(size * 0.58)} />
  </span>
);
