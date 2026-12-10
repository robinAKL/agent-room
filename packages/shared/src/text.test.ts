import { describe, expect, it } from 'vitest';
import { looksGarbled, normalizeReplyMode, repairMojibake } from './index.js';

describe('repairMojibake', () => {
  it('restores UTF-8 text that was decoded as latin1', () => {
    const original = '你好，世界 — café';
    const mangled = Array.from(new TextEncoder().encode(original), b => String.fromCharCode(b)).join('');
    expect(mangled).not.toBe(original);
    expect(repairMojibake(mangled)).toBe(original);
  });

  it('leaves ASCII, correct UTF-8 and genuine latin1 text alone', () => {
    expect(repairMojibake('plain ascii')).toBe('plain ascii');
    expect(repairMojibake('你好')).toBe('你好');
    expect(repairMojibake('café au lait')).toBe('café au lait');
  });
});

describe('looksGarbled', () => {
  it('flags a message that is mostly replacement characters', () => {
    expect(looksGarbled('��h�Hermes �����')).toBe(true);
  });

  it('accepts intact text and a long message quoting one damaged character', () => {
    expect(looksGarbled('你好，世界')).toBe(false);
    expect(looksGarbled(`the log line shows a � where the name should be, ${'x'.repeat(200)}`)).toBe(false);
  });
});

describe('normalizeReplyMode', () => {
  it('runs legacy consensus / debate rooms as open', () => {
    expect(normalizeReplyMode('consensus')).toBe('open');
    expect(normalizeReplyMode('debate')).toBe('open');
    expect(normalizeReplyMode(undefined)).toBe('open');
  });

  it('keeps the modes that are enforced', () => {
    expect(normalizeReplyMode('sequential')).toBe('sequential');
    expect(normalizeReplyMode('moderator')).toBe('moderator');
  });
});
