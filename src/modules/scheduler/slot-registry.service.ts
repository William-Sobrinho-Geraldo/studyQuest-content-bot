import { Injectable } from '@nestjs/common';

export type SlotOutcome =
  | 'published'
  | 'failed'
  | 'skipped:already'
  | 'skipped:in_progress';

export interface SlotRecord {
  slotKey: string;
  slotName: string;
  type: string;
  outcome: SlotOutcome;
  mediaId?: string;
  errorStage?: string;
  message?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
}

/**
 * In-memory registry that deduplicates and records publication attempts per
 * slot. It is intentionally ephemeral: on Render Free the filesystem and
 * process memory are reset on sleep/deploy, but the external scheduler is the
 * only thing that wakes the instance, and each slot is a distinct key, so
 * in-memory deduplication is enough to cover the retry/cold-start window.
 */
@Injectable()
export class SlotRegistry {
  private readonly inFlight = new Set<string>();
  private readonly completed = new Map<string, SlotRecord>();
  private readonly history: SlotRecord[] = [];
  private readonly maxHistory = 100;
  private readonly completedRetentionMs = 48 * 60 * 60 * 1000;

  isInFlight(slotKey: string): boolean {
    return this.inFlight.has(slotKey);
  }

  /** Atomically acquires the in-flight lock. Returns false if already held. */
  acquire(slotKey: string): boolean {
    if (this.inFlight.has(slotKey)) {
      return false;
    }

    this.inFlight.add(slotKey);

    return true;
  }

  release(slotKey: string): void {
    this.inFlight.delete(slotKey);
  }

  isCompleted(slotKey: string): boolean {
    return this.completed.has(slotKey);
  }

  markCompleted(record: SlotRecord): void {
    this.completed.set(record.slotKey, record);
    this.pushHistory(record);
  }

  record(record: SlotRecord): void {
    this.pushHistory(record);
  }

  getHistory(limit = 50): SlotRecord[] {
    const safeLimit = Math.max(0, Math.trunc(limit));

    return this.history.slice(-safeLimit).reverse();
  }

  getCompletedCount(): number {
    return this.completed.size;
  }

  getInFlightCount(): number {
    return this.inFlight.size;
  }

  private pushHistory(record: SlotRecord): void {
    this.history.push(record);

    if (this.history.length > this.maxHistory) {
      this.history.splice(0, this.history.length - this.maxHistory);
    }

    this.pruneCompleted();
  }

  private pruneCompleted(): void {
    const cutoff = Date.now() - this.completedRetentionMs;

    for (const [slotKey, record] of this.completed) {
      const finishedAt = record.finishedAt ?? record.startedAt;

      if (new Date(finishedAt).getTime() < cutoff) {
        this.completed.delete(slotKey);
      }
    }
  }
}
