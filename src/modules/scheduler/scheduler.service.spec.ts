import { BadGatewayException, ServiceUnavailableException } from '@nestjs/common';
import {
  PublicationFailedException,
  SchedulerService,
} from './scheduler.service.js';
import { SlotRegistry } from './slot-registry.service.js';

function makeService() {
  const instagramService = {
    publishPhoto: vi.fn().mockResolvedValue('media-1'),
    publishReels: vi.fn().mockResolvedValue('media-reels'),
    publishStory: vi.fn().mockResolvedValue('media-story'),
  };
  const aiService = {
    generateContentPlan: vi.fn().mockResolvedValue({
      topic: 'Teste',
      mediaType: 'POST',
      caption: 'Legenda de teste',
      visualPrompt: 'prompt',
    }),
  };
  const mediaService = {
    selectContentAsset: vi.fn().mockResolvedValue({
      sourceFileName: '1.png',
      publicUrl: 'http://localhost:3000/public/generated/x.png',
    }),
    commitContentAsset: vi.fn().mockResolvedValue(undefined),
    releaseContentAsset: vi.fn().mockResolvedValue(undefined),
  };
  const schedulerRegistry = {
    getCronJobs: () => new Map(),
    addCronJob: vi.fn(),
    deleteCronJob: vi.fn(),
  };
  const slotRegistry = new SlotRegistry();

  const service = new SchedulerService(
    instagramService as never,
    aiService as never,
    mediaService as never,
    schedulerRegistry as never,
    slotRegistry,
  );

  return {
    service,
    instagramService,
    mediaService,
    schedulerRegistry,
    slotRegistry,
  };
}

describe('SchedulerService slot idempotency', () => {
  it('publishes once per slot and skips subsequent calls', async () => {
    const { service, instagramService, mediaService } = makeService();

    const first = await service.triggerManualPublish('post', 'post-lunch');
    expect(first.outcome).toBe('published');
    expect(first.mediaId).toBe('media-1');

    const second = await service.triggerManualPublish('post', 'post-lunch');
    expect(second.outcome).toBe('skipped');
    expect(second.reason).toBe('already_published');

    expect(instagramService.publishPhoto).toHaveBeenCalledTimes(1);
    expect(mediaService.commitContentAsset).toHaveBeenCalledTimes(1);
  });

  it('releases the asset and does not mark the slot on failure', async () => {
    const { service, instagramService, mediaService } = makeService();
    instagramService.publishPhoto.mockRejectedValueOnce(
      new BadGatewayException('boom'),
    );

    await expect(
      service.triggerManualPublish('post', 'post-lunch'),
    ).rejects.toThrow();

    expect(mediaService.releaseContentAsset).toHaveBeenCalledTimes(1);
    expect(mediaService.commitContentAsset).not.toHaveBeenCalled();

    instagramService.publishPhoto.mockResolvedValue('media-2');
    const retry = await service.triggerManualPublish('post', 'post-lunch');
    expect(retry.outcome).toBe('published');
  });

  it('skips a concurrent trigger for the same slot as in_progress', async () => {
    const { service, instagramService } = makeService();
    let resolvePublish!: (id: string) => void;
    instagramService.publishPhoto.mockReturnValue(
      new Promise<string>((resolve) => {
        resolvePublish = resolve;
      }),
    );

    const first = service.triggerManualPublish('post', 'post-lunch');
    const second = await service.triggerManualPublish('post', 'post-lunch');

    expect(second.outcome).toBe('skipped');
    expect(second.reason).toBe('in_progress');

    resolvePublish('media-3');
    const firstResult = await first;
    expect(firstResult.outcome).toBe('published');
  });

  it('rejects an explicit slot that does not match the type', async () => {
    const { service } = makeService();

    await expect(
      service.triggerManualPublish('post', 'story-morning'),
    ).rejects.toThrow();
  });

  it('exposes slot status and history', async () => {
    const { service } = makeService();

    await service.triggerManualPublish('stories', 'story-morning');

    const status = service.getStatus();
    expect(status.completed).toBe(1);
    expect(status.history[0].outcome).toBe('published');
  });
});

describe('SchedulerService story asset handling', () => {
  it('commits the selected story asset after publishing', async () => {
    const { service, mediaService } = makeService();

    await service.triggerManualPublish('stories', 'story-morning');

    expect(mediaService.selectContentAsset).toHaveBeenCalledWith(
      'stories',
      'image',
    );
    expect(mediaService.commitContentAsset).toHaveBeenCalledWith(
      'stories',
      '1.png',
      'story-morning',
      'media-story',
    );
    expect(mediaService.releaseContentAsset).not.toHaveBeenCalled();
  });

  it('does not release the asset when commit fails after a successful publish', async () => {
    const { service, mediaService } = makeService();
    mediaService.commitContentAsset.mockRejectedValueOnce(
      new ServiceUnavailableException('boom'),
    );

    await expect(
      service.triggerManualPublish('stories', 'story-morning'),
    ).rejects.toThrow();

    expect(mediaService.releaseContentAsset).not.toHaveBeenCalled();
    expect(mediaService.commitContentAsset).toHaveBeenCalledTimes(1);
  });

  it('publishes the two daily story slots using distinct assets', async () => {
    const { service, mediaService } = makeService();
    mediaService.selectContentAsset
      .mockResolvedValueOnce({
        sourceFileName: '6.png',
        publicUrl: 'http://localhost:3000/public/generated/6.png',
      })
      .mockResolvedValueOnce({
        sourceFileName: '7.png',
        publicUrl: 'http://localhost:3000/public/generated/7.png',
      });

    const morning = await service.triggerManualPublish(
      'stories',
      'story-morning',
    );
    const afternoon = await service.triggerManualPublish(
      'stories',
      'story-afternoon',
    );

    expect(morning.outcome).toBe('published');
    expect(afternoon.outcome).toBe('published');

    expect(mediaService.commitContentAsset).toHaveBeenNthCalledWith(
      1,
      'stories',
      '6.png',
      'story-morning',
      'media-story',
    );
    expect(mediaService.commitContentAsset).toHaveBeenNthCalledWith(
      2,
      'stories',
      '7.png',
      'story-afternoon',
      'media-story',
    );
  });
});

describe('SchedulerService failure surface', () => {
  it('throws a 503 PublicationFailedException with the failing stage', async () => {
    const { service, instagramService } = makeService();
    instagramService.publishPhoto.mockRejectedValueOnce(
      new BadGatewayException('boom'),
    );

    const error = await service
      .triggerManualPublish('post', 'post-lunch')
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PublicationFailedException);
    expect(error.getStatus()).toBe(503);
    expect(error.stage).toBe('instagram');
  });
});

describe('SchedulerService internal cron gating', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not register internal cron jobs by default', () => {
    const { service, schedulerRegistry } = makeService();

    service.onApplicationBootstrap();

    expect(schedulerRegistry.addCronJob).not.toHaveBeenCalled();
  });

  it('registers the four internal cron jobs when ENABLE_INTERNAL_CRON=true', () => {
    vi.stubEnv('ENABLE_INTERNAL_CRON', 'true');
    const { service, schedulerRegistry } = makeService();

    service.onApplicationBootstrap();

    expect(schedulerRegistry.addCronJob).toHaveBeenCalledTimes(4);
  });
});
