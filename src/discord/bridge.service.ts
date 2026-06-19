import { Injectable, Logger } from '@nestjs/common';
import {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  StreamType,
  EndBehaviorType,
} from '@discordjs/voice';
import { VoiceBasedChannel } from 'discord.js';
import { Readable } from 'node:stream';
import * as prism from 'prism-media';
import {
  Room,
  RoomEvent,
  AudioSource,
  AudioStream,
  AudioFrame,
  LocalAudioTrack,
  TrackPublishOptions,
  TrackSource,
  TrackKind,
  RemoteAudioTrack,
} from '@livekit/rtc-node';
import { LivekitService } from '../livekit/livekit.service';

// Discord voice is always 48kHz stereo s16le; we run LiveKit at the same rate so no resampling.
const RATE = 48000;
const CHANNELS = 2;
const FRAME_SAMPLES = 960; // 20ms @ 48kHz

@Injectable()
export class DiscordBridge {
  private readonly log = new Logger(DiscordBridge.name);
  private readonly sessions = new Map<string, () => void>(); // guildId -> cleanup

  constructor(private readonly livekit: LivekitService) {}

  async start(channel: VoiceBasedChannel): Promise<string> {
    const guildId = channel.guild.id;
    this.stop(guildId); // ponytail: one bridge per guild; restart replaces it

    const roomName = `discord-${guildId}`;

    // --- LiveKit: connect and publish the Discord audio as a mic track ---
    const token = await this.livekit.createToken('discord-bridge', roomName);
    const room = new Room();
    await room.connect(process.env.LIVEKIT_URL!, token, { autoSubscribe: true, dynacast: true });

    const source = new AudioSource(RATE, CHANNELS);
    const track = LocalAudioTrack.createAudioTrack('discord', source);
    const pubOpts = new TrackPublishOptions();
    pubOpts.source = TrackSource.SOURCE_MICROPHONE;
    await room.localParticipant!.publishTrack(track, pubOpts);

    // --- Discord: join the voice channel ---
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false, // must hear to forward audio
    });

    // Discord -> LiveKit: decode each speaker's Opus to PCM, push frames into the mic source.
    connection.receiver.speaking.on('start', (userId) => {
      const opus = connection.receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 },
      });
      const decoder = new prism.opus.Decoder({ rate: RATE, channels: CHANNELS, frameSize: FRAME_SAMPLES });
      opus.pipe(decoder);
      decoder.on('data', (pcm: Buffer) => {
        const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
        source.captureFrame(new AudioFrame(samples, RATE, CHANNELS, samples.length / CHANNELS));
      });
      decoder.on('error', (e) => this.log.warn(`decoder: ${e.message}`));
    });

    // LiveKit -> Discord: feed remote participant PCM into one raw stream the player drains.
    const pcmOut = new Readable({ read() {} });
    const player = createAudioPlayer();
    player.play(createAudioResource(pcmOut, { inputType: StreamType.Raw }));
    connection.subscribe(player);

    room.on(RoomEvent.TrackSubscribed, (t) => {
      if (t.kind !== TrackKind.KIND_AUDIO) return;
      const stream = new AudioStream(t as RemoteAudioTrack, RATE, CHANNELS);
      // ponytail: each remote track streamed unmixed — fine for 1:1, garbles if >1 speaks at once.
      // Upgrade path: sum Int16 frames into a mix buffer keyed by timestamp before push.
      void (async () => {
        for await (const frame of stream) {
          pcmOut.push(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength));
        }
      })().catch((e) => this.log.warn(`livekit stream: ${e.message}`));
    });

    this.log.log(`bridge up: #${channel.name} <-> LiveKit ${roomName}`);
    this.sessions.set(guildId, () => {
      try {
        connection.destroy();
      } catch {}
      pcmOut.push(null);
      void room.disconnect();
    });
    return roomName;
  }

  stop(guildId: string) {
    const cleanup = this.sessions.get(guildId);
    if (cleanup) {
      cleanup();
      this.sessions.delete(guildId);
      this.log.log(`bridge down: guild ${guildId}`);
    }
  }
}
