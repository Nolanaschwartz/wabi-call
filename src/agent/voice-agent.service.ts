import { Injectable, Logger } from '@nestjs/common';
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
import { AgentConfig, loadAgentConfig, authHeader } from './agent.config';
import {
  buildWav,
  parseWav,
  resampleToMono,
  rms,
  concatInt16,
} from './audio.util';

const OUT_RATE = 48000; // assistant publishes 48kHz mono
const CHUNK = 960; // 20ms @ 48kHz, paces playback in real time

// ponytail: energy-based turn detection — a known-ceiling heuristic.
// Tune these to your room noise; upgrade to a real VAD (Silero) if it mis-triggers.
const VAD_RMS = 600; // above this = speech
const HANGOVER_MS = 800; // trailing silence that ends a turn
const MIN_TURN_MS = 400; // ignore blips shorter than this
// ponytail: require sustained speech to barge in, so brief echo of the assistant's
// own voice (open speakers) doesn't falsely interrupt it. Raise if it still self-triggers.
const BARGE_MS = 250;

interface Session {
  room: Room;
  source: AudioSource;
  messages: { role: string; content: string }[];
  busy: boolean;
  cancel: boolean; // set when the user barges in; play() stops on it
  closed: boolean;
}

@Injectable()
export class VoiceAgentService {
  private readonly log = new Logger(VoiceAgentService.name);
  private readonly sessions = new Map<string, Session>(); // roomName -> session
  private cfg: AgentConfig;

  constructor(private readonly livekit: LivekitService) {}

  async start(roomName: string): Promise<void> {
    if (this.sessions.has(roomName)) return;
    this.cfg ??= loadAgentConfig(); // lazy — only needs AI env when a call starts

    const token = await this.livekit.createToken('assistant', roomName);
    const room = new Room();
    await room.connect(process.env.LIVEKIT_URL!, token, {
      autoSubscribe: true,
      dynacast: true,
    });

    const source = new AudioSource(OUT_RATE, 1);
    const track = LocalAudioTrack.createAudioTrack('assistant', source);
    const opts = new TrackPublishOptions();
    opts.source = TrackSource.SOURCE_MICROPHONE;
    await room.localParticipant!.publishTrack(track, opts);

    const session: Session = {
      room,
      source,
      messages: [{ role: 'system', content: this.cfg.systemPrompt }],
      busy: false,
      cancel: false,
      closed: false,
    };
    this.sessions.set(roomName, session);

    room.on(RoomEvent.TrackSubscribed, (t) => {
      if (t.kind === TrackKind.KIND_AUDIO)
        void this.listen(session, t as RemoteAudioTrack);
    });
    this.log.log(`agent joined ${roomName}`);
  }

  stop(roomName: string): void {
    const s = this.sessions.get(roomName);
    if (!s) return;
    s.closed = true;
    void s.room.disconnect();
    this.sessions.delete(roomName);
    this.log.log(`agent left ${roomName}`);
  }

  // Read one remote track, detect turns, and hand each utterance to the pipeline.
  private async listen(
    session: Session,
    track: RemoteAudioTrack,
  ): Promise<void> {
    const stream = new AudioStream(track);
    let speaking = false;
    let silenceMs = 0;
    let bargeMs = 0;
    let buf: Int16Array[] = [];
    let rate = 48000;
    let ch = 1;

    for await (const frame of stream) {
      if (session.closed) break;
      rate = frame.sampleRate;
      ch = frame.channels;
      const data = frame.data as Int16Array;
      const frameMs = (data.length / ch / rate) * 1000;
      const isSpeech = rms(data) > VAD_RMS;

      // While the assistant is talking, watch for sustained speech and barge in.
      if (session.busy) {
        bargeMs = isSpeech ? bargeMs + frameMs : 0;
        if (bargeMs >= BARGE_MS) {
          this.log.log('barge-in — cutting off assistant');
          session.cancel = true; // play() stops capturing
          session.source.clearQueue(); // flush audio already queued so cutoff is instant
          bargeMs = 0;
        }
        continue; // the new turn is captured once busy clears (may clip the first ~ms)
      }

      if (isSpeech) {
        speaking = true;
        silenceMs = 0;
        buf.push(data.slice());
      } else if (speaking) {
        silenceMs += frameMs;
        buf.push(data.slice());
        if (silenceMs >= HANGOVER_MS) {
          const utt = concatInt16(buf);
          buf = [];
          speaking = false;
          silenceMs = 0;
          if ((utt.length / ch / rate) * 1000 >= MIN_TURN_MS) {
            session.busy = true;
            this.respond(session, utt, rate, ch).finally(
              () => (session.busy = false),
            );
          }
        }
      }
    }
  }

