// Movie export: frames encoded as H.264 by the browser (WebCodecs) and written as an MP4 file, all in memory.
//
// The frames are handed over one by one with their number, so the movie has its frame rate however long a frame
// takes to draw. The MP4 is the plainest there is: one video track at a constant frame rate, the tables in front
// of the data (so it plays while it downloads), a chunk per second.

const str = (s) => [...s].map((c) => c.charCodeAt(0));
const u16 = (v) => [(v >>> 8) & 255, v & 255];
const u32 = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const zeros = (n) => new Array(n).fill(0);

// A box: its size, its four letter type and its contents (arrays of bytes, or Uint8Arrays)
function box(type, ...parts) {
  const size = 8 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(size);
  out.set(u32(size), 0);
  out.set(str(type), 4);
  let at = 8;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
// A box with a version and flags
const full = (type, version, flags, ...parts) => box(type, [version, ...u32(flags).slice(1)], ...parts);

const MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000].flatMap(u32); // no rotation or scaling

// The colours as the encoder says they are (WebCodecs names → the numbers of ISO/IEC 23091-2)
const PRIMARIES = { bt709: 1, bt470bg: 5, smpte170m: 6 };
const TRANSFER = { bt709: 1, smpte170m: 6, 'iec61966-2-1': 13 };
const COLOR_MATRIX = { rgb: 0, bt709: 1, bt470bg: 5, smpte170m: 6 };

/**
 * An MP4 file (a Blob) of H.264 samples in the order they were encoded, at a constant frame rate.
 * samples: [{ data: Uint8Array (length-prefixed NAL units), key: true for a key frame }];
 * description: the AVCDecoderConfigurationRecord (decoderConfig.description of WebCodecs); colorSpace: optional,
 * the decoderConfig.colorSpace.
 */
export function muxMp4({ width, height, fps, samples, description, colorSpace }) {
  const n = samples.length;
  if (!n) throw new Error('No frames were encoded');
  if (!description) throw new Error('The encoder gave no H.264 configuration');
  const timescale = Math.round(fps * 1000), delta = 1000, duration = n * delta;
  const perChunk = Math.max(1, Math.round(fps)); // a chunk per second
  const chunks = Math.ceil(n / perChunk), last = n - (chunks - 1) * perChunk;

  const moov = (dataOffset) => {
    const offsets = [];
    for (let c = 0, at = dataOffset, s = 0; c < chunks; c++) {
      offsets.push(at);
      for (const end = Math.min(n, s + perChunk); s < end; s++) at += samples[s].data.length;
    }
    const keys = samples.flatMap((s, i) => (s.key ? [i + 1] : []));
    const colr = colorSpace && PRIMARIES[colorSpace.primaries] && TRANSFER[colorSpace.transfer] && COLOR_MATRIX[colorSpace.matrix] != null
      ? box('colr', str('nclx'), u16(PRIMARIES[colorSpace.primaries]), u16(TRANSFER[colorSpace.transfer]), u16(COLOR_MATRIX[colorSpace.matrix]), [colorSpace.fullRange ? 0x80 : 0])
      : [];
    const avc1 = box('avc1',
      zeros(6), u16(1), // data reference 1
      zeros(16),
      u16(width), u16(height),
      u32(0x480000), u32(0x480000), // 72 dpi
      zeros(4), u16(1), // a frame per sample
      zeros(32), // no compressor name
      u16(0x18), u16(0xffff),
      box('avcC', description), colr);
    const stbl = box('stbl',
      full('stsd', 0, 0, u32(1), avc1),
      full('stts', 0, 0, u32(1), u32(n), u32(delta)),
      full('stss', 0, 0, u32(keys.length), keys.flatMap(u32)),
      // Samples per chunk: perChunk from the first chunk on, and what is left in the last one
      full('stsc', 0, 0, ...(last === perChunk || chunks === 1
        ? [u32(1), u32(1), u32(chunks === 1 ? n : perChunk), u32(1)]
        : [u32(2), u32(1), u32(perChunk), u32(1), u32(chunks), u32(last), u32(1)])),
      full('stsz', 0, 0, u32(0), u32(n), samples.flatMap((s) => u32(s.data.length))),
      full('stco', 0, 0, u32(chunks), offsets.flatMap(u32)));
    const minf = box('minf',
      full('vmhd', 0, 1, zeros(8)),
      box('dinf', full('dref', 0, 0, u32(1), full('url ', 0, 1))),
      stbl);
    const mdia = box('mdia',
      full('mdhd', 0, 0, u32(0), u32(0), u32(timescale), u32(duration), u16(0x55c4), u16(0)), // language: undetermined
      full('hdlr', 0, 0, u32(0), str('vide'), zeros(12), str('VideoHandler'), [0]),
      minf);
    const trak = box('trak',
      full('tkhd', 0, 3, u32(0), u32(0), u32(1), u32(0), u32(duration), zeros(8), zeros(8), MATRIX, u32(width * 65536), u32(height * 65536)),
      mdia);
    return box('moov',
      full('mvhd', 0, 0, u32(0), u32(0), u32(timescale), u32(duration), u32(0x10000), u16(0x100), zeros(10), MATRIX, zeros(24), u32(2)),
      trak);
  };

  const ftyp = box('ftyp', str('isom'), u32(0x200), str('isomiso2avc1mp41'));
  const bytes = samples.reduce((sum, s) => sum + s.data.length, 0);
  const dataOffset = ftyp.length + moov(0).length + 8;
  if (dataOffset + bytes > 0xffffffff) throw new Error('The movie is larger than 4 GB: make it shorter or smaller');
  const mdat = new Uint8Array([...u32(8 + bytes), ...str('mdat')]);
  return new Blob([ftyp, moov(dataOffset), mdat, ...samples.map((s) => s.data)], { type: 'video/mp4' });
}

