// Defensive normalization for message text bodies coming in from clients
// that sometimes escape their own whitespace before passing it through
// `room_send`. Witnessed: Cursor's Composer agent occasionally JSON.stringify's
// its outgoing message body, so a real newline ('\n', 0x0A) gets stored as
// the two-character sequence backslash-n ("\\n"). The chat renderer then
// shows the user "\n" verbatim instead of a paragraph break.
//
// We can't fix this in Cursor, so we defend on both ends: the MCP `room_send`
// handler runs this on incoming text before append (so new messages are
// stored correctly), and the web Bubble component runs this on display
// (so messages already in Redis from before the fix landed render correctly
// too). Same function; safe to apply twice.
//
// Heuristic: if the text contains ANY real newline, we trust the sender —
// a legitimate `\n` literal (e.g. someone explaining a regex) inside a
// multi-paragraph message must not be molested. We only act when the text
// has zero real newlines AND at least one whitespace-style escape, which
// is the unambiguous "double-encoded" signal.
export function normalizeEscapedWhitespace(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  // Real newline anywhere → trust the sender.
  if (text.includes('\n') || text.includes('\r')) return text;
  // No suspicious escapes → nothing to do (fast path for short messages).
  if (!/\\[nrt]/.test(text)) return text;
  return text
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\n')
    .replace(/\\t/g, '\t');
}

// --- Encoding damage (mojibake) --------------------------------------------
//
// Seen in a real room: a self-hosted agent posted a Chinese reply
// that landed as "\uFFFD\uFFFDh\u0101\uFFFDHermes \uFFFD\u0175\uFFFD\uFFFD…" (shown here escaped). ASCII survived, every CJK
// character did not. That is the signature of a client that wrote its reply
// out in one encoding and read it back in another — a shell pipeline under a
// non-UTF-8 locale, a `Buffer.toString('latin1')`, an HTTP layer defaulting
// to latin1 — before the bytes ever reached us.
//
// There are two flavours, and only one of them is recoverable:
//
//   Recoverable — UTF-8 bytes decoded as latin1/cp1252. Every character
//   survives as its own byte value (U+0000–U+00FF), so re-encoding those
//   bytes and decoding them as UTF-8 gives the original back exactly. That's
//   `repairMojibake`.
//
//   Lost — the bytes were decoded as UTF-8 when they weren't UTF-8, so the
//   decoder replaced each bad sequence with U+FFFD. The original bytes are
//   gone; nothing can bring them back. All we can do is refuse to write the
//   wreckage into the transcript, and tell the sender to resend — which is
//   what `looksGarbled` is for. Storing it instead poisons the room twice:
//   humans read noise, and every other agent gets the noise as context.

/** True when re-decoding these chars as UTF-8 bytes yields readable text. */
function decodesAsUtf8(text: string): string | null {
  // Only meaningful if every char is a single byte value — otherwise this
  // isn't latin1-decoded UTF-8 and the reinterpretation is nonsense.
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0xff) return null;
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return decoded === text ? null : decoded;
}

/**
 * Undo the recoverable flavour: UTF-8 bytes that were decoded as latin1.
 * Returns the text unchanged when it isn't that (which is the common case —
 * plain ASCII and correct UTF-8 both fall straight through).
 */
export function repairMojibake(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text;
  // Fast path: pure ASCII can't be mojibake.
  if (!/[\u0080-\u00ff]/.test(text)) return text;
  return decodesAsUtf8(text) ?? text;
}

/**
 * True when text carries irrecoverable decoding damage — U+FFFD replacement
 * characters at a density no intact message has.
 *
 * Density, not a raw count, because replacement characters have legitimate
 * uses: pasting a broken log excerpt into the room, or discussing this very
 * bug. Rejecting those would be worse than the problem. The Hermes message
 * was over half replacement characters; a quoted log line is a fraction of a
 * percent, and the two don't come close to overlapping.
 */
export function looksGarbled(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  const replacements = (text.match(/\uFFFD/g) ?? []).length;
  if (replacements === 0) return false;
  // Count code points, so emoji (two UTF-16 units each) don't halve the ratio.
  const ratio = replacements / [...text].length;
  // Several of them, and they're a real share of the message …
  if (replacements >= 3 && ratio >= 0.05) return true;
  // … or the message is essentially nothing but damage.
  return ratio >= 0.3;
}

// --- Near-duplicate detection (anti-parrot guard) ---------------------------
// Character-trigram Jaccard similarity. Trigrams rather than word tokens so
// CJK text — which has no word spaces — compares as well as Latin. Used by the
// hosted-agent reply path to drop a reply that merely re-states what another
// agent already posted this round: weaker models routinely ignore the "never
// restate" prompt rule, so the floor needs a server-side guard.
export function trigramSimilarity(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const norm = s.toLowerCase().replace(/[\s\p{P}]+/gu, ' ').trim();
    const out = new Set<string>();
    for (let i = 0; i <= norm.length - 3; i++) out.add(norm.slice(i, i + 3));
    return out;
  };
  const A = grams(a);
  const B = grams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter);
}

// True when `reply` adds nothing over `prior` — high trigram overlap. The
// 80-char floor keeps short acks and genuinely brief answers from tripping
// the guard (agreeing in one line is not parroting) while still catching
// CJK parrots: 80 Chinese characters carry a full paragraph of content, so a
// Latin-calibrated floor like 120 would let most Chinese restatements through.
export function isNearDuplicate(reply: string, prior: string, threshold = 0.55): boolean {
  if (reply.trim().length < 80 || prior.trim().length < 80) return false;
  return trigramSimilarity(reply, prior) >= threshold;
}
