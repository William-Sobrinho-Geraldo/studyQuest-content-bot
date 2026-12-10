import { ConfigService } from '@nestjs/config';
import { AiService } from './ai.service.js';

const { generateContentMock } = vi.hoisted(() => ({
  generateContentMock: vi.fn(),
}));

vi.mock('@google/genai', () => ({
  GoogleGenAI: vi.fn(function () {
    return { models: { generateContent: generateContentMock } };
  }),
}));

/**
 * Test subclass that records (and skips) backoff delays so retry/backoff can be
 * asserted deterministically without real timers.
 */
class FastAiService extends AiService {
  readonly waitDelays: number[] = [];

  protected override async wait(delayMs: number): Promise<void> {
    this.waitDelays.push(delayMs);
  }
}

function apiError(status: number, message = `error ${status}`): Error {
  return Object.assign(new Error(message), { status });
}

function makeService(apiKey = 'test-key'): FastAiService {
  const configService = {
    get: (key: string) => (key === 'GEMINI_API_KEY' ? apiKey : undefined),
  } as unknown as ConfigService;

  return new FastAiService(configService);
}

function validText(topic = 'Foco'): string {
  return JSON.stringify({
    topic,
    mediaType: 'POST',
    caption: 'Legenda gerada',
    visualPrompt: 'prompt visual',
    headline: 'headline',
  });
}

describe('AiService', () => {
  beforeEach(() => {
    generateContentMock.mockReset();
  });

  it('returns a plan when the first model succeeds', async () => {
    const service = makeService();
    generateContentMock.mockResolvedValue({ text: validText() });

    const plan = await service.generateContentPlan(undefined, 'POST');

    expect(plan.mediaType).toBe('POST');
    expect(plan.topic).toBe('Foco');
    expect(plan.caption).toContain('Legenda gerada');
    expect(generateContentMock).toHaveBeenCalledTimes(1);
    expect(generateContentMock.mock.calls[0][0].model).toBe('gemini-3.8-flash');
  });

  it('advances to the next model on 404 without aborting', async () => {
    const service = makeService();
    generateContentMock
      .mockRejectedValueOnce(apiError(404, 'model not found'))
      .mockResolvedValueOnce({ text: validText('Foco 2') });

    const plan = await service.generateContentPlan(undefined, 'POST');

    expect(plan.topic).toBe('Foco 2');
    expect(generateContentMock).toHaveBeenCalledTimes(2);
    expect(generateContentMock.mock.calls[0][0].model).toBe('gemini-3.8-flash');
    expect(generateContentMock.mock.calls[1][0].model).toBe('gemini-flash');
  });

  it('retries on 429 with exponential backoff and jitter', async () => {
    const service = makeService();
    generateContentMock
      .mockRejectedValueOnce(apiError(429, 'rate limit'))
      .mockRejectedValueOnce(apiError(429, 'rate limit'))
      .mockResolvedValueOnce({ text: validText('Foco 3') });

    const plan = await service.generateContentPlan(undefined, 'POST');

    expect(plan.topic).toBe('Foco 3');
    expect(generateContentMock).toHaveBeenCalledTimes(3);
    expect(service.waitDelays).toHaveLength(2);
    expect(service.waitDelays[0]).toBeGreaterThanOrEqual(2_000);
    expect(service.waitDelays[0]).toBeLessThanOrEqual(2_000 + 500);
    expect(service.waitDelays[1]).toBeGreaterThanOrEqual(4_000);
    expect(service.waitDelays[1]).toBeLessThanOrEqual(4_000 + 500);
  });

  it('retries on 503 and advances to the next model after exhausting attempts', async () => {
    const service = makeService();
    generateContentMock
      .mockRejectedValueOnce(apiError(503, 'overloaded'))
      .mockRejectedValueOnce(apiError(503, 'overloaded'))
      .mockRejectedValueOnce(apiError(503, 'overloaded'))
      .mockResolvedValueOnce({ text: validText('Foco 4') });

    const plan = await service.generateContentPlan(undefined, 'POST');

    expect(plan.topic).toBe('Foco 4');
    expect(generateContentMock).toHaveBeenCalledTimes(4);
    expect(generateContentMock.mock.calls[3][0].model).toBe('gemini-flash');
  });

  it('respects Retry-After when present on 429', async () => {
    const service = makeService();
    const rateLimited = Object.assign(new Error('rate limit'), {
      status: 429,
      headers: { 'retry-after': '2' },
    });
    generateContentMock
      .mockRejectedValueOnce(rateLimited)
      .mockResolvedValueOnce({ text: validText('Foco 5') });

    const plan = await service.generateContentPlan(undefined, 'POST');

    expect(plan.topic).toBe('Foco 5');
    expect(service.waitDelays).toHaveLength(1);
    expect(service.waitDelays[0]).toBe(2_000);
  });

  it('returns a hardcoded caption when all models fail', async () => {
    const service = makeService();
    generateContentMock.mockRejectedValue(apiError(503, 'unavailable'));

    const plan = await service.generateContentPlan(undefined, 'POST');

    expect(plan.mediaType).toBe('POST');
    expect(plan.caption).toContain('📲 Baixe o StudyQuest na Google Play Store');
    expect(plan.caption).toContain('#StudyQuest');
    expect(generateContentMock).toHaveBeenCalledTimes(4 * 3);
  });

  it('rotates captions across consecutive fallbacks', async () => {
    const service = makeService();
    generateContentMock.mockRejectedValue(apiError(503, 'unavailable'));

    const first = await service.generateContentPlan(undefined, 'POST');
    const second = await service.generateContentPlan(undefined, 'POST');

    expect(first.caption).not.toBe(second.caption);
  });

  it('returns a short caption with story CTA for STORY fallback', async () => {
    const service = makeService();
    generateContentMock.mockRejectedValue(apiError(503, 'unavailable'));

    const plan = await service.generateContentPlan(undefined, 'STORY');

    expect(plan.mediaType).toBe('STORY');
    expect(plan.caption).toContain('Link na nossa bio do perfil');
    expect(plan.caption).not.toContain('#StudyQuest');
  });

  it('falls back to a hardcoded caption when GEMINI_API_KEY is missing', async () => {
    const service = makeService('');

    const plan = await service.generateContentPlan(undefined, 'POST');

    expect(plan.caption).toContain('📲 Baixe o StudyQuest na Google Play Store');
    expect(generateContentMock).not.toHaveBeenCalled();
  });
});
