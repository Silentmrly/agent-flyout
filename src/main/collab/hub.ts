import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { isWorkerId, type WorkerId } from '../../shared/agents';
import type { ActivityState, BoardMessage } from '../../shared/domain';
import type { BoardStore } from './board';
import type { TaskEngine } from './engine';
import type { WriteLocks } from './locks';

export const PREFERRED_PORT = 47831;
const MAX_BODY = 2 * 1024 * 1024;

export interface HookEvent {
  agent: WorkerId;
  status: ActivityState;
  cwd: string | null;
  sessionId: string | null;
  detail: string | null;
}

export interface HubDeps {
  dataDir: string;
  board: BoardStore;
  locks: WriteLocks;
  engine: TaskEngine;
  quotaSummary(): unknown;
  recommendation(exclude: WorkerId[]): unknown;
  onHook(event: HookEvent): void;
  onAgentMessage(message: BoardMessage): void;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const HOOK_STATUS: Record<string, ActivityState> = { running: 'running', waiting_approval: 'waiting', completed: 'idle' };
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

function worker(v: unknown): WorkerId {
  // Only agents speak here. Accepting "user" would let any of them give itself permission to continue.
  if (!isWorkerId(v)) throw new HttpError(400, 'agent must be claude, codex or antigravity');
  return v;
}

/** The loopback API behind the MCP server and the hooks. */
export class HubServer {
  private readonly token = randomBytes(24).toString('hex');
  private readonly infoFile: string;
  private server: http.Server | null = null;
  port = 0;

  constructor(private readonly deps: HubDeps) {
    this.infoFile = path.join(deps.dataDir, 'hub.json');
  }

  async start(preferred = PREFERRED_PORT): Promise<number> {
    const server = http.createServer((req, res) => void this.serve(req, res));
    const listen = (port: number) =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    await listen(preferred).catch(() => listen(0));
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    fs.writeFileSync(
      this.infoFile,
      JSON.stringify({ port: this.port, token: this.token, pid: process.pid, startedAtMs: Date.now() }, null, 2),
      { mode: 0o600 }
    );
    return this.port;
  }

  async stop(): Promise<void> {
    try {
      if (JSON.parse(fs.readFileSync(this.infoFile, 'utf8')).pid === process.pid) fs.unlinkSync(this.infoFile);
    } catch {
      // never written, or another instance owns it now
    }
    const { server } = this;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  private authorized(req: http.IncomingMessage): boolean {
    const got = Buffer.from(req.headers.authorization ?? '');
    const want = Buffer.from(`Bearer ${this.token}`);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const route = `${req.method} ${url.pathname}`;
      if (route === 'GET /api/health') return reply(200, { ok: true, pid: process.pid, port: this.port });
      if (!this.authorized(req)) return reply(401, { error: 'Unauthorized' });
      const body = req.method === 'POST' ? await readJson(req) : {};
      reply(200, this.handle(route, url.searchParams, body));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error('[hub]', err);
      reply(status, { error: err instanceof Error ? err.message : String(err) });
    }
  }

  private handle(route: string, query: URLSearchParams, body: Record<string, unknown>): unknown {
    const { board, locks, engine } = this.deps;
    switch (route) {
      case 'POST /api/hooks/event':
        this.deps.onHook({
          agent: worker(body.agent),
          status: HOOK_STATUS[String(body.event)] ?? 'running',
          cwd: text(body.cwd),
          sessionId: text(body.sessionId),
          detail: text(body.detail)
        });
        return { ok: true };

      case 'GET /api/quota/summary':
        return { ...(this.deps.quotaSummary() as object), writeLocks: locks.list() };

      case 'GET /api/recommend':
        return this.deps.recommendation((query.get('exclude') ?? '').split(',').filter(isWorkerId));

      case 'GET /api/board/messages': {
        const workspace = board.resolve(query.get('channel'));
        const thread = query.get('thread');
        const messages = thread ? board.threadMessages(thread) : board.recentMessages(workspace.id, Number(query.get('limit')));
        return { channel: workspace, messages: messages.map(toWire), writeLocks: locks.list() };
      }

      case 'POST /api/board/messages': {
        const content = text(body.content);
        if (!content) throw new HttpError(400, 'content is required');
        const target = body.targetAgent === 'all' ? 'all' : body.targetAgent ? worker(body.targetAgent) : null;
        const { message, held } = engine.postFromAgent({
          sender: worker(body.sender),
          workspace: text(body.channel),
          target,
          content,
          wantsReply: body.requestReply === true,
          threadId: text(body.chainId) ?? undefined,
          kind: body.kind === 'context' ? 'context' : 'chat'
        });
        this.deps.onAgentMessage(message);
        return { ok: true, message: toWire(message), ...(held ? { paused: '自动来回已达上限，等用户放行' } : {}) };
      }

      case 'POST /api/board/lock':
      case 'POST /api/board/unlock': {
        const dir = text(body.workspacePath);
        if (!dir) throw new HttpError(400, 'workspacePath is required');
        const agent = worker(body.agent);
        return route.endsWith('unlock') ? locks.release(dir, agent) : locks.acquire(dir, agent);
      }

      default:
        throw new HttpError(404, 'Not found');
    }
  }
}

/** The field names agents have known since v0.1. */
const toWire = (m: BoardMessage) => ({
  id: m.id,
  chainId: m.threadId,
  channelId: m.workspaceId,
  sender: m.sender,
  targetAgent: m.target,
  kind: m.kind,
  content: m.content,
  redactedCount: m.redactedCount,
  requestReply: m.wantsReply,
  allowWrite: m.allowWrite,
  autoTurnCount: m.autoTurn,
  createdAtMs: m.createdAtMs
});

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new HttpError(413, 'Payload too large'));
        req.pause();
      } else {
        chunks.push(c);
      }
    });
    req.on('end', () => {
      try {
        const parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        resolve(parsed);
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}
