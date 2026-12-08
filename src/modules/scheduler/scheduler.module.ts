import { Module } from '@nestjs/common';
import { CommonModule } from '../../common/common.module.js';
import { AiModule } from '../ai/ai.module.js';
import { InstagramModule } from '../instagram/instagram.module.js';
import { MediaModule } from '../media/media.module.js';
import { SchedulerController } from './scheduler.controller.js';
import { SchedulerService } from './scheduler.service.js';
import { SlotRegistry } from './slot-registry.service.js';

@Module({
  imports: [CommonModule, InstagramModule, AiModule, MediaModule],
  controllers: [SchedulerController],
  providers: [SchedulerService, SlotRegistry],
  exports: [SchedulerService],
})
export class SchedulerModule {}