  private async respond(
    session: Session,
    utt: Int16Array,
    rate: number,
    ch: number,
  ): Promise<void> {
    session.cancel = false; // fresh turn; a barge-in during this call flips it back to true
    try {
      const text = (await this.transcribe(buildWav(utt, rate, ch))).trim();
      if (!text) return;
      this.log.log(`heard: ${text}`);

      session.messages.push({ role: 'user', content: text });
      const reply = await this.chat(session.messages);
      session.messages.push({ role: 'assistant', content: reply });
      // Keep history bounded: system + last 10 turns.
      if (session.messages.length > 11)
        session.messages.splice(1, session.messages.length - 11);
      this.log.log(`reply: ${reply}`);

      const raw = await this.synthesize(reply);
      const wav = parseWav(raw);
      const pcm = resampleToMono(wav.data, wav.rate, wav.channels, OUT_RATE);
      this.log.log(
        `tts: ${raw.length}B wav @${wav.rate}Hz/${wav.channels}ch -> ${pcm.length} samples @${OUT_RATE}Hz`,
      );
      await this.play(session, pcm);
      this.log.log(
        `played ${(pcm.length / OUT_RATE).toFixed(1)}s into LiveKit`,
      );
    } catch (e) {
      this.log.error(`pipeline failed: ${(e as Error).message}`);
    }
  }

  private async play(session: Session, pcm: Int16Array): Promise<void> {
    for (
      let i = 0;
      i < pcm.length && !session.closed && !session.cancel;
      i += CHUNK
    ) {
      // Copy each chunk into its own offset-0 buffer: AudioFrame.protoInfo() serializes
      // `data.buffer` whole, ignoring a subarray's byteOffset — a view would send frame 0 every time.
      const frame = new Int16Array(
        pcm.subarray(i, Math.min(i + CHUNK, pcm.length)),
      );
      try {
        await session.source.captureFrame(
          new AudioFrame(frame, OUT_RATE, 1, frame.length),
        );
      } catch {
        break; // source torn down mid-playback (hangup) — stop cleanly
      }
    }
  }

  // --- OpenAI-compatible calls ---

  private async transcribe(wav: Buffer): Promise<string> {
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(wav)], { type: 'audio/wav' }),
      'audio.wav',
    );
    form.append('model', this.cfg.stt.model);
    form.append('response_format', 'json');
    const res = await fetch(`${this.cfg.stt.url}/v1/audio/transcriptions`, {
      method: 'POST',
      headers: authHeader(this.cfg.stt.key),
      body: form,
    });
    if (!res.ok) throw new Error(`STT ${res.status}: ${await res.text()}`);
    return (await res.json()).text ?? '';
  }

  private async chat(
    messages: { role: string; content: string }[],
  ): Promise<string> {
    const res = await fetch(`${this.cfg.llm.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeader(this.cfg.llm.key),
      },
      body: JSON.stringify({
        model: this.cfg.llm.model,
        messages,
        temperature: 0.6,
      }),
    });
    if (!res.ok) throw new Error(`LLM ${res.status}: ${await res.text()}`);
    return (await res.json()).choices?.[0]?.message?.content ?? '';
  }

  private async synthesize(text: string): Promise<Buffer> {
    const res = await fetch(`${this.cfg.tts.url}/v1/audio/speech`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeader(this.cfg.tts.key),
      },
      body: JSON.stringify({
        model: this.cfg.tts.model,
        voice: this.cfg.tts.voice,
        input: text,
        response_format: 'wav',
      }),
    });
    if (!res.ok) throw new Error(`TTS ${res.status}: ${await res.text()}`);
    return Buffer.from(await res.arrayBuffer());
  }
}
