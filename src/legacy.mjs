import {hash} from 'node:crypto';
import fs from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {checkIndex} from './catalog.mjs';
import {previewPath, referencedMedia, validImageDimensions} from './previews.mjs';
import {joinIndex} from './storage.mjs';

const MiB = 1024 * 1024;

async function verifyImage(path, field, bytes) {
  const webp = path.endsWith('.webp');
  if (webp && (bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP' ||
      bytes.readUInt32LE(4) !== bytes.length - 8)) {
    throw new Error(`Invalid WebP in ${path}`);
  }
  const expected = webp ? `media/${hash('sha256', bytes)}.webp` : previewPath(bytes);
  if (path !== expected) throw new Error(`SHA-256 mismatch in ${path}`);

  const {default: sharp} = await import('sharp');
  try {
    const image = sharp(bytes, {limitInputPixels: field === 'icon' ? 1024 * 1024 : 2800 * 800});
    const {mediaType, width, height} = await image.metadata();
    if (mediaType !== (webp ? 'image/webp' : 'image/avif') || !validImageDimensions(field, width, height)) {
      throw new Error('Unexpected format or dimensions');
    }
    // A damaged file may still have a readable header. Keep the original encoded bytes.
    await image.raw().toBuffer();
  } catch (cause) {
    throw new Error(`Invalid ${field} image in ${path}`, {cause});
  }
}

export async function readLegacyIndex(directory) {
  const root = resolve(directory);
  if (!(await fs.lstat(root)).isDirectory()) throw new Error('Expected a local snapshot directory');

  // Only joinIndex and referencedMedia select paths. Reject links at every level of the snapshot.
  async function read(path, limit = Infinity) {
    let file = root, stat;
    for (const part of path.split('/')) {
      file = join(file, part);
      stat = await fs.lstat(file);
      if (stat.isSymbolicLink()) throw new Error(`Unexpected symbolic link in ${path}`);
    }
    if (!stat.isFile() || stat.size > limit) throw new Error(`Invalid or oversized snapshot file at ${path}`);
    return fs.readFile(file);
  }

  const decoder = new TextDecoder('utf-8', {fatal: true});
  const text = async path => decoder.decode(await read(path));
  const json = await text('index.json');
  let manifest;
  try {
    manifest = JSON.parse(json);
  } catch {
    throw new Error('Invalid JSON in index.json');
  }
  const index = await joinIndex(manifest, async paths => {
    const files = new Map();
    for (const path of paths) files.set(path, await text(path));
    return files;
  });
  checkIndex(index);

  const media = new Map();
  const references = referencedMedia(index);
  for (const {display} of index.entries) {
    if ((display?.icon && references.get(display.icon) !== 'icon') ||
        (display?.background && references.get(display.background) !== 'background')) {
      throw new Error('An image cannot be both an icon and a background');
    }
  }
  for (const [path, field] of references) {
    const bytes = await read(path, field === 'icon' ? MiB : 2 * MiB);
    await verifyImage(path, field, bytes);
    media.set(path, bytes);
  }
  return {index, media};
}
