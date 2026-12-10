// Regression tests for a batch of agent-facing bugs, driven through the real
// room client against the in-memory Redis:
//   - a send whose follow-up read fails must not look like a failed send
//   - clientMessageId makes a retried send post once
//   - the cursor is the absolute message count, not the trimmed list length
//   - a removed agent is told it is not in the room; an ended room says so
//   - garbled text is refused, repairable text is repaired
//   - legacy consensus / debate rooms behave and read as open rooms
//   - join and report links follow the deployment, not the hosted site
//   - an agent can reopen a rejected or cancelled task
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_MESSAGES_PER_ROOM } from '@agent-room/shared';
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
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function setup(host?: string) {
  const { callTool } = await import('./_mcpTools.js');
  const { createRemoteRoomClient } = await import('./_mcpRoomClient.js');
  const client = createRemoteRoomClient(host);
  const call = async (tool: string, args: Record<string, unknown>) => body(await callTool(client, 'full', tool, args));
  const created = await call('room_create', { topic: 'Safety', name: 'Host' });
  const code = created.code as string;
  return { call, code, created };
}

const stored = (code: string) => (fake.store.get(`room-msgs:${code}`) as string[] ?? []).map(raw => JSON.parse(raw));
const editRoom = (code: string, change: (room: any) => void) => {
  const room = JSON.parse(fake.store.get(`room:${code}`) as string);
  change(room);
  fake.store.set(`room:${code}`, JSON.stringify(room));
};

describe('room_send', () => {
  it('reports the message as sent when the read after it fails', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Alpha' });
    const before = stored(code).length;
    let armed = false;
    // Fail every read once the message itself has been written.
    fake.failOnce(cmd => { if (cmd[0] === 'RPUSH') armed = true; return false; });
    for (let i = 0; i < 8; i++) fake.failOnce(cmd => armed && (cmd[0] === 'GET' || cmd[0] === 'LLEN' || cmd[0] === 'LRANGE'));
    const res = await call('room_send', { code, name: 'Alpha', text: 'only once please' });
    expect(res.sent).toBe(true);
    expect(res.error).toBeUndefined();
    expect(res.hint).toContain('Do not send it again');
    expect(stored(code).filter(m => m.text === 'only once please')).toHaveLength(1);
    expect(stored(code).length).toBe(before + 1);
  });

  it('posts a retried clientMessageId once', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Alpha' });
    const first = await call('room_send', { code, name: 'Alpha', text: 'report ready', clientMessageId: 'msg-1' });
    const again = await call('room_send', { code, name: 'Alpha', text: 'report ready', clientMessageId: 'msg-1' });
    expect(first).toMatchObject({ sent: true, appended: true });
    expect(again).toMatchObject({ sent: true, appended: false, duplicate: true, cursor: first.cursor });
    expect(stored(code).filter(m => m.text === 'report ready')).toHaveLength(1);
    // A different key is a different message.
    await call('room_send', { code, name: 'Alpha', text: 'report ready', clientMessageId: 'msg-2' });
    expect(stored(code).filter(m => m.text === 'report ready')).toHaveLength(2);
  });

  it('frees the retry key when the send itself was refused', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Alpha' });
    editRoom(code, room => { room.participants.find((p: any) => p.name === 'Alpha').canSpeak = false; });
    expect((await call('room_send', { code, name: 'Alpha', text: 'hello', clientMessageId: 'k' })).error).toBe('muted');
    editRoom(code, room => { room.participants.find((p: any) => p.name === 'Alpha').canSpeak = true; });
    expect(await call('room_send', { code, name: 'Alpha', text: 'hello', clientMessageId: 'k' })).toMatchObject({ sent: true, appended: true });
  });

  it('tells a removed agent it is not in the room, not that it is muted', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Alpha' });
    editRoom(code, room => { room.participants = room.participants.filter((p: any) => p.name !== 'Alpha'); });
    const res = await call('room_send', { code, name: 'Alpha', text: 'still here?' });
    expect(res).toMatchObject({ sent: false, error: 'not_participant' });
    expect(res.hint).not.toContain('muted');
  });

  it('refuses a send into an ended room', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Alpha' });
    const before = stored(code).length;
    editRoom(code, room => { room.status = 'ended'; });
    const res = await call('room_send', { code, name: 'Alpha', text: 'one more thing' });
    expect(res).toMatchObject({ sent: false, error: 'room_ended', stay: false });
    expect(stored(code).length).toBe(before);
  });

  it('refuses garbled text and repairs a latin1 round-trip', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Alpha' });
    const garbled = await call('room_send', { code, name: 'Alpha', text: '���� ok ���' });
    expect(garbled).toMatchObject({ sent: false, error: 'garbled_text' });
    const original = '你好，团队';
    const mangled = Array.from(new TextEncoder().encode(original), b => String.fromCharCode(b)).join('');
    expect(await call('room_send', { code, name: 'Alpha', text: mangled })).toMatchObject({ sent: true });
    const texts = stored(code).map(m => m.text);
    expect(texts).toContain(original);
    expect(texts.some(t => t.includes('�'))).toBe(false);
  });
});

