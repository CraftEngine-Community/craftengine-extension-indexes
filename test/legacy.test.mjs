import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import fs from 'node:fs/promises';
import {isAbsolute, relative, resolve, sep} from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import {repositoryEntry} from '../src/catalog.mjs';
import {readLegacyIndex} from '../src/legacy.mjs';
import {withSource} from '../src/patch.mjs';
import {splitIndex} from '../src/storage.mjs';

const header = {
  version: 1, transportVersion: 2, updatedAt: '2026-12-31T16:00:00.000Z',
  types: {plugin: {en: 'Plugin', 'zh-Hans': '插件'}},
};
const image = (width, height) => sharp({create: {width, height, channels: 3, background: 'red'}});
const icon = await image(128, 128).webp().toBuffer();
const banner = await image(700, 200).avif().toBuffer();
const mediaPath = (bytes, ext) => `media/${hash('sha256', bytes)}.${ext}`;
const webp = mediaPath(icon, 'webp');
const avif = mediaPath(banner, 'avif');

function project(issue, display) {
  const repo = repositoryEntry({id: issue, private: false, full_name: `Owner/Project${issue}`, topics: []}, header.types);
  const approved = Object.fromEntries(Object.keys(display).map(key => [key, 'sha256:' + hash('sha256', key)]));
  const source = {...repo, display: {icon: 'sha256:' + hash('sha256', 'newer original')}};
  const listing = withSource({...repo, issue, revision: 2, display: approved}, 42, source);
  return {...listing, display};
}

// Model a read-only checkout, including links, without needing symlink privileges on Windows.
function snapshot(t, index) {
  const root = resolve('snapshot');
  const files = splitIndex(index);
  const reads = [];
  const links = new Set();
  function key(file) {
    assert.ok(isAbsolute(file));
    const path = relative(root, file).split(sep).join('/');
    assert.ok(!path.startsWith('..'));
    return path;
  }
  t.mock.method(fs, 'lstat', async file => {
    const path = key(file);
    const directory = !path || [...files.keys()].some(name => name.startsWith(path + '/'));
    if (!directory && !files.has(path)) throw new Error(`Missing ${path}`);
    return {
      isDirectory: () => directory && !links.has(path),
      isFile: () => files.has(path) && !links.has(path),
      isSymbolicLink: () => links.has(path),
      size: directory ? 0 : Buffer.byteLength(files.get(path)),
    };
  });
  t.mock.method(fs, 'readFile', async file => {
    const path = key(file);
    reads.push(path);
    return Buffer.from(files.get(path));
  });
  return {files, reads, links, load: () => readLegacyIndex(root)};
}

test('restore approved records and original published bytes once per referenced path', async t => {
  const index = {
    ...header, entries: [project(51, {icon: webp, background: avif}), project(2, {icon: webp})],
    removed: [{issue: 104, request: 207, urlHash: 'c'.repeat(64)}],
  };
  const {files, reads} = snapshot(t, index);
  files.set(webp, icon).set(avif, banner);
  files.set('index.bjson', 'stale').set('entries/0-99/9.json', 'invalid');
  files.set('media/' + 'a'.repeat(64) + '.avif', 'unapproved').set('setup.mjs', 'throw new Error()');
  const result = await readLegacyIndex('./snapshot');
  assert.deepEqual(result, {index, media: new Map([[webp, icon], [avif, banner]])});
  assert.deepEqual(reads, ['index.json', 'entries/0-99/51.json', 'entries/0-99/2.json', 'removed/100-199/104.json', webp, avif]);
});

test('an empty snapshot needs no media or generated files', async t => {
  const index = {...header, entries: [], removed: []};
  const {load} = snapshot(t, index);
  assert.deepEqual(await load(), {index, media: new Map()});
});

test('missing records, malformed inputs, stale revisions and unapproved references fail closed', async t => {
  const entry = project(1, {icon: webp});
  const {files, load} = snapshot(t, {...header, entries: [entry]});
  const row = 'entries/0-99/1.json';
  await assert.rejects(load, /Missing media/);
  files.set(row, JSON.stringify({...entry, revision: 1}));
  await assert.rejects(load, /Project mismatch/);
  files.set(row, JSON.stringify({...entry, tracking: undefined}));
  await assert.rejects(load, /Missing approved image source/);
  files.set(row, JSON.stringify({...entry, types: ['unknown']}));
  await assert.rejects(load, /Unknown type/);
  files.set(row, JSON.stringify({...entry, display: {icon: '../' + webp}}));
  await assert.rejects(load, /Invalid display image path/);
  files.set(row, Buffer.from([0xff]));
  await assert.rejects(load, /utf-8/i);
  files.delete(row);
  await assert.rejects(load, /Missing entries/);
  files.set('index.json', '{');
  await assert.rejects(load, /Invalid JSON in index.json/);
});

test('links in manifest, record and media paths are rejected before reading through them', async t => {
  const {files, links, reads, load} = snapshot(t, {...header, entries: [project(1, {icon: webp})]});
  files.set(webp, icon);
  for (const path of ['index.json', 'entries', 'entries/0-99', 'entries/0-99/1.json', 'media', webp]) {
    links.add(path);
    reads.length = 0;
    await assert.rejects(load, /symbolic link/);
    assert.ok(!reads.some(file => file === path || file.startsWith(path + '/')));
    links.clear();
  }
});

test('verify file hashes, formats, decoding, dimensions and publishing limits', async t => {
  const {files, load} = snapshot(t, {...header, entries: [project(1, {icon: webp})]});
  const corrupt = Buffer.from('xxxxftypavif');
  for (const [path, bytes, error] of [
    [mediaPath(banner, 'webp'), icon, /SHA-256 mismatch/],
    [mediaPath(icon, 'avif'), banner, /SHA-256 mismatch/],
    [mediaPath(icon, 'avif'), icon, /Expected an AVIF/],
    [mediaPath(banner, 'webp'), banner, /Invalid WebP/],
    [mediaPath(corrupt, 'avif'), corrupt, /Invalid icon image/],
    [avif, banner, /Invalid icon image/],
    [webp, Buffer.alloc(1024 * 1024 + 1), /oversized/],
  ]) {
    files.set('entries/0-99/1.json', JSON.stringify(project(1, {icon: path})));
    files.set(path, bytes);
    await assert.rejects(load, error);
  }
  files.set('entries/0-99/1.json', JSON.stringify(project(1, {background: webp, icon: webp})));
  await assert.rejects(load, /both an icon and a background/);
});
