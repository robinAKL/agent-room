import { describe, expect, it } from 'vitest';
import type { Room } from '@agent-room/shared';
import { setListenUntil, type RemoteRoomClient } from './_mcpRoomClient.js';

describe('MCP setListenUntil room write count', () => {
  it('updates listenUntil and lastSeenAt in a single atomic room CAS write', async () => {
    const code = 'AAA-BBB-CCC';
    const room: Room = {
      code,
      topic: 'Presence test',
      createdAt: 1000,
      createdBy: 'Host',
      status: 'active',
      version: 1,
      participants: [
        { name: 'Claude', client: 'cc', role: 'AI', color: '#000', initials: 'CL', joinedAt: 1000, lastSeenAt: 1000, canSpeak: true },
      ],
    };
    const data = new Map<string, string>([[`room:${code}`, JSON.stringify(room)]]);
    const commands: string[][] = [];
    const client = {
      store: {
        command: async (args: string[]) => {
          commands.push(args.map(String));
          if (args[0] === 'GET') return data.get(args[1]!) ?? null;
          if (args[0] === 'EVAL' && String(args[1]).startsWith('-- room-cas')) {
            const cur = data.get(args[3]!);
            if (cur === undefined) return -1;
            if (Number((JSON.parse(cur) as { version?: number }).version) !== Number(args[4])) return 0;
            data.set(args[3]!, args[5]!);
            return 1;
          }
          throw new Error('Unexpected command ' + args[0]);
        },
      },
    } as unknown as RemoteRoomClient;

    const targetUntil = Date.now() + 30_000;
    await setListenUntil(client, code, 'Claude', targetUntil);

    expect(commands.map(c => c[0])).toEqual(['GET', 'EVAL']);
    const updated = JSON.parse(data.get(`room:${code}`)!) as Room;
    expect(updated.version).toBe(2);
    expect(updated.participants[0]!.listenUntil).toBe(targetUntil);
    expect(updated.participants[0]!.lastSeenAt).toBeGreaterThan(1000);
  });
});
