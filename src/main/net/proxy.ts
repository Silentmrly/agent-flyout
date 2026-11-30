import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { execFile } from 'node:child_process';
import type { ProxyHealthState } from '../../shared/types';

export interface WindowsProxyConfig {
  enabled: boolean;
  server: string | null;
  host: string | null;
  port: number | null;
}

export async function readWindowsSystemProxy(): Promise<WindowsProxyConfig> {
  if (process.platform !== 'win32') {
    const envProxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || '';
    if (envProxy) {
      try {
        const u = new URL(envProxy);
        return {
          enabled: true,
          server: `${u.hostname}:${u.port || 80}`,
          host: u.hostname,
          port: Number(u.port || 80)
        };
      } catch {
        // ignore
      }
    }
    return { enabled: false, server: null, host: null, port: null };
  }

  return new Promise(resolve => {
    execFile(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { windowsHide: true, timeout: 2500 },
      (err, stdout) => {
        if (err || !stdout) {
          return resolve({ enabled: false, server: null, host: null, port: null });
        }
        const enableMatch = stdout.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/);
        const serverMatch = stdout.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/);
        const enabled = enableMatch ? parseInt(enableMatch[1], 16) === 1 : false;
        const rawServer = serverMatch ? serverMatch[1].trim() : '';
        if (!enabled || !rawServer) {
          return resolve({ enabled: false, server: rawServer || null, host: null, port: null });
        }

        // Handle both "127.0.0.1:7897" and "http=127.0.0.1:7897;https=127.0.0.1:7897"
        let chosen = rawServer;
        if (rawServer.includes('=')) {
          const httpsPart = rawServer
            .split(';')
            .map(s => s.trim())
            .find(s => s.toLowerCase().startsWith('https='));
          const httpPart = rawServer
            .split(';')
            .map(s => s.trim())
            .find(s => s.toLowerCase().startsWith('http='));
          chosen = (httpsPart || httpPart || rawServer.split(';')[0]).replace(/^[a-z]+=/i, '');
        }
        chosen = chosen.replace(/^https?:\/\//i, '');
        const [host, portStr] = chosen.split(':');
        const port = Number(portStr || 80);
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
          return resolve({ enabled: false, server: rawServer, host: null, port: null });
        }
        resolve({ enabled: true, server: `${host}:${port}`, host, port });
      }
    );
  });
}

function openConnectTunnel(
  proxyHost: string,
  proxyPort: number,
  targetHost: string,
  targetPort: number,
  timeoutMs: number
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, proxyHost);
    let settled = false;
    let buf = '';
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error(`Proxy CONNECT timeout to ${targetHost}:${targetPort}`));
      }
    }, timeoutMs);

    socket.on('connect', () => {
      socket.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nConnection: keep-alive\r\n\r\n`
      );
    });

    socket.on('data', chunk => {
      if (settled) return;
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const firstLine = buf.slice(0, idx).split('\r\n')[0] || '';
      clearTimeout(timer);
      settled = true;
      if (/^HTTP\/\d\.\d\s+200\b/.test(firstLine)) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(new Error(`Proxy CONNECT failed: ${firstLine}`));
      }
    });

    socket.on('error', err => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

export async function proxiedHttpsRequest(
  rawUrl: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    rejectUnauthorized?: boolean;
  } = {}
): Promise<{ statusCode: number; body: string }> {
  const url = new URL(rawUrl);
  const timeoutMs = options.timeoutMs ?? 8000;
  const isLoopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  const proxy = isLoopback ? { enabled: false, host: null, port: null, server: null } : await readWindowsSystemProxy();

  let tunnelSocket: net.Socket | undefined;
  if (proxy.enabled && proxy.host && proxy.port && url.protocol === 'https:') {
    tunnelSocket = await openConnectTunnel(
      proxy.host,
      proxy.port,
      url.hostname,
      Number(url.port || 443),
      timeoutMs
    );
  }

  return new Promise((resolve, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const reqOpts: https.RequestOptions = {
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: options.method || 'GET',
      headers: options.headers || {},
      agent: false,
      rejectUnauthorized: options.rejectUnauthorized ?? true
    };
    if (tunnelSocket) {
      reqOpts.createConnection = () =>
        tls.connect({
          socket: tunnelSocket,
          servername: url.hostname,
          rejectUnauthorized: options.rejectUnauthorized ?? true
        });
    }

    const req = mod.request(reqOpts, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        data += chunk;
      });
      res.on('end', () => {
        resolve({ statusCode: res.statusCode ?? 0, body: data });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timeout (${timeoutMs}ms)`));
    });
    req.on('error', err => {
      tunnelSocket?.destroy();
      reject(err);
    });
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function measureTlsEndpoint(
  host: string,
  port: number,
  proxy: WindowsProxyConfig,
  timeoutMs = 3500
): Promise<{ ok: boolean; latencyMs: number | null; error?: string }> {
  const start = Date.now();
  try {
    let baseSocket: net.Socket;
    if (proxy.enabled && proxy.host && proxy.port) {
      baseSocket = await openConnectTunnel(proxy.host, proxy.port, host, port, timeoutMs);
    } else {
      baseSocket = await new Promise<net.Socket>((resolve, reject) => {
        const s = net.connect(port, host);
        const t = setTimeout(() => {
          s.destroy();
          reject(new Error('TCP timeout'));
        }, timeoutMs);
        s.once('connect', () => {
          clearTimeout(t);
          resolve(s);
        });
        s.once('error', err => {
          clearTimeout(t);
          reject(err);
        });
      });
    }

    await new Promise<void>((resolve, reject) => {
      const tlsSock = tls.connect({ socket: baseSocket, servername: host });
      const t = setTimeout(() => {
        tlsSock.destroy();
        reject(new Error('TLS timeout'));
      }, timeoutMs);
      tlsSock.once('secureConnect', () => {
        clearTimeout(t);
        tlsSock.end();
        resolve();
      });
      tlsSock.once('error', err => {
        clearTimeout(t);
        tlsSock.destroy();
        reject(err);
      });
    });

    return { ok: true, latencyMs: Date.now() - start };
  } catch (err) {
    return {
      ok: false,
      latencyMs: null,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

export async function probeAllEndpoints(): Promise<ProxyHealthState> {
  const proxy = await readWindowsSystemProxy();
  const targets: Array<{ id: 'anthropic' | 'openai' | 'google'; label: string; host: string }> = [
    { id: 'anthropic', label: 'Claude (Anthropic)', host: 'api.anthropic.com' },
    { id: 'openai', label: 'Codex (OpenAI)', host: 'chatgpt.com' },
    { id: 'google', label: 'Antigravity (Google)', host: 'generativelanguage.googleapis.com' }
  ];

  const endpoints = await Promise.all(
    targets.map(async t => {
      const res = await measureTlsEndpoint(t.host, 443, proxy);
      return {
        id: t.id,
        label: t.label,
        host: t.host,
        ok: res.ok,
        latencyMs: res.latencyMs,
        error: res.error
      };
    })
  );

  return {
    proxyEnabled: proxy.enabled,
    proxyServer: proxy.server,
    checkedAtMs: Date.now(),
    endpoints
  };
}
