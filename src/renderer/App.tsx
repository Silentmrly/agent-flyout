import React, { useEffect, useState } from 'react';
import type { FullStatePayload } from '../shared/types';
import { CapsuleBar } from './components/CapsuleBar';
import { FlyoutShell } from './components/FlyoutShell';

function applyResolvedTheme(theme: 'system' | 'dark' | 'light') {
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const resolved = theme === 'system' ? (prefersDark ? 'dark' : 'light') : theme;
  document.documentElement.setAttribute('data-theme', theme);
  document.documentElement.setAttribute('data-resolved-theme', resolved);
}

export const App: React.FC = () => {
  const [state, setState] = useState<FullStatePayload | null>(null);

  useEffect(() => {
    void window.agentFlyout.getState().then(s => {
      setState(s);
      applyResolvedTheme(s.settings.theme);
    });
    const unsub = window.agentFlyout.onStateUpdate(next => {
      setState(next);
      applyResolvedTheme(next.settings.theme);
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (!state || state.settings.theme !== 'system' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => applyResolvedTheme('system');
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [state?.settings.theme]);

  if (!state) return null;

  return state.windowMode === 'flyout' ? <FlyoutShell state={state} /> : <CapsuleBar state={state} />;
};
