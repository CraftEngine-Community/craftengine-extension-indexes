import {appendFile} from 'node:fs/promises';
import {isDeepStrictEqual} from 'node:util';
import {readLegacyIndex} from './legacy.mjs';
import {referencedMedia} from './previews.mjs';
import {R2Index} from './r2-index.mjs';
import {digest, openBucket} from './r2.mjs';
import {encodeDirectory} from './transport.mjs';

// Hash exactly the files read, including the manifest and every record group.
// Groups can complete in any order, so sort the list before comparing two runs.
export async function verifySnapshot(bucket, snapshot) {
  const files = [];
  async function get(path) {
    const object = await bucket.get(path);
    if (!object) throw new Error(`R2 verification failed at ${path}.`);
    const hash = digest(object.bytes);
    if (path.startsWith('media/') && !path.startsWith(`media/${hash}.`)) {
      throw new Error(`R2 verification failed at ${path}.`);
    }
    files.push(`${hash}  ${path}\n`);
    return object;
  }

  const {index, etag} = await new R2Index({get}).readIndex();
  if (!index.entries.length) throw new Error('Refusing to verify an empty migration.');
  if (snapshot && !isDeepStrictEqual(index, snapshot.index)) {
    throw new Error('The R2 records differ from the source snapshot.');
  }
  for (const [path, bytes] of encodeDirectory(index)) {
    if (!(await get(path)).bytes.equals(bytes)) throw new Error(`R2 verification failed at ${path}.`);
  }
  for (const path of referencedMedia(index).keys()) {
    const {bytes} = await get(path);
    if (snapshot && !snapshot.media.get(path)?.equals(bytes)) throw new Error(`R2 verification failed at ${path}.`);
  }
  return {etag, sha256: digest(files.sort().join('')), count: files.length};
}

// When the operator has checked public downloads separately, only verify the
// existing signed objects. No uploads, repairs or implicit fallback on errors.
export async function confirmPublicSnapshot(snapshot, bucket, publicHash) {
  if (!/^[a-f0-9]{64}$/.test(publicHash)) throw new Error('Invalid public snapshot SHA-256.');
  const verified = await verifySnapshot(bucket, snapshot);
  if (verified.sha256 !== publicHash) throw new Error('R2 differs from the independently checked public snapshot.');
  await assertUnchanged(bucket, verified.etag);
}

async function assertUnchanged(bucket, etag) {
  if ((await bucket.get('index.json'))?.etag !== etag) throw new Error('R2 changed during verification.');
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
  const downloaded = await verifySnapshot(published, snapshot);
  if (downloaded.sha256 !== verified.sha256) throw new Error('Public files differ from R2.');
  await assertUnchanged(bucket, verified.etag);
}

if (import.meta.main && process.argv[2] === '--verify-public') {
  const published = await openBucket({}, {readOnly: true, verifyCors: true});
  const {count, sha256} = await verifySnapshot(published);
  console.log(`Verified ${count} public files and CORS. Public snapshot SHA-256: ${sha256}`);
} else if (import.meta.main) {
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
    const publicHash = process.env.VERIFIED_PUBLIC_SHA256?.trim();
    if (publicHash) {
      await confirmPublicSnapshot(snapshot, bucket, publicHash);
      console.log('R2 matches the legacy snapshot and the operator-provided public checksum. No objects written.');
    } else {
      const published = await openBucket({}, {readOnly: true, verifyCors: true});
      await migrateSnapshot(snapshot, bucket, published);
      console.log('Verified all records, Wiki files and images through R2 and the public domain.');
    }
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, 'verified=true\n');
  }
}
