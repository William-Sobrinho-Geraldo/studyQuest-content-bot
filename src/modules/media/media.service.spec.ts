import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { resolve } from 'node:path';
import { MediaService } from './media.service.js';
import type { UsedAssetsStore } from './used-assets.store.js';

/**
 * In-memory filesystem mock. `MediaService` only touches the fs through
 * `node:fs` (`existsSync`) and `node:fs/promises`; we replace both so the real
 * content directories are never read or mutated by tests.
 */
const fsMock = vi.hoisted(() => {
  const state = {
    storyFiles: ['6.png', '7.png', '8.png'] as string[],
    postFiles: ['1.png', '2.png', '3.png'] as string[],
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

  const readdir = vi.fn(async (dir: unknown) => {
    const path = String(dir);
    const files = path.endsWith('stories')
      ? state.storyFiles
      : path.endsWith('posts')
        ? state.postFiles
        : [];

    return files.map((name) => ({
      name,
      isFile: () => true,
      isDirectory: () => false,
    }));
  });

  const readFile = vi.fn(async () => Buffer.from('fake-image-bytes'));

  const rename = vi.fn(async (from: unknown, to: unknown) => {
    const fromPath = String(from);
    const toPath = String(to);
    const fromName = fromPath.split(/[\\/]/).pop() ?? '';
    const toName = toPath.split(/[\\/]/).pop() ?? '';

    if (state.renameFailFor && fromName.includes(state.renameFailFor)) {
      throw new Error(`EPERM: rename failed for ${fromName}`);
    }

    const list = fromPath.includes('stories') ? state.storyFiles : state.postFiles;
    const index = list.indexOf(fromName);
    if (index !== -1) {
      list.splice(index, 1);
    }

    list.push(toName);
    list.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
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
  };
});

function makeStore(overrides: Partial<UsedAssetsStore> = {}): UsedAssetsStore {
  return {
    listConsumed: vi.fn(async () => new Set<string>()),
    recordConsumed: vi.fn(async () => undefined),
    resetCycle: vi.fn(async () => undefined),
    ...overrides,
  };
}

function makeService(
  store?: UsedAssetsStore,
  config: Record<string, unknown> = {},
): MediaService {
  const configService = {
    get: (key: string) => config[key],
  } as unknown as ConfigService;

  return new MediaService(configService, store ?? makeStore());
}

describe('MediaService story/post asset lifecycle', () => {
  beforeEach(() => {
    process.env.CONTENT_ASSETS_DIR = resolve('/fake/content');
    fsMock.state.storyFiles = ['6.png', '7.png', '8.png'];
    fsMock.state.postFiles = ['1.png', '2.png', '3.png'];
    fsMock.state.renameFailFor = null;
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.CONTENT_ASSETS_DIR;
  });

  it('skips assets reported as consumed by the store', async () => {
    const store = makeStore({
      listConsumed: vi.fn(async () => new Set(['6.png'])),
    });
    const service = makeService(store);

    const selected = await service.selectContentAsset('stories', 'image');
    expect(selected.sourceFileName).toBe('7.png');
    expect(store.listConsumed).toHaveBeenCalledWith('stories');
  });

  it('starts posts from POST_START_NUMBER (2) even when 1.png is not consumed', async () => {
    const store = makeStore(); // listConsumed -> empty set
    const service = makeService(store, { POST_START_NUMBER: '2' });

    const selected = await service.selectContentAsset('posts', 'image');
    expect(selected.sourceFileName).toBe('2.png');
  });

  it('records consumption and releases the reservation on commit', async () => {
    const store = makeStore();
    const service = makeService(store);

    const first = await service.selectContentAsset('stories', 'image');
    expect(first.sourceFileName).toBe('6.png');

    await service.commitContentAsset(
      'stories',
      '6.png',
      'story-morning',
      'media-123',
    );

    expect(store.recordConsumed).toHaveBeenCalledWith(
      'stories',
      '6.png',
      'story-morning',
      'media-123',
    );
  });

  it('keeps the reservation and throws when recording consumption fails', async () => {
    const store = makeStore({
      recordConsumed: vi
        .fn()
        .mockRejectedValue(new ServiceUnavailableException('boom')),
    });
    const service = makeService(store);

    const first = await service.selectContentAsset('stories', 'image');
    expect(first.sourceFileName).toBe('6.png');

    // Force the rename to fail so 6.png stays eligible on disk: only the
    // in-memory reservation prevents re-selection after the store write fails.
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

  it('resets the cycle through the store when the story stock is exhausted', async () => {
    const consumed = new Set(['6.png', '7.png', '8.png']);
    const store = makeStore({
      listConsumed: vi.fn(async () => new Set(consumed)),
      resetCycle: vi.fn(async () => {
        consumed.clear();
      }),
    });
    const service = makeService(store);

    const selected = await service.selectContentAsset('stories', 'image');

    expect(store.resetCycle).toHaveBeenCalledWith('stories');
    expect(selected.sourceFileName).toBe('6.png');
  });
});
