import {hash} from 'node:crypto';
import {crc32} from 'node:zlib';
import {applyPatch} from './patch.mjs';

const fields = ['icon', 'background'];
export const sourceId = /^sha256:[a-f0-9]{64}$/;
const mediaPath = /^media\/[a-f0-9]{64}\.(?:webp|avif)$/;

function requireSourceId(id) {
  if (typeof id !== 'string' || !sourceId.test(id)) throw new Error('Missing approved image source');
  return id;
}

// Reviews compare the author's original bytes. Only public display fields point
// at the encoded file. A reviewer may have kept an older image via a patch.
export function approvedEntry(entry) {
  const {source, patch} = entry.tracking ?? {};
  // A patch can hide or replace an image. The author's baseline still needs its own digest.
  for (const field of fields) {
    const id = source?.display?.[field];
    if (id !== undefined) requireSourceId(id);
  }
  if (!fields.some(field => entry.display?.[field] !== undefined)) return entry;
  const reviewed = source && patch && applyPatch(source, patch).display;
  const display = {...entry.display};
  for (const field of fields) {
    const file = display[field];
    if (file === undefined) continue;
    if (typeof file !== 'string' || !mediaPath.test(file)) throw new Error('Invalid display image path');
    display[field] = requireSourceId(reviewed?.[field]);
  }
  return {...entry, display};
}

export function referencedMedia({entries = []}) {
  const files = new Map();
  for (const entry of entries) {
    approvedEntry(entry);
    for (const field of fields) {
      const path = entry.display?.[field];
      if (path) files.set(path, field);
    }
  }
  return files;
}

export function previewPath(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.toString('latin1', 4, 12) !== 'ftypavif') {
    throw new Error('Expected an AVIF preview');
  }
  return `media/${hash('sha256', bytes)}.avif`;
}

export function validImageDimensions(field, width, height) {
  return field === 'icon'
    ? width === height && width >= 128 && width <= 1024
    : width >= 700 && width <= 2800 && height >= 200 && height <= 800 && width >= 3 * height && width <= 4 * height;
}

// A PNG can carry a separate poster before its first frame. In that case a
// still-image decoder sees only the poster. Decode just the first frame's data.
async function firstPngFrame(bytes, sharp, options) {
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  const header = Buffer.from(bytes.subarray(0, 33));
  const parts = [header];
  let poster = false, padding;
  for (let at = 33; at + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const end = at + 12 + size;
    if (end > bytes.length) throw new Error('Invalid PNG chunk');
    if (type === 'fcTL') {
      if (!poster) return bytes;
      if (padding) break;
      if (size !== 26) throw new Error('Invalid PNG frame');
      const w = bytes.readUInt32BE(at + 12), h = bytes.readUInt32BE(at + 16);
      const left = bytes.readUInt32BE(at + 20), top = bytes.readUInt32BE(at + 24);
      if (!w || !h || left + w > width || top + h > height) throw new Error('Invalid PNG frame bounds');
      padding = {left, top, right: width - left - w, bottom: height - top - h};
      header.writeUInt32BE(w, 16);
      header.writeUInt32BE(h, 20);
      header.writeUInt32BE(crc32(header.subarray(12, 29)), 29);
    } else if (type === 'IDAT') {
      poster = true;
    } else if (type === 'fdAT' && padding) {
      if (size < 4) throw new Error('Invalid PNG frame data');
      const chunk = Buffer.from(bytes.subarray(at + 4, end));
      chunk.writeUInt32BE(size - 4, 0);
      chunk.write('IDAT', 4);
      chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
      parts.push(chunk);
    } else if (!poster && type !== 'acTL') parts.push(bytes.subarray(at, end));
    at = end;
  }
  if (!padding) return bytes;
  parts.push(bytes.subarray(-12));
  return sharp(Buffer.concat(parts), options).ensureAlpha()
    .extend({...padding, background: {r: 0, g: 0, b: 0, alpha: 0}}).png().toBuffer();
}

export async function encodeAvif(field, original) {
  const {default: sharp} = await import('sharp');
  const {default: encode} = await import('@jsquash/avif/encode');
  const icon = field === 'icon';
  const options = {autoOrient: true, pages: 1, limitInputPixels: icon ? 1024 * 1024 : 2800 * 800};
  const input = original[0] === 0x89 && original.includes('acTL')
    ? await firstPngFrame(original, sharp, options) : original;
  const image = sharp(input, options);
  const {hasAlpha} = await image.metadata();

  // 3x the largest icon and close to 3x the dialog width. A multiple of 3 and 4
  // keeps both boundary aspect ratios valid after rounding the banner height.
  const {data, info: {width, height}} = await image.resize({width: icon ? 192 : 1344, withoutEnlargement: true})
    .ensureAlpha().raw().toBuffer({resolveWithObject: true});
  if (!validImageDimensions(field, width, height)) throw new Error('Invalid preview dimensions');
  // Keep 4:4:4 colour for lettering and encode the alpha plane losslessly.
  const preview = Buffer.from(await encode({data, width, height}, {
    quality: icon ? 65 : 56, qualityAlpha: 100, speed: icon ? 3 : 5, subsample: 3,
  }));
  if (hasAlpha) {
    const decoded = await sharp(preview).ensureAlpha().raw().toBuffer({resolveWithObject: true});
    if (decoded.info.channels !== 4 || decoded.info.width !== width || decoded.info.height !== height) {
      throw new Error('AVIF alpha mismatch');
    }
    for (let i = 3; i < data.length; i += 4) {
      if (decoded.data[i] !== data[i]) throw new Error('AVIF alpha mismatch');
    }
  }
  return preview;
}

// Unchanged sources reuse the last publication. A new source always ships
// the AVIF generated from the exact file used for that review.
export function publishedEntries(entries, previous, media) {
  const prior = new Map(previous?.entries.map(entry => [entry.issue, entry]));
  return entries.map(entry => {
    if (!entry.display) return entry;
    const old = prior.get(entry.issue);
    const approved = old && approvedEntry(old);
    const display = {...entry.display};
    for (const field of fields) {
      if (display[field] === undefined) continue;
      const id = requireSourceId(display[field]);
      if (id === approved?.display?.[field]) {
        display[field] = old.display[field];
        continue;
      }
      const bytes = media.get(id);
      const path = previewPath(bytes);
      media.set(path, bytes);
      display[field] = path;
    }
    return {...entry, display};
  });
}
