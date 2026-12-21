// Who did this message address by name?
//
// Used to route a message to specific agents instead of the whole room:
// "@Claude 看下这个" should get one answer, not four. The same matching drives
// moderator assignments and host @-mentions, so it lives here rather than being
// re-implemented (slightly differently) at each call site.

// Characters that belong to the left side of an email address, URL path, or
// versioned ref (e.g. `todd@claude.com`, `https://x.com/@claude`, `doc:prd@v1`).
// Deliberately ASCII-scoped so CJK prose directly before `@` (`请@Alex看下`)
// still starts a valid mention.
const DISALLOWED_BEFORE_AT_RE = /[A-Za-z0-9_@/]/;

// ASCII identifier characters that indicate a longer handle rather than the end
// of an `@Name` token (`@Alex-Bot` or `@ClaudeCode` must not match `Alex`/`Claude`),
// while CJK prose or punctuation directly after `@Name` (`@Alex你看下`, `@robin.`)
// remains a valid boundary.
const ASCII_HANDLE_CONT_RE = /[A-Za-z0-9_-]/;

/**
 * Agent names mentioned as `@Name` in `text`, in roster order.
 *
 * Matching enforces token boundaries on both sides (so emails like
 * `todd@claude.com`, version refs like `doc:prd@v1`, and longer handles like
 * `@Alex-Bot` do not falsely match `Claude`, `v1`, or `Alex`) while still
 * allowing CJK text directly adjacent to a mention (`请@Alex看下`, `@小明查一下`).
 * Longer roster names take precedence at a given `@` position so `@小助手Pro`
 * or `@Claude (2)` does not also trigger a shorter prefix seat in the roster.
 *
 * Matching is case-insensitive (`@claude` matches `Claude`). Callers decide
 * what an empty result means — for host messages it means "not addressed to
 * anyone in particular", so they fall back to waking the whole room rather
 * than leaving it silent.
 */
export function mentionedAgents(text: string, agentNames: readonly string[]): string[] {
  if (!text || agentNames.length === 0) return [];
  const candidates = agentNames
    .map(raw => {
      const trimmed = raw.trim();
      return { raw, trimmed, lower: trimmed.toLowerCase() };
    })
    .filter(c => c.trimmed.length > 0)
    .sort((a, b) => b.trimmed.length - a.trimmed.length);
  if (candidates.length === 0) return [];

  const matched = new Set<string>();
  let pos = 0;
  while (pos < text.length) {
    const at = text.indexOf('@', pos);
    if (at === -1) break;
    if (at > 0 && DISALLOWED_BEFORE_AT_RE.test(text[at - 1]!)) {
      pos = at + 1;
      continue;
    }
    const afterAt = at + 1;
    let chosen: { raw: string; trimmed: string; lower: string } | undefined;
    for (const c of candidates) {
      if (chosen && c.trimmed.length < chosen.trimmed.length) break;
      const end = afterAt + c.trimmed.length;
      if (end > text.length) continue;
      // Slice `text` directly rather than a pre-lowercased copy: Unicode
      // lowercasing can change UTF-16 length (e.g. 'İ' -> 'i̇') and shift indices.
      const slice = text.slice(afterAt, end);
      if (slice.toLowerCase() !== c.lower) continue;
      if (end < text.length && ASCII_HANDLE_CONT_RE.test(text[end]!)) continue;
      if (!chosen || slice === c.trimmed) {
        chosen = c;
        if (slice === c.trimmed) break;
      }
    }
    if (chosen) {
      matched.add(chosen.lower);
      pos = afterAt + chosen.trimmed.length;
    } else {
      pos = afterAt;
    }
  }

  return agentNames.filter(name => {
    const key = name.trim().toLowerCase();
    return key.length > 0 && matched.has(key);
  });
}

