// Motion for the room's task board. The board itself only knows the current
// list of tasks; this compares each list with the one before it and reports
// what just happened (a task appeared, was verified, got blocked...) so the
// panel can play one short animation per real state change.
//
// Nothing here invents activity: no change in the data, no animation.
import { useEffect, useRef, useState } from 'react';
import type { Task, TaskState } from '@agent-room/shared';

export type TaskMotionKind = 'new' | 'start' | 'review' | 'done' | 'blocked' | 'rejected' | 'cancelled';

export type TaskMotionEvent = {
  id: string;
  kind: TaskMotionKind;
  /** The lane the task left; absent for a new task. */
  from?: TaskState;
  /** Where the task sat in that lane. */
  fromIndex?: number;
};

const KIND_BY_STATE: Partial<Record<TaskState, TaskMotionKind>> = {
  in_progress: 'start',
  awaiting_review: 'review',
  done: 'done',
  blocked: 'blocked',
  rejected: 'rejected',
  cancelled: 'cancelled',
};

/** What changed between two snapshots of the board. `before` is null until the board has loaded once. */
export function diffTaskMotion(before: ReadonlyMap<string, Task> | null, tasks: readonly Task[]): TaskMotionEvent[] {
  if (!before) return [];
  const laneIndex = (task: Task) => {
    let i = 0;
    for (const other of before.values()) {
      if (other.id === task.id) return i;
      if (other.state === task.state) i++;
    }
    return i;
  };
  const events: TaskMotionEvent[] = [];
  for (const task of tasks) {
    const was = before.get(task.id);
    if (!was) {
      // A task that arrives already finished or archived is history, not news.
      if (task.state !== 'done' && task.state !== 'cancelled') events.push({ id: task.id, kind: task.state === 'blocked' ? 'blocked' : 'new' });
      continue;
    }
    if (was.state === task.state) continue;
    const kind = KIND_BY_STATE[task.state];
    if (kind) events.push({ id: task.id, kind, from: was.state, fromIndex: laneIndex(was) });
  }
  return events;
}

/** True when this change finished the board: every task still in play is done. */
export function boardJustCompleted(events: readonly TaskMotionEvent[], tasks: readonly Task[]): boolean {
  if (!events.some((e) => e.kind === 'done')) return false;
  const live = tasks.filter((t) => t.state !== 'cancelled' && t.state !== 'rejected');
  return live.length >= 2 && live.every((t) => t.state === 'done');
}

/** A card as it was, left in its old lane while it pops (verified) or fades (cancelled). */
export type TaskGhost = { key: string; task: Task; lane: TaskState; index: number; kind: 'pop' | 'fade' };

export type TaskMotion = {
  /** Tasks with an arrival animation still playing, and its start delay in ms. */
  fx: Readonly<Record<string, { kind: TaskMotionKind; delay: number }>>;
  ghosts: readonly TaskGhost[];
  /** Counts verified tasks seen since mount; changes once per batch. 0 = nothing yet. */
  doneBump: number;
  /** How many tasks the latest batch finished. */
  doneGain: number;
  /** Tasks verified in quick succession, counting the latest batch. */
  combo: number;
  /** Changes each time the board is completed; 0 = not yet. */
  celebrate: number;
};

const NONE: TaskMotion = { fx: {}, ghosts: [], doneBump: 0, doneGain: 0, combo: 0, celebrate: 0 };

/** How long each animation owns its card. Keep in step with index.css. */
export const TASK_MOTION_MS = { arrive: 700, pop: 900, fade: 520, land: 1500, combo: 8000 } as const;

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Runs `onEvents` once per real change to the board. `tasks` is null until the board has loaded, so the first load reports nothing. */
function useTaskEvents(tasks: readonly Task[] | null, onEvents: (events: TaskMotionEvent[], before: ReadonlyMap<string, Task>, tasks: readonly Task[], later: (ms: number, fn: () => void) => void) => void) {
  const before = useRef<Map<string, Task> | null>(null);
  const timers = useRef(new Set<number>());
  const handler = useRef(onEvents);
  handler.current = onEvents;

  useEffect(() => {
    const pending = timers.current;
    return () => {
      pending.forEach((t) => window.clearTimeout(t));
      pending.clear();
    };
  }, []);

  useEffect(() => {
    if (!tasks) return;
    const prev = before.current;
    const events = diffTaskMotion(prev, tasks);
    before.current = new Map(tasks.map((t) => [t.id, t]));
    if (!prev || events.length === 0 || reducedMotion()) return;
    const later = (ms: number, fn: () => void) => {
      const id = window.setTimeout(() => {
        timers.current.delete(id);
        fn();
      }, ms);
      timers.current.add(id);
    };
    handler.current(events, prev, tasks, later);
  }, [tasks]);
}

