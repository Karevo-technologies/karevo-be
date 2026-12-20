import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { configureApp } from './app.setup';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  const { config, isProd } = configureApp(app);
  app.enableShutdownHooks();

  if (!isProd) {
    const doc = new DocumentBuilder()
      .setTitle('Karevo Users API')
      .setDescription('Backend for the Karevo users dashboard. Stubbed endpoints return 501 NOT_IMPLEMENTED.')
      .setVersion('1')
      .addBearerAuth()
      .build();
    SwaggerModule.setup('api/docs', app, SwaggerModule.createDocument(app, doc));
  }

  const server = await app.listen(config.get('PORT', { infer: true }));
  // Proxies in front of us reuse idle connections. Node closes them after 5 seconds,
  // and a request sent at that moment fails, so outlast the proxy instead.
  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 125_000;
}

void bootstrap();
