import { buildWav, parseWav, resampleToMono, concatInt16 } from './audio.util';

describe('audio.util', () => {
  it('round-trips PCM through a WAV container', () => {
    const pcm = Int16Array.from([0, 1000, -1000, 32000, -32000]);
    const { data, rate, channels } = parseWav(buildWav(pcm, 24000, 1));
    expect(rate).toBe(24000);
    expect(channels).toBe(1);
    expect(Array.from(data)).toEqual(Array.from(pcm));
  });

  it('resamples to the target rate and downmixes to mono', () => {
    // 4 stereo frames @ 48k -> mono @ 24k should halve the sample count.
    const stereo = Int16Array.from([10, 10, 20, 20, 30, 30, 40, 40]);
    const out = resampleToMono(stereo, 48000, 2, 24000);
    expect(out.length).toBe(2); // 4 mono samples * (24000/48000)
  });

  it('concats chunks in order', () => {
    const out = concatInt16([Int16Array.from([1, 2]), Int16Array.from([3])]);
    expect(Array.from(out)).toEqual([1, 2, 3]);
  });
});
