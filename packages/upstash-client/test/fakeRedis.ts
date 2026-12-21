// In-memory Upstash REST stand-in for task-board integration tests.
//
// It interprets the commands upstash-client sends, including the three Lua
// scripts the task board uses — recognised by their leading `-- tag` comment
// and re-implemented here in JavaScript with the same return codes. This is a
// behavioural model of those scripts, not Redis: it does not execute Lua.
import { vi } from 'vitest';

type Value = string | string[] | Set<string> | Map<string, string>;

export interface FakeRedis {
  store: Map<string, Value>;
  /** Every command the client sent, for cost assertions. */
  log: unknown[][];
  /** Make the next command matching `match` throw once. */
  failOnce(match: (cmd: unknown[]) => boolean): void;
}

function str(store: Map<string, Value>, key: string): string | null {
  const v = store.get(key);
  return typeof v === 'string' ? v : null;
}
function list(store: Map<string, Value>, key: string): string[] {
  const v = store.get(key);
  if (Array.isArray(v)) return v;
  const next: string[] = [];
  store.set(key, next);
  return next;
}

function guardedCas(store: Map<string, Value>, cmd: unknown[]): number {
  const [boardKey, roomKey, mode, expected, next, , roomRaw, leaseGuard, snapshot] =
    [cmd[3], cmd[4], cmd[5], cmd[6], cmd[7], cmd[8], cmd[9], cmd[10], cmd[11]].map(v => (v === undefined ? undefined : String(v)));
  if ((str(store, roomKey!) ?? '') !== roomRaw) return -1;
  const room = JSON.parse(roomRaw!) as { status: string; reactivatedAt?: number; createdAt: number };
  if (snapshot !== 'snapshot' && room.status !== 'active') return -1;
  const now = Date.now();
  if (leaseGuard) {
    const guard = JSON.parse(leaseGuard) as { id: string; attemptId?: string; mode: 'active' | 'recover' };
    const boardRaw = str(store, boardKey!);
    if (boardRaw) {
      for (const task of (JSON.parse(boardRaw).tasks ?? []) as any[]) {
        if (task.id !== guard.id || !task.execution) continue;
        let sameSession = true;
        for (const attempt of task.attempts ?? []) {
          if (attempt.id === task.execution.attemptId && attempt.roomSessionStartedAt !== undefined) {
            sameSession = attempt.roomSessionStartedAt === (room.reactivatedAt ?? room.createdAt);
          }
        }
        const lease = task.lease;
        const active = sameSession && !!lease && lease.status === 'active' && Number(lease.expiresAt) > now;
        if (guard.mode === 'active' && (!active || task.execution.attemptId !== guard.attemptId)) return -2;
        if (guard.mode === 'recover' && active) return -2;
      }
    }
  }
  const cur = str(store, boardKey!);
  if (mode === 'absent' ? cur !== null : cur !== expected) return 0;
  store.set(boardKey!, next!);
  return 1;
}

function taskNotification(store: Map<string, Value>, cmd: unknown[]): number {
  const keys = cmd.slice(3, 7).map(String);
  const argv = cmd.slice(7).map(String);
  const [roomKey, msgsKey, countKey, boardKey] = keys as [string, string, string, string];
  const raw = str(store, boardKey);
  if (!raw) return 0;
  const board = JSON.parse(raw);
  const task = (board.tasks as any[]).find(t => t.id === argv[3]);
  if (!task?.notification) return 0;
  const notice = task.notification;
  if (notice.id !== argv[4] || notice.deliveredAt !== undefined) return 0;
  const waiting = !!task.waiting && task.waiting.resumedAt === undefined;
  if (notice.kind === 'review_requested' && (task.state !== 'awaiting_review' || task.reviewStatus === 'waiting_for_capability' || task.verifier !== notice.target || waiting)) return 0;
  if (notice.kind === 'work_requested' && (task.owner !== notice.target || (task.state !== 'in_progress' && task.state !== 'rejected') || waiting || task.execution?.decisionRequired === true)) return 0;
  if (notice.kind === 'waiting' && !waiting) return 0;
  if (notice.kind === 'verifier_offline' && (task.state !== 'awaiting_review' || task.reviewStatus !== 'verifier_offline' || waiting)) return 0;
  if (String(board.version) !== argv[5]) return 2;
  const roomRaw = str(store, roomKey);
  if (!roomRaw) return 0;
  const room = JSON.parse(roomRaw);
  if (room.status !== 'active' || String(room.reactivatedAt ?? room.createdAt) !== argv[0]) return 0;
  const msgs = list(store, msgsKey);
  msgs.push(argv[1]!);
  store.set(countKey, String(Number(str(store, countKey) ?? '0') + 1));
  const keep = -Number(argv[2]);
  if (msgs.length > keep) msgs.splice(0, msgs.length - keep);
  store.set(boardKey, argv[6]!);
  return 1;
}

