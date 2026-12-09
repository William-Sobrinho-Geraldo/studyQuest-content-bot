import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  writeFile,
} from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type ContentAssetType = 'posts' | 'reels' | 'stories';
export type ContentAssetKind = 'image' | 'video';

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm']);

const CONTENT_EXTENSIONS_BY_TYPE: Record<ContentAssetType, Set<string>> = {
  posts: IMAGE_EXTENSIONS,
  reels: VIDEO_EXTENSIONS,
  stories: IMAGE_EXTENSIONS,
};

const CONTENT_TYPES: readonly ContentAssetType[] = ['posts', 'reels', 'stories'];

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

function resolveConfiguredDir(
  envVarName: string,
  configured: string | undefined,
  requireExisting = false,
): string | null {
  if (!configured) {
    return null;
  }

  if (!isAbsolute(configured) || (requireExisting && !existsSync(configured))) {
    new Logger('MediaService').warn(
      `Ignoring ${envVarName}="${configured}": not a valid absolute path on this platform.`,
    );

    return null;
  }

  return resolve(configured);
}

function resolveContentAssetsDir(): string {
  const candidates = [
    join(process.cwd(), 'src', 'assets', 'content'),
    join(process.cwd(), 'dist', 'assets', 'content'),
  ];

  const existing = candidates.find((candidate) => existsSync(candidate));

  if (existing) {
    return resolve(existing);
  }

  return (
    resolveConfiguredDir(
      'CONTENT_ASSETS_DIR',
      process.env.CONTENT_ASSETS_DIR?.trim(),
      true,
    ) ?? resolve(candidates[0])
  );
}

function resolveGeneratedImagesDir(): string {
  return (
    resolveConfiguredDir(
      'GENERATED_IMAGES_DIR',
      process.env.GENERATED_IMAGES_DIR?.trim(),
    ) ?? resolve(process.cwd(), 'public', 'generated')
  );
}

/**
 * Resolves the directory that holds the durable "used" manifest. When
 * `USED_MANIFEST_DIR` is set to an absolute path, it is used verbatim (so it
 * can point to a persistent disk that survives Render Free sleep/deploys).
 * Otherwise it falls back to the content assets directory.
 */
