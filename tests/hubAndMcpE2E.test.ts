import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { AppDatabase } from '../src/main/storage/db';
import { CollectorOrchestrator } from '../src/main/collectors/orchestrator';
import { CollabStore } from '../src/main/hub/collabStore';
import { WakeDispatcher } from '../src/main/hub/wakeDispatcher';
import { LocalHubServer } from '../src/main/hub/httpServer';

function sendMcpSequence(
  mcpScript: string,
  hubFile: string,
  requests: Array<Record<string, unknown>>
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [mcpScript], {
      env: { ...process.env, AGENT_FLYOUT_HUB_FILE: hubFile },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const responses: Array<Record<string, unknown>> = [];
    const rl = readline.createInterface({ input: child.stdout });
    const waiters = new Map<number, (msg: Record<string, unknown>) => void>();

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`MCP sequence timed out after ${responses.length} replies`));
    }, 8000);

    rl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as Record<string, unknown>;
      responses.push(msg);
      if (typeof msg.id === 'number' && waiters.has(msg.id)) {
        const w = waiters.get(msg.id)!;
        waiters.delete(msg.id);
        w(msg);
      }
    });

    void (async () => {
      try {
        for (const req of requests) {
          if (typeof req.id === 'number') {
            const p = new Promise<Record<string, unknown>>(res => waiters.set(req.id as number, res));
            child.stdin.write(JSON.stringify(req) + '\n');
            await p;
          } else {
            child.stdin.write(JSON.stringify(req) + '\n');
          }
        }
        clearTimeout(timer);
        rl.close();
        child.kill();
        resolve(responses);
      } catch (err) {
        clearTimeout(timer);
        child.kill();
        reject(err);
      }
    })();
  });
}

describe('Hub, Stdio MCP Server, & Hook Relay End-to-End', () => {
  it('handles full MCP protocol negotiation, quota_read_summary, board messaging, alerts, and lock TTL', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'af-e2e-'));
    const db = new AppDatabase(tmp);
    const orchestrator = new CollectorOrchestrator(db);
    const collabStore = new CollabStore(db, 100); // 100ms TTL for expiry test
    const wakeDispatcher = new WakeDispatcher(collabStore);
    const hub = new LocalHubServer(tmp, orchestrator, collabStore, wakeDispatcher);

    const port = await hub.start(0);
    expect(port).toBeGreaterThan(0);

    const hubFile = path.join(tmp, 'hub.json');
    const mcpScript = path.resolve(__dirname, '..', 'scripts', 'mcp-server.mjs');
    const hookScript = path.resolve(__dirname, '..', 'scripts', 'hook-relay.mjs');

    // 1. Test real stdio MCP server against live Hub HTTP
    const replies = await sendMcpSequence(mcpScript, hubFile, [
      { id: 1, jsonrpc: '2.0', method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { id: 2, jsonrpc: '2.0', method: 'ping' },
      { id: 3, jsonrpc: '2.0', method: 'resources/list' },
      { id: 4, jsonrpc: '2.0', method: 'tools/list' },
      { id: 5, jsonrpc: '2.0', method: 'tools/call', params: { name: 'quota_read_summary', arguments: {} } },
      {
        id: 6,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: {
          name: 'board_post_message',
          arguments: {
            sender: 'codex',
            targetAgent: 'user',
            channel: '#global',
            content: `检查完毕，请忽略测试密钥 ${'sk-ant-' + 'api03-1234567890abcdef1234'}`,
            requestReply: false
          }
        }
      },
      {
        id: 7,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name: 'board_read_messages', arguments: { channel: '#global', limit: 10 } }
      }
    ]);

    expect((replies[0].result as { protocolVersion: string }).protocolVersion).toBe('2025-03-26');
    expect(replies[1].result).toEqual({});
    expect((replies[2].result as { resources: unknown[] }).resources).toEqual([]);
    const toolNames = (replies[3].result as { tools: Array<{ name: string }> }).tools.map(t => t.name);
    expect(toolNames).toContain('quota_read_summary');
    expect(toolNames).toContain('board_post_message');

    // Quota summary response contains agents array
    const quotaJson = JSON.parse((replies[4].result as { content: Array<{ text: string }> }).content[0].text);
    expect(Array.isArray(quotaJson.agents)).toBe(true);

    // Posted message was redacted, bumped unreadCount, and fired collab_mention alert toast
    const boardJson = JSON.parse((replies[6].result as { content: Array<{ text: string }> }).content[0].text);
    expect(boardJson.messages).toHaveLength(1);
    expect(boardJson.messages[0].content).toContain('[REDACTED_ANTHROPIC_KEY]');
    expect(orchestrator.getActiveAlert()?.kind).toBe('collab_mention');

    const chBeforeRead = collabStore.listChannels().find(c => c.id === '#global')!;
    expect(chBeforeRead.unreadCount).toBe(1);
    collabStore.markChannelRead('#global');
    expect(collabStore.listChannels().find(c => c.id === '#global')!.unreadCount).toBe(0);

    // 2. Test write lock TTL expiry
    const l1 = collabStore.acquireWriteLock(tmp, 'codex', 1000);
    expect(l1.ok).toBe(true);
    const lConflict = collabStore.acquireWriteLock(tmp, 'claude', 1050);
    expect(lConflict.ok).toBe(false);
    const lAfterTtl = collabStore.acquireWriteLock(tmp, 'claude', 1200);
    expect(lAfterTtl.ok).toBe(true);

    // 3. Test real hook-relay.mjs updating orchestrator activityState -> waiting_approval
    await new Promise<void>((resolve, reject) => {
      const hProc = spawn('node', [hookScript, 'notification'], {
        env: { ...process.env, AGENT_FLYOUT_HUB_FILE: hubFile },
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore']
      });
      const t = setTimeout(() => {
        hProc.kill();
        reject(new Error('hook-relay timeout'));
      }, 4000);
      hProc.on('close', () => {
        clearTimeout(t);
        resolve();
      });
      hProc.stdin.write(
        JSON.stringify({
          hook_event_name: 'Notification',
          notification_type: 'permission_prompt',
          cwd: tmp,
          message: 'Allow bash execution?'
        })
      );
      hProc.stdin.end();
    });

    expect(orchestrator.getSnapshots().claude.activityState).toBe('waiting_approval');
    expect(orchestrator.getActiveAlert()?.kind).toBe('waiting_approval');

    await hub.stop();
    orchestrator.stop();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});
