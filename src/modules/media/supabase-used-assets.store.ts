import { HttpService } from '@nestjs/axios';
import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { firstValueFrom } from 'rxjs';
import type { ContentAssetType } from './media.service.js';
import {
  CONTENT_TYPE_TO_DB,
  type UsedAssetsStore,
} from './used-assets.store.js';

interface CycleRow {
  current_cycle: number;
}

interface AssetNameRow {
  asset_name: string;
}

/**
 * Supabase-backed implementation of {@link UsedAssetsStore} using the PostgREST
 * REST API directly (via the existing axios `HttpService`). The `service_role`
 * key bypasses RLS, which is enabled on the tables with no policies so the
 * public `anon` role has no access.
 */
@Injectable()
export class SupabaseUsedAssetsStore implements UsedAssetsStore {
  private readonly logger = new Logger(SupabaseUsedAssetsStore.name);
  private readonly baseUrl: string;
  private readonly serviceRoleKey: string;

  constructor(
    private readonly httpService: HttpService,
    private readonly configService: ConfigService,
  ) {
    this.baseUrl = (this.configService.get<string>('SUPABASE_URL') ?? '')
      .trim()
      .replace(/\/+$/, '');
    this.serviceRoleKey = (
      this.configService.get<string>('SUPABASE_SERVICE_ROLE_KEY') ?? ''
    ).trim();
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      apikey: this.serviceRoleKey,
      Authorization: `Bearer ${this.serviceRoleKey}`,
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  private toDbType(type: ContentAssetType): string {
    return CONTENT_TYPE_TO_DB[type];
  }

  private async getCurrentCycle(dbType: string): Promise<number> {
    try {
      const url = `${this.baseUrl}/rest/v1/bot_asset_cycles?content_type=eq.${dbType}&select=current_cycle`;
      const res = await firstValueFrom(
        this.httpService.get<CycleRow[]>(url, { headers: this.headers() }),
      );

      return res.data?.[0]?.current_cycle ?? 1;
    } catch (error) {
      this.logger.error(
        `Failed to read current cycle for "${dbType}": ${this.errorMessage(error)}`,
      );

      throw new ServiceUnavailableException(
        `Falha ao consultar o ciclo atual no Supabase para ${dbType}.`,
      );
    }
  }

  async listConsumed(type: ContentAssetType): Promise<Set<string>> {
    const dbType = this.toDbType(type);

    try {
      const cycle = await this.getCurrentCycle(dbType);
      const url = `${this.baseUrl}/rest/v1/bot_published_assets?content_type=eq.${dbType}&cycle=eq.${cycle}&select=asset_name`;
      const res = await firstValueFrom(
        this.httpService.get<AssetNameRow[]>(url, { headers: this.headers() }),
      );

      return new Set((res.data ?? []).map((row) => row.asset_name));
    } catch (error) {
      this.logger.error(
        `Failed to list consumed assets for "${dbType}": ${this.errorMessage(error)}`,
      );

      throw error instanceof ServiceUnavailableException
        ? error
        : new ServiceUnavailableException(
            `Falha ao listar assets consumidos no Supabase para ${type}.`,
          );
    }
  }

  async recordConsumed(
    type: ContentAssetType,
    assetName: string,
    slot?: string,
    instagramMediaId?: string,
  ): Promise<void> {
    const dbType = this.toDbType(type);

    try {
      const cycle = await this.getCurrentCycle(dbType);
      const url = `${this.baseUrl}/rest/v1/bot_published_assets`;

      await firstValueFrom(
        this.httpService.post(
          url,
          {
            content_type: dbType,
            asset_name: assetName,
            cycle,
            slot: slot ?? null,
            instagram_media_id: instagramMediaId ?? null,
          },
          {
            headers: this.headers({
              // resolution=ignore-duplicates makes the unique-constraint insert
              // idempotent (no error on concurrent/repeated inserts).
              Prefer: 'resolution=ignore-duplicates, return=minimal',
            }),
          },
        ),
      );

      this.logger.log(
        `Recorded consumed asset "${assetName}" (${dbType}, cycle ${cycle}) in Supabase.`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to record consumed asset "${assetName}" (${dbType}): ${this.errorMessage(error)}`,
      );

      throw error instanceof ServiceUnavailableException
        ? error
        : new ServiceUnavailableException(
            `Falha ao registrar o asset "${assetName}" no Supabase.`,
          );
    }
  }

  async resetCycle(type: ContentAssetType): Promise<void> {
    const dbType = this.toDbType(type);

    try {
      const url = `${this.baseUrl}/rest/v1/rpc/bot_increment_cycle`;

      await firstValueFrom(
        this.httpService.post<number>(
          url,
          { p_content_type: dbType },
          { headers: this.headers() },
        ),
      );

      this.logger.log(`Advanced cycle for "${dbType}" in Supabase.`);
    } catch (error) {
      this.logger.error(
        `Failed to advance cycle for "${dbType}": ${this.errorMessage(error)}`,
      );

      throw error instanceof ServiceUnavailableException
        ? error
        : new ServiceUnavailableException(
            `Falha ao incrementar o ciclo de ${type} no Supabase.`,
          );
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