function resolveUsedManifestDir(): string {
  const configured = process.env.USED_MANIFEST_DIR?.trim();

  if (configured && isAbsolute(configured)) {
    return resolve(configured);
  }

  if (configured) {
    new Logger('MediaService').warn(
      `Ignoring USED_MANIFEST_DIR="${configured}": not a valid absolute path on this platform.`,
    );
  }

  return resolveContentAssetsDir();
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
  private readonly usedManifestDir = resolveUsedManifestDir();
  private readonly usedManifestPath = join(
    this.usedManifestDir,
    '.used-manifest.json',
  );
  private selectionQueue: Promise<unknown> = Promise.resolve();
  /**
   * Source file names reserved by a selection but not yet consumed (renamed to
   * `_used`). Scoped per type to avoid collisions between folders that share
   * file names (e.g. posts/1.png vs stories/1.png).
   */
  private readonly reservedSourceFiles = new Set<string>();
  /**
   * Durable record of consumed assets, keyed by content type. Unlike the `_used`
   * rename (which lives on an ephemeral filesystem on Render Free), this
   * manifest can be persisted to a disk that survives sleep/deploy.
   */
  private readonly consumedManifest = new Map<ContentAssetType, Set<string>>();
  private manifestLoaded = false;

  constructor(private readonly configService: ConfigService) {
    this.logger.log(`Content assets directory resolved to "${this.contentDir}".`);
    this.logger.log(
      `Used manifest resolved to "${this.usedManifestPath}".`,
    );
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
   * Marks a previously selected asset as used (renames it to `_used`). Must be
   * called only after the publication succeeded.
   */
  async commitContentAsset(
    type: ContentAssetType,
    sourceFileName: string,
  ): Promise<void> {
    return this.runExclusive(async () => {
      try {
        await this.markContentAssetAsUsed(type, sourceFileName);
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
  ): Promise<void> {
    await this.ensureManifestLoaded();

    const typeDir = join(this.contentDir, type);
    const extension = extname(sourceFileName).toLowerCase();
    const usedFileName = await this.buildUsedFileName(
      typeDir,
      sourceFileName,
      extension,
    );
    const sourcePath = join(typeDir, sourceFileName);
    const usedFilePath = join(typeDir, usedFileName);

    let renameFailed = false;
    let renameError: unknown;

    try {
      await rename(sourcePath, usedFilePath);
      this.reservedSourceFiles.delete(this.reserveKey(type, sourceFileName));
      this.logger.log(
        `Local asset "${sourceFileName}" (${type}) marked as "${usedFileName}".`,
      );
    } catch (error) {
      renameFailed = true;
      renameError = error;
      // Keep the reservation: the asset has already been published, so it must
      // not become eligible again within this process even though the `_used`
      // rename failed. The durable manifest below adds a second layer of
      // protection across process restarts.
      this.logger.error(
        `Failed to mark "${sourceFileName}" (${type}) as used; keeping it reserved to avoid re-selection. Error: ${this.getErrorMessage(error)}`,
      );
    }

    // Record consumption durably regardless of the `_used` rename outcome, so
    // the asset is not re-selected after a process restart/sleep (e.g. Render
    // Free). Persistence failures are logged but do not mask the rename result.
    await this.markConsumedAndPersist(type, sourceFileName);

    if (renameFailed) {
      throw new ServiceUnavailableException(
        `Falha ao marcar o arquivo "${sourceFileName}" de ${type} como utilizado: ${this.getErrorMessage(renameError)}`,
      );
    }
  }

  private async ensureManifestLoaded(): Promise<void> {
    if (this.manifestLoaded) {
      return;
    }

    this.manifestLoaded = true;

    for (const type of CONTENT_TYPES) {
      this.consumedManifest.set(type, new Set());
    }

    try {
      const raw = await readFile(this.usedManifestPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;

      for (const type of CONTENT_TYPES) {
        const value = parsed[type];

        if (!Array.isArray(value)) {
          continue;
        }

        this.consumedManifest.set(
          type,
          new Set(
            value.filter((item): item is string => typeof item === 'string'),
          ),
        );
      }
    } catch {
      // Missing or unreadable/invalid manifest: start from an empty consumed set.
    }
  }

  private isConsumed(type: ContentAssetType, fileName: string): boolean {
    return this.consumedManifest.get(type)?.has(fileName) ?? false;
  }

  private markConsumed(type: ContentAssetType, fileName: string): void {
    this.consumedManifest.get(type)?.add(fileName);
  }

  private async markConsumedAndPersist(
    type: ContentAssetType,
    fileName: string,
  ): Promise<void> {
    this.markConsumed(type, fileName);

    try {
      await this.persistManifest();
    } catch (error) {
      this.logger.error(
        `Failed to persist used manifest after consuming "${fileName}" (${type}): ${this.getErrorMessage(error)}`,
      );
    }
  }

  private async persistManifest(): Promise<void> {
    await mkdir(this.usedManifestDir, { recursive: true });

    const data: Record<string, string[]> = {};

    for (const type of CONTENT_TYPES) {
      data[type] = [...(this.consumedManifest.get(type) ?? [])].sort(
        NATURAL_FILE_NAME_COLLATOR.compare,
      );
    }

    await writeFile(
      this.usedManifestPath,
      JSON.stringify(data, null, 2),
      'utf8',
    );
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
    await this.ensureManifestLoaded();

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

    // Clear the durable consumed manifest for this type so the restored files
    // (and any other consumed assets) become eligible again for the next cycle.
    this.consumedManifest.set(type, new Set());

    try {
      await this.persistManifest();
    } catch (error) {
      this.logger.error(
        `Failed to persist used manifest after story cycle reset: ${this.getErrorMessage(error)}`,
      );
    }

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
    await this.ensureManifestLoaded();

    const entries = await readdir(typeDir, { withFileTypes: true });
    const eligibleFiles = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((fileName) =>
        allowedExtensions.has(extname(fileName).toLowerCase()),
      )
      .filter((fileName) => !USED_FILE_PATTERN.test(fileName))
      .filter((fileName) => !this.isConsumed(type, fileName))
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
