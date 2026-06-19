import { Module } from '@nestjs/common';
import { NecordModule } from 'necord';
import { GatewayIntentBits } from 'discord.js';
import { LivekitModule } from '../livekit/livekit.module';
import { AgentModule } from '../agent/agent.module';
import { CallCommands } from './call.commands';
import { DiscordBridge } from './bridge.service';

@Module({
  imports: [
    // forRootAsync so the token is read at runtime (after main.ts loads .env), not at import time.
    NecordModule.forRootAsync({
      useFactory: () => ({
        token: process.env.DISCORD_TOKEN!,
        // GuildVoiceStates is required to see which channel you're in and to join voice.
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
        // Dev guild registers /call instantly; global commands take ~1h to propagate.
        development: process.env.DISCORD_DEV_GUILD
          ? [process.env.DISCORD_DEV_GUILD]
          : undefined,
      }),
    }),
    LivekitModule,
    AgentModule,
  ],
  providers: [CallCommands, DiscordBridge],
})
export class DiscordModule {}
