import { Module } from '@nestjs/common';
import { ApiTokenGuard } from './api-token.guard.js';

@Module({
  providers: [ApiTokenGuard],
  exports: [ApiTokenGuard],
})
export class CommonModule {}
