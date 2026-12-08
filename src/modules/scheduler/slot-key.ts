export type ScheduledPublicationType = 'post' | 'reels' | 'stories';

export const SCHEDULER_TIME_ZONE = 'America/Sao_Paulo';

export interface SlotDefinition {
  /** Object key used by the cron handlers (camelCase). */
  key: string;
  /** Cron job name (kebab-case), used as the idempotency slot id. */
  name: string;
  type: ScheduledPublicationType;
  /** "HH:mm" in SCHEDULER_TIME_ZONE (America/Sao_Paulo). */
  time: string;
  label: string;
}

/**
 * Single source of truth for the official daily publication slots.
 * Keep in sync with the cron handlers in SchedulerService.
 */
export const SLOT_DEFINITIONS: readonly SlotDefinition[] = [
  { key: 'storyMorning', name: 'story-morning', type: 'stories', time: '08:00', label: 'STORY da manhã' },
  { key: 'postLunch', name: 'post-lunch', type: 'post', time: '12:30', label: 'POST do almoço' },
  { key: 'storyAfternoon', name: 'story-afternoon', type: 'stories', time: '18:30', label: 'STORY do fim de tarde' },
  { key: 'postEvening', name: 'post-evening', type: 'post', time: '20:30', label: 'POST da noite' },
];

interface SaoPauloParts {
  /** YYYY-MM-DD in America/Sao_Paulo. */
  date: string;
  /** Minutes since midnight in America/Sao_Paulo. */
  minutesOfDay: number;
}

export function getSaoPauloParts(date: Date): SaoPauloParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: SCHEDULER_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const values: Record<string, string> = {};
  for (const part of parts) {
    values[part.type] = part.value;
  }

  return {
    date: `${values.year}-${values.month}-${values.day}`,
    minutesOfDay: Number(values.hour) * 60 + Number(values.minute),
  };
}

export function toMinutes(time: string): number {
  const [hour, minute] = time.split(':').map(Number);

  return hour * 60 + minute;
}

export function toCronExpression(time: string): string {
  const [hour, minute] = time.split(':').map(Number);

  return `0 ${minute} ${hour} * * *`;
}

export function getSlotDefinition(name: string): SlotDefinition | undefined {
  return SLOT_DEFINITIONS.find((slot) => slot.name === name);
}

/**
 * Resolves the slot name for a publication type.
 *
 * - When `explicit` is provided, returns it only if it matches the type.
 * - Otherwise derives the slot whose official time is nearest to now.
 * - Returns `undefined` when the type has no official slot (e.g. `reels`).
 */
export function resolveSlotName(
  type: ScheduledPublicationType,
  explicit?: string,
): string | undefined {
  if (explicit) {
    const slot = getSlotDefinition(explicit);

    return slot && slot.type === type ? slot.name : undefined;
  }

  const matches = SLOT_DEFINITIONS.filter((slot) => slot.type === type);

  if (matches.length === 0) {
    return undefined;
  }

  const { minutesOfDay } = getSaoPauloParts(new Date());
  let best = matches[0];
  let bestDiff = Number.POSITIVE_INFINITY;

  for (const match of matches) {
    const diff = Math.abs(toMinutes(match.time) - minutesOfDay);

    if (diff < bestDiff) {
      bestDiff = diff;
      best = match;
    }
  }

  return best.name;
}

/**
 * Canonical idempotency key for an official slot: `date|time|type`.
 * Example: `2026-12-08|12:30|post`.
 */
export function buildSlotKey(slotName: string, now = new Date()): string {
  const slot = getSlotDefinition(slotName);

  if (!slot) {
    throw new Error(`Unknown slot: ${slotName}`);
  }

  return `${getSaoPauloParts(now).date}|${slot.time}|${slot.type}`;
}

/**
 * Idempotency key for non-slotted (manual) publications, resolved to the
 * current minute. Example: `2026-12-08|12:34|reels`.
 */
export function buildManualSlotKey(
  type: ScheduledPublicationType,
  now = new Date(),
): string {
  const parts = getSaoPauloParts(now);
  const hour = Math.floor(parts.minutesOfDay / 60)
    .toString()
    .padStart(2, '0');
  const minute = (parts.minutesOfDay % 60).toString().padStart(2, '0');

  return `${parts.date}|${hour}:${minute}|${type}`;
}
