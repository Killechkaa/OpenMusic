import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { s3Client, BUCKET_NAME } from './s3.js';
import { db } from './db.js';

const SAMPLE_RATE = 22050;
const TWO_PI = Math.PI * 2;

interface DemoSpec {
  id: string;
  title: string;
  artist: string;
  bpm: number;
  chords: number[][];
  duration: number;
  seed: number;
}

// Original, algorithmically synthesised instrumentals. No third-party audio.
const DEMO_TRACKS: DemoSpec[] = [
  {
    id: 'demo_glass_horizon',
    title: 'Glass Horizon',
    artist: 'Liquid Lab',
    bpm: 84,
    duration: 26,
    seed: 1337,
    chords: [
      [57, 60, 64, 67],
      [53, 57, 60, 64],
      [55, 59, 62, 65],
      [52, 55, 59, 62],
    ],
  },
  {
    id: 'demo_neon_drift',
    title: 'Neon Drift',
    artist: 'Liquid Lab',
    bpm: 100,
    duration: 24,
    seed: 2024,
    chords: [
      [53, 57, 60, 64],
      [48, 52, 55, 59],
      [50, 53, 57, 60],
      [46, 50, 53, 57],
    ],
  },
  {
    id: 'demo_midnight_bloom',
    title: 'Midnight Bloom',
    artist: 'Liquid Lab',
    bpm: 72,
    duration: 28,
    seed: 777,
    chords: [
      [50, 53, 57, 60],
      [46, 50, 53, 57],
      [43, 46, 50, 53],
      [45, 49, 52, 55],
    ],
  },
  {
    id: 'demo_soft_circuit',
    title: 'Soft Circuit',
    artist: 'Liquid Lab',
    bpm: 108,
    duration: 24,
    seed: 4242,
    chords: [
      [48, 52, 55, 59],
      [57, 60, 64, 67],
      [53, 57, 60, 64],
      [55, 59, 62, 65],
    ],
  },
];

async function s3ObjectExists(key: string): Promise<boolean> {
  try {
    await s3Client.send(
      new HeadObjectCommand({ Bucket: BUCKET_NAME, Key: key })
    );
    return true;
  } catch (err: any) {
    if (
      err?.name === 'NoSuchKey' ||
      err?.name === 'NotFound' ||
      err?.$metadata?.httpStatusCode === 404
    ) {
      return false;
    }
    throw err;
  }
}

