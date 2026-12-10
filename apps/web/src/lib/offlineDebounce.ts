// When a failed poll is worth telling the user about.
//
// The room used to flash "Connection lost — reconnecting…" on the FIRST poll
// that failed at the network layer. One dropped request is routine — a Wi-Fi
// hop, a VPN re-key, a proxy recycling a connection — and the next poll a
// second later succeeds, so the banner was mostly noise that read as "the
// room keeps disconnecting". It also fired twice at once: returning focus
// runs pullRoom and pullMessages together, and one blip failed both.
//
// So the banner waits for a streak: at least OFFLINE_AFTER_FAILURES failures
// in a row, spanning at least OFFLINE_AFTER_MS. Any success resets it. A real
// outage still shows within a few seconds.

export const OFFLINE_AFTER_FAILURES = 2;
export const OFFLINE_AFTER_MS = 4000;

export interface OfflineTracker {
  /** Record a transient failure; true when the banner should now show. */
  fail(): boolean;
  /** Record a success; the streak starts over. */
  ok(): void;
}

export function createOfflineTracker(now: () => number = Date.now): OfflineTracker {
  let failures = 0;
  let since: number | null = null;
  return {
    fail() {
      failures += 1;
      if (since === null) since = now();
      return failures >= OFFLINE_AFTER_FAILURES && now() - since >= OFFLINE_AFTER_MS;
    },
    ok() {
      failures = 0;
      since = null;
    },
  };
}
