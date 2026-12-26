import { Controller, Get, HttpStatus, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Response } from 'express';
import { Public } from '../common/auth/decorators';
import { PrismaService } from '../prisma/prisma.service';

/**
 * `GET /health` checks the database too; `GET /health/live` only says the API is
 * up. Render's health check and uptime monitors use /health/live, because they
 * call it every few seconds or minutes and a database query each time would stop
 * the database from ever pausing (D-47).
 */
@ApiTags('Health')
@Public()
@SkipThrottle()
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Get()
  async check(@Res({ passthrough: true }) res: Response) {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { status: 'ok', database: 'ok' };
    } catch {
      res.status(HttpStatus.SERVICE_UNAVAILABLE);
      return { status: 'degraded', database: 'unreachable' };
    }
  }

  @Get('live')
  live() {
    return { status: 'ok' };
  }
}
