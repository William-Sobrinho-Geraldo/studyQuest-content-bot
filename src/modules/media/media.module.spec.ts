import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { LocalManifestUsedAssetsStore } from './local-manifest-used-assets.store.js';
import { MediaModule } from './media.module.js';
import { SupabaseUsedAssetsStore } from './supabase-used-assets.store.js';
import { USED_ASSETS_STORE } from './used-assets.store.js';

describe('MediaModule used-assets store selection', () => {
  it('falls back to the local manifest store when Supabase env vars are absent', async () => {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        MediaModule,
      ],
    }).compile();

    const store = moduleRef.get(USED_ASSETS_STORE);

    expect(store).toBeInstanceOf(LocalManifestUsedAssetsStore);
  });

  it('uses the Supabase store when Supabase env vars are present', async () => {
    process.env.SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role-key';

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        MediaModule,
      ],
    }).compile();

    const store = moduleRef.get(USED_ASSETS_STORE);

    expect(store).toBeInstanceOf(SupabaseUsedAssetsStore);
  });
});
