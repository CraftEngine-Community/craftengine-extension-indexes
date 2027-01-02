import {appendFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {readLegacyIndex} from './legacy.mjs';
import {R2Index} from './r2-index.mjs';
import {openBucket} from './r2.mjs';
import {encodeDirectory} from './transport.mjs';

export async function verifySnapshot(bucket, {index, media}) {
  const restored = await new R2Index(bucket).readIndex();
  if (!isDeepStrictEqual(restored.index, index)) throw new Error('The R2 records differ from the source snapshot.');
  // Check every generated chunk, the compressed root and each approved image, byte for byte.
  for (const [path, bytes] of [...encodeDirectory(index), ...media]) {
    if (!(await bucket.get(path))?.bytes.equals(bytes)) throw new Error(`R2 verification failed at ${path}.`);
  }
  return restored.etag;
}

export async function migrateSnapshot(snapshot, bucket, published) {
  const store = new R2Index(bucket);
  const {index, etag} = await store.readIndex({allowEmpty: true});
  if (index && !isDeepStrictEqual(index, snapshot.index)) {
    throw new Error('R2 already holds a different index. No data was overwritten.');
  }

  // A retry after an interrupted upload or a CORS change is safe for the same snapshot.
  await store.writeIndex(etag, snapshot.index, {media: snapshot.media, repair: true});
  const verified = await verifySnapshot(bucket, snapshot);
  await verifySnapshot(published, snapshot);
  if ((await bucket.get('index.json'))?.etag !== verified) throw new Error('R2 changed during verification.');
}

if (import.meta.main) {
  const [directory, option] = process.argv.slice(2);
  if (!directory || (option && option !== '--publish')) {
    throw new Error('Expected a snapshot directory and optional --publish.');
  }
  const snapshot = await readLegacyIndex(directory);
  const {entries, removed = []} = snapshot.index;
  console.log(`Validated ${entries.length} listings, ${removed.length} removals and ${snapshot.media.size} images.`);
  if (option === '--publish') {
    if (!entries.length) throw new Error('Refusing to migrate an empty source.');
    const bucket = await openBucket(process.env);
    const published = await openBucket({}, {readOnly: true, verifyCors: true});
    await migrateSnapshot(snapshot, bucket, published);
    console.log('Verified all records, Wiki files and images through R2 and the public domain.');
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'verified=true\n');
  }
}
