#!/usr/bin/env node
// MCP server (stdio) that gives Claude, Codex and Antigravity access to Agent Flyout. No dependencies.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const AGENTS = ['claude', 'codex', 'antigravity'];
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Who is calling. Taken from the handshake, so a model can't get its own name wrong. */
let self = null;

function readHub() {
  const files = [
    process.env.AGENT_FLYOUT_HUB_FILE,
    path.join(HERE, '..', 'hub.json'),
    path.join(os.homedir(), '.agent-flyout', 'hub.json')
  ];
  for (const file of files.filter(Boolean)) {
    try {
      const hub = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (hub?.port && hub?.token) return hub;
    } catch {
      // try the next place
    }
  }
  throw new Error('Agent Flyout is not running. Ask the user to start it.');
}

async function hub(method, endpoint, body) {
  const { port, token } = readHub();
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15_000)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Agent Flyout answered ${res.status}`);
  return data;
}

const channel = { type: 'string', description: 'Project folder, or #global. Defaults to the current project.' };
const agent = { type: 'string', enum: AGENTS, description: 'Your own identity. Detected automatically; rarely needed.' };
const here = args => args.channel || process.cwd();
const me = args => {
  const id = self ?? args.sender ?? args.agent;
  if (!AGENTS.includes(id)) throw new Error('Pass "sender": claude, codex or antigravity.');
  return id;
};

const TOOLS = {
  quota_read_summary: {
    description:
      'How much quota Claude, Codex and Antigravity have left, how long each will last at the current pace, when it refills, and what every agent is doing.',
    properties: {},
    run: () => hub('GET', '/api/quota/summary')
  },
  agent_recommend: {
    description:
      'Which agent should take the next piece of work, ranked with reasons. Use before handing work over, or when your own quota is running low.',
    properties: { includeSelf: { type: 'boolean', description: 'Also consider yourself (default true).' } },
    run: args => hub('GET', `/api/recommend${args.includeSelf === false && self ? `?exclude=${self}` : ''}`)
  },
  board_read_messages: {
    description: 'Recent messages on the shared board for the current project, from the user and the other agents.',
    properties: {
      channel,
      chainId: { type: 'string', description: 'Only this thread, complete.' },
      limit: { type: 'number', description: 'Maximum number of messages (default 20).' }
    },
    run: args => {
      const q = new URLSearchParams({ channel: here(args), limit: String(args.limit || 20) });
      if (args.chainId) q.set('thread', args.chainId);
      return hub('GET', `/api/board/messages?${q}`);
    }
  },
  board_post_message: {
    description:
      'Post to the shared board. With targetAgent and requestReply the other agent is started in read-only mode and its answer appears in the same thread. After 2 automatic rounds the user has to approve more.',
    required: ['content'],
    properties: {
      content: { type: 'string', description: 'Markdown. Secrets are removed automatically.' },
      targetAgent: { type: 'string', enum: [...AGENTS, 'all'], description: 'Who it is for.' },
      requestReply: { type: 'boolean', description: 'Start the target agent now and get an answer.' },
      chainId: { type: 'string', description: 'Reply inside this thread.' },
      channel,
      sender: agent
    },
    run: args =>
      hub('POST', '/api/board/messages', {
        channel: here(args),
        sender: me(args),
        targetAgent: args.targetAgent || null,
        content: args.content,
        requestReply: Boolean(args.requestReply),
        chainId: args.chainId
      })
  },
  board_share_context: {
    description: 'Leave a titled note (a decision, findings, a handover) for the other agents. Nobody is started.',
    required: ['title', 'body'],
    properties: { title: { type: 'string' }, body: { type: 'string' }, channel, sender: agent },
    run: args =>
      hub('POST', '/api/board/messages', {
        channel: here(args),
        sender: me(args),
        targetAgent: 'all',
        kind: 'context',
        content: `**${args.title}**\n\n${args.body}`
      })
  },
  board_acquire_write_lock: {
    description: 'Reserve a project folder before editing while other agents may be working in it. Expires after 10 minutes.',
    properties: { workspacePath: { type: 'string', description: 'Defaults to the current project.' }, agent },
    run: args => hub('POST', '/api/board/lock', { agent: me(args), workspacePath: args.workspacePath || process.cwd() })
  },
  board_release_write_lock: {
    description: 'Release the folder after editing.',
    properties: { workspacePath: { type: 'string', description: 'Defaults to the current project.' }, agent },
    run: args => hub('POST', '/api/board/unlock', { agent: me(args), workspacePath: args.workspacePath || process.cwd() })
  }
};

const send = msg => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const content = (value, isError) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError } : {})
});

async function handle({ id, method, params = {} }) {
  if (id === undefined || id === null) return; // notifications need no answer
  switch (method) {
    case 'initialize': {
      const client = String(params.clientInfo?.name ?? '').toLowerCase();
      self = AGENTS.find(a => client.includes(a)) ?? (client.includes('gemini') ? 'antigravity' : null);
      const protocolVersion = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
      return send({
        id,
        result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'agent-flyout', version: '1.0.0' } }
      });
    }
    case 'ping':
      return send({ id, result: {} });
    case 'tools/list':
      return send({
        id,
        result: {
          tools: Object.entries(TOOLS).map(([name, t]) => ({
            name,
            description: t.description,
            inputSchema: { type: 'object', properties: t.properties, ...(t.required ? { required: t.required } : {}) }
          }))
        }
      });
    case 'tools/call': {
      const tool = Object.hasOwn(TOOLS, params.name) ? TOOLS[params.name] : null;
      if (!tool) return send({ id, error: { code: -32602, message: `Unknown tool: ${params.name}` } });
      try {
        return send({ id, result: content(await tool.run(params.arguments ?? {})) });
      } catch (err) {
        return send({ id, result: content(err instanceof Error ? err.message : String(err), true) });
      }
    }
    default:
      return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  if (!line.trim()) return;
  try {
    void handle(JSON.parse(line));
  } catch {
    send({ id: null, error: { code: -32700, message: 'Parse error' } });
  }
});
