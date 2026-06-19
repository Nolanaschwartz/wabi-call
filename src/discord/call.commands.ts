import { Injectable } from '@nestjs/common';
import { Context, SlashCommand, SlashCommandContext } from 'necord';
import { GuildMember } from 'discord.js';
import { DiscordBridge } from './bridge.service';

@Injectable()
export class CallCommands {
  constructor(private readonly bridge: DiscordBridge) {}

  @SlashCommand({ name: 'call', description: 'Bot joins your voice channel and bridges it to LiveKit' })
  async onCall(@Context() [interaction]: SlashCommandContext) {
    const channel = (interaction.member as GuildMember)?.voice?.channel;
    if (!channel) {
      return interaction.reply({ content: 'Join a voice channel first.', ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    try {
      const room = await this.bridge.start(channel);
      return interaction.editReply(`📞 Connected — bridging this channel to LiveKit room \`${room}\`.`);
    } catch (e) {
      return interaction.editReply(`Failed to connect: ${(e as Error).message}`);
    }
  }

  @SlashCommand({ name: 'hangup', description: 'Disconnect the bot from voice' })
  async onHangup(@Context() [interaction]: SlashCommandContext) {
    this.bridge.stop((interaction.member as GuildMember).guild.id);
    return interaction.reply({ content: '👋 Hung up.', ephemeral: true });
  }
}
