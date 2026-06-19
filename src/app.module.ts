import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { LivekitModule } from './livekit/livekit.module';
import { DiscordModule } from './discord/discord.module';

@Module({
  imports: [LivekitModule, DiscordModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
