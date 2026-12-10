/** Which agents get a "thinking" indicator (the animated dots, and the arc
around their avatar).

There is no streaming here and no server telling us who is working, so this is
an inference from what the room already shows, kept deliberately narrow:

  - a person spoke, and the agent has not posted since;
  - the agent is actually present (listening or recently seen), can speak, and
    is one the message could be for: in open mode the agents it @-mentions, or
    every present agent when it mentions none; in sequential / moderator mode
    only the agent holding the turn;
  - and it is recent. A reply normally lands within seconds; past
    AGENT_FIRST_OUTPUT_TIMEOUT_MS a silent agent is treated as not answering
    (it chose not to, or it is gone), so the dots never linger.
*/

import { mentionedAgents, type Message, type ReplyMode } from '@agent-room/shared';

/** Hard cap on dots without any output. */
export const AGENT_FIRST_OUTPUT_TIMEOUT_MS = 90_000;

export interface ThinkingInput {
  /** Full transcript, oldest first. */
  messages: readonly Message[];
  /** Present agents that may speak, in display order. */
  candidateNames: readonly string[];
  nowMs: number;
  /** True once the room has ended; nobody is thinking after that. */
  ended?: boolean;
  replyMode?: ReplyMode;
  /** Sequential / moderator mode: the agent holding the turn, if any. */
  turnHolder?: string | null;
}

/** Agents from `candidateNames` that are still expected to answer, in the order given. */
export function pendingThinkingAgents(input: ThinkingInput): string[] {
  if (input.ended) return [];

  const { messages } = input;
  let lastWebIdx = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.type === 'msg' && m.client === 'web') lastWebIdx = i;
  }
  // Nobody has asked anything yet: nothing is pending.
  if (lastWebIdx < 0) return [];

  const lastWeb = messages[lastWebIdx]!;
  const sinceLastWeb = input.nowMs - lastWeb.time;
  if (sinceLastWeb > AGENT_FIRST_OUTPUT_TIMEOUT_MS) return [];

  let candidates = [...input.candidateNames];
  const mode = input.replyMode ?? 'open';
  if (mode === 'sequential' || mode === 'moderator') {
    candidates = input.turnHolder ? candidates.filter(name => name === input.turnHolder) : [];
  } else {
    const directed = mentionedAgents(lastWeb.text ?? '', candidates);
    if (directed.length > 0) candidates = directed;
  }

  // Anything an agent posted since the person's message ends its wait.
  const finished = new Set<string>();
  for (let i = lastWebIdx + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m?.type === 'msg' && m.client === 'cc') finished.add(m.name);
  }
  return candidates.filter(name => !finished.has(name));
}
