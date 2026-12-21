import type {
  Room,
  Participant,
  ReplyMode,
  ReplyModeConfig,
} from '@agent-room/shared';
import { AVATAR_PALETTE, DEFAULT_TURN_TIMEOUTS_MS, PRESENCE_DISCONNECTED_MS, ROOM_TTL_SECONDS, participantMemberId } from '@agent-room/shared';
import type { UpstashClient } from './client.js';
import { sha256Hex } from './sha256.js';
import { RoomNotFoundError, ConcurrencyError } from './errors.js';

function roomKey(code: string): string { return `room:${code}`; }

// 32 hex chars (~128 bits). Stored on the host's sessionStorage; only the
// SHA-256 hash of this key lands on the server (`Room.hostKeyHash`) so a
// passive Redis dump doesn't leak the secret.
function generateHostKey(): string {
  const bytes = new Uint8Array(16);
  // Browsers, Workers, and modern Node all expose globalThis.crypto.
  const cryptoObj: Crypto = (globalThis as unknown as { crypto: Crypto }).crypto;
  cryptoObj.getRandomValues(bytes);
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

// Hashing goes through sha256.ts, which falls back to a pure-JS SHA-256 when
// `crypto.subtle` is missing. That happens on any non-secure origin, notably
// the dev server opened on a phone at http://<lan-ip>:5173, where this used to
// throw and take room creation down with it.

export interface CreateRoomInput {
  code: string;
  topic: string;
  createdBy: string;
  ownerId?: string;
  ownerEmail?: string;
  ownerName?: string;
  projectId?: string;
  projectName?: string;
  appId?: string;
  // Seed the project prompt at creation — used by the revive/recreate path so
  // a recreated room keeps the prompt (and its version counter) the original
  // room had. Fresh rooms leave these unset; the host edits via
  // setProjectPrompt.
  projectPrompt?: string;
  projectMemoryContext?: string;
  projectPromptVersion?: number;
  projectPromptUpdatedAt?: number;
}

// createRoom now returns the Room PLUS a one-time `hostKey`. The host stores
// hostKey in sessionStorage and presents it to verifyHostKey on any future
// (name === createdBy) join. Returning a flat shape (Room intersection,
// not a wrapper object) keeps existing callers working — they were already
// reading `room.code`, `room.participants`, etc., and those still work.
// New, host-aware callers destructure `hostKey` off the same value.
export type CreateRoomResult = Room & { hostKey: string };

export async function createRoom(client: UpstashClient, input: CreateRoomInput): Promise<CreateRoomResult> {
  const now = Date.now();
  const hostKey = generateHostKey();
  const room: Room = {
    code: input.code,
    topic: input.topic,
    createdAt: now,
    createdBy: input.createdBy,
    ownerId: input.ownerId,
    ownerEmail: input.ownerEmail,
    ownerName: input.ownerName,
    projectId: input.projectId,
    projectName: input.projectName,
    appId: input.appId,
    status: 'active',
    version: 1,
    participants: [],
    hostKeyHash: await sha256Hex(hostKey),
    // Default: open mode. Host can switch to 'sequential' / 'moderator' via
    // setReplyMode(). Stored explicitly (rather than relying on the
    // undefined-means-open fallback) so newly created rooms surface the
    // field on the very first room_join response — clients can render the
    // mode chip without waiting for a setReplyMode round-trip.
    replyMode: 'open',
    // Empty string never stored — '' means "no prompt", represented as the
    // absent field (JSON.stringify drops undefined).
    projectPrompt: input.projectPrompt || undefined,
    projectMemoryContext: input.projectMemoryContext || undefined,
    projectPromptVersion: input.projectPromptVersion,
    projectPromptUpdatedAt: input.projectPromptUpdatedAt,
  };
  await client.command(['SET', roomKey(input.code), JSON.stringify(room), 'EX', ROOM_TTL_SECONDS]);
  return { ...room, hostKey };
}

export async function getRoom(client: UpstashClient, code: string): Promise<Room> {
  const raw = await client.command<string | null>(['GET', roomKey(code)]);
  if (raw === null || raw === undefined) throw new RoomNotFoundError(code);
  return JSON.parse(raw) as Room;
}

const CAS_MAX_ATTEMPTS = 6;
const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

// Atomic compare-and-swap on `room:{code}` comparing `version` via cjson.decode
// (matching packages/room-persistence) and writing with KEEPTTL so the hard room
// expiration deadline from createRoom is preserved. Returns:
//   1  = committed
//   0  = concurrent version conflict (caller reloads and retries)
//  -1  = room key vanished/expired between GET and EVAL (throw RoomNotFoundError)
export const ROOM_CAS_SCRIPT =
  "-- room-cas\n" +
  "local raw = redis.call('GET', KEYS[1])\n" +
  "if not raw then return -1 end\n" +
  "local current = cjson.decode(raw)\n" +
  "if tonumber(current.version) ~= tonumber(ARGV[1]) then return 0 end\n" +
  "redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')\n" +
  "return 1";

export async function casRoom(
  client: UpstashClient,
  code: string,
  mutator: (current: Room) => Room
): Promise<Room> {
  let lastError: unknown;
  const key = roomKey(code);
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const current = await getRoom(client, code);
    let next: Room;
    try {
      next = mutator(current);
    } catch (e) {
      if (e instanceof ConcurrencyError) {
        lastError = e;
        if (attempt + 1 < CAS_MAX_ATTEMPTS) await sleep(20 + Math.floor(Math.random() * 50));
        continue;
      }
      throw e;
    }
    if (next === current) return current;
    const candidate: Room = { ...next, version: current.version + 1 };
    // Atomic CAS with KEEPTTL preserves the 24h deadline createRoom set, while
    // ensuring concurrent room_listen heartbeats, joins, mutes, mode switches,
    // and endRoom calls never silently clobber each other.
    const committed = Number(await client.command<number>([
      'EVAL', ROOM_CAS_SCRIPT, '1', key, String(current.version), JSON.stringify(candidate),
    ]));
    if (committed === 1) return candidate;
    if (committed === -1) throw new RoomNotFoundError(code);
    lastError = new ConcurrencyError();
    if (attempt + 1 < CAS_MAX_ATTEMPTS) await sleep(20 + Math.floor(Math.random() * 50));
  }
  throw lastError instanceof ConcurrencyError ? lastError : new ConcurrencyError();
}