function noteToFreq(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

function renderTrack(spec: DemoSpec): Buffer {
  const sr = SAMPLE_RATE;
  const beat = 60 / spec.bpm;
  const bar = beat * 4;
  const total = Math.floor(spec.duration * sr);
  const bars = Math.ceil(spec.duration / bar);
  const rng = makeRng(spec.seed);

  const pad = new Float32Array(total);
  const arp = new Float32Array(total);
  const bass = new Float32Array(total);
  const drums = new Float32Array(total);

  // ---- warm pad: detuned sine stack per chord, with slow attack/release ----
  for (let b = 0; b < bars; b++) {
    const chord = spec.chords[b % spec.chords.length];
    const start = Math.floor(b * bar * sr);
    const length = Math.floor(bar * 1.2 * sr);
    const releaseStart = bar * 1.2 - 1.5;

    for (const note of chord) {
      const freq = noteToFreq(note + 12);
      const detune = 1 + (rng() - 0.5) * 0.003;
      for (let i = 0; i < length; i++) {
        const idx = start + i;
        if (idx >= total) break;
        const t = i / sr;
        const attack = Math.min(1, t / 0.8);
        const release = t > releaseStart ? Math.max(0, 1 - (t - releaseStart) / 1.5) : 1;
        const env = attack * release;
        const v =
          Math.sin(TWO_PI * freq * detune * t) * 0.55 +
          Math.sin(TWO_PI * freq * 2.002 * t) * 0.13 +
          Math.sin(TWO_PI * freq * 3.01 * t) * 0.045;
        pad[idx] += v * env * 0.11;
      }
    }
  }

  // ---- plucked arpeggio, cycles through chord tones two octaves up ----
  const step = beat / 2;
  const steps = Math.ceil(spec.duration / step);
  const order = [0, 1, 2, 3, 2, 1, 0, 2];
  for (let s = 0; s < steps; s++) {
    const chord = spec.chords[Math.floor((s * step) / bar) % spec.chords.length];
    const note = chord[order[s % order.length] % chord.length] + 24;
    const freq = noteToFreq(note);
    const start = Math.floor(s * step * sr);
    const length = Math.floor(step * 1.7 * sr);
    for (let i = 0; i < length; i++) {
      const idx = start + i;
      if (idx >= total) break;
      const t = i / sr;
      const env = Math.exp(-t * 7) * (1 - Math.exp(-t * 300));
      const v =
        Math.sin(TWO_PI * freq * t) +
        0.3 * Math.sin(TWO_PI * freq * 2 * t) +
        0.1 * Math.sin(TWO_PI * freq * 3 * t);
      arp[idx] += v * env * 0.085;
    }
  }

  // simple feedback echo on the arpeggio
  const delay = Math.floor(beat * 0.75 * sr);
  for (let i = delay; i < total; i++) {
    arp[i] += arp[i - delay] * 0.28;
  }

  // ---- sub bass on every beat ----
  const bassSteps = Math.ceil(spec.duration / beat);
  for (let s = 0; s < bassSteps; s++) {
    const chord = spec.chords[Math.floor((s * beat) / bar) % spec.chords.length];
    const freq = noteToFreq(chord[0] - 12);
    const start = Math.floor(s * beat * sr);
    const length = Math.floor(beat * 0.95 * sr);
    for (let i = 0; i < length; i++) {
      const idx = start + i;
      if (idx >= total) break;
      const t = i / sr;
      const env = Math.min(1, t / 0.012) * Math.exp(-t * 2.2);
      bass[idx] += Math.sin(TWO_PI * freq * t) * env * 0.3;
    }
  }

  // ---- soft kick + brushed hats ----
  const kicks = Math.ceil(spec.duration / (beat * 2));
  for (let k = 0; k < kicks; k++) {
    const start = Math.floor(k * beat * 2 * sr);
    const length = Math.floor(0.35 * sr);
    for (let i = 0; i < length; i++) {
      const idx = start + i;
      if (idx >= total) break;
      const t = i / sr;
      const freq = 95 - 50 * Math.min(1, t / 0.22);
      const env = Math.exp(-t * 11);
      drums[idx] += Math.sin(TWO_PI * freq * t) * env * 0.5;
    }
  }

  const hats = Math.ceil(spec.duration / beat);
  for (let h = 0; h < hats; h++) {
    const start = Math.floor((h * beat + beat / 2) * sr);
    const length = Math.floor(0.09 * sr);
    let prev = 0;
    for (let i = 0; i < length; i++) {
      const idx = start + i;
      if (idx >= total) break;
      const t = i / sr;
      const noise = rng() * 2 - 1;
      const hp = noise - prev;
      prev = noise;
      drums[idx] += hp * Math.exp(-t * 55) * 0.035;
    }
  }

  // ---- mix, soft clip, fades and normalise ----
  const out = new Float32Array(total);
  let peak = 0;
  for (let i = 0; i < total; i++) {
    let sample = (pad[i] + arp[i] + bass[i] + drums[i]) * 1.15;
    sample = Math.tanh(sample);
    const fadeIn = Math.min(1, i / (sr * 1.4));
    const fadeOut = Math.min(1, (total - i) / (sr * 2.4));
    sample *= fadeIn * fadeOut;
    out[i] = sample;
    const abs = Math.abs(sample);
    if (abs > peak) peak = abs;
  }

  const gain = peak > 0.88 ? 0.88 / peak : 1;
  if (gain !== 1) {
    for (let i = 0; i < total; i++) out[i] *= gain;
  }

  return encodeWav(out);
}

function encodeWav(samples: Float32Array): Buffer {
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buffer.writeInt16LE((s * 32767) | 0, 44 + i * 2);
  }

  return buffer;
}

const DEMO_PLAYLISTS = [
  {
    id: 'pl_demo_essentials',
    title: 'Liquid Essentials',
    trackIds: ['demo_glass_horizon', 'demo_neon_drift', 'demo_midnight_bloom'],
  },
  {
    id: 'pl_demo_focus',
    title: 'Deep Focus',
    trackIds: ['demo_midnight_bloom', 'demo_soft_circuit', 'demo_glass_horizon'],
  },
];

/**
 * Seeds original demo tracks + playlists on first run.
 * Disable with SEED_DEMO_TRACKS=0.
 */
export async function seedDemoTracks(): Promise<void> {
  if (process.env.SEED_DEMO_TRACKS === '0') return;

  for (const spec of DEMO_TRACKS) {
    const filename = `${spec.id}.wav`;
    const s3Key = `tracks/${filename}`;

    const inS3 = await s3ObjectExists(s3Key);
    const inDb = db.tracks.findById(spec.id);

    if (!inS3) {
      const wav = renderTrack(spec);
      await s3Client.send(new PutObjectCommand({
        Bucket: BUCKET_NAME,
        Key: s3Key,
        Body: wav,
        ContentType: 'audio/wav',
      }));
    }

    if (!inDb) {
      db.tracks.create({
        id: spec.id,
        title: spec.title,
        artist: spec.artist,
        filename,
        s3Key,
        userId: 'system',
        createdAt: new Date().toISOString(),
      });
      console.log(`[Seed] Added demo track: ${spec.title}`);
    }
  }

  for (const playlist of DEMO_PLAYLISTS) {
    if (db.playlists.findById(playlist.id)) continue;
    db.playlists.create({
      id: playlist.id,
      title: playlist.title,
      userId: 'system',
      trackIds: playlist.trackIds,
      createdAt: new Date().toISOString(),
    });
    console.log(`[Seed] Added demo playlist: ${playlist.title}`);
  }
}
