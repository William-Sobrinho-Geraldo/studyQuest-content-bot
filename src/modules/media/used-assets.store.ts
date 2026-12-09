import type { ContentAssetType } from './media.service.js';

/** Singular content type values persisted in Supabase. */
export type SupabaseContentType = 'post' | 'story' | 'reel';

export const USED_ASSETS_STORE = 'USED_ASSETS_STORE';

export const CONTENT_TYPE_TO_DB: Record<ContentAssetType, SupabaseContentType> = {
  posts: 'post',
  reels: 'reel',
  stories: 'story',
};

/**
 * Persistence boundary for "already-published" assets. Implementations:
 * - `SupabaseUsedAssetsStore` (primary, durable across Render Free sleep).
 * - `LocalManifestUsedAssetsStore` (fallback for tests/offline, disk manifest).
 */
export interface UsedAssetsStore {
  /** Returns the asset names already consumed in the current cycle. */
  listConsumed(type: ContentAssetType): Promise<Set<string>>;

  /** Records an asset as consumed (idempotent on the unique key). */
  recordConsumed(
    type: ContentAssetType,
    assetName: string,
    slot?: string,
    instagramMediaId?: string,
  ): Promise<void>;

  /** Advances/clears the current cycle so all assets become eligible again. */
  resetCycle(type: ContentAssetType): Promise<void>;
}
