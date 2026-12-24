import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

const DEMO_EMAIL_DOMAIN = '@demo.pulsejobs.invalid';
const SESSION_SECONDS = 60 * 60;
/** Longer than a session, so data is never removed under an active visitor. */
const RETENTION_MS = 2 * SESSION_SECONDS * 1000;
/** Not a valid bcrypt hash: no password can ever match it. */
const NO_PASSWORD = '!';

@Injectable()
export class DemoService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
    private readonly configService: ConfigService,
  ) {}

  /** Gives each visitor a private, short-lived account, so there are no shared credentials. */
  async startSession() {
    if (this.configService.get<string>('DEMO_ENABLED') !== 'true') {
      throw new NotFoundException('The demo is not enabled.');
    }

    await this.removeExpiredSessions();

    const user = await this.prisma.user.create({
      data: {
        email: `${randomUUID()}${DEMO_EMAIL_DOMAIN}`,
        passwordHash: NO_PASSWORD,
        role: Role.USER,
      },
    });
    return this.authService.issueToken(user, SESSION_SECONDS);
  }

  private async removeExpiredSessions(): Promise<void> {
    const expired = {
      email: { endsWith: DEMO_EMAIL_DOMAIN },
      createdAt: { lt: new Date(Date.now() - RETENTION_MS) },
    };
    const uploads = await this.prisma.upload.findMany({
      where: { uploadedBy: expired },
      select: { storagePath: true },
    });

    // Attempts and row results go with their job (onDelete: Cascade).
    await this.prisma.$transaction([
      this.prisma.job.deleteMany({ where: { uploadedBy: expired } }),
      this.prisma.upload.deleteMany({ where: { uploadedBy: expired } }),
      this.prisma.user.deleteMany({ where: expired }),
    ]);
    await Promise.all(
      uploads.map(({ storagePath }) => rm(storagePath, { force: true })),
    );
  }
}
