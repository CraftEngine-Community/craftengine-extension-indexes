import assert from 'node:assert/strict';
import test from 'node:test';
import {checkIndex} from '../src/catalog.mjs';
import {withSource} from '../src/patch.mjs';
import {isRecordPath, joinIndex, splitIndex} from '../src/storage.mjs';

const header = {
  version: 1, transportVersion: 2, updatedAt: '2026-12-31T16:00:00.000Z',
  types: {plugin: {en: 'Plugin', 'zh-Hans': '插件'}},
};
const upstream = {
  source: 'github', url: 'https://github.com/che11111/WoodworkingSaw', repositoryId: 411,
  name: 'WoodworkingSaw', author: 'che11111', description: 'Original', types: ['plugin'],
};
const project = withSource({
  ...upstream, issue: 51, revision: 2, lastEdit: 61, description: 'Curated',
  translations: {name: {'zh-Hans': '木工锯'}}, extra: {nested: [1, false, null]},
}, 202, upstream);
const external = {
  issue: 2, revision: 1, source: 'external', url: 'https://example.org/pack',
  name: 'Pack', author: '', description: '', types: [],
};
const removed = [
  {issue: 150, request: 201, urlHash: 'a'.repeat(64), repositoryId: 517},
  {issue: 8, request: 13, urlHash: 'b'.repeat(64)},
];
const index = {...header, entries: [project, external], removed, extra: {enabled: true}};
const manifest = {
  ...header, extra: {enabled: true}, projects: {'51@2': 'WoodworkingSaw · che11111', '2@1': 'Pack'},
  removed: [150, 8],
};
const records = [
  ['entries/0-99/51.json', project],
  ['entries/0-99/2.json', external],
  ['removed/100-199/150.json', removed[0]],
  ['removed/0-99/8.json', removed[1]],
];

test('the manifest and individual JSON files round-trip in review order, including tracking and extra fields', async () => {
  const original = structuredClone(index);
  const files = splitIndex(index);
  assert.deepEqual(index, original);
  assert.deepEqual([...files], [['index.json', manifest], ...records].map(([path, row]) =>
    [path, JSON.stringify(row, null, 2) + '\n']));
  let reads = 0;
  const restored = await joinIndex(JSON.parse(files.get('index.json')), async paths => {
    reads++;
    assert.deepEqual(paths, records.map(([path]) => path));
    return new Map(paths.toReversed().map(path => [path, files.get(path)]));
  });
  assert.equal(reads, 1);
  assert.deepEqual(restored, original);
  checkIndex(restored);
  assert.deepEqual([...splitIndex(restored)], [...files]);
});

test('an empty directory keeps the distinction between absent and empty removal history', async () => {
  for (const history of [{}, {removed: []}]) {
    const input = {...header, entries: [], ...history};
    const files = splitIndex(input);
    assert.deepEqual([...files.keys()], ['index.json']);
    const root = JSON.parse(files.get('index.json'));
    assert.deepEqual(root, {...header, projects: {}, ...history});
    assert.deepEqual(await joinIndex(root, assert.fail), input);
  }
});

test('record paths use exact unpadded hundred ranges, even at the safe integer boundary', () => {
  for (const [issue, range] of [
    [1, '0-99'], [99, '0-99'], [100, '100-199'], [199, '100-199'], [200, '200-299'],
    [10000, '10000-10099'], [Number.MAX_SAFE_INTEGER, '9007199254740900-9007199254740999'],
  ]) {
    const path = `entries/${range}/${issue}.json`;
    assert.ok(splitIndex({...header, entries: [{...external, issue}]}).has(path));
    assert.ok(isRecordPath(path));
    assert.ok(isRecordPath(path.replace('entries', 'removed')));
  }
  for (const path of [
    'entries/0000-0099/51.json', 'entries/100-199/99.json', 'removed/0-98/15.json', 'entries/0-99/0.json',
    'entries/0-99/01.json', 'entries/0-99/1.json/../2.json', 'entries/0-99/1.json?raw=1', 'media/0-99/1.json',
    'entries/9007199254740900-9007199254740999/9007199254740992.json', null, [], 1,
  ]) assert.equal(isRecordPath(path), false);
});

