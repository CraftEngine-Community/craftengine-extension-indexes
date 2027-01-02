import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {crc32} from 'node:zlib';
import test from 'node:test';
import sharp from 'sharp';
import {imagePath, readDisplay} from '../src/display.mjs';
import {withSource} from '../src/patch.mjs';
import {approvedEntry, previewPath, publishedEntries, referencedMedia} from '../src/previews.mjs';
import {encodeTransport} from '../src/transport.mjs';
import {migrateDirectory, syncTypes} from '../src/workflows.mjs';

function sample(width, height, frames = 1) {
  const pixels = Buffer.alloc(width * height * frames * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    const x = i / 4 % width;
    const y = Math.floor(i / 4 / width);
    pixels[i] = x + ((x * 13 + y * 47 + x * y) % 23);
    pixels[i + 1] = y + ((x * x + y * y + i) % 17);
    pixels[i + 2] = x + y;
    pixels[i + 3] = x < 32 ? 0 : x < 64 ? (x - 32) * 8 : 255;
  }
  return sharp(pixels, {raw: {width, height: height * frames, pageHeight: height, channels: 4}})
    .webp({lossless: true}).toBuffer();
}

const manifest = Buffer.from('{"icon":"icon.webp"}');
const rawId = bytes => 'sha256:' + hash('sha256', bytes);

test('new artwork goes directly to AVIF and preserves the first frame alpha exactly', async () => {
  const source = await sample(256, 256, 2);
  const {display, media, warnings} = await readDisplay(manifest, async () => source);
  assert.deepEqual(warnings, {});
  assert.equal(display.icon, rawId(source));
  const entry = withSource({display}, 42, {display});
  const published = publishedEntries([entry, entry], null, media);
  const path = published[0].display.icon;
  assert.equal(published[1].display.icon, path);
  assert.deepEqual(approvedEntry(published[0]), entry);
  const bytes = media.get(path);
  assert.equal(media.get(display.icon), bytes);
  assert.equal(previewPath(bytes), path);
  const {width, height, hasAlpha, pages} = await sharp(bytes).metadata();
  assert.deepEqual([width, height, hasAlpha, pages ?? 1], [192, 192, true, 1]);
  const alpha = await sharp(source, {pages: 1}).resize({width}).extractChannel('alpha').raw().toBuffer();
  assert.ok(alpha.some(value => value > 0 && value < 255));
  assert.deepEqual(await sharp(bytes).extractChannel('alpha').raw().toBuffer(), alpha);
  assert.deepEqual([...referencedMedia({entries: published}).keys()], [path]);
  const unchanged = await readDisplay(manifest, async () => source, {previous: display});
  assert.equal(unchanged.media.size, 0);
  assert.deepEqual(publishedEntries([entry], {entries: published}, new Map()), published.slice(0, 1));
  assert.throws(() => referencedMedia({entries: [{display: {icon: path}}]}), /Missing approved image source/);
  assert.throws(() => referencedMedia({entries: [{display: {icon: 'https://invalid.example/a.avif'}}]}), /Invalid display/);
});

test('banners use the original pixels and stay within the allowed aspect ratio', async () => {
  const original = await sharp(await sample(1440, 480)).png().toBuffer();
  const {media, display} = await readDisplay(Buffer.from('{"background":"banner.png"}'), async () => original);
  assert.equal(display.background, rawId(original));
  const bytes = media.get(display.background);
  const {width, height} = await sharp(bytes).metadata();
  assert.deepEqual([width, height], [1344, 448]);
  assert.deepEqual(
    await sharp(bytes).extractChannel('alpha').raw().toBuffer(),
    await sharp(original).resize({width}).extractChannel('alpha').raw().toBuffer(),
  );
});

test('the first PNG frame keeps its offset and alpha even with a separate poster', async () => {
  function chunk(type, data) {
    const result = Buffer.alloc(data.length + 12);
    result.writeUInt32BE(data.length);
    result.write(type, 4);
    data.copy(result, 8);
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
    return result;
  }
  const png = (size, background) => sharp({create: {width: size, height: size, channels: 4, background}}).png().toBuffer();
  const poster = await png(128, 'red');
  const frame = await png(64, {r: 0, g: 0, b: 255, alpha: 0.5});
  const control = Buffer.alloc(26);
  control.writeUInt32BE(64, 4);
  control.writeUInt32BE(64, 8);
  control.writeUInt32BE(16, 12);
  control.writeUInt32BE(24, 16);
  const data = frame.indexOf('IDAT');
  const original = Buffer.concat([
    poster.subarray(0, 33), chunk('acTL', Buffer.from([0, 0, 0, 1, 0, 0, 0, 0])),
    poster.subarray(33, -12), chunk('fcTL', control),
    chunk('fdAT', Buffer.concat([Buffer.from([0, 0, 0, 1]), frame.subarray(data + 4, data + 4 + frame.readUInt32BE(data - 4))])),
    poster.subarray(-12),
  ]);
  const {display, media} = await readDisplay(Buffer.from('{"icon":"icon.png"}'), async () => original);
  assert.equal(display.icon, rawId(original));
  const pixels = await sharp(media.get(display.icon)).raw().toBuffer();
  assert.equal(pixels[3], 0);
  const start = (24 * 128 + 16) * 4;
  assert.equal(pixels[start + 3], 128);
  assert.ok(pixels[start + 2] > 220);
  assert.equal(pixels[start + 64 * 4 + 3], 0);
});