// Thrown when a non-host tries to claim the host's display name. The room
// rejects rather than auto-suffixing because impersonation of the host has
// outsized blast radius — agents trust host instructions.
export class HostNameTakenError extends Error {
  constructor(host: string) {
    super(`The name "${host}" is reserved for the room host. Please pick a different display name.`);
    this.name = 'HostNameTakenError';
  }
}

// Identity is (name, client). Same name + same client from the same logical
// session is idempotent (browser refresh / agent reconnect just refreshes
// presence). Two important rules layered on top:
//
// 1. Host-name lock: if `participant.name === room.createdBy`, the caller
//    must present the matching `hostKey`. Without it, we throw
//    HostNameTakenError. This is what stops "anyone with the code can
//    impersonate the host".
//
// 2. Non-host name collision: if any other participant already uses the same
//    visible room name and the caller hasn't shown they own the original seat
//    (no shared client identity yet — see Tier B), we auto-suffix "(2)" /
//    "(3)" so two real humans or agents named "Robin" stay distinguishable.
//
// `priorIdentity` is the caller's previous (name, client) tuple if any —
// the web client passes its sessionStorage entry so a refresh on /r/CODE
// still updates the same row instead of getting a "(2)" suffix.
export interface JoinRoomOptions {
  hostKey?: string;
  // Set to the caller's prior identity in the room (from sessionStorage / MCP
  // state). When provided AND it matches an existing participant, that row
  // gets updated in place. Without it, the join is treated as fresh and
  // collisions get suffixed.
  priorIdentity?: { name: string; client: 'web' | 'cc' };
  // Authenticated Clerk user id. When it matches room.ownerId, join reclaims
  // the host slot under the canonical createdBy name and evicts stale host rows.
  authedUserId?: string | null;
  // Agent seats only: the private seatKey a previous join returned. A match
  // keeps the seat identity (and any execution lease bound to it); anything
  // else rotates the key, fencing whichever process held the old one.
  seatKey?: string;
}

// Returns the updated Room with an extra `participant` field showing the
// final, possibly-renamed participant tuple ("Robin (2)" if a name collision
// was suffixed). Existing callers reading `result.participants` etc. still
// work; new callers can read `result.participant.name` to learn what name
// was actually assigned.
export type JoinRoomResult = Room & { participant: Participant; seatKey?: string };

