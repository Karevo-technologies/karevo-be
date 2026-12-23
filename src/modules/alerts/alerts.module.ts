import { Global, Module } from '@nestjs/common';
import { AlertsService } from './alerts.service';
import { PushController } from './push.controller';
import { PushService } from './push.service';

/** Email and push alerts for patients (D-45). Global: sign-in and organisation requests both raise them. */
@Global()
@Module({
  controllers: [PushController],
  providers: [AlertsService, PushService],
  exports: [AlertsService, PushService],
})
export class AlertsModule {}