function docCas(store: Map<string, Value>, cmd: unknown[]): number {
  const [roomKey, indexKey, docKey, revsKey, activeKey, metaKey] =
    cmd.slice(3, 9).map(String) as [string, string, string, string, string, string];
  const [mode, expectedRaw, nextRaw, revEntryRaw, slug, maxActiveStr, maxRevsStr, _expireAt, maxTotalStr, metaSummaryRaw] =
    cmd.slice(9).map(String);
  const roomRaw = str(store, roomKey);
  if (!roomRaw) return -2;
  const room = JSON.parse(roomRaw) as { status: string };
  if (room.status !== 'active') return -3;
  const cur = str(store, docKey);
  if (mode === 'create') {
    if (cur !== null) return 0;
    const activeSet = store.get(activeKey) instanceof Set ? store.get(activeKey) as Set<string> : new Set<string>();
    if (!activeSet.has(slug!) && activeSet.size >= Number(maxActiveStr)) return -4;
    const idxSet = store.get(indexKey) instanceof Set ? store.get(indexKey) as Set<string> : new Set<string>();
    if (!idxSet.has(slug!) && idxSet.size >= Number(maxTotalStr)) return -6;
    idxSet.add(slug!);
    activeSet.add(slug!);
    store.set(indexKey, idxSet);
    store.set(activeKey, activeSet);
  } else {
    if (cur !== expectedRaw) return 0;
    if (mode === 'archive') {
      const activeSet = store.get(activeKey);
      if (activeSet instanceof Set) activeSet.delete(slug!);
    }
  }
  store.set(docKey, nextRaw!);
  const metaMap = store.get(metaKey) instanceof Map ? store.get(metaKey) as Map<string, string> : new Map<string, string>();
  metaMap.set(slug!, metaSummaryRaw!);
  store.set(metaKey, metaMap);
  if (revEntryRaw) {
    const revs = list(store, revsKey);
    revs.push(revEntryRaw);
    const keep = Number(maxRevsStr);
    if (revs.length > keep) revs.splice(0, revs.length - keep);
  }
  return 1;
}

function roomCas(store: Map<string, Value>, cmd: unknown[]): number {
  const evalKey = String(cmd[3]);
  const expectedVersion = Number(cmd[4]);
  const next = String(cmd[5]);
  const cur = str(store, evalKey);
  if (cur === null) return -1;
  const parsed = JSON.parse(cur) as { version?: number };
  if (Number(parsed.version) !== expectedVersion) return 0;
  store.set(evalKey, next);
  return 1;
}

function docDelete(store: Map<string, Value>, cmd: unknown[]): number {
  const [roomKey, indexKey, docKey, revsKey, activeKey, metaKey] =
    cmd.slice(3, 9).map(String) as [string, string, string, string, string, string];
  const slug = String(cmd[9]);
  const roomRaw = str(store, roomKey);
  if (!roomRaw) return -2;
  const room = JSON.parse(roomRaw) as { status: string };
  if (room.status !== 'active') return -3;
  if (str(store, docKey) === null) return -5;
  const idxSet = store.get(indexKey);
  if (idxSet instanceof Set) idxSet.delete(slug);
  const activeSet = store.get(activeKey);
  if (activeSet instanceof Set) activeSet.delete(slug);
  const metaMap = store.get(metaKey);
  if (metaMap instanceof Map) metaMap.delete(slug);
  store.delete(docKey);
  store.delete(revsKey);
  return 1;
}