/** Constant-time compare of two hex digests. */
export function seatHashMatches(stored: string | undefined, presented: string | undefined): boolean {
  if (!stored || !presented || stored.length !== presented.length) return false;
  let diff = 0;
  for (let i = 0; i < stored.length; i++) diff |= stored.charCodeAt(i) ^ presented.charCodeAt(i);
  return diff === 0;
}

function namesEqualIgnoreCase(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

function isPriorIdentity(
  p: Participant,
  priorIdentity: JoinRoomOptions['priorIdentity'],
): boolean {
  return Boolean(
    priorIdentity
    && p.client === priorIdentity.client
    && namesEqualIgnoreCase(p.name, priorIdentity.name),
  );
}

function uniqueNameForRoom(
  desiredName: string,
  current: Room,
  priorIdentity: JoinRoomOptions['priorIdentity'],
): string {
  const taken = new Set(
    current.participants
      .filter(p => !isPriorIdentity(p, priorIdentity))
      .map(p => p.name),
  );
  if (!taken.has(desiredName) || namesEqualIgnoreCase(desiredName, current.createdBy)) return desiredName;

  let n = 2;
  let candidate = `${desiredName} (${n})`;
  while (taken.has(candidate)) candidate = `${desiredName} (${++n})`;
  return candidate;
}

function uniqueColorForRoom(
  desiredColor: string,
  current: Room,
  priorIdentity: JoinRoomOptions['priorIdentity'],
): string {
  const used = new Set(
    current.participants
      .filter(p => !isPriorIdentity(p, priorIdentity))
      .map(p => p.color),
  );
  if (!used.has(desiredColor)) return desiredColor;
  return AVATAR_PALETTE.find(color => !used.has(color)) ?? desiredColor;
}

export async function joinRoom(
  client: UpstashClient,
  code: string,
  participant: Participant,
  options: JoinRoomOptions = {}
): Promise<JoinRoomResult> {
  let outParticipant = participant;
  // Agent seats carry a private seat key. Hashing is async, so it happens
  // before the synchronous mutator: the presented key's hash, and a fresh key
  // in case the presented one does not match.
  const agentSeat = participant.client === 'cc';
  const presentedSeatHash = agentSeat && options.seatKey ? await sha256Hex(options.seatKey) : undefined;
  const freshSeatKey = agentSeat ? generateHostKey() + generateHostKey() : undefined;
  const freshSeatHash = freshSeatKey ? await sha256Hex(freshSeatKey) : undefined;
  let issuedSeatKey: string | undefined;
  const room = await casRoom(client, code, (current) => {
    // Seat identity and capability provenance are server-owned: never taken
    // from the caller-supplied participant object.
    const { seatKeyHash: _h, seatId: _i, capabilities: _c, ...input } = participant;
    let next: Participant = { ...input };
    const isOwnerReclaim = Boolean(
      options.authedUserId && current.ownerId && options.authedUserId === current.ownerId,
    );
    // Host claim: exact/case-insensitive createdBy match, or signed-in room owner.
    const isClaimingHost = isOwnerReclaim || namesEqualIgnoreCase(participant.name, current.createdBy);

    if (isClaimingHost) {
      // The host slot is gated by hostKey/ownerId, but the verification is
      // async (crypto.subtle.digest) so it can't run inside this synchronous
      // mutator. Callers MUST call verifyHostClaim() first when they intend
      // to claim the host name; that pre-flight throws HostNameTakenError
      // if the key is wrong. Reaching this branch means the caller has
      // already proven they own the host slot.
      // Canonicalize to room.createdBy so "Robin"/"robin" never fork Host.
      next = { ...next, name: current.createdBy };
    } else {
      // Non-host name collision: names are room-visible labels, so keep
      // them unique across client kinds too (web Robin vs agent Robin).
      // priorIdentity bypasses the suffix when the caller is updating their
      // own previous row.
      next = { ...next, name: uniqueNameForRoom(participant.name, current, options.priorIdentity) };
    }

    next = {
      ...next,
      color: uniqueColorForRoom(next.color, current, options.priorIdentity),
    };

    // Default canSpeak: TRUE for everyone (host, agents, walk-ins). The
    // earlier "host approves new joiners" gate added too much friction —
    // someone joining a fast-moving conversation had to wait for the host
    // to notice and click ✓ before they could even ack a message. Robin's
    // new framing: "进入都自动允许发言 但是只有主持人才可以关闭某个参会
    // 的 agent 或着 web 的发言也就是静音". Same Slack/Zoom mental model.
    //
    // Once joined, the host can mute (canSpeak → false) any participant
    // via setMuted(); muted participants stay in the room (presence intact,
    // can read) but room_send is rejected by appendMessage's findSpeaker
    // gate. Unmute is just setMuted(..., false) flipping it back.
    if (next.canSpeak === undefined) {
      next = { ...next, canSpeak: true };
    }
    if (agentSeat && freshSeatHash) {
      const reclaimed = current.participants.find(p => p.client === 'cc'
        && (isPriorIdentity(p, options.priorIdentity) || p.name === next.name));
      const kept = !!reclaimed?.seatKeyHash && seatHashMatches(reclaimed.seatKeyHash, presentedSeatHash);
      next = kept
        ? { ...next, seatKeyHash: reclaimed!.seatKeyHash, seatId: reclaimed!.seatId ?? `key:${reclaimed!.seatKeyHash}` }
        : { ...next, seatKeyHash: freshSeatHash, seatId: freshSeatHash.slice(0, 32) };
      issuedSeatKey = kept ? options.seatKey : freshSeatKey;
    }
    // Assigned AFTER the canSpeak materialization so the returned
    // `outParticipant` reflects the final stored row, including its
    // approval state (callers like the MCP room_join handler look at this
    // to tell the agent whether it can speak immediately).
    outParticipant = next;

    // Replace priorIdentity / same (name, client). On host reclaim, also
    // drop every stale web row that matches createdBy case-insensitively
    // so "Robin" + "robin" never coexist with a wrong Host badge.
    const keep = current.participants.filter(p => {
      if (isClaimingHost && p.client === 'web' && namesEqualIgnoreCase(p.name, current.createdBy)) {
        return false;
      }
      if (isPriorIdentity(p, options.priorIdentity)) return false;
      return !(p.name === next.name && p.client === next.client);
    });

    return { ...current, participants: [...keep, next] };
  });

  return { ...room, participant: outParticipant, ...(issuedSeatKey ? { seatKey: issuedSeatKey } : {}) };
}

/** Thrown when a task-execution or capability call cannot prove its seat. */
export class SeatProofError extends Error {
  constructor(message = 'Prove the current agent seat with the seatKey room_join returned; display names are not identity proof.') {
    super(message);
    this.name = 'SeatProofError';
  }
}

/** The joined agent seat that holds this seatKey, or null. */
export async function provenAgentSeat(
  room: Pick<Room, 'participants'>,
  name: string,
  seatKey: string | undefined,
): Promise<Participant | null> {
  if (!seatKey) return null;
  const hash = await sha256Hex(seatKey);
  return room.participants.find(p => p.client === 'cc' && p.name === name && p.canSpeak !== false
    && seatHashMatches(p.seatKeyHash, hash)) ?? null;
}

/**
 * Record what an agent says it can do in its current context. Agent-declared,
 * not verified access: the report is bound to the seat identity and cleared on
 * the next join. Sanitising happens in taskExecution.ts.
 */
export async function reportAgentCapabilities(
  client: UpstashClient,
  code: string,
  name: string,
  capabilities: unknown,
  seatKey: string | undefined,
  sanitize: (input: unknown, memberId: string, now: number) => NonNullable<Participant['capabilities']>,
): Promise<Room> {
  const before = await getRoom(client, code);
  const seat = before.status === 'active' ? await provenAgentSeat(before, name, seatKey) : null;
  const memberId = seat && participantMemberId(seat);
  if (!seat || !memberId) throw new SeatProofError('Prove the joined seat (seatKey from room_join) before reporting its capabilities.');
  const report = sanitize(capabilities, memberId, Date.now());
  return casRoom(client, code, room => ({
    ...room,
    participants: room.participants.map(p => p.client === 'cc' && p.name === name && p.seatKeyHash === seat.seatKeyHash
      ? { ...p, capabilities: report, lastSeenAt: report.reportedAt } : p),
  }));
}

// Pre-flight check used by callers that intend to join with the host's name.
// Returns the verified room or throws HostNameTakenError. After this check,
// callers proceed to joinRoom() which trusts that the host claim was
// validated. Splitting verify+write avoids putting async crypto work inside
// the synchronous CAS mutator above.
// Validate a claim to the host slot. Accepts EITHER proof:
//   1. a hostKey whose hash matches room.hostKeyHash (the browser-stored token), OR
//   2. an authenticated Clerk user whose id === room.ownerId (the account that
//      owns the room).
// The owner-identity path is what lets a signed-in owner stay the host even when
// the hostKey was lost — it's cleared on sign-out, on a different browser, or by
// the client's "you're not signed in as the owner" cleanup, and the server only
// ever stored the key's HASH so it cannot be re-handed out. Without this, losing
// the key permanently locked the real owner out of their own room.
// Anonymous rooms (no ownerId) and the bare-key path are unchanged, so a caller
// who only has the room code still cannot impersonate the host.
export async function verifyHostClaim(
  client: UpstashClient,
  code: string,
  proof: { hostKey?: string | undefined; authedUserId?: string | null },
): Promise<void> {
  const room = await getRoom(client, code);
  // Legacy rooms created before hostKeyHash existed: allow any claim.
  if (!room.hostKeyHash) return;
  // Authenticated room owner is always the host, key or no key.
  if (proof.authedUserId && room.ownerId && proof.authedUserId === room.ownerId) return;
  if (!proof.hostKey) throw new HostNameTakenError(room.createdBy);
  const hash = await sha256Hex(proof.hostKey);
  if (hash !== room.hostKeyHash) throw new HostNameTakenError(room.createdBy);
}

// Back-compat thin wrapper: key-only verification (no authenticated identity).
export async function verifyHostKey(
  client: UpstashClient,
  code: string,
  hostKey: string | undefined,
): Promise<void> {
  return verifyHostClaim(client, code, { hostKey });
}

// Mute or unmute a participant. Host-only. Mute flips `canSpeak` to false
// and the next room_send by that participant returns a MutedError;
// presence (visibility, ability to read) is unaffected. Unmute flips back
// to true. Idempotent — calling with the same value bumps version but is
// a no-op for the participant row.
export async function setMuted(
  client: UpstashClient,
  code: string,
  requesterName: string,
  targetName: string,
  targetClient: 'web' | 'cc',
  muted: boolean,
): Promise<Room> {
  return casRoom(client, code, (current) => {
    if (current.createdBy !== requesterName) {
      throw new NotHostError(requesterName, current.createdBy);
    }
    return {
      ...current,
      participants: current.participants.map(p =>
        (p.name === targetName && p.client === targetClient)
          ? { ...p, canSpeak: !muted }
          : p,
      ),
    };
  });
}

/**
 * @deprecated Use `setMuted(..., false)`. Kept as a thin alias so older
 * callers still compile while we migrate the web UI to the mute toggle.
 */
export function approveParticipant(
  client: UpstashClient,
  code: string,
  requesterName: string,
  targetName: string,
  targetClient: 'web' | 'cc',
): Promise<Room> {
  return setMuted(client, code, requesterName, targetName, targetClient, false);
}

// Server-side check: is this (name, client) tuple a participant who's been
// approved to speak? Returns the participant on success, null on miss.
// Treats `canSpeak === undefined` as approved (legacy rooms without the
// field). All new joiners flow through joinRoom which always sets the
// field, so undefined only appears for participants from before this code
// landed.
export function findSpeaker(
  room: Room,
  name: string,
  clientKind: 'web' | 'cc',
): Participant | null {
  const p = room.participants.find(x => x.name === name && x.client === clientKind);
  if (!p) return null;
  if (p.canSpeak === false) return null;
  return p;
}

// Set or clear reply-mode coordination on a room. Host-only. Switching
// modes mid-conversation is supported; Slice B will additionally clear any
// in-flight turn state on switch (lazy-cleared on next listen/send).
//
// Validates that the right fields are present for the requested mode:
//   - 'open':       config can be empty / undefined
//   - 'sequential': leadAgentName + leadAgentClient required IF caller wants
//                   a non-default Lead; otherwise the room falls back to
//                   "first cc-client agent in join order" at turn time.
//                   Callers are encouraged to specify, but it's not enforced
//                   here so UI can offer a "start sequential with first agent
//                   as Lead" shortcut without forcing a selection.
//   - 'moderator':  moderatorAgentName + moderatorAgentClient REQUIRED —
//                   moderator mode is meaningless without a routing agent.
export class InvalidModeConfigError extends Error {
  constructor(mode: ReplyMode, missingField: string) {
    super(`replyMode='${mode}' requires modeConfig.${missingField}.`);
    this.name = 'InvalidModeConfigError';
  }
}

export async function setReplyMode(
  client: UpstashClient,
  code: string,
  requesterName: string,
  mode: ReplyMode,
  config: ReplyModeConfig | undefined,
): Promise<Room> {
  const updated = await casRoom(client, code, (current) => {
    if (current.createdBy !== requesterName) {
      throw new NotHostError(requesterName, current.createdBy);
    }
    if (mode === 'moderator') {
      if (!config?.moderatorAgentName || !config?.moderatorAgentClient) {
        throw new InvalidModeConfigError('moderator', 'moderatorAgentName + moderatorAgentClient');
      }
    }
    if (config?.leadGraceMs !== undefined) {
      const leadDeadline = config.timeoutMs?.lead ?? DEFAULT_TURN_TIMEOUTS_MS.lead;
      if (
        !Number.isFinite(config.leadGraceMs)
        || config.leadGraceMs < 0
        || config.leadGraceMs > leadDeadline
      ) {
        throw new InvalidModeConfigError(
          mode,
          `leadGraceMs (must be a finite number in [0, ${leadDeadline}])`,
        );
      }
    }
    // Persist normalized config. For 'open' we still keep whatever the
    // caller passed (e.g. timeoutMs they pre-configured before switching
    // away from sequential) so a later switch back doesn't lose settings.
    return {
      ...current,
      replyMode: mode,
      modeConfig: config,
    };
  });
  // Any mode change aborts an in-flight turn. We do this as a best-effort
  // sibling write (not atomic with the room CAS) — the only failure mode
  // is "old turnState lingers", which the next human message will
  // overwrite via newSequentialTurn / moderator startup anyway. Keeping
  // it out of the CAS mutator avoids cyclic imports and keeps the room
  // module unaware of turnState internals.
  await client.command(['DEL', `turn-state:${code}`]);
  return updated;
}

// Set or clear the room's host-editable project prompt. An empty string
// clears it (the field is dropped, not stored as ''). Every successful write
// — set or clear — bumps projectPromptVersion and stamps
// projectPromptUpdatedAt so clients (and prompt-cache keys) can tell edits
// apart. Authorization is the caller's job: api/room.ts gates this behind
// verifyHostClaim (hostKey or signed-in owner), mirroring other host actions.
export async function setProjectPrompt(
  client: UpstashClient,
  code: string,
  prompt: string,
): Promise<Room> {
  return casRoom(client, code, (current) => ({
    ...current,
    projectPrompt: prompt || undefined,
    projectPromptVersion: (current.projectPromptVersion ?? 0) + 1,
    projectPromptUpdatedAt: Date.now(),
  }));
}

/**
 * Rename a room's topic in place (host-only, active rooms only). Preserves
 * the room's original TTL via `casRoom`'s `KEEPTTL` write.
 */
export async function updateRoomTopic(
  client: UpstashClient,
  code: string,
  requesterName: string,
  nextTopic: string,
): Promise<Room> {
  const cleaned = nextTopic.replace(/\s+/g, ' ').trim();
  if (!cleaned) {
    throw new Error('Room topic cannot be empty.');
  }
  return casRoom(client, code, (current) => {
    if (current.status === 'ended') {
      throw new RoomClosedError(code);
    }
    if (current.createdBy !== requesterName) {
      throw new NotHostError(requesterName, current.createdBy);
    }
    if (current.topic === cleaned) return current;
    return { ...current, topic: cleaned };
  });
}

/**
 * Thrown by `appendMessage` when the sender is not allowed to speak under
 * the current reply-mode turn state. Slice A never throws this; Slice B
 * begins throwing it in 'sequential' / 'moderator' rooms.
 */
export class NotYourTurnError extends Error {
  constructor(name: string, mode: ReplyMode) {
    super(`"${name}" is not allowed to speak right now (reply mode: ${mode}).`);
    this.name = 'NotYourTurnError';
  }
}

/**
 * Thrown by `appendMessage` when the sender's `canSpeak` is false —
 * either because the host muted them, or (legacy) because they joined a
 * pre-mute-model room that still defaulted non-host to false.
 */
export class MutedError extends Error {
  constructor(name: string, host: string) {
    super(`"${name}" has been muted by the host (${host}). Ask the host to unmute (🔊) to keep talking.`);
    this.name = 'MutedError';
  }
}

/** Thrown by `appendMessage` when the sender holds no seat in the room (never joined, or removed by the host). */
export class NotInRoomError extends Error {
  constructor(name: string) {
    super(`"${name}" is not in this room.`);
    this.name = 'NotInRoomError';
  }
}

/** Thrown by `appendMessage` when the room has ended. */
export class RoomClosedError extends Error {
  constructor(code: string) {
    super(`Room ${code} has ended.`);
    this.name = 'RoomClosedError';
  }
}

/** @deprecated Same shape as MutedError, kept for backward compat. */
export const NotApprovedError = MutedError;

// Remove a participant from the room. Only the host (createdBy) may kick.
// Upstash has no per-call auth so this is a soft guard inside the CAS — anyone
// with the REST token can still bypass it, but no path through the public web
// or MCP UI lets a non-host hit this. Identity is (name, client), same as
// joinRoom.
export class NotHostError extends Error {
  constructor(requester: string, host: string, action = 'remove participants') {
    super(`Only the host (${host}) can ${action} — requester: ${requester}`);
    this.name = 'NotHostError';
  }
}

export async function removeParticipant(
  client: UpstashClient,
  code: string,
  requesterName: string,
  targetName: string,
  targetClient: 'web' | 'cc'
): Promise<Room> {
  return casRoom(client, code, (current) => {
    // Self-removal is always allowed — agents that finish their turn or
    // were told to leave call this with requesterName === targetName.
    // Removing someone else still requires the host slot.
    const isSelfRemoval = requesterName === targetName;
    if (!isSelfRemoval && current.createdBy !== requesterName) {
      throw new NotHostError(requesterName, current.createdBy);
    }
    return {
      ...current,
      participants: current.participants.filter(
        p => !(p.name === targetName && p.client === targetClient)
      ),
    };
  });
}

export async function endRoom(
  client: UpstashClient,
  code: string,
): Promise<Room> {
  return casRoom(client, code, (current) => ({
    ...current,
    status: 'ended' as const,
    endedAt: Date.now(),
  }));
}

export async function reactivateRoom(
  client: UpstashClient,
  code: string,
): Promise<Room> {
  return casRoom(client, code, (current) => ({
    ...current,
    status: 'active' as const,
    endedAt: undefined,
    reactivatedAt: Date.now(),
  }));
}

// Best-effort presence heartbeat. Silent no-op (skips the room write) if the
// named participant is no longer in the room, and swallows ConcurrencyError
// so extreme presence contention drops one tick rather than interrupting a
// live session.
export async function updatePresence(
  client: UpstashClient,
  code: string,
  name: string,
  at: number
): Promise<void> {
  try {
    await casRoom(client, code, (current) => {
      if (!current.participants.some(p => p.name === name)) return current;
      return {
        ...current,
        participants: current.participants.map(p =>
          p.name === name ? { ...p, lastSeenAt: at } : p
        ),
      };
    });
  } catch (e) {
    if (e instanceof ConcurrencyError) return;
    throw e;
  }
}

// Stamp how long this participant intends to stay in their current room_listen
// window. Other participants can read this from the room's participant list
// to know who's actively listening vs just present-but-idle. Swallows
// ConcurrencyError for the same reason as updatePresence: dropping one lease
// tick is better than failing room_listen under contention.
export async function setListenUntil(
  client: UpstashClient,
  code: string,
  name: string,
  until: number
): Promise<void> {
  try {
    await casRoom(client, code, (current) => {
      if (!current.participants.some(p => p.name === name)) return current;
      return {
        ...current,
        participants: current.participants.map(p =>
          p.name === name ? { ...p, listenUntil: until, lastSeenAt: Date.now() } : p
        ),
      };
    });
  } catch (e) {
    if (e instanceof ConcurrencyError) return;
    throw e;
  }
}

/**
 * Has this participant gone quiet long enough to count as disconnected?
 *
 * `listenUntil` is a lease an agent renews on every room_listen, so a seat
 * holding a live lease is never stale even if lastSeenAt is momentarily old —
 * the lease can only veto staleness, never assert it. Everything else falls
 * back to the lastSeenAt clock, which is what actually decides abandonment.
 */
export function isParticipantStale(p: Participant, now: number = Date.now()): boolean {
  if (typeof p.listenUntil === 'number' && Number.isFinite(p.listenUntil) && p.listenUntil >= now) {
    return false;
  }
  const lastSeen = typeof p.lastSeenAt === 'number' && Number.isFinite(p.lastSeenAt) ? p.lastSeenAt : 0;
  return now - lastSeen > PRESENCE_DISCONNECTED_MS;
}
