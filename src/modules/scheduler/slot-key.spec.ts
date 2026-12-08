import {
  buildManualSlotKey,
  buildSlotKey,
  getSaoPauloParts,
  getSlotDefinition,
  resolveSlotName,
  toCronExpression,
  toMinutes,
} from './slot-key.js';

describe('slot-key', () => {
  it('derives the canonical slot key (date|time|type) in America/Sao_Paulo', () => {
    // 15:30 UTC == 12:30 America/Sao_Paulo (UTC-3, no DST).
    const now = new Date('2026-12-08T15:30:00Z');

    expect(buildSlotKey('post-lunch', now)).toBe('2026-12-08|12:30|post');
  });

  it('builds a manual (minute-resolution) key for non-slotted types', () => {
    const now = new Date('2026-12-08T15:34:00Z');

    expect(buildManualSlotKey('reels', now)).toBe('2026-12-08|12:34|reels');
  });

  it('resolves an explicit slot only when it matches the type', () => {
    expect(resolveSlotName('post', 'post-lunch')).toBe('post-lunch');
    expect(resolveSlotName('stories', 'story-morning')).toBe('story-morning');
    expect(resolveSlotName('post', 'story-morning')).toBeUndefined();
  });

  it('returns undefined for types without an official slot', () => {
    expect(resolveSlotName('reels')).toBeUndefined();
  });

  it('converts slot times to cron expressions', () => {
    expect(toCronExpression('08:00')).toBe('0 0 8 * * *');
    expect(toCronExpression('12:30')).toBe('0 30 12 * * *');
  });

  it('converts "HH:mm" to minutes of day', () => {
    expect(toMinutes('08:00')).toBe(480);
    expect(toMinutes('20:30')).toBe(1230);
  });

  it('exposes the four official slots', () => {
    expect(getSlotDefinition('story-morning')?.time).toBe('08:00');
    expect(getSlotDefinition('post-lunch')?.type).toBe('post');
    expect(getSaoPauloParts(new Date('2026-12-08T15:30:00Z')).date).toBe(
      '2026-12-08',
    );
  });
});
