import { contextBridge, ipcRenderer } from 'electron';
import type {
  AgentId,
  AppSettings,
  CollabMessage,
  CollabMessageKind,
  FullStatePayload,
  GitGlanceInfo,
  McpServerConfig,
  MountStatus,
  PromptTemplate,
  ProxyHealthState,
  UnifiedMcpEntry
} from '../shared/types';
import type { McpTargetAgent } from './integrations/mcpSync';

export interface AgentFlyoutApi {
  getState: () => Promise<FullStatePayload>;
  onStateUpdate: (cb: (state: FullStatePayload) => void) => () => void;
  refreshAll: () => Promise<void>;
  setWindowMode: (mode: 'capsule' | 'flyout') => Promise<void>;
  reportCapsuleLayout: (pillWidth: number, pillHeight: number, alertWidth: number, alertHeight: number) => void;
  moveWindowBy: (dx: number, dy: number) => void;
  commitWindowDrag: () => void;
  setEdgeHover: (hovered: boolean) => void;
  showContextMenu: () => void;
  dismissAlert: () => Promise<void>;
  focusWindow: (opts: { hwnd?: string; agent?: AgentId; workspacePath?: string | null }) => Promise<boolean>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<AppSettings>;
  // Collab
  listMessages: (channelId: string) => Promise<CollabMessage[]>;
  postCollabMessage: (input: {
    channelId: string;
    targetAgent?: AgentId | 'all' | null;
    kind?: CollabMessageKind;
    content: string;
    requestReply: boolean;
    allowWrite: boolean;
  }) => Promise<CollabMessage>;
  resumeCircuitBreaker: (messageId: string, workspacePath?: string | null) => Promise<boolean>;
  abortAllWakes: () => Promise<number>;
  clearChannel: (channelId: string) => Promise<void>;
  markChannelRead: (channelId: string) => Promise<void>;
  forceUnlockWorkspace: (workspacePath: string) => Promise<void>;
  captureAndSendGitDiff: (channelId: string, workspacePath: string, targetAgent: AgentId | 'all') => Promise<CollabMessage>;
  // Launcher & Prompts
  launchAgent: (agent: AgentId, workspacePath?: string | null) => Promise<{ ok: boolean; error?: string }>;
  getPrompts: () => Promise<PromptTemplate[]>;
  savePrompts: (prompts: PromptTemplate[]) => Promise<PromptTemplate[]>;
  copyText: (text: string) => Promise<void>;
  // MCP Switchboard
  listMcpServers: () => Promise<UnifiedMcpEntry[]>;
  toggleMcpServer: (agent: McpTargetAgent, name: string, enable: boolean) => Promise<UnifiedMcpEntry[]>;
  upsertMcpSync: (
    config: McpServerConfig,
    targets: { claude: boolean; codex: boolean; antigravity: boolean }
  ) => Promise<UnifiedMcpEntry[]>;
  removeMcpServer: (name: string) => Promise<UnifiedMcpEntry[]>;
  // Config Mount
  getMountStatus: () => Promise<MountStatus>;
  mountConfigs: () => Promise<MountStatus>;
  restoreConfigs: () => Promise<MountStatus>;
  // Git & Net
  getGitGlance: (workspacePath: string) => Promise<GitGlanceInfo>;
  probeNetHealth: () => Promise<ProxyHealthState>;
  openExternalPath: (targetPath: string) => Promise<void>;
  quitApp: () => void;
}

const api: AgentFlyoutApi = {
  getState: () => ipcRenderer.invoke('app:getState'),
  onStateUpdate: cb => {
    const handler = (_ev: Electron.IpcRendererEvent, payload: FullStatePayload) => cb(payload);
    ipcRenderer.on('app:stateUpdated', handler);
    return () => ipcRenderer.removeListener('app:stateUpdated', handler);
  },
  refreshAll: () => ipcRenderer.invoke('app:refreshAll'),
  setWindowMode: mode => ipcRenderer.invoke('win:setMode', mode),
  reportCapsuleLayout: (pillWidth, pillHeight, alertWidth, alertHeight) =>
    ipcRenderer.send('win:capsuleLayout', pillWidth, pillHeight, alertWidth, alertHeight),
  moveWindowBy: (dx, dy) => ipcRenderer.send('win:moveBy', dx, dy),
  commitWindowDrag: () => ipcRenderer.send('win:commitDrag'),
  setEdgeHover: hovered => ipcRenderer.send('win:edgeHover', hovered),
  showContextMenu: () => ipcRenderer.send('win:contextMenu'),
  dismissAlert: () => ipcRenderer.invoke('app:dismissAlert'),
  focusWindow: opts => ipcRenderer.invoke('win:focusAgentWindow', opts),
  updateSettings: patch => ipcRenderer.invoke('settings:update', patch),

  listMessages: channelId => ipcRenderer.invoke('collab:listMessages', channelId),
  postCollabMessage: input => ipcRenderer.invoke('collab:postMessage', input),
  resumeCircuitBreaker: (messageId, workspacePath) =>
    ipcRenderer.invoke('collab:resumeCircuitBreaker', messageId, workspacePath),
  abortAllWakes: () => ipcRenderer.invoke('collab:abortAll'),
  clearChannel: channelId => ipcRenderer.invoke('collab:clearChannel', channelId),
  markChannelRead: channelId => ipcRenderer.invoke('collab:markRead', channelId),
  forceUnlockWorkspace: workspacePath => ipcRenderer.invoke('collab:forceUnlock', workspacePath),
  captureAndSendGitDiff: (channelId, workspacePath, targetAgent) =>
    ipcRenderer.invoke('collab:sendGitDiff', channelId, workspacePath, targetAgent),

  launchAgent: (agent, workspacePath) => ipcRenderer.invoke('launcher:launch', agent, workspacePath),
  getPrompts: () => ipcRenderer.invoke('prompts:list'),
  savePrompts: prompts => ipcRenderer.invoke('prompts:save', prompts),
  copyText: text => ipcRenderer.invoke('app:copyText', text),

  listMcpServers: () => ipcRenderer.invoke('mcp:list'),
  toggleMcpServer: (agent, name, enable) => ipcRenderer.invoke('mcp:toggle', agent, name, enable),
  upsertMcpSync: (config, targets) => ipcRenderer.invoke('mcp:upsertSync', config, targets),
  removeMcpServer: name => ipcRenderer.invoke('mcp:remove', name),

  getMountStatus: () => ipcRenderer.invoke('mount:status'),
  mountConfigs: () => ipcRenderer.invoke('mount:apply'),
  restoreConfigs: () => ipcRenderer.invoke('mount:restore'),

  getGitGlance: workspacePath => ipcRenderer.invoke('git:glance', workspacePath),
  probeNetHealth: () => ipcRenderer.invoke('net:probe'),
  openExternalPath: targetPath => ipcRenderer.invoke('app:openPath', targetPath),
  quitApp: () => ipcRenderer.send('app:quit')
};

contextBridge.exposeInMainWorld('agentFlyout', api);
