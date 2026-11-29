import 'reflect-metadata';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { HttpAdapterHost, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { AiModule } from '../../src/ai/ai.module';
import { AiConversationStore } from '../../src/ai/ai-conversation.store';
import { AiSecurity } from '../../src/ai/ai-security';
import { AuthGuard } from '../../src/auth/auth.guard';
import { PrismaService } from '../../src/prisma/prisma.service';
import { Prisma } from '../../src/generated/prisma/client';
import { HttpExceptionFilter } from '../../src/common/errors/http-exception.filter';

const businessId = '10000000-0000-4000-8000-000000000001';
const foreign = '10000000-0000-4000-8000-000000000002';
const conversationId = '20000000-0000-4000-8000-000000000001';
const customerId = '30000000-0000-4000-8000-000000000001';
const messageId = '40000000-0000-4000-8000-000000000001';
const faqId = '50000000-0000-4000-8000-000000000001';
const userId = '60000000-0000-4000-8000-000000000001';
const message = {
  businessId,
  conversationId,
  customerId,
  messageId,
  message: 'Synthetic policy question',
  createdAt: '2026-01-01T00:00:00.000Z',
  senderType: 'CUSTOMER' as const,
  messageType: 'TEXT' as const,
};
const settingsConfig = {
  AI_INTEGRATION_ENABLED: 'true',
  AI_BASE_URL: 'https://synthetic.example.invalid',
  AI_CONTEXT_PRIVATE_KEY: generateKeyPairSync('rsa', { modulusLength: 2048 })
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString(),
  AI_SERVICE_TOKEN: 'synthetic-outbound-credential-at-least-32-characters',
  BACKEND_SERVICE_TOKEN: 'synthetic-inbound-credential-at-least-32-characters',
};

describe('get_business_info: real signed-context endpoint, scoped services and synthetic persistence', () => {
  let app: INestApplication, security: AiSecurity, owner: string;
  let policy: Record<string, unknown>, business: Record<string, unknown>;
  let faqs: Record<string, unknown>[], hours: Record<string, unknown>[];
  let missingSettings: boolean;
  const pick = (
    row: Record<string, unknown>,
    select: Record<string, boolean>,
  ) => Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]));
  const store = { current: jest.fn() };
  const prisma = {
    user: { findUnique: jest.fn() },
    authSession: { findUnique: jest.fn() },
    businessMember: { findUnique: jest.fn() },
    business: { findUnique: jest.fn(), update: jest.fn() },
    businessSettings: { findUnique: jest.fn(), upsert: jest.fn() },
    businessFaq: { findMany: jest.fn(), update: jest.fn() },
    workingHour: { findMany: jest.fn() },
  };
  const jwt = new JwtService({
    secret: 'synthetic-owner-token-with-enough-length',
  });
  const context = (anchor = message) =>
    security.issue(
      anchor,
      JSON.stringify({
        businessId: anchor.businessId,
        customerId: anchor.customerId,
        conversationId: anchor.conversationId,
        messageId: anchor.messageId,
        message: anchor.message,
      }),
    );
  const tool = (
    args = {},
    signed = context(),
    auth = `Bearer ${settingsConfig.BACKEND_SERVICE_TOKEN}`,
  ) =>
    request(app.getHttpServer())
      .post('/internal/ai/data')
      .set('Authorization', auth)
      .set('X-AI-Context', signed)
      .send({ tool: 'get_business_info', arguments: args });
  const patch = (suffix: string, data: object) =>
    request(app.getHttpServer())
      .patch(`/businesses/${businessId}${suffix}`)
      .set('Authorization', `Bearer ${owner}`)
      .send(data);
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        AiModule,
      ],
    })
      .overrideProvider(ConfigService)
      .useValue(new ConfigService(settingsConfig))
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(AiConversationStore)
      .useValue(store)
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalGuards(
      new AuthGuard(new Reflector(), jwt, prisma as unknown as PrismaService),
    );
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost)));
    await app.init();
    security = module.get(AiSecurity);
    owner = await jwt.signAsync(
      { sub: userId, sid: userId, ver: 0 },
      { expiresIn: 900 },
    );
  });
  afterAll(() => app.close());
  beforeEach(() => {
    jest.resetAllMocks();
    missingSettings = false;
    business = {
      id: businessId,
      name: 'Synthetic public store',
      description: 'Handmade items',
      category: 'Handmade',
      phone: '201000000001',
      address: 'Synthetic address',
      logoUrl: 'https://example.invalid/logo.png',
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-01'),
      logoPublicId: 'private-provider-id',
      memberships: [{ email: 'private@example.invalid' }],
      credentials: 'private-secret',
    };
    policy = {
      businessId,
      acceptsCash: true,
      acceptsOnlinePayment: false,
      deliveryEnabled: true,
      pickupEnabled: true,
      returnPolicy: 'Return within 7 days',
      paymentNotes: 'Manual payment instructions',
      deliveryNotes: 'Cairo only; confirm other areas',
      deliveryFee: new Prisma.Decimal('35.00'),
      privateAccountSetting: 'private-secret',
    };
    faqs = [
      {
        id: faqId,
        businessId,
        question: 'Published question',
        answer: 'Published answer',
        position: 1,
        isActive: true,
        privateField: 'private-secret',
      },
      {
        id: foreign,
        businessId: foreign,
        question: 'Foreign question',
        answer: 'Foreign answer',
        position: 0,
        isActive: true,
      },
      {
        id: userId,
        businessId,
        question: 'Draft question',
        answer: 'Draft answer',
        position: 0,
        isActive: false,
      },
      {
        id: messageId,
        businessId,
        question: 'Earlier published question',
        answer: 'Earlier answer',
        position: 0,
        isActive: true,
      },
    ];
    hours = [
      {
        id: faqId,
        businessId,
        dayOfWeek: 'MONDAY',
        isOpen: true,
        opensAt: '09:00',
        closesAt: '17:00',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    prisma.user.findUnique.mockResolvedValue({ id: userId, authVersion: 0 });
    prisma.authSession.findUnique.mockResolvedValue({
      userId,
      expiresAt: new Date('2099-01-01'),
      revokedAt: null,
    });
    prisma.businessMember.findUnique.mockImplementation(async ({ where }) =>
      where.userId_businessId.businessId === businessId
        ? { role: 'OWNER', isActive: true }
        : null,
    );
    store.current.mockResolvedValue(message);
    prisma.business.findUnique.mockImplementation(async ({ where, select }) =>
      where.id === businessId ? pick(business, select) : null,
    );
    prisma.business.update.mockImplementation(async ({ data, select }) => {
      Object.assign(business, data);
      return pick(business, select);
    });
    prisma.businessSettings.findUnique.mockImplementation(
      async ({ where, select }) =>
        !missingSettings && where.businessId === businessId
          ? pick(policy, select)
          : null,
    );
    prisma.businessSettings.upsert.mockImplementation(
      async ({ where, update, select }) => {
        expect(where).toEqual({ businessId });
        Object.assign(policy, update);
        return pick(policy, select);
      },
    );
    prisma.workingHour.findMany.mockImplementation(async ({ where }) =>
      hours.filter((row) => row.businessId === where.businessId),
    );
    prisma.businessFaq.findMany.mockImplementation(async ({ where, select }) =>
      faqs
        .filter(
          (row) =>
            row.businessId === where.businessId &&
            row.isActive === where.isActive,
        )
        .sort(
          (a, b) =>
            Number(a.position) - Number(b.position) ||
            String(a.id).localeCompare(String(b.id)),
        )
        .map((row) => pick(row, select)),
    );
    prisma.businessFaq.update.mockImplementation(async ({ where, data }) => {
      const row = faqs.find(
        (row) => row.id === where.id && row.businessId === where.businessId,
      )!;
      Object.assign(
        row,
        Object.fromEntries(
          Object.entries(data).filter(([, value]) => value !== undefined),
        ),
      );
      return row;
    });
  });
  it('returns the complete customer-facing aggregate and excludes inactive/foreign/private data', async () => {
    const result = await tool().expect(200);
    expect(result.body.data).toMatchObject({
      business: {
        name: business.name,
        description: business.description,
        logoUrl: business.logoUrl,
      },
      settings: {
        returnPolicy: policy.returnPolicy,
        paymentNotes: policy.paymentNotes,
        deliveryNotes: policy.deliveryNotes,
        deliveryFee: '35.00',
      },
      workingHours: hours,
      faqs: [{ id: messageId }, { id: faqId }],
    });
    expect(Object.keys(result.body.data).sort()).toEqual([
      'business',
      'faqs',
      'settings',
      'workingHours',
    ]);
    expect(Object.keys(result.body.data.faqs[0]).sort()).toEqual([
      'answer',
      'id',
      'position',
      'question',
    ]);
    expect(JSON.stringify(result.body)).not.toMatch(
      /private-secret|private-provider-id|private@example|Foreign answer|Draft answer|BACKEND_SERVICE_TOKEN|AI_CONTEXT_PRIVATE_KEY/,
    );
    expect(prisma.businessFaq.findMany).toHaveBeenCalledWith({
      where: { businessId, isActive: true },
      select: { id: true, question: true, answer: true, position: true },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
  });
  it('reflects owner profile/settings/FAQ changes in subsequent signed tool calls without caching', async () => {
    await tool().expect(200);
    await patch('', {
      name: 'Updated public name',
      description: 'Updated public description',
    }).expect(200);
    await patch('/settings', {
      returnPolicy: '14 days, owner supplied',
      deliveryFee: '0',
      paymentNotes: null,
    }).expect(200);
    await patch(`/faqs/${faqId}`, {
      answer: 'Updated published answer',
    }).expect(200);
    hours[0].closesAt = '18:00';
    const result = await tool().expect(200);
    expect(result.body.data.business.name).toBe('Updated public name');
    expect(result.body.data.settings).toMatchObject({
      returnPolicy: '14 days, owner supplied',
      deliveryFee: '0.00',
      paymentNotes: null,
    });
    expect(
      result.body.data.faqs.find((row: { id: string }) => row.id === faqId)
        .answer,
    ).toBe('Updated published answer');
    expect(result.body.data.workingHours[0].closesAt).toBe('18:00');
    await patch(`/faqs/${faqId}`, { isActive: false }).expect(200);
    expect((await tool().expect(200)).body.data.faqs).toHaveLength(1);
  });
  it('preserves unspecified/null policies and zero fee without inferring defaults', async () => {
    policy.returnPolicy = null;
    policy.paymentNotes = '';
    policy.deliveryNotes = null;
    policy.deliveryFee = null;
    expect((await tool().expect(200)).body.data.settings).toMatchObject({
      returnPolicy: null,
      paymentNotes: '',
      deliveryNotes: null,
      deliveryFee: null,
    });
    policy.deliveryFee = new Prisma.Decimal(0);
    expect((await tool().expect(200)).body.data.settings.deliveryFee).toBe(
      '0.00',
    );
  });
  it('preserves existing defaults for absent settings and empty hours/FAQs', async () => {
    missingSettings = true;
    hours = [];
    faqs = [];
    expect((await tool().expect(200)).body.data).toMatchObject({
      settings: {
        acceptsCash: true,
        acceptsOnlinePayment: false,
        deliveryEnabled: false,
        pickupEnabled: true,
        returnPolicy: null,
        paymentNotes: null,
        deliveryNotes: null,
        deliveryFee: null,
      },
      workingHours: [],
      faqs: [],
    });
  });
  it('rejects missing credentials and tampered/foreign signed context before reading public data', async () => {
    await tool({}, context(), 'Bearer invalid').expect(401);
    await tool({}, context() + 'tampered').expect(401);
    await tool({}, context({ ...message, businessId: foreign })).expect(401);
    expect(prisma.business.findUnique).not.toHaveBeenCalled();
    expect(prisma.businessFaq.findMany).not.toHaveBeenCalled();
  });
  it.each([
    { businessId: foreign },
    { limit: 1 },
    { url: 'https://example.invalid' },
  ])(
    'does not allow context scope or arguments to be overridden (%j)',
    async (args) => {
      await tool(args).expect(400);
      expect(prisma.business.findUnique).not.toHaveBeenCalled();
    },
  );
  it('retains the response size ceiling instead of silently truncating published FAQs', async () => {
    faqs = Array.from({ length: 50 }, (_, i) => ({
      id: String(i),
      businessId,
      question: 'Published',
      answer: 'x'.repeat(3000),
      position: i,
      isActive: true,
    }));
    const result = await tool().expect(503);
    expect(result.body.code).toBe('HTTP_ERROR');
  });
});
