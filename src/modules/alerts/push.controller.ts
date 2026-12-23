import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { IsString, Length, MaxLength, ValidateNested } from 'class-validator';
import { Request } from 'express';
import { CurrentUser } from '../../common/auth/decorators';
import { RequestUser } from '../../common/auth/request-user';
import { LIMITS } from '../../common/throttle/limits';
import { clientContext, deviceOf } from '../auth/device';
import { PushService } from './push.service';

export class PushKeysDto {
  @IsString()
  @Length(16, 200)
  p256dh: string;

  @IsString()
  @Length(8, 100)
  auth: string;
}

/** The browser's PushSubscription, as `subscription.toJSON()` gives it (without expirationTime). */
export class PushSubscriptionDto {
  @IsString()
  @MaxLength(1000)
  endpoint: string;

  @ValidateNested()
  @Type(() => PushKeysDto)
  keys: PushKeysDto;
}

export class PushUnsubscribeDto {
  @IsString()
  @MaxLength(1000)
  endpoint: string;
}

/** Push alerts on the patient's own browsers and installed apps (D-45). */
@ApiTags('Account')
@ApiBearerAuth()
@Controller('me/push')
export class PushController {
  constructor(private readonly push: PushService) {}

  /** The VAPID public key for pushManager.subscribe; `null` while push alerts are switched off on the server. */
  @Get()
  key(): { publicKey: string | null } {
    return { publicKey: this.push.publicKey };
  }

  /** Saves this browser's subscription (204). 400 for an address that isn't a known browser push service. */
  @Post('subscriptions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(LIMITS.push)
  async subscribe(@CurrentUser() me: RequestUser, @Body() dto: PushSubscriptionDto, @Req() req: Request): Promise<void> {
    await this.push.subscribe(me.id, { endpoint: dto.endpoint, ...dto.keys }, deviceOf(clientContext(req)).deviceName);
  }

  /** Stops alerts on this browser (204, also when it wasn't subscribed). */
  @Post('unsubscribe')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle(LIMITS.push)
  async unsubscribe(@CurrentUser() me: RequestUser, @Body() dto: PushUnsubscribeDto): Promise<void> {
    await this.push.unsubscribe(me.id, dto.endpoint);
  }
}
