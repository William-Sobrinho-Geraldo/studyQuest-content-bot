import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  access,
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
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
  private selectionQueue: Promise<unknown> = Promise.resolve();
  /**
   * Source file names reserved by a selection but not yet consumed (renamed to
   * `_used`). Scoped per type to avoid collisions between folders that share
   * file names (e.g. posts/1.png vs stories/1.png).
   */
  private readonly reservedSourceFiles = new Set<string>();

  constructor(private readonly configService: ConfigService) {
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
      storyReset = await this.resetStoryAssetCycle(typeDir);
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
    const typeDir = join(this.contentDir, type);
    const extension = extname(sourceFileName).toLowerCase();
    const usedFileName = await this.buildUsedFileName(
      typeDir,
      sourceFileName,
      extension,
    );
    const sourcePath = join(typeDir, sourceFileName);
    const usedFilePath = join(typeDir, usedFileName);

    try {
      await rename(sourcePath, usedFilePath);
    } catch (error) {
      throw new ServiceUnavailableException(
        `Falha ao marcar o arquivo "${sourceFileName}" de ${type} como utilizado: ${this.getErrorMessage(error)}`,
      );
    } finally {
      this.reservedSourceFiles.delete(this.reserveKey(type, sourceFileName));
    }

    this.logger.log(
      `Local asset "${sourceFileName}" (${type}) marked as "${usedFileName}".`,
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
    const entries = await readdir(typeDir, { withFileTypes: true });
    const eligibleFiles = entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .filter((fileName) =>
        allowedExtensions.has(extname(fileName).toLowerCase()),
      )
      .filter((fileName) => !USED_FILE_PATTERN.test(fileName))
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
