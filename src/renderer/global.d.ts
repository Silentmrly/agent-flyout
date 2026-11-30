import type { AgentFlyoutApi } from '../main/preload';

declare global {
  interface Window {
    agentFlyout: AgentFlyoutApi;
  }
}

export {};
