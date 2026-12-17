import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AgentId, CollabMessageKind } from '../../shared/types';
import { CollectorOrchestrator } from '../collectors/orchestrator';
import { CollabStore } from './collabStore';
import { WakeDispatcher } from './wakeDispatcher';

const HTTP_AGENT_IDS = ['claude', 'codex', 'antigravity'] as const;
type HttpAgentId = (typeof HTTP_AGENT_IDS)[number];
const AGENT_MESSAGE_KINDS: CollabMessageKind[] = ['chat', 'handoff_diff', 'handoff_error', 'handoff_consult'];

function parseAgentId(value: unknown): HttpAgentId | null {
  return typeof value === 'string' && (HTTP_AGENT_IDS as readonly string[]).includes(value)
    ? (value as HttpAgentId)
    : null;
}

function parseTargetAgent(value: unknown): AgentId | 'all' | null {
  if (value === 'all') return 'all';
  return parseAgentId(value);
}

function parseAgentKind(value: unknown): CollabMessageKind {
  return typeof value === 'string' && (AGENT_MESSAGE_KINDS as string[]).includes(value)
    ? (value as CollabMessageKind)
    : 'chat';
}

function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || raw === null || raw === '') return fallback;
  return Math.min(max, Math.max(min, n));
}

export class LocalHubServer {
  private server: http.Server | null = null;
  private port = 0;
  private readonly token: string;
  private readonly hubInfoPath: string;

  constructor(
    dataDir: string,
    private readonly orchestrator: CollectorOrchestrator,
    private readonly collabStore: CollabStore,
    private readonly wakeDispatcher: WakeDispatcher
  ) {
    this.token = randomBytes(24).toString('hex');
    this.hubInfoPath = path.join(dataDir, 'hub.json');
  }

  getPort(): number {
    return this.port;
  }

