import { describe, expect, it } from 'vitest';
import type { Task, TaskState } from '@agent-room/shared';
import { boardJustCompleted, diffTaskMotion, ownerReactions } from './taskMotion.js';

const task = (id: string, state: TaskState): Task => ({ id, title: id, state, createdBy: 'Claude', createdAt: 1, updatedAt: 1 }) as Task;
const board = (...tasks: Task[]) => new Map(tasks.map((t) => [t.id, t]));

describe('diffTaskMotion', () => {
  it('reports nothing on the first load, so opening a room never animates the whole board', () => {
    expect(diffTaskMotion(null, [task('T-1', 'todo'), task('T-2', 'done')])).toEqual([]);
  });

  it('reports nothing when no state changed', () => {
    const tasks = [task('T-1', 'in_progress')];
    expect(diffTaskMotion(board(...tasks), tasks)).toEqual([]);
  });

  it('reports a new task, but not one that arrives already done or cancelled', () => {
    const events = diffTaskMotion(board(task('T-1', 'todo')), [task('T-1', 'todo'), task('T-2', 'todo'), task('T-3', 'done'), task('T-4', 'cancelled')]);
    expect(events).toEqual([{ id: 'T-2', kind: 'new' }]);
  });

  it('reports a verified task with the lane and position it left', () => {
    const before = board(task('T-1', 'awaiting_review'), task('T-2', 'in_progress'), task('T-3', 'awaiting_review'));
    const events = diffTaskMotion(before, [task('T-1', 'awaiting_review'), task('T-2', 'in_progress'), task('T-3', 'done')]);
    expect(events).toEqual([{ id: 'T-3', kind: 'done', from: 'awaiting_review', fromIndex: 1 }]);
  });

  it('reports each move with the kind of its new lane', () => {
    const before = board(task('T-1', 'in_progress'), task('T-2', 'todo'), task('T-3', 'in_progress'), task('T-4', 'awaiting_review'), task('T-5', 'todo'));
    const events = diffTaskMotion(before, [task('T-1', 'blocked'), task('T-2', 'in_progress'), task('T-3', 'awaiting_review'), task('T-4', 'rejected'), task('T-5', 'cancelled')]);
    expect(events).toEqual([
      { id: 'T-1', kind: 'blocked', from: 'in_progress', fromIndex: 0 },
      { id: 'T-2', kind: 'start', from: 'todo', fromIndex: 0 },
      { id: 'T-3', kind: 'review', from: 'in_progress', fromIndex: 1 },
      { id: 'T-4', kind: 'rejected', from: 'awaiting_review', fromIndex: 0 },
      { id: 'T-5', kind: 'cancelled', from: 'todo', fromIndex: 1 },
    ]);
  });
});

describe('boardJustCompleted', () => {
  const done = [{ id: 'T-2', kind: 'done' as const }];

  it('is true when the last live task is verified, ignoring cancelled and rejected ones', () => {
    expect(boardJustCompleted(done, [task('T-1', 'done'), task('T-2', 'done'), task('T-3', 'cancelled'), task('T-4', 'rejected')])).toBe(true);
  });

  it('is false while anything is still open, for a one-task board, or without a verification in this change', () => {
    expect(boardJustCompleted(done, [task('T-1', 'in_progress'), task('T-2', 'done')])).toBe(false);
    expect(boardJustCompleted(done, [task('T-2', 'done')])).toBe(false);
    expect(boardJustCompleted([{ id: 'T-3', kind: 'cancelled' }], [task('T-1', 'done'), task('T-2', 'done'), task('T-3', 'cancelled')])).toBe(false);
  });
});

describe('ownerReactions', () => {
  it('makes the owner cheer for a verified task and wobble for a blocked or rejected one', () => {
    const tasks = [{ ...task('T-1', 'done'), owner: 'Codex' }, { ...task('T-2', 'blocked'), owner: 'Cursor' }, { ...task('T-3', 'rejected'), owner: 'Codex' }, task('T-4', 'done')];
    const events = [{ id: 'T-1', kind: 'done' as const }, { id: 'T-2', kind: 'blocked' as const }, { id: 'T-3', kind: 'rejected' as const }, { id: 'T-4', kind: 'done' as const }];
    expect(ownerReactions(events, tasks)).toEqual({ codex: 'cheer', cursor: 'wobble' });
  });
});
