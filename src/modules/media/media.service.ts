import { randomUUID } from 'node:crypto';
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
} from 'node:fs/promises';
import { extname, join } from 'node:path';
import {
  BadRequestException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  resolveContentAssetsDir,
  resolveGeneratedImagesDir,
} from './media-paths.js';
import { USED_ASSETS_STORE, type UsedAssetsStore } from './used-assets.store.js';

export type ContentAssetType = 'posts' | 'reels' | 'stories';
export type ContentAssetKind = 'image' | 'video';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm']);

const CONTENT_EXTENSIONS_BY_TYPE: Record<ContentAssetType, Set<string>> = {
  posts: IMAGE_EXTENSIONS,
  reels: VIDEO_EXTENSIONS,
  stories: IMAGE_EXTENSIONS,
};

const NATURAL_FILE_NAME_COLLATOR = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
});

const USED_FILE_PATTERN = /_used(?:_\d+)?(?=\.[^.]+$)/i;

const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.webm': 'video/webm',
};

interface StoryResetResult {
  totalFiles: number;
  restoredFiles: number;
}

export interface SelectedContentAsset {
  sourceFileName: string;
  fileName: string;
  filePath: string;
  publicPath: string;
  publicUrl: string;
  mimeType: string;
  kind: ContentAssetKind;
  base64?: string;
  dataUri?: string;
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);
  private readonly contentDir = resolveContentAssetsDir();
  private readonly generatedDir = resolveGeneratedImagesDir();
  private readonly postStartNumber: number;
  private selectionQueue: Promise<unknown> = Promise.resolve();
  /**
   * Source file names reserved by a selection but not yet consumed (renamed to
   * `_used`). Scoped per type to avoid collisions between folders that share
   * file names (e.g. posts/1.png vs stories/1.png).
   */
  private readonly reservedSourceFiles = new Set<string>();

  constructor(
    private readonly configService: ConfigService,
    @Inject(USED_ASSETS_STORE) private readonly usedAssetsStore: UsedAssetsStore,
  ) {
    this.postStartNumber = this.resolvePostStartNumber();
    this.logger.log(`Content assets directory resolved to "${this.contentDir}".`);
  }

  /**
   * Selects the next eligible asset and copies it to the public directory,
   * but does NOT mark it as used. Callers must later call
   * `commitContentAsset` (on success) or `releaseContentAsset` (on failure).
   */
  async selectContentAsset(
    type: ContentAssetType,
    expectedKind?: ContentAssetKind,
  ): Promise<SelectedContentAsset> {
    const allowedExtensions = this.getAllowedExtensions(type, expectedKind);

    return this.runExclusive(async () => {
      try {
        return await this.selectAndCopyContentAsset(
          type,
          allowedExtensions,
          expectedKind,
        );
      } catch (error) {
        if (error instanceof HttpException) {
          throw error;
        }

        this.logger.error(
          `Failed to select local content asset from "${type}": ${this.getErrorMessage(error)}`,
        );

        throw new ServiceUnavailableException(
          `Falha ao selecionar asset local da pasta ${type}: ${this.getErrorMessage(error)}`,
        );
      }
    });
  }

  /**
   * Marks a previously selected asset as used. Must be called only after the
   * publication succeeded. The durable record is written to the configured
   * {@link UsedAssetsStore} (Supabase or local manifest) before the in-memory
   * reservation is released.
   */
  async commitContentAsset(
    type: ContentAssetType,
    sourceFileName: string,
    slot?: string,
    instagramMediaId?: string,
  ): Promise<void> {
    return this.runExclusive(async () => {
      try {
        await this.markContentAssetAsUsed(
          type,
          sourceFileName,
          slot,
          instagramMediaId,
        );
      } catch (error) {
        if (error instanceof HttpException) {
          throw error;
        }

        this.logger.error(
          `Failed to mark content asset "${sourceFileName}" (${type}) as used: ${this.getErrorMessage(error)}`,
        );

        throw new ServiceUnavailableException(
          `Falha ao marcar o arquivo "${sourceFileName}" de ${type} como utilizado: ${this.getErrorMessage(error)}`,
        );
      }
    });
  }

  /**
   * Releases a reservation without consuming the asset, keeping it eligible for
   * the next attempt. Safe to call even after `commitContentAsset`.
   */
  async releaseContentAsset(
    type: ContentAssetType,
    sourceFileName: string,
  ): Promise<void> {
    return this.runExclusive(async () => {
      this.reservedSourceFiles.delete(this.reserveKey(type, sourceFileName));
      this.logger.warn(
        `Released content asset "${sourceFileName}" (${type}) without consuming it.`,
      );
    });
  }

  private async selectAndCopyContentAsset(
    type: ContentAssetType,
    allowedExtensions: Set<string>,
    expectedKind?: ContentAssetKind,
  ): Promise<SelectedContentAsset> {
    const typeDir = join(this.contentDir, type);

    await mkdir(typeDir, { recursive: true });

    let sourceFileName = await this.findNextEligibleContentFile(
      typeDir,
      type,
      allowedExtensions,
    );

    let storyReset: StoryResetResult | undefined;

    if (
      !sourceFileName &&
      type === 'stories' &&
      expectedKind !== 'video'
    ) {
      storyReset = await this.resetStoryAssetCycle(typeDir, type);
      sourceFileName = await this.findNextEligibleContentFile(
        typeDir,
        type,
        allowedExtensions,
      );
    }

    if (!sourceFileName) {
      if (
        type === 'stories' &&
        expectedKind !== 'video' &&
        storyReset?.totalFiles === 0
      ) {
        throw new ServiceUnavailableException(
          'A pasta de Stories está vazia. Adicione arquivos .png, .jpg ou .jpeg em src/assets/content/stories',
        );
      }

      throw new ServiceUnavailableException(
        this.buildEmptyStockMessage(type, expectedKind),
      );
    }

    const sourcePath = join(typeDir, sourceFileName);
    const extension = extname(sourceFileName).toLowerCase();
    const mimeType = MIME_TYPES_BY_EXTENSION[extension] ?? 'image/png';
    const kind = this.getAssetKind(extension);
    const publicFileName = `studyquest-${type}-${Date.now()}-${randomUUID().slice(0, 8)}${extension}`;
    const publicFilePath = join(this.generatedDir, publicFileName);
    const base64 =
      kind === 'image'
        ? (await readFile(sourcePath)).toString('base64')
        : undefined;

    await mkdir(this.generatedDir, { recursive: true });
    await copyFile(sourcePath, publicFilePath);

    this.reservedSourceFiles.add(this.reserveKey(type, sourceFileName));

    const publicPath = `/public/generated/${publicFileName}`;

    this.logger.log(
      `Local ${kind} asset "${sourceFileName}" selected from "${type}" and copied to "${publicPath}" (reserved, not yet consumed).`,
    );

    return {
      sourceFileName,
      fileName: publicFileName,
      filePath: publicFilePath,
      publicPath,
      publicUrl: `${this.getPublicBaseUrl()}${publicPath}`,
      mimeType,
      kind,
      base64,
      dataUri: base64 ? `data:${mimeType};base64,${base64}` : undefined,
    };
  }

  private async markContentAssetAsUsed(
    type: ContentAssetType,
    sourceFileName: string,
    slot?: string,
    instagramMediaId?: string,
  ): Promise<void> {
    const typeDir = join(this.contentDir, type);
    const extension = extname(sourceFileName).toLowerCase();
    const usedFileName = await this.buildUsedFileName(
      typeDir,
      sourceFileName,
      extension,
    );
    const sourcePath = join(typeDir, sourceFileName);
    const usedFilePath = join(typeDir, usedFileName);

    // The `_used` rename is a local marker (for git visibility in dev). It is
    // best-effort: the durable store below is the authoritative source of truth.
    try {
      await rename(sourcePath, usedFilePath);
      this.logger.log(
        `Local asset "${sourceFileName}" (${type}) marked as "${usedFileName}".`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to rename "${sourceFileName}" (${type}) to "_used"; the durable store still records it as consumed. Error: ${this.getErrorMessage(error)}`,
      );
    }

    // Persist consumption durably (Supabase or local manifest). If this fails,
    // the in-memory reservation is kept so the asset is not re-selected within
    // this process.
    await this.usedAssetsStore.recordConsumed(
      type,
      sourceFileName,
      slot,
      instagramMediaId,
    );

    this.reservedSourceFiles.delete(this.reserveKey(type, sourceFileName));
  }

  private getAllowedExtensions(
    type: ContentAssetType,
    expectedKind?: ContentAssetKind,
  ): Set<string> {
    const typeExtensions = CONTENT_EXTENSIONS_BY_TYPE[type];

    if (!typeExtensions) {
      throw new BadRequestException(
        `Unsupported content asset type: ${type}. Use posts, reels or stories.`,
      );
    }

    if (!expectedKind) {
      return typeExtensions;
    }

    if (expectedKind !== 'image' && expectedKind !== 'video') {
      throw new BadRequestException(
        `Unsupported content asset kind: ${expectedKind}. Use image or video.`,
      );
    }

    const kindExtensions =
      expectedKind === 'video' ? VIDEO_EXTENSIONS : IMAGE_EXTENSIONS;

    return new Set(
      [...typeExtensions].filter((extension) =>
        kindExtensions.has(extension),
      ),
    );
  }

  private buildEmptyStockMessage(
    type: ContentAssetType,
    expectedKind?: ContentAssetKind,
  ): string {
    if (type === 'reels' && expectedKind === 'video') {
      return `Estoque de vídeos esgotado na pasta reels. Adicione arquivos .mp4, .mov, .m4v ou .webm em src/assets/content/reels`;
    }

    return `Estoque esgotado na pasta ${type}. Adicione novos arquivos em src/assets/content/${type}`;
  }

  private async resetStoryAssetCycle(
    typeDir: string,
    type: ContentAssetType,
  ): Promise<StoryResetResult> {
    const entries = await readdir(typeDir, { withFileTypes: true });
    const fileNames = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
    const usedFiles = fileNames
      .filter((fileName) =>
        IMAGE_EXTENSIONS.has(extname(fileName).toLowerCase()),
      )
      .filter((fileName) => USED_FILE_PATTERN.test(fileName))
      .sort(NATURAL_FILE_NAME_COLLATOR.compare);

    let restoredFiles = 0;

    for (const fileName of usedFiles) {
      const originalFileName = fileName.replace(USED_FILE_PATTERN, '');
      const sourcePath = join(typeDir, fileName);
      const targetPath = join(typeDir, originalFileName);

      if (await this.pathExists(targetPath)) {
        this.logger.warn(
          `Could not reset story asset "${fileName}" because "${originalFileName}" already exists.`,
        );
        continue;
      }

      try {
        await rename(sourcePath, targetPath);
        restoredFiles += 1;
      } catch (error) {
        this.logger.warn(
          `Could not reset story asset "${fileName}": ${this.getErrorMessage(error)}`,
        );
      }
    }

    // Advance the durable cycle (Supabase) or clear the local manifest so the
    // restored files become eligible again for the next cycle.
    await this.usedAssetsStore.resetCycle(type);

    if (restoredFiles > 0) {
      this.logger.log(
        `Story asset cycle reset: restored ${restoredFiles} file(s) in "${typeDir}".`,
      );
    }

    return {
      totalFiles: fileNames.length,
      restoredFiles,
    };
  }

  private async findNextEligibleContentFile(
    typeDir: string,
    type: ContentAssetType,
    allowedExtensions: Set<string>,
  ): Promise<string | null> {
    const consumed = await this.usedAssetsStore.listConsumed(type);
    const startNumber = type === 'posts' ? this.postStartNumber : 1;

    const entries = await readdir(typeDir, { withFileTypes: true });
    const eligibleFiles = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((fileName) =>
        allowedExtensions.has(extname(fileName).toLowerCase()),
      )
      .filter((fileName) => !USED_FILE_PATTERN.test(fileName))
      .filter((fileName) => !consumed.has(fileName))
      .filter((fileName) => !this.isBelowStartNumber(fileName, startNumber))
      .filter(
        (fileName) =>
          !this.reservedSourceFiles.has(this.reserveKey(type, fileName)),
      )
      .sort(NATURAL_FILE_NAME_COLLATOR.compare);

    return eligibleFiles[0] ?? null;
  }

  private async buildUsedFileName(
    typeDir: string,
    sourceFileName: string,
    extension: string,
  ): Promise<string> {
    const baseName = sourceFileName.slice(
      0,
      sourceFileName.length - extname(sourceFileName).length,
    );
    let candidate = `${baseName}_used${extension}`;
    let counter = 2;

    while (await this.pathExists(join(typeDir, candidate))) {
      candidate = `${baseName}_used_${counter}${extension}`;
      counter += 1;
    }

    return candidate;
  }

  private getAssetKind(extension: string): ContentAssetKind {
    return VIDEO_EXTENSIONS.has(extension) ? 'video' : 'image';
  }

  private reserveKey(type: ContentAssetType, fileName: string): string {
    return `${type}::${fileName}`;
  }

  private resolvePostStartNumber(): number {
    const raw = this.configService.get<string>('POST_START_NUMBER');

    if (raw === undefined || raw.trim() === '') {
      return 2;
    }

    const parsed = Number.parseInt(raw.trim(), 10);

    return Number.isFinite(parsed) && parsed >= 1 ? parsed : 2;
  }

  private isBelowStartNumber(fileName: string, startNumber: number): boolean {
    if (!Number.isFinite(startNumber) || startNumber <= 1) {
      return false;
    }

    const leadingNumber = Number.parseInt(fileName, 10);

    return Number.isFinite(leadingNumber) && leadingNumber < startNumber;
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await access(path);

      return true;
    } catch {
      return false;
    }
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.selectionQueue.then(
      () => task(),
      () => task(),
    );

    this.selectionQueue = result.then(
      () => undefined,
      () => undefined,
    );

    return result;
  }

  private getPublicBaseUrl(): string {
    const configured = this.configService
      .get<string>('PUBLIC_MEDIA_BASE_URL')
      ?.trim();

    if (configured) {
      return configured.replace(/\/+$/, '');
    }

    return `http://localhost:${process.env.PORT ?? 3000}`;
  }

  private getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