test('splitting rejects ambiguous snapshots and duplicate or unsafe identifiers', () => {
  for (const changes of [
    {projects: {}}, {version: 2}, {transportVersion: 1}, {updatedAt: 'bad'}, {types: []},
    {entries: {}}, {entries: [project, {...project, revision: 3}]}, {entries: [null]},
    {entries: [{...project, name: ''}]}, {entries: [{...project, author: 1}]},
    {removed: [8]}, {removed: [{...removed[0], issue: 51}]}, {removed: [{...removed[0], request: 2}]},
    {removed: [removed[0], removed[0]]}, {removed: null},
  ]) assert.throws(() => splitIndex({...index, ...changes}));
  for (const id of [0, -1, '1', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    for (const field of ['issue', 'revision']) {
      assert.throws(() => splitIndex({...index, entries: [{...project, [field]: id}]}));
    }
  }
});

test('invalid manifest references fail before any records are requested', async t => {
  const read = t.mock.fn();
  for (const changes of [
    {entries: []}, {projects: []}, {projects: null}, {projects: {'51@1': 'A', '51@2': 'B'}},
    {projects: {'51@2': 3}}, {removed: [150, 150]}, {removed: [51]}, {removed}, {removed: ['150']},
    {removed: [-1]}, {removed: [0]}, {removed: [Number.MAX_SAFE_INTEGER + 1]}, {transportVersion: 3},
  ]) await assert.rejects(joinIndex({...manifest, ...changes}, read));
  for (const key of [
    '../51@2', '51@2/../../data', '0@1', '01@2', '51@01', '1@0', '2.2@1', '1@-1', '1@1e3',
    '9007199254740992@1', '1@9007199254740992', '__proto__', 'constructor',
  ]) await assert.rejects(joinIndex({...header, projects: {[key]: 'Project'}}, read));
  assert.equal(read.mock.callCount(), 0);
});

test('missing or inconsistent files never produce a partial review index', async () => {
  const files = new Map(records.map(([path, row]) => [path, JSON.stringify(row)]));
  for (const bad of [null, {}, new Map(), new Map([...files, ['unexpected', '{}']])]) {
    await assert.rejects(joinIndex(manifest, async () => bad));
  }
  for (const row of [null, [], {...project, issue: 1}, {...project, revision: 3},
    {...project, name: 'Renamed'}, {...project, author: 'Other'}]) {
    await assert.rejects(joinIndex(manifest, async () => new Map(files).set(records[0][0], JSON.stringify(row))));
  }
  for (const value of ['{', 2, undefined, JSON.stringify(removed[1]), JSON.stringify({...removed[0], request: 51})]) {
    await assert.rejects(joinIndex(manifest, async () => new Map(files).set(records[2][0], value)));
  }
  const unavailable = new Error('Read failed');
  await assert.rejects(joinIndex(manifest, async () => { throw unavailable; }), error => error === unavailable);
});

test('one thousand projects load in one batch and a revision touches only one record plus the manifest', async () => {
  const entries = Array.from({length: 1000}, (_, i) => ({
    ...external, issue: i + 1, name: 'Project ' + i, url: 'https://example.org/' + i,
  }));
  const input = {...header, entries};
  const files = splitIndex(input);
  assert.equal(files.size, 1001);
  const restored = await joinIndex(JSON.parse(files.get('index.json')), async paths => {
    assert.equal(paths.length, 1000);
    assert.ok(paths.every(isRecordPath));
    return new Map(paths.map(path => [path, files.get(path)]));
  });
  assert.deepEqual(restored, input);
  restored.entries[313].revision++;
  restored.entries[313].description = 'New text';
  const changed = [...splitIndex(restored)].filter(([path, content]) => files.get(path) !== content);
  assert.deepEqual(changed.map(([path]) => path), ['index.json', 'entries/300-399/314.json']);
});
