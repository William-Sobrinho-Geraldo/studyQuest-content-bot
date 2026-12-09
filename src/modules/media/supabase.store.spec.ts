import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { of } from 'rxjs';
import { SupabaseUsedAssetsStore } from './supabase-used-assets.store.js';

const SUPABASE_URL = 'https://rmapxtobdbvjjxogjjhw.supabase.co';

function makeConfig(): ConfigService {
  return {
    get: (key: string) =>
      ({
        SUPABASE_URL,
        SUPABASE_SERVICE_ROLE_KEY: 'service-role-key',
      })[key],
  } as unknown as ConfigService;
}

function makeHttp(): HttpService {
  return {
    get: vi.fn(),
    post: vi.fn(),
  } as unknown as HttpService;
}

describe('SupabaseUsedAssetsStore', () => {
  it('lists consumed assets for the current cycle', async () => {
    const http = makeHttp();
    const getMock = vi.mocked(http.get);

    getMock.mockImplementation((url: string) => {
      if (url.includes('bot_asset_cycles')) {
        return of({ data: [{ current_cycle: 1 }] });
      }

      if (url.includes('bot_published_assets')) {
        return of({ data: [{ asset_name: '1.png' }, { asset_name: '2.png' }] });
      }

      return of({ data: [] });
    });

    const store = new SupabaseUsedAssetsStore(http, makeConfig());
    const consumed = await store.listConsumed('posts');

    expect(consumed).toEqual(new Set(['1.png', '2.png']));
  });

  it('records consumption idempotently with the unique-conflict ignore header', async () => {
    const http = makeHttp();
    vi.mocked(http.get).mockReturnValue(of({ data: [{ current_cycle: 1 }] }));
    vi.mocked(http.post).mockReturnValue(of({ data: null }));

    const store = new SupabaseUsedAssetsStore(http, makeConfig());
    await store.recordConsumed('posts', '2.png', 'post-lunch', 'media-123');

    expect(http.post).toHaveBeenCalledWith(
      `${SUPABASE_URL}/rest/v1/bot_published_assets`,
      {
        content_type: 'post',
        asset_name: '2.png',
        cycle: 1,
        slot: 'post-lunch',
        instagram_media_id: 'media-123',
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          Prefer: expect.stringContaining('resolution=ignore-duplicates'),
        }),
      }),
    );
  });

  it('resets the cycle via the RPC', async () => {
    const http = makeHttp();
    vi.mocked(http.post).mockReturnValue(of({ data: 2 }));

    const store = new SupabaseUsedAssetsStore(http, makeConfig());
    await store.resetCycle('stories');

    expect(http.post).toHaveBeenCalledWith(
      `${SUPABASE_URL}/rest/v1/rpc/bot_increment_cycle`,
      { p_content_type: 'story' },
      expect.anything(),
    );
  });
});
