/** Shared audio validation helpers for uploads and yt-dlp imports. */

export function checkAudioMagicBytes(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;

  // MP3: ID3 tag or MPEG sync frame.
  const isId3 = buffer[0] === 0x49 && buffer[1] === 0x44 && buffer[2] === 0x33;
  const isMp3Sync = buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;

  // WAV: RIFF....WAVE.
  const isWav = buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x41 && buffer[10] === 0x56 && buffer[11] === 0x45;

  // OGG: OggS.
  const isOgg = buffer[0] === 0x4f && buffer[1] === 0x67 && buffer[2] === 0x67 && buffer[3] === 0x53;

  // M4A / MP4: ftyp at offset 4.
  const isM4a = buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70;

  return isId3 || isMp3Sync || isWav || isOgg || isM4a;
}

export function audioContentType(ext: string): string {
  switch (ext.toLowerCase().replace(/^\./, '')) {
    case 'mp3': return 'audio/mpeg';
    case 'm4a':
    case 'aac':
    case 'mp4': return 'audio/mp4';
    case 'wav': return 'audio/wav';
    case 'ogg':
    case 'oga':
    case 'opus': return 'audio/ogg';
    case 'webm': return 'audio/webm';
    default: return 'application/octet-stream';
  }
}