export function useTaskMotion(tasks: readonly Task[] | null): TaskMotion {
  const [motion, setMotion] = useState<TaskMotion>(NONE);
  const lastDoneAt = useRef(0);

  useTaskEvents(tasks, (events, prev, now, later) => {
    const stamp = Date.now();
    const done = events.filter((e) => e.kind === 'done');
    const ghosts: TaskGhost[] = events.flatMap((e) => {
      const task = prev.get(e.id);
      if (!task || !e.from || (e.kind !== 'done' && e.kind !== 'cancelled')) return [];
      return [{ key: `${e.id}-${stamp}`, task, lane: e.from, index: e.fromIndex ?? 0, kind: e.kind === 'done' ? ('pop' as const) : ('fade' as const) }];
    });
    const fx: Record<string, { kind: TaskMotionKind; delay: number }> = {};
    let arrivals = 0;
    for (const e of events) {
      if (e.kind === 'cancelled') continue;
      // Several cards at once (an agent laying out a plan) arrive one after another.
      const delay = e.kind === 'done' ? 0 : Math.min(arrivals++, 6) * 70;
      fx[e.id] = { kind: e.kind, delay };
    }
    const inCombo = done.length > 0 && stamp - lastDoneAt.current < TASK_MOTION_MS.combo;
    if (done.length > 0) lastDoneAt.current = stamp;
    const completed = boardJustCompleted(events, now);

    setMotion((m) => ({
      fx: { ...m.fx, ...fx },
      ghosts: [...m.ghosts, ...ghosts],
      doneBump: m.doneBump + done.length,
      doneGain: done.length > 0 ? done.length : m.doneGain,
      combo: done.length > 0 ? (inCombo ? m.combo : 0) + done.length : m.combo,
      celebrate: completed ? m.celebrate + 1 : m.celebrate,
    }));

    for (const g of ghosts) {
      later(g.kind === 'pop' ? TASK_MOTION_MS.pop : TASK_MOTION_MS.fade, () => setMotion((m) => ({ ...m, ghosts: m.ghosts.filter((x) => x.key !== g.key) })));
    }
    for (const [id, entry] of Object.entries(fx)) {
      const ms = (entry.kind === 'done' ? TASK_MOTION_MS.land : TASK_MOTION_MS.arrive) + entry.delay + 80;
      later(ms, () =>
        setMotion((m) => {
          if (m.fx[id] !== entry) return m;
          const rest = { ...m.fx };
          delete rest[id];
          return { ...m, fx: rest };
        }),
      );
    }
  });

  return motion;
}

/** A moment's reaction from the agent whose task just changed. */
export type OwnerReaction = { kind: 'cheer' | 'wobble'; key: number };

/** Who reacts to a batch of events: the owner cheers when their task is verified, and wobbles when it is blocked or rejected. */
export function ownerReactions(events: readonly TaskMotionEvent[], tasks: readonly Task[]): Record<string, 'cheer' | 'wobble'> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const out: Record<string, 'cheer' | 'wobble'> = {};
  for (const e of events) {
    const owner = byId.get(e.id)?.owner?.trim().toLowerCase();
    if (!owner) continue;
    if (e.kind === 'done') out[owner] = 'cheer';
    else if ((e.kind === 'blocked' || e.kind === 'rejected') && out[owner] !== 'cheer') out[owner] = 'wobble';
  }
  return out;
}

/** Reactions still playing, keyed by lower-cased owner name. */
export function useOwnerReactions(tasks: readonly Task[] | null): Readonly<Record<string, OwnerReaction>> {
  const [reactions, setReactions] = useState<Record<string, OwnerReaction>>({});
  const seq = useRef(0);

  useTaskEvents(tasks, (events, _prev, now, later) => {
    const fresh = Object.entries(ownerReactions(events, now)).map(([name, kind]) => [name, { kind, key: ++seq.current }] as const);
    if (fresh.length === 0) return;
    setReactions((r) => ({ ...r, ...Object.fromEntries(fresh) }));
    later(1500, () =>
      setReactions((r) => {
        const rest = { ...r };
        for (const [name, entry] of fresh) if (rest[name]?.key === entry.key) delete rest[name];
        return rest;
      }),
    );
  });

  return reactions;
}
