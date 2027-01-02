import {checkIndex} from './catalog.mjs';
import {referencedMedia} from './previews.mjs';
import {digest} from './r2.mjs';
import {joinIndex, splitIndex} from './storage.mjs';
import {encodeDirectory, transportPath} from './transport.mjs';

const manifestPath = 'index.json';
const decoder = new TextDecoder('utf-8', {fatal: true});
const bytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const rangeOf = path => path.split('/')[1];

async function each(items, handle) {
  const queue = items.values();
  async function worker() {
    for (const item of queue) await handle(item);
  }
  await Promise.all(Array.from({length: Math.min(items.length, 6)}, worker));
}

// Group review records by the same issue ranges as the local snapshot format.
// Changing one project replaces one immutable group, never a live row in place.
function pack(index) {
  const files = splitIndex(index);
  const manifest = JSON.parse(files.get(manifestPath));
  files.delete(manifestPath);
  manifest.records = {};
  const groups = new Map();
  for (const [path, row] of files) {
    const range = rangeOf(path);
    if (!groups.has(range)) groups.set(range, {});
    const record = JSON.parse(row);
    groups.get(range)[record.issue] = record;
  }
  const objects = new Map();
  for (const [range, rows] of groups) {
    const body = bytes(rows);
    const id = digest(body);
    manifest.records[range] = id;
    objects.set(`records/${id}.json`, body);
  }
  return {manifest: bytes(manifest), objects};
}

async function unpack(body, bucket) {
  const {records, ...manifest} = JSON.parse(decoder.decode(body));
  if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('Invalid R2 record map.');
  const groups = new Map();
  const index = await joinIndex(manifest, async paths => {
    const ranges = Map.groupBy(paths, rangeOf);
    await each([...ranges], async ([range, expected]) => {
      const id = records[range];
      if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new Error('Invalid R2 record reference.');
      const object = await bucket.get(`records/${id}.json`);
      if (!object || digest(object.bytes) !== id) throw new Error(`Missing or corrupt records for ${range}.`);
      const rows = JSON.parse(decoder.decode(object.bytes));
      if (!rows || typeof rows !== 'object' || Array.isArray(rows) || Object.keys(rows).length !== expected.length) {
        throw new Error(`Invalid record group for ${range}.`);
      }
      groups.set(range, rows);
    });
    return new Map(paths.map(path => {
      const issue = path.split('/')[2].slice(0, -5);
      return [path, JSON.stringify(groups.get(rangeOf(path))[issue])];
    }));
  });
  if (groups.size !== Object.keys(records).length) throw new Error('Unexpected R2 record groups.');
  checkIndex(index);
  return index;
}

export class R2Index {
  #bucket;
  #observed;

  constructor(bucket) {
    this.#bucket = bucket;
  }

  async readIndex({allowEmpty = false, reuse = false} = {}) {
    // Reuse only this job's snapshot across scan batches. Writes still require its ETag.
    if (reuse && this.#observed?.index) {
      return {etag: this.#observed.etag, index: structuredClone(this.#observed.index)};
    }
    const current = await this.#bucket.get(manifestPath);
    if (!current) {
      if (!allowEmpty) throw new Error('R2 is not initialized. Import a local snapshot or explicitly initialize an empty index.');
      this.#observed = {etag: null, index: null};
    } else if (!this.#observed?.body?.equals(current.bytes)) {
      const index = await unpack(current.bytes, this.#bucket);
      this.#observed = {index, body: current.bytes, etag: current.etag};
    } else {
      this.#observed.etag = current.etag;
    }
    return {etag: this.#observed.etag, index: structuredClone(this.#observed.index)};
  }

  async syncTransport(etag, index) {
    return this.writeIndex(etag, index, {repair: true});
  }

  async writeIndex(etag, index, {media = new Map(), repair = false} = {}) {
    const previous = this.#observed;
    if (!previous || previous.etag !== etag) throw new Error('Expected the observed R2 index ETag.');
    index = structuredClone(index);
    checkIndex(index);
    const {manifest, objects} = pack(index);
    const changed = !previous.body?.equals(manifest);
    if (!changed && !repair) return;

    const directory = encodeDirectory(index);
    const root = directory.get(transportPath);
    const oldDirectory = !repair && previous.index ? encodeDirectory(previous.index) : null;
    const oldRecords = new Set(Object.values(previous.body ? JSON.parse(previous.body).records : {}));
    for (const id of oldRecords) objects.delete(`records/${id}.json`);
    const oldMedia = referencedMedia(previous.index ?? {});
    for (const key of referencedMedia(index).keys()) {
      if (oldMedia.has(key) && !(repair && media.has(key))) continue;
      const image = media.get(key);
      // referencedMedia has already validated the complete filename and extension.
      if (!Buffer.isBuffer(image) || digest(image) !== key.slice('media/'.length, -5)) {
        throw new Error(`Missing or mismatched display image at ${key}`);
      }
      objects.set(key, image);
    }

    // Capture the Wiki root before advancing the manifest. A delayed writer cannot
    // overwrite another publisher's root. Both roots only reference complete objects.
    const current = await this.#bucket.get(transportPath);
    if (!previous.index && current) throw new Error('Refusing to initialize over an existing R2 directory.');
    const canReuse = oldDirectory && current?.bytes.equals(oldDirectory.get(transportPath));
    for (const [key, body] of directory) {
      if (key !== transportPath && !(canReuse && oldDirectory.has(key))) objects.set(key, body);
    }
    await each([...objects], async ([key, body]) => {
      if (previous.index && (repair || oldDirectory?.has(key)) && (await this.#bucket.get(key))?.bytes.equals(body)) return;
      await this.#bucket.put(key, body, {immutable: true});
    });

    if (changed) {
      etag = await this.#bucket.put(manifestPath, manifest, {match: etag});
      this.#observed = {etag, index, body: manifest};
    } else if (!current?.bytes.equals(root) && (await this.#bucket.get(manifestPath))?.etag !== etag) {
      throw new Error('Concurrent R2 update during synchronization.');
    }

    // If this last write fails, the previous directory remains usable. Sync can
    // reconstruct this projection from the committed review data without re-merging.
    if (!current?.bytes.equals(root)) {
      await this.#bucket.put(transportPath, root, {match: current?.etag ?? null});
      return {hash: digest(root)};
    }
    if (changed) return {};
  }
}