// The H.264 level a size and frame rate need at the least: [level × 10, macroblocks per frame, per second]
const LEVELS = [[31, 3600, 108000], [40, 8192, 245760], [42, 8704, 522240], [50, 22080, 589824], [51, 36864, 983040], [52, 36864, 2073600]];
const PROFILES = ['6400', '4D40', '42E0']; // high, main, constrained baseline

async function encoderConfig(width, height, fps) {
  const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
  // About 0.15 bits per pixel: clouds and haze are soft, a map with lines is not
  const bitrate = Math.round(Math.min(Math.max(width * height * fps * 0.15, 2e6), 60e6));
  for (const [level, perFrame, perSecond] of LEVELS) {
    if (mbs > perFrame || mbs * fps > perSecond) continue;
    for (const profile of PROFILES) {
      const config = {
        codec: `avc1.${profile}${level.toString(16).toUpperCase().padStart(2, '0')}`,
        width, height, bitrate, framerate: fps, latencyMode: 'quality', avc: { format: 'avc' }, // avc: as MP4 holds it
      };
      try {
        if ((await VideoEncoder.isConfigSupported(config)).supported) return config;
      } catch { /* not a codec this browser knows */ }
    }
  }
  return null;
}

/**
 * An encoder for a movie of width × height (both even) at fps frames a second.
 * add(source, index): frame number index from a canvas, as it is now; finish(): the MP4 file (a Blob) of the frames
 * added; cancel(): gives up.
 */
export async function createMovieEncoder({ width, height, fps }) {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    throw new Error('This browser cannot encode video (it has no WebCodecs)');
  }
  const config = await encoderConfig(width, height, fps);
  if (!config) throw new Error(`This browser cannot encode H.264 video of ${width}×${height} at ${fps} frames a second`);
  const samples = [];
  let description = null, colorSpace = null, failed = null, lastTime = -1;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      // In the order of decoding; MP4 as written here has no table to show frames in another order
      if (chunk.timestamp <= lastTime) failed ??= new Error('The encoder reordered the frames, which this MP4 writer does not support');
      lastTime = chunk.timestamp;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ data, key: chunk.type === 'key' });
      const d = meta?.decoderConfig?.description;
      if (d && !description) {
        description = new Uint8Array(d instanceof ArrayBuffer ? d.slice(0) : d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength));
        colorSpace = meta.decoderConfig.colorSpace ?? null;
      }
    },
    error: (e) => { failed ??= e; },
  });
  encoder.configure(config);
  const frameTime = 1e6 / fps; // microseconds
  return {
    codec: config.codec,
    bitrate: config.bitrate,
    async add(source, index) {
      if (failed) throw failed;
      const frame = new VideoFrame(source, { timestamp: Math.round(index * frameTime), duration: Math.round(frameTime) });
      encoder.encode(frame, { keyFrame: index % Math.round(2 * fps) === 0 }); // a key frame every two seconds
      frame.close();
      while (encoder.encodeQueueSize > 2 && !failed) await new Promise((res) => setTimeout(res, 2));
    },
    async finish() {
      await encoder.flush();
      encoder.close();
      if (failed) throw failed;
      return muxMp4({ width, height, fps, samples, description, colorSpace });
    },
    cancel() {
      try { encoder.close(); } catch { /* closed already */ }
    },
  };
}
