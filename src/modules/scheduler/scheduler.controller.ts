import {
  Controller,
  Get,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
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
    @Query('slot') slot: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SchedulerTriggerResponse> {
    const result = await this.schedulerService.triggerManualPublish(type, slot);

    // A real publication is acknowledged with 201; a skipped slot (already
    // published or in-flight) is NOT a new resource, so it returns 200 with the
    // explicit reason instead of a false-positive 201. Failures throw a
    // PublicationFailedException (503) that Nest maps to a non-2xx status.
    res.status(
      result.outcome === 'published' ? HttpStatus.CREATED : HttpStatus.OK,
    );

    return result;
  }

  @Get('status')
  getStatus(@Query('limit') limit?: string) {
    const parsed = limit ? Number.parseInt(limit, 10) : undefined;

    return this.schedulerService.getStatus(
      Number.isFinite(parsed) ? parsed : undefined,
    );
  }
}
