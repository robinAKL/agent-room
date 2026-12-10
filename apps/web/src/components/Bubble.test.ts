// The room screen re-renders on every keystroke in the draft box. With a long
// history that made typing lag (issue #72), so a bubble must skip re-rendering
// while its message is unchanged.

import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Message } from '@agent-room/shared';
import { Bubble, ambiguousParticipantNames } from './Bubble.js';

const message = {
  id: 1, type: 'msg', name: 'Robin', initials: 'RO', color: '#111', role: 'host', text: 'Hello **room**', client: 'web', time: 0,
} as Message;

describe('Bubble', () => {
  it('is memoized, so an unchanged message is not rendered again', () => {
    expect((Bubble as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });

  it('still renders a message, and marks a name two clients share', () => {
    const plain = renderToStaticMarkup(createElement(Bubble, { message, self: false, ambiguousNames: new Set<string>() }));
    expect(plain).toContain('Robin');
    expect(plain).not.toContain('· web');
    const marked = renderToStaticMarkup(createElement(Bubble, { message, self: false, ambiguousNames: new Set(['Robin']) }));
    expect(marked).toContain('· web');
  });
});

describe('ambiguousParticipantNames', () => {
  it('lists names held by more than one client', () => {
    const names = ambiguousParticipantNames([
      { name: 'Robin', client: 'web' }, { name: 'Robin', client: 'cc' }, { name: 'Codex', client: 'cc' }, { name: 'Codex', client: 'cc' },
    ]);
    expect([...names]).toEqual(['Robin']);
    expect(ambiguousParticipantNames([]).size).toBe(0);
  });
});