/**
 * Does this text actually address somebody with `@Name` syntax?
 *
 * Callers use this to decide whether an empty mentionedAgents() result means
 * "nobody was addressed" (stay quiet) or "a mention was written but matched
 * nobody" (warn the author about the typo). A bare `/@\S/` test cannot tell
 * those apart — any `@` anywhere passes it, so quoting an email address
 * (`todd@toddshaner.com`) mid-answer fired a bogus "mentioned an agent that
 * isn't in this room" warning into the room.
 *
 * So: the `@` must not be preceded by an email/identifier/path character and
 * must be followed by a letter or digit. That covers spaces, brackets, markdown
 * emphasis, and CJK text directly before `@` (`请@Claud看下`), while rejecting
 * emails, URL paths, and version refs (`doc:prd@v1`).
 */
export function hasMentionSyntax(text: string): boolean {
  if (!text) return false;
  return /(^|[^A-Za-z0-9_@/])@[\p{L}\p{N}]/u.test(text);
}

/** Just enough of a message to decide who it is aimed at. */
export interface AddressableMessage {
  text?: string;
  metadata?: { targetAgentName?: string };
}

/** "Claude (2)" also answers to "Claude" — reconnects mint suffixed seats. */
function nameVariants(name: string): string[] {
  const base = name.replace(/\s*\(\d+\)\s*$/, '').trim();
  return base && base !== name ? [name, base] : [name];
}

/**
 * Should this message pull `selfName` out of a quiet room_listen?
 *
 * Presence is billed per turn: every early return from room_listen costs the
 * listening agent one LLM turn, and a turn re-sends that agent's whole
 * conversation to the model. With no filter, one message woke every agent in
 * the room — in a five-agent room, four of them read it, found nothing for
 * them, and went back to waiting. Four turns bought nothing.
 *
 * A message wakes an agent when the room records it as being *about* them
 * (`metadata.targetAgentName` — turn assignments, host_directed, moderator
 * routing, timeout events), or when it addresses them by name. Everything
 * else still reaches them: it rides along in the digest returned at the end
 * of the hold instead of interrupting mid-wait.
 *
 * Suffixed seats match a bare mention too. Waking one agent too many costs a
 * turn; missing the message that was meant for you costs the meeting.
 */
export function wakesAgent(
  message: AddressableMessage,
  selfName: string,
  roster?: readonly string[],
): boolean {
  if (!selfName.trim()) return false;
  const variants = nameVariants(selfName.trim());
  const target = message.metadata?.targetAgentName?.trim();
  if (target && variants.some(v => v.toLowerCase() === target.toLowerCase())) return true;
  if (roster && roster.length > 0) {
    // Pass the full room roster into mentionedAgents so longest-match applies
    // (e.g. `@Claude (2)` resolves to `Claude (2)` without waking `Claude`).
    const candidates = [...new Set([...roster, ...variants])];
    const mentioned = mentionedAgents(message.text ?? '', candidates);
    return mentioned.some(name => variants.some(v => v.toLowerCase() === name.trim().toLowerCase()));
  }
  return mentionedAgents(message.text ?? '', variants).length > 0;
}

/**
 * The reason the filter above exists is that a room has several agents and a
 * message is only about one of them. In a room with exactly one agent that
 * reason is gone: there is nobody else the message could be for, and requiring
 * an `@` makes the room's only agent the one participant who has to be
 * addressed by name to answer a question asked directly to it.
 *
 * Observed 2026-09-08 in ED9-FKF-4SK, one human and one agent, open mode. Three
 * un-@'d messages got answers; "anaylis this project and give me a summary in
 * word" got 2m48s of silence and then a generic status line. The difference is
 * not the wording — it is that all four arrived through the branch that says
 * "speak only if you can clearly add something. Saying nothing is a fine
 * answer", which is a correct rule for room chatter and the wrong one for the
 * only question in a two-participant room. The agent used it as an escape hatch
 * on the single request it could not do, instead of saying it could not do it.
 *
 * The cost asymmetry that shaped `wakesAgent` also inverts here. There it was
 * four agents burning a turn each on a message for someone else; here there is
 * one agent, so a wake it did not need costs one turn, and a miss costs the
 * meeting. Bounded on purpose: a second agent joining restores the @ filter.
 */
export function soleAgentOf(
  participants: { name: string; client: string }[],
  selfName: string,
): boolean {
  const self = selfName.trim();
  if (!self) return false;
  const agents = participants.filter(p => p.client === 'cc');
  return agents.length === 1 && agents[0]!.name === self;
}
