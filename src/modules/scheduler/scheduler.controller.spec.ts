import { HttpStatus } from '@nestjs/common';
import { SchedulerController } from './scheduler.controller.js';
import {
  PublicationFailedException,
  type SchedulerTriggerResponse,
} from './scheduler.service.js';

function makeRes() {
  return { status: vi.fn().mockReturnThis() };
}

describe('SchedulerController', () => {
  it('returns 201 Created when the slot is published', async () => {
    const schedulerService = {
      triggerManualPublish: vi.fn().mockResolvedValue({
        outcome: 'published',
        slot: 'post-lunch',
        type: 'POST',
        mediaId: 'media-1',
      } satisfies SchedulerTriggerResponse),
    };
    const controller = new SchedulerController(schedulerService as never);
    const res = makeRes();

    const result = await controller.triggerManualPublish(
      'post',
      'post-lunch',
      res as never,
    );

    expect(res.status).toHaveBeenCalledWith(HttpStatus.CREATED);
    expect(result.outcome).toBe('published');
  });

  it('returns 200 OK (not 201) when the slot is skipped', async () => {
    const schedulerService = {
      triggerManualPublish: vi.fn().mockResolvedValue({
        outcome: 'skipped',
        reason: 'already_published',
        slot: 'post-lunch',
        type: 'POST',
      } satisfies SchedulerTriggerResponse),
    };
    const controller = new SchedulerController(schedulerService as never);
    const res = makeRes();

    const result = await controller.triggerManualPublish(
      'post',
      'post-lunch',
      res as never,
    );

    expect(res.status).toHaveBeenCalledWith(HttpStatus.OK);
    expect(result.outcome).toBe('skipped');
    expect(result.reason).toBe('already_published');
  });

  it('propagates the 503 PublicationFailedException on failure', async () => {
    const failure = new PublicationFailedException(
      'instagram',
      new Error('boom'),
    );
    const schedulerService = {
      triggerManualPublish: vi.fn().mockRejectedValue(failure),
    };
    const controller = new SchedulerController(schedulerService as never);
    const res = makeRes();

    await expect(
      controller.triggerManualPublish('post', 'post-lunch', res as never),
    ).rejects.toBe(failure);

    expect(res.status).not.toHaveBeenCalled();
  });
});