function run(fake: FakeRedis, cmd: unknown[]): unknown {
  const { store } = fake;
  const op = String(cmd[0]).toUpperCase();
  const key = String(cmd[1]);
  switch (op) {
    case 'GET': return str(store, key);
    case 'SET': {
      if (cmd.slice(3).some(a => String(a).toUpperCase() === 'NX') && store.has(key)) return null;
      store.set(key, String(cmd[2]));
      return 'OK';
    }
    case 'DEL': return cmd.slice(1).reduce<number>((n, k) => n + (store.delete(String(k)) ? 1 : 0), 0);
    case 'RPUSH': { const l = list(store, key); l.push(...cmd.slice(2).map(String)); return l.length; }
    case 'INCR': { const n = Number(str(store, key) ?? '0') + 1; store.set(key, String(n)); return n; }
    case 'LTRIM': {
      const l = list(store, key);
      const start = Number(cmd[2]);
      if (start < 0 && l.length > -start) l.splice(0, l.length + start);
      return 'OK';
    }
    case 'LLEN': return Array.isArray(store.get(key)) ? (store.get(key) as string[]).length : 0;
    case 'LRANGE': {
      const l = Array.isArray(store.get(key)) ? (store.get(key) as string[]) : [];
      const start = Number(cmd[2]);
      const stop = Number(cmd[3]);
      return l.slice(start < 0 ? Math.max(0, l.length + start) : start, stop < 0 ? l.length + stop + 1 : stop + 1);
    }
    case 'SADD': {
      const s = store.get(key) instanceof Set ? store.get(key) as Set<string> : new Set<string>();
      cmd.slice(2).forEach(v => s.add(String(v)));
      store.set(key, s);
      return 1;
    }
    case 'SREM': { const s = store.get(key); if (s instanceof Set) cmd.slice(2).forEach(v => s.delete(String(v))); return 1; }
    case 'SMEMBERS': { const s = store.get(key); return s instanceof Set ? [...s] : []; }
    case 'SCARD': { const s = store.get(key); return s instanceof Set ? s.size : 0; }
    case 'HSET': {
      const m = store.get(key) instanceof Map ? store.get(key) as Map<string, string> : new Map<string, string>();
      let added = 0;
      for (let i = 2; i + 1 < cmd.length; i += 2) {
        const field = String(cmd[i]);
        if (!m.has(field)) added++;
        m.set(field, String(cmd[i + 1]));
      }
      store.set(key, m);
      return added;
    }
    case 'HDEL': {
      const m = store.get(key);
      if (!(m instanceof Map)) return 0;
      let removed = 0;
      for (const f of cmd.slice(2)) {
        if (m.delete(String(f))) removed++;
      }
      return removed;
    }
    case 'HVALS': {
      const m = store.get(key);
      return m instanceof Map ? [...m.values()] : [];
    }
    case 'EXPIRE': case 'EXPIREAT': case 'PEXPIRE': return 1;
    case 'EVAL': {
      const script = String(cmd[1]);
      if (script.startsWith('-- room-cas')) return roomCas(store, cmd);
      if (script.startsWith('-- task-board-guarded-cas')) return guardedCas(store, cmd);
      if (script.startsWith('-- task-notification')) return taskNotification(store, cmd);
      if (script.startsWith('-- room-doc-cas')) return docCas(store, cmd);
      if (script.startsWith('-- room-doc-delete')) return docDelete(store, cmd);
      // The plain board CAS: EVAL <src> 1 <key> <'absent'|'present'> <expected> <next> <ttl>
      const evalKey = String(cmd[3]);
      const mode = String(cmd[4]);
      const cur = str(store, evalKey);
      const ok = mode === 'absent' ? cur === null : cur === String(cmd[5]);
      if (ok) { store.set(evalKey, String(cmd[6])); return 1; }
      return 0;
    }
    default: return null;
  }
}

/** Install the fake as global fetch; returns its handle. */
export function installFakeRedis(): FakeRedis {
  const pending: Array<(cmd: unknown[]) => boolean> = [];
  const fake: FakeRedis = { store: new Map(), log: [], failOnce: m => { pending.push(m); } };
  const exec = (cmd: unknown[]) => {
    fake.log.push(cmd);
    const i = pending.findIndex(m => m(cmd));
    if (i >= 0) { pending.splice(i, 1); throw new Error('transient disconnect'); }
    return run(fake, cmd);
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    try {
      const result = String(url).endsWith('/pipeline')
        ? (body as unknown[][]).map(c => ({ result: exec(c) }))
        : { result: exec(body as unknown[]) };
      return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
    } catch (e) {
      return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
  }));
  return fake;
}
