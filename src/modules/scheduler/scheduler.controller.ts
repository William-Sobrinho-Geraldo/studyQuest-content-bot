import { Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTokenGuard } from '../../common/api-token.guard.js';
import {
  SchedulerService,
  type SchedulerTriggerResponse,
} from './scheduler.service.js';

@Controller('scheduler')
@UseGuards(ApiTokenGuard)
export class SchedulerController {
  constructor(private readonly schedulerService: SchedulerService) {}

  @Post('trigger/:type')
  async triggerManualPublish(
    @Param('type') type: string,
    @Query('slot') slot?: string,
  ): Promise<SchedulerTriggerResponse> {
    return this.schedulerService.triggerManualPublish(type, slot);
  }

  @Get('status')
  getStatus(@Query('limit') limit?: string) {
    const parsed = limit ? Number.parseInt(limit, 10) : undefined;

    return this.schedulerService.getStatus(
      Number.isFinite(parsed) ? parsed : undefined,
    );
  }
}
