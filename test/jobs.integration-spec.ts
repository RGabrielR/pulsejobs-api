import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { MAX_UPLOAD_BYTES } from '../src/common/limits';
import { PrismaService } from '../src/prisma/prisma.service';

const shouldRunIntegration =
  process.env.RUN_INTEGRATION_TESTS === 'true' &&
  Boolean(process.env.DATABASE_URL);
const describeIfIntegration = shouldRunIntegration ? describe : describe.skip;

describeIfIntegration('Jobs Integration (PostgreSQL)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  const uploadDir = join(process.cwd(), 'storage');

  async function cleanupDatabase() {
    await prisma.jobResultItem.deleteMany();
    await prisma.jobAttempt.deleteMany();
    await prisma.job.deleteMany();
    await prisma.upload.deleteMany();
    await prisma.user.deleteMany();
  }

  async function waitForTerminalStatus(jobId: string, token: string) {
    const terminalStatuses = ['COMPLETED', 'FAILED', 'PARTIALLY_COMPLETED'];

    for (let i = 0; i < 30; i += 1) {
      const response = await request(app.getHttpServer())
        .get(`/jobs/${jobId}`)
        .set('Authorization', `Bearer ${token}`)
        .expect(200);

      if (terminalStatuses.includes(response.body.status)) {
        return response.body;
      }

      await new Promise((resolve) => {
        setTimeout(resolve, 250);
      });
    }

    throw new Error(
      `Job ${jobId} did not reach terminal status in expected time.`,
    );
  }

  beforeAll(async () => {
    process.env.JWT_SECRET = process.env.JWT_SECRET ?? 'integration-secret';
    process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN ?? '86400';

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    // Query defaults such as page and limit come from the DTOs, as in main.ts.
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();

    prisma = app.get(PrismaService);
  });

  beforeEach(async () => {
    await cleanupDatabase();

    const passwordHash = await bcrypt.hash('Admin123!', 10);

    await prisma.user.create({
      data: {
        email: 'admin@pulsejobs.dev',
        passwordHash,
        role: Role.ADMIN,
      },
    });
  });

  afterAll(async () => {
    await cleanupDatabase();
    await app.close();
    await rm(uploadDir, { recursive: true, force: true });
  });

  it('runs full import + retry workflow and stores attempts/results', async () => {
    const loginResponse = await request(app.getHttpServer())
      .post('/auth/login')
      .send({
        email: 'admin@pulsejobs.dev',
        password: 'Admin123!',
      })
      .expect(200);

    const token = loginResponse.body.accessToken as string;

    const csv = [
      'name,email,department,salary',
      'Alice,ALICE@EXAMPLE.COM,engineering,3000',
      ',bad-email,ops,0',
    ].join('\n');

    const importResponse = await request(app.getHttpServer())
      .post('/jobs/import')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from(csv), 'employees.csv')
      .expect(201);

    const jobId = importResponse.body.id as string;

    const firstTerminalState = await waitForTerminalStatus(jobId, token);
    expect(firstTerminalState.status).toBe('PARTIALLY_COMPLETED');
    expect(firstTerminalState.failedRows).toBe(1);
    expect(firstTerminalState.totalRows).toBe(2);

    const resultsResponse = await request(app.getHttpServer())
      .get(`/jobs/${jobId}/results`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(resultsResponse.body.total).toBe(2);
    expect(
      resultsResponse.body.items.some(
        (item: { status: string }) => item.status === 'FAILED',
      ),
    ).toBe(true);

    const firstPage = await request(app.getHttpServer())
      .get(`/jobs/${jobId}/results?page=1&limit=1`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(firstPage.body).toMatchObject({ page: 1, limit: 1, total: 2 });
    expect(firstPage.body.items).toHaveLength(1);

    await request(app.getHttpServer())
      .post(`/jobs/${jobId}/retry`)
      .set('Authorization', `Bearer ${token}`)
      .expect(201);

    const secondTerminalState = await waitForTerminalStatus(jobId, token);
    expect(['PARTIALLY_COMPLETED', 'COMPLETED']).toContain(
      secondTerminalState.status,
    );

    const summaryResponse = await request(app.getHttpServer())
      .get(`/jobs/${jobId}/download-summary`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    expect(summaryResponse.body.attempts).toBeGreaterThanOrEqual(2);
    expect(summaryResponse.body.failedRows).toBeGreaterThanOrEqual(0);
  });

  describe('demo sessions', () => {
    const startDemo = () => request(app.getHttpServer()).post('/auth/demo');

    afterEach(() => {
      delete process.env.DEMO_ENABLED;
    });

    it('is off unless DEMO_ENABLED is true', async () => {
      await startDemo().expect(404);
    });

    it('isolates visitors from each other', async () => {
      process.env.DEMO_ENABLED = 'true';
      const [first, second] = [
        (await startDemo()).body,
        (await startDemo()).body,
      ];
      expect(first.user.role).toBe('USER');

      const upload = await request(app.getHttpServer())
        .post('/jobs/import')
        .set('Authorization', `Bearer ${first.accessToken}`)
        .attach('file', Buffer.from('name,email\nAna,ana@example.com'), 'a.csv')
        .expect(201);
      await waitForTerminalStatus(upload.body.id, first.accessToken);

      await request(app.getHttpServer())
        .get(`/jobs/${upload.body.id}`)
        .set('Authorization', `Bearer ${second.accessToken}`)
        .expect(403);
    });

    it('removes expired sessions with their data, and nothing else', async () => {
      process.env.DEMO_ENABLED = 'true';
      const { accessToken, user } = (await startDemo()).body;
      const upload = await request(app.getHttpServer())
        .post('/jobs/import')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', Buffer.from('name,email\nAna,ana@example.com'), 'a.csv')
        .expect(201);
      await waitForTerminalStatus(upload.body.id, accessToken);
      const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      await prisma.user.updateMany({ data: { createdAt: longAgo } });

      await startDemo().expect(201);

      expect(
        await prisma.user.findUnique({ where: { id: user.id } }),
      ).toBeNull();
      expect(await prisma.job.count()).toBe(0);
      expect(existsSync(upload.body.upload.storagePath)).toBe(false);
      expect(await prisma.user.count({ where: { role: Role.ADMIN } })).toBe(1);
    });

    it('rejects files over the size limit', async () => {
      process.env.DEMO_ENABLED = 'true';
      const { accessToken } = (await startDemo()).body;
      await request(app.getHttpServer())
        .post('/jobs/import')
        .set('Authorization', `Bearer ${accessToken}`)
        .attach('file', Buffer.alloc(MAX_UPLOAD_BYTES + 1, 'a'), 'big.csv')
        .expect(413);
    });
  });
});
