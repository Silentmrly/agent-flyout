import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AgentId, CollabMessageKind } from '../../shared/types';
import { CollectorOrchestrator } from '../collectors/orchestrator';
import { CollabStore } from './collabStore';
import { WakeDispatcher } from './wakeDispatcher';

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
        const limit = Number(url.searchParams.get('limit') || 30);
        const ch = this.collabStore.resolveChannel(channel);
        const messages = this.collabStore.listMessages(ch.id, limit);
        return this.sendJson(res, 200, { channel: ch, messages, writeLocks: this.collabStore.listWriteLocks() });
      }

      if (req.method === 'POST' && url.pathname === '/api/board/messages') {
        const body = await this.readJsonBody(req);
        const channel = typeof body.channel === 'string' ? body.channel : '#global';
        const sender = String(body.sender || 'user') as AgentId | 'user' | 'system';
        const targetAgent = body.targetAgent ? (String(body.targetAgent) as AgentId | 'all') : null;
        const content = String(body.content || '');
        if (!content.trim()) {
          return this.sendJson(res, 400, { error: 'content is required' });
        }
        const msg = this.collabStore.postMessage({
          channel,
          sender,
          targetAgent,
          kind: (body.kind as CollabMessageKind) || 'chat',
          content,
          requestReply: Boolean(body.requestReply),
          allowWrite: Boolean(body.allowWrite),
          autoTurnCount: Number(body.autoTurnCount || 0),
          chainId: typeof body.chainId === 'string' ? body.chainId : undefined
        });

        const ch = this.collabStore.resolveChannel(channel);
        if (sender !== 'user' && sender !== 'system') {
          this.orchestrator.pushAlert({
            id: `collab-${msg.id}`,
            agent: sender as AgentId,
            kind: 'collab_mention',
            title: `${sender.toUpperCase()} 发来协作消息`,
            message: msg.content.replace(/\s+/g, ' ').slice(0, 90),
            workspacePath: ch.workspacePath,
            createdAtMs: Date.now()
          });
        }
        if (msg.requestReply && msg.targetAgent) {
          void this.wakeDispatcher.dispatch(msg, ch.workspacePath);
        }
        return this.sendJson(res, 200, { ok: true, message: msg });
      }

      if (req.method === 'POST' && url.pathname === '/api/board/lock') {
        const body = await this.readJsonBody(req);
        const agent = String(body.agent || '');
        const workspacePath = String(body.workspacePath || '');
        if (!agent || !workspacePath) return this.sendJson(res, 400, { error: 'agent and workspacePath required' });
        return this.sendJson(res, 200, this.collabStore.acquireWriteLock(workspacePath, agent));
      }

      if (req.method === 'POST' && url.pathname === '/api/board/unlock') {
        const body = await this.readJsonBody(req);
        const agent = String(body.agent || '');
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
