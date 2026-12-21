// Host authorization regression tests for MCP room_end and room_admin.
//
// assertHost / assertHostFor previously checked:
//   if (hostKey && await verifyHostKey(...)) return;
//   if (requesterName === room.createdBy) return;
// Because verifyHostKey returns Promise<void> (undefined on success, throws
// HostNameTakenError on mismatch), a valid hostKey always fell through as falsy,
// a wrong hostKey surfaced as host_name_taken instead of not_host, and omitting
// hostKey while passing name === room.createdBy bypassed hostKeyHash entirely.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeRedis, type FakeRedis } from '../packages/upstash-client/test/fakeRedis.js';

function body(res: { content: unknown[] }): Record<string, any> {
  return JSON.parse((res.content[0] as { text: string }).text);
}

let fake: FakeRedis;

beforeEach(() => {
  vi.stubEnv('UPSTASH_REDIS_REST_URL', 'https://example.upstash.io');
  vi.stubEnv('UPSTASH_REDIS_REST_TOKEN', 't');
  fake = installFakeRedis();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function setup() {
  const { callTool } = await import('./_mcpTools.js');
  const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
  const client = createRemoteRoomClient(undefined);
  const call = async (name: string, args: Record<string, unknown>) =>
    body(await callTool(client, 'full', name, args));
  const created = await call('room_create', { topic: 'Host Auth', name: 'Host' });
  return { call, code: created.code as string, hostKey: created.hostKey as string };
}

describe('MCP host authorization (room_end / room_admin)', () => {
  it('refuses room_end and room_admin when hostKey is missing, even if name matches createdBy', async () => {
    const { call, code } = await setup();

    const endRes = await call('room_end', { code, name: 'Host' });
    expect(endRes).toMatchObject({ ok: false, error: 'not_host' });
    expect(JSON.parse(fake.store.get(`room:${code}`) as string).status).toBe('active');

    const modeRes = await call('room_admin', { code, name: 'Host', action: 'set_mode', mode: 'sequential' });
    expect(modeRes).toMatchObject({ ok: false, error: 'not_host' });
    expect(JSON.parse(fake.store.get(`room:${code}`) as string).replyMode).toBe('open');

    const skipRes = await call('room_admin', { code, name: 'Host', action: 'skip' });
    expect(skipRes).toMatchObject({ ok: false, error: 'not_host' });
  });

  it('returns not_host (not host_name_taken) when an invalid hostKey is presented', async () => {
    const { call, code } = await setup();

    const endRes = await call('room_end', { code, name: 'Host', hostKey: 'wrong-key' });
    expect(endRes).toMatchObject({ ok: false, error: 'not_host' });
    expect(JSON.parse(fake.store.get(`room:${code}`) as string).status).toBe('active');

    const modeRes = await call('room_admin', {
      code, name: 'Host', action: 'set_mode', mode: 'sequential', hostKey: 'wrong-key',
    });
    expect(modeRes).toMatchObject({ ok: false, error: 'not_host' });
  });

  it('accepts a valid hostKey for room_end, reactivate, set_mode, invoke, and skip even with a different caller name', async () => {
    const { call, code, hostKey } = await setup();
    await call('room_join', { code, name: 'Worker' });

    const modeRes = await call('room_admin', {
      code, name: 'host-alias', action: 'set_mode', mode: 'sequential', hostKey,
    });
    expect(modeRes).toMatchObject({ replyMode: 'sequential' });

    const invokeRes = await call('room_admin', {
      code, name: 'host-alias', action: 'invoke', targetName: 'Worker', hostKey,
    });
    expect(invokeRes).toMatchObject({ invoked: true, targetName: 'Worker', as: 'host' });

    const skipRes = await call('room_admin', {
      code, name: 'host-alias', action: 'skip', hostKey,
    });
    expect(skipRes.error).toBeUndefined();

    const endRes = await call('room_end', { code, name: 'host-alias', hostKey });
    expect(endRes).toMatchObject({ ended: true, code });
    expect(JSON.parse(fake.store.get(`room:${code}`) as string).status).toBe('ended');

    const reactivateNoKey = await call('room_admin', { code, name: 'Host', action: 'reactivate' });
    expect(reactivateNoKey).toMatchObject({ ok: false, error: 'not_host' });

    const reactivated = await call('room_admin', { code, name: 'host-alias', action: 'reactivate', hostKey });
    expect(reactivated).toMatchObject({ reactivated: true, code });
    expect(JSON.parse(fake.store.get(`room:${code}`) as string).status).toBe('active');
  });

  it('allows the configured moderator to invoke with its seatKey and refuses spoofed/unseated moderator calls', async () => {
    const { call, code, hostKey } = await setup();
    const mod = await call('room_join', { code, name: 'Mod' });
    const worker = await call('room_join', { code, name: 'Worker' });
    await call('room_admin', {
      code, name: 'Host', action: 'set_mode', mode: 'moderator', moderatorAgentName: 'Mod', hostKey,
    });

    // Missing seatKey or wrong seatKey is refused even with the moderator's display name.
    const spoofedNoKey = await call('room_admin', {
      code, name: 'Mod', action: 'invoke', targetName: 'Worker',
    });
    expect(spoofedNoKey).toMatchObject({ ok: false, error: 'not_host' });

    const spoofedWrongKey = await call('room_admin', {
      code, name: 'Mod', action: 'invoke', targetName: 'Worker', seatKey: worker.seatKey,
    });
    expect(spoofedWrongKey).toMatchObject({ ok: false, error: 'not_host' });

    // Valid moderator seatKey succeeds without hostKey.
    const modInvoke = await call('room_admin', {
      code, name: 'Mod', action: 'invoke', targetName: 'Worker', seatKey: mod.seatKey,
    });
    expect(modInvoke).toMatchObject({ invoked: true, targetName: 'Worker', as: 'moderator' });

    // Non-moderator cannot invoke even with its own valid seatKey.
    const nonModInvoke = await call('room_admin', {
      code, name: 'Worker', action: 'invoke', targetName: 'Mod', seatKey: worker.seatKey,
    });
    expect(nonModInvoke).toMatchObject({ ok: false, error: 'not_host' });

    // An unseated caller cannot spoof a configured moderator that has left the room.
    await call('room_leave', { code, name: 'Mod' });
    const leftModInvoke = await call('room_admin', {
      code, name: 'Mod', action: 'invoke', targetName: 'Worker', seatKey: mod.seatKey,
    });
    expect(leftModInvoke).toMatchObject({ ok: false, error: 'not_host' });
  });

  it('preserves legacy name fallback for rooms stored without hostKeyHash', async () => {
    const { call, code } = await setup();
    const stored = JSON.parse(fake.store.get(`room:${code}`) as string);
    delete stored.hostKeyHash;
    fake.store.set(`room:${code}`, JSON.stringify(stored));

    const outsider = await call('room_end', { code, name: 'SomeoneElse' });
    expect(outsider).toMatchObject({ ok: false, error: 'not_host' });

    const hostEnd = await call('room_end', { code, name: 'Host' });
    expect(hostEnd).toMatchObject({ ended: true, code });
  });
});
