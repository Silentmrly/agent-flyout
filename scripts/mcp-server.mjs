#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const HUB_FILE = process.env.AGENT_FLYOUT_HUB_FILE || path.join(os.homedir(), '.agent-flyout', 'hub.json');

function readHubInfo() {
  try {
    return JSON.parse(fs.readFileSync(HUB_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function callHub(method, endpoint, body) {
  const hub = readHubInfo();
  if (!hub?.port || !hub?.token) {
    throw new Error('Agent Flyout Hub is not running (~/.agent-flyout/hub.json not found).');
  }
  const res = await fetch(`http://127.0.0.1:${hub.port}${endpoint}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${hub.token}`
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Hub HTTP ${res.status}: ${text}`);
  }
  return JSON.parse(text);
}

const TOOLS = [
  {
    name: 'quota_read_summary',
    description:
      'Read live remaining quota percentages, bottleneck status, and active activity states across Claude, Codex, and Antigravity.',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'board_read_messages',
    description:
      'Read recent cross-agent messages from the Agent Flyout shared blackboard for the current workspace channel or #global.',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Optional channel id or workspace path (defaults to current cwd or #global).' },
        limit: { type: 'number', description: 'Maximum messages to return (default 20).' }
      }
    }
  },
  {
    name: 'board_post_message',
    description:
      'Post a message or findings onto the Agent Flyout shared blackboard, optionally addressing another agent and requesting a reply.',
    inputSchema: {
      type: 'object',
      required: ['sender', 'content'],
      properties: {
        sender: { type: 'string', enum: ['claude', 'codex', 'antigravity'], description: 'Your agent identity.' },
        channel: { type: 'string', description: 'Workspace path or #global.' },
        targetAgent: { type: 'string', enum: ['claude', 'codex', 'antigravity', 'all'], description: 'Target agent to mention.' },
        content: { type: 'string', description: 'Message content (secrets are automatically redacted).' },
        requestReply: {
          type: 'boolean',
          description: 'Set true only when explicitly requesting an automated reply (subject to 2-turn circuit breaker).'
        },
        chainId: {
          type: 'string',
          description:
            'chainId of the message you are answering (it is given in your wake-up prompt). Turn counting for the circuit breaker is enforced by the hub.'
        }
      }
    }
  },
  {
    name: 'board_share_context',
    description: 'Share a structured summary, error snippet, or review proposal with other agents on the workspace channel.',
    inputSchema: {
      type: 'object',
      required: ['sender', 'title', 'body'],
      properties: {
        sender: { type: 'string', enum: ['claude', 'codex', 'antigravity'] },
        channel: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' }
      }
    }
  },
  {
    name: 'board_acquire_write_lock',
    description: 'Acquire exclusive write permission lock for a workspace directory before editing files during cross-agent collaboration.',
    inputSchema: {
      type: 'object',
      required: ['agent', 'workspacePath'],
      properties: {
        agent: { type: 'string', enum: ['claude', 'codex', 'antigravity'] },
        workspacePath: { type: 'string' }
      }
    }
  },
  {
    name: 'board_release_write_lock',
    description: 'Release a previously acquired workspace write lock after finishing edits.',
    inputSchema: {
      type: 'object',
      required: ['agent', 'workspacePath'],
      properties: {
        agent: { type: 'string', enum: ['claude', 'codex', 'antigravity'] },
        workspacePath: { type: 'string' }
      }
    }
  }
];

function sendRpc(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleRequest(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    const protocolVersion = requested === '2025-03-26' ? '2025-03-26' : '2024-11-05';
    return sendRpc({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: 'agent-flyout', version: '0.1.0' }
      }
    });
  }
  if (method === 'notifications/initialized' || id === undefined) {
    return;
  }
  if (method === 'ping') {
    return sendRpc({ jsonrpc: '2.0', id, result: {} });
  }
  if (method === 'resources/list') {
    return sendRpc({ jsonrpc: '2.0', id, result: { resources: [] } });
  }
  if (method === 'prompts/list') {
    return sendRpc({ jsonrpc: '2.0', id, result: { prompts: [] } });
  }
  if (method === 'tools/list') {
    return sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  }
  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    const defaultChannel = args.channel || process.cwd() || '#global';
    try {
      let data;
      if (name === 'quota_read_summary') {
        data = await callHub('GET', '/api/quota/summary');
      } else if (name === 'board_read_messages') {
        const q = new URLSearchParams({ channel: String(defaultChannel), limit: String(args.limit || 20) });
        data = await callHub('GET', `/api/board/messages?${q.toString()}`);
      } else if (name === 'board_post_message') {
        data = await callHub('POST', '/api/board/messages', {
          channel: defaultChannel,
          sender: args.sender,
          targetAgent: args.targetAgent || null,
          kind: 'chat',
          content: args.content,
          requestReply: Boolean(args.requestReply),
          allowWrite: false,
          chainId: args.chainId
        });
      } else if (name === 'board_share_context') {
        data = await callHub('POST', '/api/board/messages', {
          channel: defaultChannel,
          sender: args.sender,
          targetAgent: 'all',
          kind: 'handoff_consult',
          content: `**${args.title}**\n\n${args.body}`,
          requestReply: false,
          allowWrite: false
        });
      } else if (name === 'board_acquire_write_lock') {
        data = await callHub('POST', '/api/board/lock', {
          agent: args.agent,
          workspacePath: args.workspacePath || process.cwd()
        });
      } else if (name === 'board_release_write_lock') {
        data = await callHub('POST', '/api/board/unlock', {
          agent: args.agent,
          workspacePath: args.workspacePath || process.cwd()
        });
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }

      return sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
        }
      });
    } catch (err) {
      return sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }]
        }
      });
    }
  }

  sendRpc({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` }
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed);
    void handleRequest(parsed);
  } catch {
    // ignore malformed input
  }
});
