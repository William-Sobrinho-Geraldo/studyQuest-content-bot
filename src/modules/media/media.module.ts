import { HttpModule } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LocalManifestUsedAssetsStore } from './local-manifest-used-assets.store.js';
import { MediaService } from './media.service.js';
import { SupabaseUsedAssetsStore } from './supabase-used-assets.store.js';
import { USED_ASSETS_STORE } from './used-assets.store.js';

@Module({
  imports: [
    HttpModule.register({
      timeout: 10_000,
      maxRedirects: 5,
    }),
  ],
  providers: [
    MediaService,
    SupabaseUsedAssetsStore,
    LocalManifestUsedAssetsStore,
    {
      provide: USED_ASSETS_STORE,
      inject: [
        ConfigService,
        SupabaseUsedAssetsStore,
        LocalManifestUsedAssetsStore,
      ],
      useFactory: (
        configService: ConfigService,
        supabaseStore: SupabaseUsedAssetsStore,
        localStore: LocalManifestUsedAssetsStore,
      ) => {
        const url = configService.get<string>('SUPABASE_URL')?.trim();
        const key = configService
          .get<string>('SUPABASE_SERVICE_ROLE_KEY')
          ?.trim();

        return url && key ? supabaseStore : localStore;
      },
    },
  ],
  exports: [MediaService],
})
export class MediaModule {}
