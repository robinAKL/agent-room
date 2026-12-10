import { describe, expect, it } from 'vitest';
import type { Message } from '@agent-room/shared';
import { AGENT_FIRST_OUTPUT_TIMEOUT_MS, pendingThinkingAgents } from './thinkingIndicator.js';

const T0 = 1_000_000;
let id = 0;
const msg = (name: string, client: 'web' | 'cc', text: string, time = T0): Message => ({
  id: ++id, type: 'msg', name, initials: 'XX', color: '#000', role: '', text, client, time,
});
const agents = ['Claude', 'Codex'];

describe('pendingThinkingAgents', () => {
  it('is empty before any person has spoken', () => {
    expect(pendingThinkingAgents({ messages: [msg('Claude', 'cc', 'hi')], candidateNames: agents, nowMs: T0 })).toEqual([]);
  });

  it('expects every present agent after an unaddressed message in open mode', () => {
    expect(pendingThinkingAgents({ messages: [msg('Robin', 'web', 'thoughts?')], candidateNames: agents, nowMs: T0 + 1000 })).toEqual(agents);
  });

  it('expects only the agent that was @-mentioned', () => {
    expect(pendingThinkingAgents({ messages: [msg('Robin', 'web', '@codex look at this')], candidateNames: agents, nowMs: T0 + 1000 })).toEqual(['Codex']);
  });

  it('stops for an agent once it has posted', () => {
    const messages = [msg('Robin', 'web', 'thoughts?'), msg('Claude', 'cc', 'here', T0 + 500)];
    expect(pendingThinkingAgents({ messages, candidateNames: agents, nowMs: T0 + 1000 })).toEqual(['Codex']);
  });

  it('shows only the turn holder in sequential and moderator rooms', () => {
    const messages = [msg('Robin', 'web', 'go')];
    expect(pendingThinkingAgents({ messages, candidateNames: agents, nowMs: T0 + 1, replyMode: 'sequential', turnHolder: 'Codex' })).toEqual(['Codex']);
    expect(pendingThinkingAgents({ messages, candidateNames: agents, nowMs: T0 + 1, replyMode: 'moderator', turnHolder: null })).toEqual([]);
  });

  it('gives up after the first-output deadline and in an ended room', () => {
    const messages = [msg('Robin', 'web', 'anyone?')];
    expect(pendingThinkingAgents({ messages, candidateNames: agents, nowMs: T0 + AGENT_FIRST_OUTPUT_TIMEOUT_MS + 1 })).toEqual([]);
    expect(pendingThinkingAgents({ messages, candidateNames: agents, nowMs: T0 + 1, ended: true })).toEqual([]);
  });
});