  async start(preferredPort = 47831): Promise<number> {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    const tryListen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        if (!this.server) return reject(new Error('Server missing'));
        this.server.once('error', reject);
        this.server.listen(port, '127.0.0.1', () => {
          this.server?.removeAllListeners('error');
          const addr = this.server?.address();
          const actualPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve(actualPort);
        });
      });

    try {
      this.port = await tryListen(preferredPort);
    } catch {
      this.port = await tryListen(0);
    }

    fs.mkdirSync(path.dirname(this.hubInfoPath), { recursive: true });
    fs.writeFileSync(
      this.hubInfoPath,
      JSON.stringify({ port: this.port, token: this.token, pid: process.pid, startedAtMs: Date.now() }, null, 2),
      'utf8'
    );
    return this.port;
  }

  async stop(): Promise<void> {
    try {
      if (fs.existsSync(this.hubInfoPath)) {
        const current = JSON.parse(fs.readFileSync(this.hubInfoPath, 'utf8'));
        if (current?.pid === process.pid) {
          fs.unlinkSync(this.hubInfoPath);
        }
      }
    } catch {
      // ignore
    }
    await new Promise<void>(resolve => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }

  private readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', chunk => {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) {
          reject(new Error('Payload too large'));
          req.destroy();
        }
      });
      req.on('end', () => {
        try {
          resolve(body.trim() ? JSON.parse(body) : {});
        } catch {
          reject(new Error('Invalid JSON'));
        }
      });
      req.on('error', reject);
    });
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(payload));
  }

  /**
   * Work out the turn count server-side. Agents are not trusted to report it: the MCP
   * tool never sent one, so every agent post used to restart at turn 0 and the 2-turn
   * circuit breaker could never trip on an agent-to-agent loop.
   */
  private resolveChainTurn(sender: AgentId, requestedChainId?: string): { chainId?: string; autoTurnCount: number } {
    const known = requestedChainId ? this.collabStore.getChainTurnCount(requestedChainId) : null;
    const active = this.wakeDispatcher.getActiveWakeFor(sender);
    if (known !== null) {
      return { chainId: requestedChainId, autoTurnCount: Math.max(known, active?.turnCount ?? 0) };
    }
    if (active) {
      return { chainId: active.chainId, autoTurnCount: active.turnCount };
    }
    // Unknown or missing chain and no wake in progress: this starts a new conversation.
    return { chainId: undefined, autoTurnCount: 0 };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '/', `http://127.0.0.1:${this.port || 80}`);

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return this.sendJson(res, 200, { ok: true, pid: process.pid, port: this.port });
    }

    const authHeader = req.headers.authorization || '';
    if (authHeader !== `Bearer ${this.token}`) {
      return this.sendJson(res, 401, { error: 'Unauthorized' });
    }

    try {
      if (req.method === 'POST' && url.pathname === '/api/hooks/event') {
        const body = await this.readJsonBody(req);
        const agent = String(body.agent || '') as AgentId;
        const event = String(body.event || 'running') as 'running' | 'waiting_approval' | 'completed';
        if (agent === 'claude' || agent === 'codex' || agent === 'antigravity') {
          this.orchestrator.handleHookEvent({
            agent,
            event,
            cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
            sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
            detail: typeof body.detail === 'string' ? body.detail : undefined
          });
        }
        return this.sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/api/quota/summary') {
        const snapshots = this.orchestrator.getSnapshots();
        const summary = Object.values(snapshots)
          .filter(s => s.enabled)
          .map(s => ({
            agent: s.agent,
            displayName: s.displayName,
            planLabel: s.planLabel,
            bottleneckPercent: s.bottleneckPercent,
            activityState: s.activityState,
            dataSource: s.dataSource,
            windows: s.windows.map(w => ({
              label: w.label,
              remainingPercent: w.remainingPercent,
              resetsAtMs: w.resetsAtMs
            })),
            todayTokens: s.todayStats.totalTokens,
            sevenDayCostUsd: s.sevenDayTotalCostUsd
          }));
        return this.sendJson(res, 200, {
          agents: summary,
          sessions: this.orchestrator.getSessions(),
          writeLocks: this.collabStore.listWriteLocks()
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/board/messages') {
        const channel = url.searchParams.get('channel') || '#global';
        const limit = clampInt(url.searchParams.get('limit'), 30, 1, 200);
        const ch = this.collabStore.resolveChannel(channel);
        const messages = this.collabStore.listMessages(ch.id, limit);
        return this.sendJson(res, 200, { channel: ch, messages, writeLocks: this.collabStore.listWriteLocks() });
      }

      if (req.method === 'POST' && url.pathname === '/api/board/messages') {
        const body = await this.readJsonBody(req);
        const channel = typeof body.channel === 'string' ? body.channel : '#global';
        // This endpoint is only reached by agents (MCP server). The human uses IPC, so
        // an HTTP caller may never claim to be the user or the system.
        const sender = parseAgentId(body.sender);
        if (!sender) {
          return this.sendJson(res, 400, { error: 'sender must be one of claude, codex, antigravity' });
        }
        const targetAgent = parseTargetAgent(body.targetAgent);
        const content = String(body.content || '');
        if (!content.trim()) {
          return this.sendJson(res, 400, { error: 'content is required' });
        }
        const { chainId, autoTurnCount } = this.resolveChainTurn(
          sender,
          typeof body.chainId === 'string' && body.chainId ? body.chainId : undefined
        );
        const msg = this.collabStore.postMessage({
          channel,
          sender,
          targetAgent,
          kind: parseAgentKind(body.kind),
          content,
          requestReply: Boolean(body.requestReply),
          // Write access is granted only by the user in the panel, never by another agent.
          allowWrite: false,
          autoTurnCount,
          chainId
        });

        const ch = this.collabStore.resolveChannel(channel);
        this.orchestrator.pushAlert({
          id: `collab-${msg.id}`,
          agent: sender,
          kind: 'collab_mention',
          title: `${sender.toUpperCase()} 发来协作消息`,
          message: msg.content.replace(/\s+/g, ' ').slice(0, 90),
          workspacePath: ch.workspacePath,
          createdAtMs: Date.now()
        });
        if (msg.requestReply && msg.targetAgent) {
          void this.wakeDispatcher.dispatch(msg, ch.workspacePath);
        }
        return this.sendJson(res, 200, { ok: true, message: msg });
      }

      if (req.method === 'POST' && url.pathname === '/api/board/lock') {
        const body = await this.readJsonBody(req);
        // 'system' may force-release any lock, so HTTP callers are limited to agent ids.
        const agent = parseAgentId(body.agent);
        const workspacePath = String(body.workspacePath || '');
        if (!agent || !workspacePath) return this.sendJson(res, 400, { error: 'agent and workspacePath required' });
        return this.sendJson(res, 200, this.collabStore.acquireWriteLock(workspacePath, agent));
      }

      if (req.method === 'POST' && url.pathname === '/api/board/unlock') {
        const body = await this.readJsonBody(req);
        // 'system' may force-release any lock, so HTTP callers are limited to agent ids.
        const agent = parseAgentId(body.agent);
        const workspacePath = String(body.workspacePath || '');
        if (!agent || !workspacePath) return this.sendJson(res, 400, { error: 'agent and workspacePath required' });
        return this.sendJson(res, 200, this.collabStore.releaseWriteLock(workspacePath, agent));
      }

      return this.sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return this.sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  }
}