function oldListing(bytes) {
  const icon = imagePath('icon', bytes);
  const entry = {
    source: 'github', url: 'https://github.com/Owner/Project', repositoryId: 17,
    issue: 1, revision: 2, name: 'Project', author: 'Owner', types: [], description: '', display: {icon},
  };
  return {
    version: 1, updatedAt: '2025-01-01T00:00:00Z', entries: [withSource(entry, 42, entry)],
    types: {plugin: {en: 'Plugin', 'zh-Hans': '插件'}},
  };
}

function backfill(bytes) {
  return {
    index: oldListing(bytes), media: new Map(), commits: [], reads: 0, syncs: 0,
    async readIndex() { return {sha: 'current', index: this.index}; },
    async repository() { return {full_name: 'Owner/Project', owner: {id: 42}}; },
    async display(repo, options) {
      this.reads++;
      const {display, media} = await readDisplay(manifest, async () => bytes, options);
      this.media = media;
      return display;
    },
    async writeIndex(sha, updated, message, {updateTransport}) {
      assert.equal(sha, 'current');
      this.commits.push(updateTransport);
      this.index = updated;
      return {sha: 'updated', verified: true};
    },
    async syncTransport(sha, index) {
      assert.equal(sha, 'current');
      assert.equal(index, this.index);
      this.syncs++;
    },
  };
}

test('only manual migration replaces an existing WebP even for one byte saved', async t => {
  const output = t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  const bytes = await sharp({create: {width: 128, height: 128, channels: 3, background: 'pink'}})
    .withXmp('<x>' + 'A'.repeat(240) + '</x>').webp({lossless: true}).toBuffer();
  const api = backfill(bytes);
  const old = api.index;
  await syncTypes(api, {...old.types, pack: {en: 'Pack', 'zh-Hans': '包'}});
  assert.deepEqual(api.index.entries, old.entries);
  assert.equal(api.reads, 0);
  await migrateDirectory(api, true);
  assert.deepEqual(api.commits, []);
  assert.equal(api.syncs, 0);
  assert.equal(api.index, old);
  assert.ok(output.mock.calls.some(({arguments: [line]}) => /^media\/[a-f0-9]{64}\.avif \(\d+ bytes\)$/.test(line)));
  await migrateDirectory(api);
  assert.equal(api.index.transportVersion, 2);
  const [entry] = api.index.entries;
  assert.equal(entry.revision, old.entries[0].revision);
  assert.equal(approvedEntry(entry).display.icon, rawId(bytes));
  const path = entry.display.icon;
  const encoded = api.media.get(path);
  assert.equal(path, previewPath(encoded));
  assert.ok(bytes.length > encoded.length && bytes.length - encoded.length < bytes.length / 10);
  assert.deepEqual([...referencedMedia(api.index).keys()], [path]);
  assert.notDeepEqual(encodeTransport(api.index), encodeTransport({...api.index, entries: old.entries}));
  await migrateDirectory(api);
  assert.equal(api.reads, 2);
  assert.equal(api.syncs, 1);
  assert.deepEqual(api.commits, [true]);
});

test('small historical WebPs keep their URL and get a source digest, new uploads always use AVIF', async () => {
  const bytes = await sharp({create: {width: 128, height: 128, channels: 3, background: 'red'}})
    .webp({lossless: true}).toBuffer();
  const api = backfill(bytes);
  const old = api.index;
  const oldDisplay = old.entries[0].display;
  const waiting = await readDisplay(manifest, async () => bytes, {previous: oldDisplay});
  assert.deepEqual(waiting.display, oldDisplay);
  await migrateDirectory(api);
  assert.deepEqual(api.commits, [true]);
  assert.equal(api.index.transportVersion, 2);
  assert.equal(api.index.updatedAt, old.updatedAt);
  assert.deepEqual(encodeTransport(api.index), encodeTransport(old));
  const approved = approvedEntry(api.index.entries[0]);
  assert.equal(approved.display.icon, rawId(bytes));
  const fresh = await readDisplay(manifest, async () => bytes);
  const path = publishedEntries([approved], null, fresh.media)[0].display.icon;
  assert.match(path, /\.avif$/);
  assert.ok(fresh.media.get(path).length > bytes.length);
  assert.deepEqual(publishedEntries([approved], api.index, new Map()), api.index.entries);
  await migrateDirectory(api);
  assert.equal(api.reads, 1);
  assert.equal(api.syncs, 1);
  assert.deepEqual(api.commits, [true]);

  // A later verification that only adds a source hash must not trigger a cache refresh.
  const migrated = backfill(bytes);
  migrated.index.transportVersion = 2;
  await migrateDirectory(migrated);
  assert.deepEqual(migrated.commits, [false]);
  assert.deepEqual(migrated.index, api.index);
});

test('unavailable, transferred or changed sources cannot bypass review during migration', async t => {
  t.mock.method(console, 'warn', () => {});
  const bytes = await sample(256, 256);
  const changed = await sample(128, 128);
  for (const override of [
    {display: async () => undefined},
    {display: async () => { throw new Error('Unavailable repository'); }},
    {display: async (repo, options) => (await readDisplay(manifest, async () => changed, options)).display},
    {repository: async () => ({full_name: 'Other/Project', owner: {id: 99}})},
  ]) {
    const api = {...backfill(bytes), ...override};
    const old = structuredClone(api.index);
    await migrateDirectory(api);
    assert.deepEqual(api.commits, [true]);
    assert.deepEqual(api.index, {...old, transportVersion: 2});
  }
});
