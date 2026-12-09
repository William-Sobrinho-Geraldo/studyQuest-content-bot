import { Injectable, Logger } from '@nestjs/common';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveUsedManifestDir } from './media-paths.js';
import type { ContentAssetType } from './media.service.js';
import type { UsedAssetsStore } from './used-assets.store.js';

const CONTENT_TYPES: readonly ContentAssetType[] = ['posts', 'reels', 'stories'];

/**
 * Fallback {@link UsedAssetsStore} that persists consumed assets to a local
 * JSON manifest (`.used-manifest.json`). Used when `SUPABASE_URL` /
 * `SUPABASE_SERVICE_ROLE_KEY` are not configured (tests, offline development).
 */
@Injectable()
export class LocalManifestUsedAssetsStore implements UsedAssetsStore {
  private readonly logger = new Logger(LocalManifestUsedAssetsStore.name);
  private readonly manifestDir = resolveUsedManifestDir();
  private readonly manifestPath = join(this.manifestDir, '.used-manifest.json');
  private readonly consumed = new Map<ContentAssetType, Set<string>>();
  private loaded = false;

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) {
      return;
    }

    this.loaded = true;

    for (const type of CONTENT_TYPES) {
      this.consumed.set(type, new Set());
    }

    try {
      const raw = await readFile(this.manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;

      for (const type of CONTENT_TYPES) {
        const value = parsed[type];

        if (!Array.isArray(value)) {
          continue;
        }

        this.consumed.set(
          type,
          new Set(
            value.filter((item): item is string => typeof item === 'string'),
          ),
        );
      }
    } catch {
      // Missing or invalid manifest: start from an empty consumed set.
    }
  }

  private async persist(): Promise<void> {
    await mkdir(this.manifestDir, { recursive: true });

    const data: Record<string, string[]> = {};

    for (const type of CONTENT_TYPES) {
      data[type] = [...(this.consumed.get(type) ?? [])].sort((a, b) =>
        a.localeCompare(b, 'en', { numeric: true }),
      );
    }

    await writeFile(this.manifestPath, JSON.stringify(data, null, 2), 'utf8');
  }

  async listConsumed(type: ContentAssetType): Promise<Set<string>> {
    await this.ensureLoaded();

    return new Set(this.consumed.get(type) ?? []);
  }

  async recordConsumed(type: ContentAssetType, assetName: string): Promise<void> {
    await this.ensureLoaded();

    this.consumed.get(type)?.add(assetName);
    await this.persist();
  }

  async resetCycle(type: ContentAssetType): Promise<void> {
    await this.ensureLoaded();

    this.consumed.set(type, new Set());
    await this.persist();
  }
}
