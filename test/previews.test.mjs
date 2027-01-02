import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import {crc32} from 'node:zlib';
import test from 'node:test';
import sharp from 'sharp';
import {readDisplay} from '../src/display.mjs';
import {withSource} from '../src/patch.mjs';
import {approvedEntry, previewPath, publishedEntries, referencedMedia} from '../src/previews.mjs';
import {issueFor, readRequest} from '../src/requests.mjs';
import {changesFor, observe, observeDisplay} from '../src/tracking.mjs';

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

const types = {plugin: {en: 'Plugin', 'zh-Hans': '插件'}};
const repo = {id: 17, owner: {id: 42}, private: false, full_name: 'Owner/Project', description: '', topics: []};
const project = {...observe(repo, types).entry, issue: 1, revision: 2};
const webp = 'media/' + 'a'.repeat(64) + '.webp';

test('unchanged originals reuse published WebPs and changed originals always produce AVIF', async () => {
  const solid = color => sharp({create: {width: 128, height: 128, channels: 3, background: color}});
  const original = await solid('red').webp({lossless: true}).toBuffer();
  const entry = {...project, display: {icon: rawId(original)}};
  const approved = withSource(entry, repo.owner.id, entry);
  const published = {...approved, display: {icon: webp}};
  const previous = {entries: [published]};
  const unchanged = await readDisplay(manifest, async () => original, {previous: approved.tracking.source.display});
  assert.deepEqual(unchanged.display, entry.display);
  assert.equal(unchanged.media.size, 0);
  assert.deepEqual(approvedEntry(published), approved);
  assert.deepEqual([...referencedMedia(previous)], [[webp, 'icon']]);
  assert.deepEqual(publishedEntries([approved], previous, unchanged.media), [published]);

  const replacement = await solid('blue').webp({lossless: true}).toBuffer();
  const {display, media} = await readDisplay(manifest, async () => replacement, {previous: approved.tracking.source.display});
  assert.equal(display.icon, rawId(replacement));
  const updated = {...project, display, revision: 3};
  const [next] = publishedEntries([withSource(updated, repo.owner.id, updated)], previous, media);
  const bytes = media.get(display.icon);
  assert.ok(bytes.length > replacement.length);
  assert.equal(next.display.icon, previewPath(bytes));
  assert.equal(approvedEntry(next).display.icon, rawId(replacement));
  assert.equal(published.display.icon, webp);
});

test('a retained WebP follows the reviewed override while new author changes still trigger review', () => {
  const original = {icon: rawId('approved original')};
  const baseline = {icon: rawId('author update')};
  const tracked = withSource({...project, display: original}, repo.owner.id, {...project, display: baseline});
  const published = {...tracked, display: {icon: webp}};
  const current = approvedEntry(published);
  assert.deepEqual(current.tracking.source.display, baseline);
  assert.deepEqual(current.tracking.patch.display, original);
  assert.deepEqual(current.display, original);
  assert.deepEqual(publishedEntries([current], {entries: [published]}, new Map()), [published]);

  function observed(display) {
    const result = observe(repo, types, current);
    result.entry.display = display;
    observeDisplay(result, current);
    return result;
  }
  assert.deepEqual(changesFor(current, observed(baseline), types), {listed: current});
  const changed = {icon: rawId('another update')};
  const {listed, proposal} = changesFor(current, observed(changed), types);
  assert.equal(listed, current);
  assert.deepEqual(proposal.display, changed);
});

test('both the original baseline and effective approval require a digest, even under a patch', () => {
  const digest = rawId('image');
  for (const field of ['icon', 'background']) {
    const retained = {display: {[field]: webp}};
    const source = {display: {[field]: digest}};
    for (const entry of [
      retained,
      {...retained, tracking: {source: retained, patch: source}},
      {tracking: {source: retained, patch: {display: null}}},
      {...retained, tracking: {source, patch: retained}},
      {...retained, tracking: {source, patch: {display: {[field]: null}}}},
    ]) assert.throws(() => approvedEntry(entry), /Missing approved image source/);
    assert.deepEqual(approvedEntry({...retained, tracking: {source, patch: {}}}).display, source.display);
  }
});

test('historical bot Issues remain readable but their image paths cannot act as approved originals', () => {
  const entry = {...project, display: {icon: webp}};
  const issue = {...issueFor(entry, true, types), user: {login: 'github-actions[bot]'}};
  const request = readRequest(issue, types);
  assert.equal(request.entry.display.icon, webp);
  assert.throws(() => publishedEntries([request.entry], null, new Map()), /Missing approved image source/);
  for (const path of [webp.replace('.webp', '.avif'), '../' + webp, 'https://example.org/' + webp]) {
    assert.throws(() => readRequest({...issue, body: issue.body.replace(webp, path)}, types), /Invalid display icon/);
  }
});

test('invalid source images never bypass validation with a matching digest, and read failures propagate', async () => {
  const tooSmall = await sample(127, 127);
  const wrongFormat = await sharp(await sample(128, 128)).png().toBuffer();
  for (const [bytes, message] of [
    [tooSmall, /127 × 127/], [wrongFormat, /file extension/],
    [Buffer.alloc(5 * 1024 * 1024 + 1), /too large/], [Buffer.from('broken'), /Invalid or unsupported/],
  ]) {
    const result = await readDisplay(manifest, async () => bytes, {previous: {icon: rawId(bytes)}});
    assert.match(result.warnings.icon, message);
    assert.equal(result.display, undefined);
    assert.equal(result.media.size, 0);
  }
  const failure = new Error('Source unavailable');
  await assert.rejects(readDisplay(manifest, async () => { throw failure; }), error => error === failure);
});
