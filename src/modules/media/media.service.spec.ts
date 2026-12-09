import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { resolve } from 'node:path';
import { MediaService } from './media.service.js';

/**
 * In-memory filesystem mock. `MediaService` only touches the fs through
 * `node:fs` (`existsSync`) and `node:fs/promises`; we replace both so the real
 * content directories are never read or mutated by tests.
 */
const fsMock = vi.hoisted(() => {
  const state = {
    storyFiles: ['6.png', '7.png', '8.png'] as string[],
    manifestContent: null as string | null,
    renameFailFor: null as string | null,
  };

  const existsSync = vi.fn((p: unknown) => {
    const configured = process.env.CONTENT_ASSETS_DIR;

    return typeof configured === 'string' && configured.length > 0 && p === configured;
  });

  const access = vi.fn(async () => {
    throw new Error('ENOENT');
  });

  const copyFile = vi.fn(async () => undefined);
  const mkdir = vi.fn(async () => undefined);

  const readdir = vi.fn(async () =>
    state.storyFiles.map((name) => ({
      name,
      isFile: () => true,
      isDirectory: () => false,
    })),
  );

  const readFile = vi.fn(async (p: unknown) => {
    const path = String(p);

    if (path.endsWith('.used-manifest.json')) {
      if (state.manifestContent !== null) {
        return state.manifestContent;
      }

      throw new Error('ENOENT manifest');
    }

    return Buffer.from('fake-image-bytes');
  });

  const rename = vi.fn(async (from: unknown, to: unknown) => {
    const fromPath = String(from);
    const toPath = String(to);
    const fromName = fromPath.split(/[\\/]/).pop() ?? '';
    const toName = toPath.split(/[\\/]/).pop() ?? '';

    if (state.renameFailFor && fromName.includes(state.renameFailFor)) {
      throw new Error(`EPERM: rename failed for ${fromName}`);
    }

    const index = state.storyFiles.indexOf(fromName);
    if (index !== -1) {
      state.storyFiles.splice(index, 1);
    }

    state.storyFiles.push(toName);
    state.storyFiles.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  });

  const writeFile = vi.fn(async (p: unknown, content: string) => {
    if (String(p).endsWith('.used-manifest.json')) {
      state.manifestContent = content;
    }
  });

  return {
    state,
    existsSync,
    access,
    copyFile,
    mkdir,
    readdir,
    readFile,
    rename,
    writeFile,
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();

  return { ...actual, existsSync: fsMock.existsSync };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();

  return {
    ...actual,
    access: fsMock.access,
    copyFile: fsMock.copyFile,
    mkdir: fsMock.mkdir,
    readdir: fsMock.readdir,
    readFile: fsMock.readFile,
    rename: fsMock.rename,
    writeFile: fsMock.writeFile,
  };
});

function makeService(): MediaService {
  return new MediaService({ get: () => undefined } as unknown as ConfigService);
}

describe('MediaService story asset lifecycle', () => {
  beforeEach(() => {
    process.env.CONTENT_ASSETS_DIR = resolve('/fake/content');
    process.env.USED_MANIFEST_DIR = resolve('/fake/manifest');
    fsMock.state.storyFiles = ['6.png', '7.png', '8.png'];
    fsMock.state.manifestContent = null;
    fsMock.state.renameFailFor = null;
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.CONTENT_ASSETS_DIR;
    delete process.env.USED_MANIFEST_DIR;
  });

  it('keeps the asset reserved when the _used rename fails, preventing re-selection', async () => {
    const service = makeService();

    const first = await service.selectContentAsset('stories', 'image');
    expect(first.sourceFileName).toBe('6.png');

    fsMock.state.renameFailFor = '6.png';

    await expect(
      service.commitContentAsset('stories', '6.png'),
    ).rejects.toThrow(ServiceUnavailableException);

    const second = await service.selectContentAsset('stories', 'image');
    expect(second.sourceFileName).toBe('7.png');
  });

  it('releaseContentAsset makes the asset eligible again after a failed publication', async () => {
    const service = makeService();

    const first = await service.selectContentAsset('stories', 'image');
    expect(first.sourceFileName).toBe('6.png');

    await service.releaseContentAsset('stories', '6.png');

    const second = await service.selectContentAsset('stories', 'image');
    expect(second.sourceFileName).toBe('6.png');
  });

  it('persists consumption in the manifest and blocks re-selection across a new instance', async () => {
    const service = makeService();

    const first = await service.selectContentAsset('stories', 'image');
    expect(first.sourceFileName).toBe('6.png');

    await service.commitContentAsset('stories', '6.png');

    const second = await service.selectContentAsset('stories', 'image');
    expect(second.sourceFileName).toBe('7.png');

    // Simulate Render Free: the ephemeral filesystem resets (the `_used` rename
    // is gone), but the durable manifest survives on disk.
    fsMock.state.storyFiles = ['6.png', '7.png', '8.png'];

    const restarted = makeService();
    const afterRestart = await restarted.selectContentAsset('stories', 'image');
    expect(afterRestart.sourceFileName).toBe('7.png');
  });
});
