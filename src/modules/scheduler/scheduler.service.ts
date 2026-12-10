import {
  BadRequestException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { CronJob } from 'cron';
import { ensurePlayStoreCta } from '../../common/caption-cta.js';
import { AiService, type ContentMediaType } from '../ai/ai.service.js';
import { InstagramService } from '../instagram/instagram.service.js';
import {
  MediaService,
  type ContentAssetKind,
  type ContentAssetType,
} from '../media/media.service.js';
import {
  SLOT_DEFINITIONS,
  buildManualSlotKey,
  buildSlotKey,
  getSlotDefinition,
  resolveSlotName,
  toCronExpression,
  type ScheduledPublicationType,
} from './slot-key.js';
import { SlotRegistry, type SlotRecord } from './slot-registry.service.js';

export type PublishedMediaType = 'POST' | 'REELS' | 'STORY';
export type SchedulerTriggerOutcome = 'published' | 'skipped';

export interface SchedulerTriggerResponse {
  outcome: SchedulerTriggerOutcome;
  reason?: 'already_published' | 'in_progress';
  slot: string;
  type: PublishedMediaType;
  mediaId?: string;
  publishedAt?: string;
  durationMs?: number;
}

interface ScheduledPublicationContent {
  topic: string;
  imageUrl?: string;
  videoUrl?: string;
  caption: string;
}

interface PublishResult {
  mediaType: PublishedMediaType;
  topic: string;
  caption: string;
  mediaId: string;
  publishedAt: string;
}

const DEFAULT_POST_CAPTION =
  'Bora estudar? 🚀 O StudyQuest transforma sua rotina de estudos em uma aventura gamificada. #StudyQuest #Estudos #Pomodoro';
const DEFAULT_REELS_CAPTION =
  'Novo vídeo no ar! 🎬 Veja como o StudyQuest pode turbinar seus estudos. #StudyQuest #Reels #Produtividade';
const DEFAULT_STORY_CAPTION =
  'Hora de estudar! 📚 Abra o StudyQuest e mantenha o foco. #StudyQuest #Stories';

const CRON_TIME_ZONE = 'America/Sao_Paulo';

interface CronJobDefinition {
  name: string;
  type: ScheduledPublicationType;
  label: string;
  schedule: string;
  expression: string;
}

type RegisteredCronJob = ReturnType<SchedulerRegistry['getCronJob']>;

const CRON_JOBS: Record<string, CronJobDefinition> = SLOT_DEFINITIONS.reduce(
  (acc, slot) => {
    acc[slot.key] = {
      name: slot.name,
      type: slot.type,
      label: slot.label,
      schedule: slot.time,
      expression: toCronExpression(slot.time),
    };

    return acc;
  },
  {} as Record<string, CronJobDefinition>,
);

const CRON_JOB_DEFINITIONS: readonly CronJobDefinition[] =
  Object.values(CRON_JOBS);

class StageError extends Error {
  readonly stage: string;
  readonly originalError: unknown;

  constructor(stage: string, originalError: unknown) {
    super(originalError instanceof Error ? originalError.message : String(originalError));
    this.name = 'StageError';
    this.stage = stage;
    this.originalError = originalError;
  }
}

/**
 * Failure surfaced by the HTTP trigger endpoint when a publication fails. It
 * maps to HTTP 503 with the failing stage and the underlying error detail, so
 * the external scheduler (cron-job.org) can record a real failure instead of a
 * false-positive 201.
 */
export class PublicationFailedException extends ServiceUnavailableException {
  readonly stage: string;
  readonly originalError: unknown;

  constructor(stage: string, originalError: unknown) {
    super({
      message: `Publicação falhou no estágio "${stage}".`,
      stage,
      detail:
        originalError instanceof Error
          ? originalError.message
          : String(originalError),
    });
    this.stage = stage;
    this.originalError = originalError;
  }
}

@Injectable()
export class SchedulerService
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(SchedulerService.name);

  constructor(
    private readonly instagramService: InstagramService,
    private readonly aiService: AiService,
    private readonly mediaService: MediaService,
    private readonly schedulerRegistry: SchedulerRegistry,
    private readonly slotRegistry: SlotRegistry,
  ) {}

  onApplicationBootstrap(): void {
    if (this.internalCronEnabled) {
      this.registerInternalCronJobs();
    }

    const registeredJobs = this.schedulerRegistry.getCronJobs();

    this.logger.log(
      [
        `🗓️ [SCHEDULER:BOOT] startedAt=${this.formatSaoPauloDate(new Date())}`,
        `   node=${process.version} pid=${process.pid} env=${process.env.NODE_ENV ?? 'development'}`,
        `   renderService=${process.env.RENDER_SERVICE_NAME ?? 'n/a'} renderCommit=${process.env.RENDER_GIT_COMMIT ?? 'n/a'}`,
        `   Cron interno: ${this.internalCronEnabled ? 'HABILITADO (ENABLE_INTERNAL_CRON=true)' : 'DESABILITADO — disparo oficial via POST /scheduler/trigger/:type (cron-job.org)'}`,
        '   Agendamentos:',
        ...CRON_JOB_DEFINITIONS.map((job) => {
          const nextRun = this.getNextRun(registeredJobs.get(job.name));

          return `   • ${job.schedule} ${CRON_TIME_ZONE} — ${job.label} (job=${job.name}, next=${nextRun})`;
        }),
        '   • Reels: somente via trigger manual',
      ].join('\n'),
    );

    if (!process.env.SCHEDULER_TRIGGER_TOKEN?.trim()) {
      this.logger.warn(
        '[SCHEDULER] SCHEDULER_TRIGGER_TOKEN não definido; POST /scheduler/trigger/:type está sem autenticação.',
      );
    }
  }

  onApplicationShutdown(): void {
    const registeredJobs = this.schedulerRegistry.getCronJobs();
    let stoppedJobs = 0;

    this.logger.log(
      `🛑 [SCHEDULER:SHUTDOWN] at=${this.formatSaoPauloDate(new Date())} — interrompendo cron jobs em memória (spin down/deploy).`,
    );

    for (const job of CRON_JOB_DEFINITIONS) {
      if (!registeredJobs.has(job.name)) {
        continue;
      }

      this.schedulerRegistry.deleteCronJob(job.name);
      stoppedJobs += 1;
    }

    this.logger.log(
      `🛑 [SCHEDULER:SHUTDOWN] ${stoppedJobs} cron job(s) removido(s).`,
    );
  }

  /**
   * Internal @Cron jobs are opt-in. They are disabled by default because they
   * collide with the external cron-job.org trigger on the same idempotency slot
   * keys (both fire at the same "HH:mm" in America/Sao_Paulo) and their errors
   * are otherwise swallowed silently. Enable with ENABLE_INTERNAL_CRON=true and
   * remove the equivalent cron-job.org jobs.
   */
  private get internalCronEnabled(): boolean {
    return process.env.ENABLE_INTERNAL_CRON?.trim().toLowerCase() === 'true';
  }

  private registerInternalCronJobs(): void {
    for (const job of CRON_JOB_DEFINITIONS) {
      const cronJob = CronJob.from({
        cronTime: job.expression,
        onTick: () => {
          void this.runScheduledPublication(job);
        },
        start: true,
        timeZone: CRON_TIME_ZONE,
        name: job.name,
        unrefTimeout: true,
      });

      this.schedulerRegistry.addCronJob(job.name, cronJob);
    }
  }

  /**
   * Manual/external trigger entrypoint. `explicitSlot` is one of the slot
   * names (e.g. "post-lunch") and pins the idempotency key to that slot.
   */
  async triggerManualPublish(
    type: ScheduledPublicationType | string,
    explicitSlot?: string,
  ): Promise<SchedulerTriggerResponse> {
    const publicationType = this.normalizeType(type);

    if (explicitSlot) {
      const slot = getSlotDefinition(explicitSlot);

      if (!slot || slot.type !== publicationType) {
        throw new BadRequestException(
          `Slot "${explicitSlot}" is not valid for type "${publicationType}".`,
        );
      }

      return this.runSlotIfNeeded(
        slot.name,
        publicationType,
        buildSlotKey(slot.name),
        'manual',
      );
    }

    const slotName = resolveSlotName(publicationType);
    const slotKey = slotName
      ? buildSlotKey(slotName)
      : buildManualSlotKey(publicationType);

    return this.runSlotIfNeeded(
      slotName ?? 'manual',
      publicationType,
      slotKey,
      'manual',
    );
  }

  getStatus(limit?: number): {
    history: SlotRecord[];
    completed: number;
    inFlight: number;
  } {
    return {
      history: this.slotRegistry.getHistory(limit),
      completed: this.slotRegistry.getCompletedCount(),
      inFlight: this.slotRegistry.getInFlightCount(),
    };
  }

  private async runScheduledPublication(
    job: CronJobDefinition,
  ): Promise<void> {
    try {
      await this.runSlotIfNeeded(
        job.name,
        job.type,
        buildSlotKey(job.name),
        'cron',
      );
    } catch {
      // The failure is already logged inside runSlotIfNeeded. Cron handlers
      // must never surface errors as unhandled rejections.
    }
  }

  private async runSlotIfNeeded(
    slotName: string,
    type: ScheduledPublicationType,
    slotKey: string,
    source: 'cron' | 'manual',
  ): Promise<SchedulerTriggerResponse> {
    const startedAt = new Date();
    const startedAtMs = Date.now();
    const mediaType = this.toPublishedMediaType(type);

    if (this.slotRegistry.isCompleted(slotKey)) {
      this.slotRegistry.record({
        slotKey,
        slotName,
        type: mediaType,
        outcome: 'skipped:already',
        startedAt: startedAt.toISOString(),
        finishedAt: startedAt.toISOString(),
      });
      this.logger.log(
        `⏭️ [SLOT] skipped slot=${slotName} key=${slotKey} reason=already_published`,
      );

      return {
        outcome: 'skipped',
        reason: 'already_published',
        slot: slotName,
        type: mediaType,
      };
    }

    if (!this.slotRegistry.acquire(slotKey)) {
      this.slotRegistry.record({
        slotKey,
        slotName,
        type: mediaType,
        outcome: 'skipped:in_progress',
        startedAt: startedAt.toISOString(),
        finishedAt: startedAt.toISOString(),
      });
      this.logger.warn(
        `⏳ [SLOT] skipped slot=${slotName} key=${slotKey} reason=in_progress`,
      );

      return {
        outcome: 'skipped',
        reason: 'in_progress',
        slot: slotName,
        type: mediaType,
      };
    }

    try {
      this.logger.log(
        `🚀 [SLOT] start slot=${slotName} type=${mediaType} source=${source} key=${slotKey}`,
      );

      const result = await this.publish(type, slotName);
      const finishedAt = new Date();
      const durationMs = Date.now() - startedAtMs;

      this.slotRegistry.markCompleted({
        slotKey,
        slotName,
        type: mediaType,
        outcome: 'published',
        mediaId: result.mediaId,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs,
      });

      this.logger.log(
        `✅ [SLOT] published slot=${slotName} type=${mediaType} mediaId=${result.mediaId} topic="${result.topic}" durationMs=${durationMs}`,
      );

      return {
        outcome: 'published',
        slot: slotName,
        type: mediaType,
        mediaId: result.mediaId,
        publishedAt: result.publishedAt,
        durationMs,
      };
    } catch (error) {
      const stage = error instanceof StageError ? error.stage : 'unknown';
      const message = error instanceof Error ? error.message : String(error);

      this.slotRegistry.record({
        slotKey,
        slotName,
        type: mediaType,
        outcome: 'failed',
        errorStage: stage,
        message,
        startedAt: startedAt.toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: Date.now() - startedAtMs,
      });

      this.logger.error(
        `❌ [SLOT] failed slot=${slotName} type=${mediaType} stage=${stage} message="${message}"`,
      );

      throw new PublicationFailedException(
        stage,
        error instanceof StageError ? error.originalError : error,
      );
    } finally {
      this.slotRegistry.release(slotKey);
    }
  }

  private async publish(
    type: ScheduledPublicationType,
    slotName?: string,
  ): Promise<PublishResult> {
    return this.withStage('gemini', async () => {
      const plan = await this.aiService.generateContentPlan(
        undefined,
        this.toContentMediaType(type),
      );
      const topic = plan.topic?.trim() || 'Conteúdo StudyQuest';
      const caption = ensurePlayStoreCta(
        plan.caption?.trim() || this.getDefaultCaption(type),
        this.toContentMediaType(type),
        process.env.PLAYSTORE_APP_URL,
      );

      return this.withStage('media', async () => {
        const assetType = this.toContentAssetType(type);
        const assetKind = this.toContentAssetKind(type);
        const asset = await this.mediaService.selectContentAsset(
          assetType,
          assetKind,
        );

        const content: ScheduledPublicationContent =
          type === 'reels'
            ? { topic, caption, videoUrl: asset.publicUrl }
            : { topic, caption, imageUrl: asset.publicUrl };

        let instagramSucceeded = false;

        try {
          const mediaId = await this.withStage('instagram', () =>
            this.publishToInstagram(type, content),
          );
          instagramSucceeded = true;

          await this.withStage('media.commit', () =>
            this.mediaService.commitContentAsset(
              assetType,
              asset.sourceFileName,
              slotName,
              mediaId,
            ),
          );

          return {
            mediaType: this.toPublishedMediaType(type),
            topic,
            caption,
            mediaId,
            publishedAt: new Date().toISOString(),
          };
        } catch (error) {
          // Only release the asset when the Instagram publication itself failed
          // (the asset was not consumed). If the failure happened after a
          // successful publish (media.commit), the asset is already live and
          // must stay reserved/marked so it is never re-selected.
          if (!instagramSucceeded) {
            await this.mediaService
              .releaseContentAsset(assetType, asset.sourceFileName)
              .catch(() => undefined);
          }

          throw error;
        }
      });
    });
  }

  private async publishToInstagram(
    type: ScheduledPublicationType,
    content: ScheduledPublicationContent,
  ): Promise<string> {
    switch (type) {
      case 'post':
        return this.instagramService.publishPhoto(
          content.imageUrl as string,
          content.caption,
        );
      case 'reels':
        return this.instagramService.publishReels(
          content.videoUrl as string,
          content.caption,
        );
      case 'stories':
        return this.instagramService.publishStory(
          content.imageUrl as string,
          content.caption,
        );
    }
  }

  private async withStage<T>(
    stage: string,
    task: () => Promise<T>,
  ): Promise<T> {
    try {
      return await task();
    } catch (error) {
      if (error instanceof StageError) {
        throw error;
      }

      throw new StageError(stage, error);
    }
  }

  private toContentAssetType(
    type: ScheduledPublicationType,
  ): ContentAssetType {
    switch (type) {
      case 'post':
        return 'posts';
      case 'reels':
        return 'reels';
      case 'stories':
        return 'stories';
    }
  }

  private toContentAssetKind(
    type: ScheduledPublicationType,
  ): ContentAssetKind {
    return type === 'reels' ? 'video' : 'image';
  }

  private getDefaultCaption(type: ScheduledPublicationType): string {
    switch (type) {
      case 'post':
        return (
          process.env.SCHEDULER_POST_CAPTION?.trim() || DEFAULT_POST_CAPTION
        );
      case 'reels':
        return (
          process.env.SCHEDULER_REELS_CAPTION?.trim() || DEFAULT_REELS_CAPTION
        );
      case 'stories':
        return (
          process.env.SCHEDULER_STORY_CAPTION?.trim() || DEFAULT_STORY_CAPTION
        );
    }
  }

  private toContentMediaType(type: ScheduledPublicationType): ContentMediaType {
    switch (type) {
      case 'post':
        return 'POST';
      case 'reels':
        return 'REELS';
      case 'stories':
        return 'STORY';
    }
  }

  private toPublishedMediaType(
    type: ScheduledPublicationType,
  ): PublishedMediaType {
    switch (type) {
      case 'post':
        return 'POST';
      case 'reels':
        return 'REELS';
      case 'stories':
        return 'STORY';
    }
  }

  private normalizeType(
    type: ScheduledPublicationType | string,
  ): ScheduledPublicationType {
    const normalized = String(type).trim().toLowerCase();

    switch (normalized) {
      case 'post':
      case 'feed':
        return 'post';
      case 'reel':
      case 'reels':
        return 'reels';
      case 'story':
      case 'stories':
        return 'stories';
      default:
        throw new BadRequestException(
          `Unsupported publication type: ${type}. Use post, reels or stories.`,
        );
    }
  }

  private getNextRun(job: RegisteredCronJob | undefined): string {
    if (!job) {
      return 'n/a';
    }

    try {
      return job.nextDate().toISO() ?? 'n/a';
    } catch {
      return 'n/a';
    }
  }

  private formatSaoPauloDate(date: Date): string {
    const localTime = new Intl.DateTimeFormat('pt-BR', {
      timeZone: CRON_TIME_ZONE,
      dateStyle: 'short',
      timeStyle: 'medium',
    }).format(date);

    return `${date.toISOString()} (${localTime} ${CRON_TIME_ZONE})`;
  }
}
