// Minimal WAV encode/decode for the offline voice tools (node only; the browser uses decodeAudioData).
// encodeWav: mono Float32 -> 16-bit PCM WAV bytes. decodeWav: PCM 8/16/24/32-bit or float32 WAV -> mono
// Float32 ((l+r)/2 for stereo, like the brain's mix_to_mono).

export function encodeWav(samples, rate) {
  const n = samples.length, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(s < 0 ? s * 32768 : s * 32767), 44 + i * 2);
  }
  return buf;
}

export function decodeWav(bytes) {
  const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not a RIFF/WAVE file');
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4), body = off + 8;
    if (id === 'fmt ') {
      let format = b.readUInt16LE(body);
      if (format === 0xfffe && size >= 26) format = b.readUInt16LE(body + 24); // WAVE_FORMAT_EXTENSIBLE: sub-format GUID
      fmt = { format, channels: b.readUInt16LE(body + 2), rate: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    }
    else if (id === 'data') data = [body, Math.min(size, b.length - body)];
    off = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('WAV without fmt or data chunk');
  const { format, channels, rate, bits } = fmt;
  if (format !== 1 && format !== 3) throw new Error(`unsupported WAV format ${format}`);
  const bps = bits / 8, frames = Math.floor(data[1] / (bps * channels));
  const isFloat = format === 3;
  const read = (p) => {
    if (isFloat) return b.readFloatLE(p);
    if (bits === 16) return b.readInt16LE(p) / 32768;
    if (bits === 24) return b.readIntLE(p, 3) / 8388608;
    if (bits === 32) return b.readInt32LE(p) / 2147483648;
    if (bits === 8) return (b.readUInt8(p) - 128) / 128;
    throw new Error(`unsupported WAV: ${bits}-bit format ${format}`);
  };
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let s = 0; for (let c = 0; c < channels; c++) s += read(data[0] + (i * channels + c) * bps);
    out[i] = s / channels;
  }
  return { rate, channels, samples: out };
}
