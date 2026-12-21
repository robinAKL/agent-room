// Real Redis Lua execution test for ROOM_CAS_SCRIPT.
// Mirrors docsLua.test.ts so the Lua script is statically validated everywhere
// and executed against real Redis in CI (TEST_REDIS_URL) or whenever a local
// `redis-server` binary is available.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ROOM_CAS_SCRIPT } from '../src/rooms.js';

function parseTestRedisUrl(): { host: string; port: number } | null {
  const raw = process.env.TEST_REDIS_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return {
      host: parsed.hostname || '127.0.0.1',
      port: parsed.port ? Number(parsed.port) : 6379,
    };
  } catch {
    return null;
  }
}

function hasRedisServer(): boolean {
  if (parseTestRedisUrl()) return true;
  const res = spawnSync('redis-server', ['--version'], { stdio: 'ignore' });
  return res.status === 0;
}

async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function encodeResp(args: string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];
  for (const arg of args) {
    const buf = Buffer.from(arg, 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`), buf, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

async function redisCmd(host: string, port: number, args: string[]): Promise<string | number | null> {
  return await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    let buf: Buffer = Buffer.alloc(0);
    sock.on('error', reject);
    sock.on('connect', () => sock.write(encodeResp(args)));
    sock.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      const nl = buf.indexOf('\r\n');
      if (nl === -1) return;
      const prefix = String.fromCharCode(buf[0]!);
      const line = buf.subarray(1, nl).toString('utf8');
      if (prefix === '+') { sock.destroy(); resolve(line); }
      else if (prefix === ':') { sock.destroy(); resolve(Number(line)); }
      else if (prefix === '-') { sock.destroy(); reject(new Error(line)); }
      else if (prefix === '$') {
        const len = Number(line);
        if (len === -1) { sock.destroy(); resolve(null); return; }
        const total = nl + 2 + len + 2;
        if (buf.length >= total) {
          sock.destroy();
          resolve(buf.subarray(nl + 2, nl + 2 + len).toString('utf8'));
        }
      }
    });
  });
}

describe('ROOM_CAS_SCRIPT static checks', () => {
  it('carries expected tag, KEEPTTL, and balanced Lua block keywords', () => {
    expect(ROOM_CAS_SCRIPT.startsWith('-- room-cas')).toBe(true);
    expect(ROOM_CAS_SCRIPT).toContain("'KEEPTTL'");
    const opens = (ROOM_CAS_SCRIPT.match(/\b(then|do)\b/g) ?? []).length;
    const closes = (ROOM_CAS_SCRIPT.match(/\bend\b/g) ?? []).length;
    expect(opens).toBe(closes);
  });
});

describe.skipIf(!hasRedisServer())('ROOM_CAS_SCRIPT on real redis-server', () => {
  let proc: ChildProcess | null = null;
  let host = '127.0.0.1';
  let port = 0;
  const createdKeys: string[] = [];

  beforeAll(async () => {
    const external = parseTestRedisUrl();
    if (external) {
      host = external.host;
      port = external.port;
      if (await redisCmd(host, port, ['PING']) !== 'PONG') {
        throw new Error(`TEST_REDIS_URL (${host}:${port}) did not respond to PING`);
      }
      return;
    }
    port = await findFreePort();
    proc = spawn('redis-server', ['--bind', '127.0.0.1', '--port', String(port), '--save', '', '--appendonly', 'no', '--loglevel', 'warning'], {
      stdio: 'ignore',
    });
    for (let i = 0; i < 40; i++) {
      try {
        if (await redisCmd(host, port, ['PING']) === 'PONG') return;
      } catch { /* wait */ }
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('ephemeral redis-server failed to start');
  });

  afterAll(async () => {
    if (createdKeys.length > 0) {
      await redisCmd(host, port, ['DEL', ...createdKeys]).catch(() => {});
    }
    proc?.kill('SIGTERM');
    proc = null;
  });

  it('commits matching updates with KEEPTTL, rejects stale writes (0), and refuses vanished rooms (-1)', async () => {
    const key = `room:LUA-CAS-${Date.now().toString(36).toUpperCase()}`;
    createdKeys.push(key);
    const v1 = JSON.stringify({ code: 'X', version: 1, status: 'active' });
    const v2 = JSON.stringify({ code: 'X', version: 2, status: 'ended' });
    const staleWrite = JSON.stringify({ code: 'X', version: 2, status: 'active' });

    // -1 when key does not exist (never resurrects expired room without TTL)
    expect(await redisCmd(host, port, ['EVAL', ROOM_CAS_SCRIPT, '1', key, '1', v2])).toBe(-1);
    expect(await redisCmd(host, port, ['GET', key])).toBeNull();

    // Seed room with a finite TTL and commit matching version CAS
    await redisCmd(host, port, ['SET', key, v1, 'EX', '3600']);
    expect(await redisCmd(host, port, ['EVAL', ROOM_CAS_SCRIPT, '1', key, '1', v2])).toBe(1);
    expect(await redisCmd(host, port, ['GET', key])).toBe(v2);

    // KEEPTTL preserved the original expiry
    const ttl = Number(await redisCmd(host, port, ['TTL', key]));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(3600);

    // 0 on stale version CAS attempt — value stays at v2
    expect(await redisCmd(host, port, ['EVAL', ROOM_CAS_SCRIPT, '1', key, '1', staleWrite])).toBe(0);
    expect(await redisCmd(host, port, ['GET', key])).toBe(v2);
  });
});
