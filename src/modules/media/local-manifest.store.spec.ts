import { resolve } from 'node:path';
import { LocalManifestUsedAssetsStore } from './local-manifest-used-assets.store.js';

const fsMock = vi.hoisted(() => {
  const state = {
    manifestContent: null as string | null,
  };

  const mkdir = vi.fn(async () => undefined);

  const readFile = vi.fn(async (p: unknown) => {
    if (String(p).endsWith('.used-manifest.json') && state.manifestContent !== null) {
      return state.manifestContent;
    }

    throw new Error('ENOENT manifest');
  });

  const writeFile = vi.fn(async (p: unknown, content: string) => {
    if (String(p).endsWith('.used-manifest.json')) {
      state.manifestContent = content;
    }
  });

  return { state, mkdir, readFile, writeFile };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();

  return {
    ...actual,
    mkdir: fsMock.mkdir,
    readFile: fsMock.readFile,
    writeFile: fsMock.writeFile,
  };
});

describe('LocalManifestUsedAssetsStore', () => {
  beforeEach(() => {
    process.env.USED_MANIFEST_DIR = resolve('/fake/manifest');
    fsMock.state.manifestContent = null;
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.USED_MANIFEST_DIR;
  });

  it('returns an empty consumed set when there is no manifest', async () => {
    const store = new LocalManifestUsedAssetsStore();

    await expect(store.listConsumed('stories')).resolves.toEqual(new Set());
  });

  it('records consumed assets and reads them back from a new instance', async () => {
    const store = new LocalManifestUsedAssetsStore();

    await store.recordConsumed('stories', '6.png');
    await store.recordConsumed('stories', '7.png');

    const second = new LocalManifestUsedAssetsStore();
    await expect(second.listConsumed('stories')).resolves.toEqual(
      new Set(['6.png', '7.png']),
    );
  });

  it('resetCycle clears the consumed assets for the type', async () => {
    const store = new LocalManifestUsedAssetsStore();

    await store.recordConsumed('stories', '6.png');
    await store.resetCycle('stories');

    await expect(store.listConsumed('stories')).resolves.toEqual(new Set());
  });
});
