import { describe, expect, it } from 'vitest';
import { createOfflineTracker, OFFLINE_AFTER_MS } from './offlineDebounce.js';

describe('offline banner debounce', () => {
  it('ignores a single failed poll', () => {
    let t = 0;
    const tracker = createOfflineTracker(() => t);
    expect(tracker.fail()).toBe(false);
    t += 1000;
    tracker.ok();
    t += 10_000;
    expect(tracker.fail()).toBe(false);
  });

  it('ignores two requests failing together from one blip', () => {
    const tracker = createOfflineTracker(() => 0);
    expect(tracker.fail()).toBe(false);
    expect(tracker.fail()).toBe(false);
  });

  it('shows once failures persist past the window', () => {
    let t = 0;
    const tracker = createOfflineTracker(() => t);
    expect(tracker.fail()).toBe(false);
    t += 1500;
    expect(tracker.fail()).toBe(false);
    t = OFFLINE_AFTER_MS;
    expect(tracker.fail()).toBe(true);
  });
});
