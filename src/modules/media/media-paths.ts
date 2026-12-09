import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { Logger } from '@nestjs/common';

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

export function resolveContentAssetsDir(): string {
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

export function resolveGeneratedImagesDir(): string {
  return (
    resolveConfiguredDir(
      'GENERATED_IMAGES_DIR',
      process.env.GENERATED_IMAGES_DIR?.trim(),
    ) ?? resolve(process.cwd(), 'public', 'generated')
  );
}

/**
 * Resolves the directory that holds the local "used" manifest fallback. When
 * `USED_MANIFEST_DIR` is set to an absolute path it is used verbatim; otherwise
 * it falls back to the content assets directory.
 */
export function resolveUsedManifestDir(): string {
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
