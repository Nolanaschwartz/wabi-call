import { NestFactory } from '@nestjs/core';
import { existsSync } from 'node:fs';
import { AppModule } from './app.module';

async function bootstrap() {
  if (existsSync('.env')) process.loadEnvFile('.env'); // native env loader (Node 20.12+)
  const app = await NestFactory.create(AppModule);
  app.enableCors(); // LAN clients hit this from other origins
  await app.listen(3000, '0.0.0.0'); // bind all interfaces so the LAN can reach it
}
bootstrap();