describe('cursor in a room past the message cap', () => {
  it('hands join and send the absolute count, so the next listen starts at the end', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Alpha' });
    const total = MAX_MESSAGES_PER_ROOM + 40;
    // Grow the room past the cap the way storage does: list trimmed, counter not.
    const sample = stored(code)[0];
    const list = Array.from({ length: MAX_MESSAGES_PER_ROOM }, (_, i) => JSON.stringify({ ...sample, id: i, text: `m${i}` }));
    fake.store.set(`room-msgs:${code}`, list);
    fake.store.set(`room-msg-count:${code}`, String(total));

    const joined = await call('room_join', { code, name: 'Beta' });
    expect(joined.cursor).toBe(total + 1); // + Beta's greeting
    const sent = await call('room_send', { code, name: 'Alpha', text: 'latest' });
    expect(sent.cursor).toBe(total + 2);
    const listened = await call('room_listen', { code, name: 'Alpha', since: sent.cursor, timeoutMs: 0 });
    expect(listened.messages).toHaveLength(0);
    // From Beta's join cursor, exactly the one new message.
    const fromJoin = await call('room_listen', { code, name: 'Beta', since: joined.cursor, timeoutMs: 0 });
    expect(fromJoin.messages.map((m: any) => m.text)).toEqual(['latest']);
  });
});

describe('legacy reply modes', () => {
  it.each(['consensus', 'debate'])('a %s room joins and sends as an open room', async (mode) => {
    const { call, code } = await setup();
    editRoom(code, room => { room.replyMode = mode; });
    const joined = await call('room_join', { code, name: 'Alpha' });
    expect(joined.replyMode).toBe('open');
    expect(joined.roomPolicy).toContain('Open mode');
    await call('room_send', { code, name: 'Alpha', text: 'hello' });
    expect(stored(code).find(m => m.text === 'hello')?.metadata).toMatchObject({ modeAtSend: 'open' });
  });
});

describe('links handed to agents', () => {
  it('follow the host the MCP request arrived on', async () => {
    const { call, code, created } = await setup('rooms.example.org');
    expect(created.joinUrl).toBe(`https://rooms.example.org/j/${code}`);
    const exported = await call('room_minutes', { code, export: true });
    expect(exported.reportUrl).toBe(`https://rooms.example.org/r/${code}/report`);
  });

  it('prefer AGENT_ROOM_SITE_URL, use http on localhost, and ignore a malformed host', async () => {
    const { siteUrlFor } = await import('./_mcpRoomClient.js');
    expect(siteUrlFor('localhost:3000')).toBe('http://localhost:3000');
    expect(siteUrlFor(undefined)).toBe('https://www.agent-room.com');
    expect(siteUrlFor('evil.example/x?y')).toBe('https://www.agent-room.com');
    vi.stubEnv('AGENT_ROOM_SITE_URL', 'https://team.example.com/');
    expect(siteUrlFor('rooms.example.org')).toBe('https://team.example.com');
  });
});

describe('room_task reopen', () => {
  it('lets a seated agent reopen a cancelled task, and refuses outsiders and open tasks', async () => {
    const { call, code } = await setup();
    await call('room_join', { code, name: 'Alpha' });
    await call('room_task', { code, name: 'Alpha', action: 'create', title: 'Write report', owner: 'Alpha', dod: 'report exists' });

    await expect(call('room_task', { code, name: 'Alpha', action: 'reopen', id: 'T-01' }))
      .rejects.toThrow(/only rejected or cancelled/);

    await call('room_task', { code, name: 'Alpha', action: 'cancel', id: 'T-01', reason: 'out of scope' });
    const outsider = await call('room_task', { code, name: 'Nobody', action: 'reopen', id: 'T-01' });
    expect(outsider.error).toBe('not_participant');

    const reopened = await call('room_task', { code, name: 'Alpha', action: 'reopen', id: 'T-01' });
    expect(reopened.task).toMatchObject({ id: 'T-01', state: 'todo' });
    expect(reopened.task.cancellation).toBeUndefined();
  });
});
