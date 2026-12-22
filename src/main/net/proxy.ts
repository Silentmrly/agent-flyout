import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import type { NetEndpoint, NetHealth } from '../../shared/domain';

export interface ProxyTarget {
  host: string;
  port: number;
}

function parseHostPort(raw: string): ProxyTarget | null {
  const [host, port = '80'] = raw.trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '').split(':');
  const n = Number(port);
  return host && Number.isInteger(n) && n > 0 && n < 65536 ? { host, port: n } : null;
}

/** Reads `127.0.0.1:7897` as well as `http=…;https=…` from the Windows registry dump. */
export function parseRegistryProxy(stdout: string): ProxyTarget | null {
  if (!/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(stdout)) return null;
  const raw = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/)?.[1].trim();
  if (!raw) return null;
  if (!raw.includes('=')) return parseHostPort(raw);
  const parts = new Map(raw.split(';').map(p => p.trim().split('=') as [string, string]));
  return parseHostPort(parts.get('https') ?? parts.get('http') ?? '');
}

let cached: { atMs: number; value: ProxyTarget | null } | null = null;

export async function systemProxy(maxAgeMs = 30_000): Promise<ProxyTarget | null> {
  if (cached && Date.now() - cached.atMs < maxAgeMs) return cached.value;
  const value =
    process.platform === 'win32'
      ? await new Promise<ProxyTarget | null>(resolve =>
          execFile(
            'reg',
            ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
            { windowsHide: true, timeout: 2500 },
            (err, stdout) => resolve(err ? null : parseRegistryProxy(stdout))
          )
        )
      : parseHostPort(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '');
  cached = { atMs: Date.now(), value };
  return value;
}

/** Opens a TCP socket to the target, through the proxy when there is one. */
function connect(target: ProxyTarget, proxy: ProxyTarget | null, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const via = proxy ?? target;
    const socket = net.connect(via.port, via.host);
    const fail = (err: Error) => {
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error('连接超时')), timeoutMs);
    const done = () => {
      clearTimeout(timer);
      socket.removeListener('error', fail);
      resolve(socket);
    };
    socket.once('error', fail);
    socket.once('connect', () => {
      if (!proxy) return done();
      const at = `${target.host}:${target.port}`;
      socket.write(`CONNECT ${at} HTTP/1.1\r\nHost: ${at}\r\n\r\n`);
      let head = '';
      const onData = (chunk: Buffer) => {
        head += chunk.toString('latin1');
        const end = head.indexOf('\r\n\r\n');
        if (end === -1) return;
        socket.removeListener('data', onData);
        const status = head.slice(0, head.indexOf('\r\n'));
        if (!/^HTTP\/\d\.\d\s+200\b/.test(status)) return fail(new Error(`代理拒绝连接：${status}`));
        socket.pause();
        done();
      };
      socket.on('data', onData);
    });
  });
}

export async function httpsRequest(
  rawUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    /** Honoured for loopback addresses only. */
    allowSelfSigned?: boolean;
  } = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const url = new URL(rawUrl);
  const timeoutMs = options.timeoutMs ?? 8000;
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  const secure = url.protocol === 'https:';
  const port = Number(url.port || (secure ? 443 : 80));
  const proxy = loopback || !secure ? null : await systemProxy();
  const tunnel = proxy ? await connect({ host: url.hostname, port }, proxy, timeoutMs) : undefined;
  const rejectUnauthorized = !(options.allowSelfSigned && loopback);

  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(
      {
        hostname: url.hostname,
        port,
        path: url.pathname + url.search,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
        agent: false,
        ...(secure ? { rejectUnauthorized } : {}),
        ...(tunnel
          ? { createConnection: () => tls.connect({ socket: tunnel, servername: url.hostname, rejectUnauthorized }) }
          : {})
      },
      res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        res.on('error', reject);
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', err => {
      tunnel?.destroy();
      reject(err);
    });
    req.end(options.body);
  });
}

async function measure(host: string, proxy: ProxyTarget | null): Promise<Pick<NetEndpoint, 'ok' | 'latencyMs' | 'error'>> {
  const start = performance.now();
  try {
    const socket = await connect({ host, port: 443 }, proxy, 4000);
    await new Promise<void>((resolve, reject) => {
      const secure = tls.connect({ socket, servername: host });
      const timer = setTimeout(() => secure.destroy(new Error('TLS 握手超时')), 4000);
      secure.once('secureConnect', () => {
        clearTimeout(timer);
        secure.destroy();
        resolve();
      });
      secure.once('error', err => {
        clearTimeout(timer);
        reject(err);
      });
    });
    return { ok: true, latencyMs: Math.round(performance.now() - start) };
  } catch (err) {
    return { ok: false, latencyMs: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export const NET_TARGETS = [
  { id: 'anthropic', label: 'Claude', host: 'api.anthropic.com' },
  { id: 'openai', label: 'Codex', host: 'chatgpt.com' },
  { id: 'google', label: 'Antigravity', host: 'generativelanguage.googleapis.com' },
  { id: 'deepseek', label: 'DeepSeek', host: 'api.deepseek.com' }
];

export async function probeNetwork(): Promise<NetHealth> {
  const proxy = await systemProxy(0);
  const endpoints = await Promise.all(NET_TARGETS.map(async t => ({ ...t, ...(await measure(t.host, proxy)) })));
  return { proxy: proxy ? `${proxy.host}:${proxy.port}` : null, checkedAtMs: Date.now(), endpoints };
}
