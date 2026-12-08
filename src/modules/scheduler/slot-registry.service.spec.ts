import { SlotRegistry, type SlotRecord } from './slot-registry.service.js';

function makeRecord(overrides: Partial<SlotRecord> = {}): SlotRecord {
  return {
    slotKey: 'k',
    slotName: 's',
    type: 'POST',
    outcome: 'published',
    startedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('SlotRegistry', () => {
  it('tracks in-flight locks atomically', () => {
    const registry = new SlotRegistry();

    expect(registry.acquire('k')).toBe(true);
    expect(registry.isInFlight('k')).toBe(true);
    expect(registry.acquire('k')).toBe(false);

    registry.release('k');
    expect(registry.isInFlight('k')).toBe(false);
  });

  it('marks completion and records history', () => {
    const registry = new SlotRegistry();

    registry.markCompleted(makeRecord());

    expect(registry.isCompleted('k')).toBe(true);
    expect(registry.getCompletedCount()).toBe(1);
    expect(registry.getHistory()).toHaveLength(1);
  });

  it('records failures without marking the slot completed', () => {
    const registry = new SlotRegistry();

    registry.record(makeRecord({ outcome: 'failed', errorStage: 'gemini' }));

    expect(registry.isCompleted('k')).toBe(false);
    expect(registry.getHistory()[0].errorStage).toBe('gemini');
  });

  it('returns history in reverse chronological order', () => {
    const registry = new SlotRegistry();

    registry.record(makeRecord({ slotKey: 'a', slotName: 'a' }));
    registry.record(makeRecord({ slotKey: 'b', slotName: 'b' }));

    expect(registry.getHistory().map((r) => r.slotKey)).toEqual(['b', 'a']);
  });
});
