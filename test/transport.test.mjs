import assert from 'node:assert/strict';
import {hash} from 'node:crypto';
import test from 'node:test';
import {inflateSync} from 'node:zlib';
import {encodeDirectory, encodeTransport, transportPath} from '../src/transport.mjs';

// Independently read the three BJSON types used on the wire, including byte lengths.
function decode(bytes) {
  const data = inflateSync(bytes);
  let offset = 0;
  function read() {
    const tag = data.readUInt8(offset++);
    if (tag === 2) return '';
    const width = 1 << (tag & 3);
    const size = width === 8 ? Number(data.readBigUInt64LE(offset)) : data.readUIntLE(offset, width);
    offset += width;
    const kind = tag & ~3;
    if (kind === 4) return size;
    const end = offset + size;
    assert.ok(end <= data.length);
    if (kind === 16) {
      const text = data.toString('utf8', offset, end);
      offset = end;
      return text;
    }
    assert.equal(kind, 32);
    const items = [];
    while (offset < end) items.push(read());
    assert.equal(offset, end);
    return items;
  }
  const root = read();
  assert.equal(offset, data.length);
  return root;
}

const index = {
  version: 1, updatedAt: '2026-12-31T16:00:00.123Z',
  types: {plugin: {en: 'Plugin', 'zh-Hans': '插件'}, tool: {en: 'Tool', 'zh-Hans': '工具'}},
  entries: [],
};
const labels = [['plugin', 'Plugin', '插件'], ['tool', 'Tool', '工具']];

function entry(issue) {
  return {
    issue, revision: 1, source: 'external', url: 'https://example.com/' + issue,
    name: 'Project ' + issue, author: '', description: '', types: [],
  };
}

function entries(count, start = 1) {
  return Array.from({length: count}, (_, i) => entry(start + i));
}

const project = {
  ...entry(1), revision: 3, source: 'github', url: 'https://github.com/Team/Game',
  name: 'Game', author: 'Team', types: ['tool', 'plugin'], description: 'Original',
  discord: 'https://discord.gg/Game', qq: 123456,
  display: {
    name: {en: 'Play', 'zh-Hans': '游戏🎮'}, author: {en: 'Player', 'zh-Hans': '玩家'},
    description: {en: 'Play now', 'zh-Hans': '开始游戏'},
    icon: 'media/' + 'a'.repeat(64) + '.avif', background: 'media/' + 'b'.repeat(64) + '.webp',
    accent: '#123456', discord: 'https://discord.gg/Team', qq: 234567,
  },
  translations: {
    name: {en: 'Fun', 'zh-Hans': '乐趣'}, author: {en: 'Friends', 'zh-Hans': '朋友'},
    description: {en: 'Join us', 'zh-Hans': '加入我们'},
  },
  tracking: {source: {description: 'Private review metadata'}},
};
const detail = [
  1, 3, project.url, 'Original', project.discord, '123456',
  project.display.icon, project.display.background, '#123456', project.display.discord, '234567',
  'Play now', '开始游戏', 'Join us', '加入我们',
];

test('an empty source index produces only a version 2 directory', () => {
  assert.equal(transportPath, 'index.bjson');
  const files = encodeDirectory(index);
  assert.deepEqual([...files.keys()], [transportPath]);
  assert.deepEqual(files.get(transportPath), encodeTransport(index));
  assert.deepEqual(decode(files.get(transportPath)), [
    2, Date.parse(index.updatedAt), labels, [], [], [],
    ['', '', ''], ['', '', '', ''], ['', '', '', ''], [], [], '',
  ]);
});

test('columns preserve source order and inline rows contain only public details in newest-first order', () => {
  const source = {...index, entries: [project, entry(42)]};
  const original = structuredClone(source);
  const files = encodeDirectory(source);
  assert.deepEqual(source, original);
  assert.deepEqual([...files.keys()], [transportPath]);
  assert.deepEqual(decode(files.get(transportPath)), [
    2, Date.parse(index.updatedAt), labels, [1, 42], [3, 1], [[1, 0], []],
    ['github\x1fexternal', 'Game\x1fProject 42', 'Team\x1f'],
    ['Play\x1f', '游戏🎮\x1f', 'Player\x1f', '玩家\x1f'],
    ['Fun\x1f', '乐趣\x1f', 'Friends\x1f', '朋友\x1f'],
    [[42, 1, entry(42).url, ...Array(12).fill('')], detail], [], '',
  ]);
});

test('the eleventh project adds a single content-addressed chunk shared by paging and search', () => {
  const firstPage = entries(10, 2);
  assert.equal(encodeDirectory({...index, entries: firstPage}).size, 1);
  const source = {...index, entries: [...firstPage, project]};
  const files = encodeDirectory(source);
  const root = files.get(transportPath);
  assert.deepEqual(root, encodeTransport(source));
  const [inline, chunks, searchHash] = decode(root).slice(9);
  assert.deepEqual(inline.map(row => row[0]), [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
  const [, details] = files.values();
  assert.deepEqual(chunks, [[hash('sha256', details), [1]]]);
  assert.equal(searchHash, chunks[0][0]);
  assert.deepEqual([...files.keys()], [transportPath, 'chunks/' + searchHash + '.bjson']);
  assert.deepEqual(decode(details), [2, [detail]]);

  const fullRange = encodeDirectory({...index, entries: entries(109)});
  const [ranges, shared] = decode(fullRange.get(transportPath)).slice(10);
  assert.equal(ranges[0][1].length, 99);
  assert.equal(shared, ranges[0][0]);
  assert.equal(fullRange.size, 2);
});

test('search combines full details across sparse hundred ranges in ascending issue order', () => {
  const source = {...index, entries: [entry(199), project, entry(100), entry(355), entry(99), ...entries(10, 401)]};
  const files = encodeDirectory(source);
  assert.deepEqual([...encodeDirectory(source)], [...files]);
  const [chunks, searchHash] = decode(files.get(transportPath)).slice(10);
  assert.deepEqual(chunks.map(([, issues]) => issues), [[1, 99], [100, 199], [355]]);
  const combined = [];
  for (const [digest, issues] of chunks) {
    const bytes = files.get('chunks/' + digest + '.bjson');
    assert.equal(hash('sha256', bytes), digest);
    const [version, rows] = decode(bytes);
    assert.equal(version, 2);
    assert.deepEqual(rows.map(row => row[0]), issues);
    combined.push(...rows);
  }
  const search = files.get('chunks/' + searchHash + '.bjson');
  assert.equal(hash('sha256', search), searchHash);
  assert.deepEqual(combined[0], detail);
  assert.deepEqual(decode(search), [2, combined]);
  assert.equal(files.size, 5);
});

test('a non-inline edit changes its range and the search file, leaving other ranges reusable', () => {
  const source = {...index, entries: entries(209)};
  const hashes = input => [...encodeDirectory(input).keys()].slice(1);
  const original = hashes(source);
  assert.equal(original.length, 3);
  source.updatedAt = '2027-01-02T00:00:00Z';
  source.types = {tool: index.types.tool};
  source.entries[0].name = 'New title';
  source.entries.at(-1).description = 'Updated inline description';
  source.entries.reverse();
  assert.deepEqual(hashes(source), original);
  source.entries.at(-1).revision++;
  const revision = hashes(source);
  assert.notEqual(revision[0], original[0]);
  assert.equal(revision[1], original[1]);
  assert.notEqual(revision[2], original[2]);
  source.entries.at(-1).display = {icon: project.display.icon};
  const edit = hashes(source);
  assert.notEqual(edit[0], revision[0]);
  assert.equal(edit[1], revision[1]);
  assert.notEqual(edit[2], revision[2]);
  source.entries.push(entry(210));
  const added = hashes(source);
  assert.equal(added.length, 4);
  assert.deepEqual(added.slice(0, 2), edit.slice(0, 2));
  assert.notEqual(added[3], edit[2]);
});

test('invalid text cannot corrupt columns, inline rows, chunked details or search', () => {
  for (const field of [
    {name: 'A\x1fB'}, {author: '\ud800'}, {translations: {author: {en: 'A\0B'}}},
    {description: 'A\nB'}, {display: {description: {'zh-Hans': '\x7f'}}},
    {display: {qq: {}}}, {url: 'A\x1fB'}, {discord: 1},
  ]) {
    for (const rest of [[], entries(10, 2)]) {
      const source = {...index, entries: [{...entry(1), ...field}, ...rest]};
      assert.throws(() => encodeDirectory(source), /Invalid text/);
    }
  }
});

test('one thousand listings produce a root, ten detail chunks and a search file covering the same 990 rows', () => {
  const projects = entries(1000);
  for (const item of projects) item.description = hash('sha256', item.url).repeat(5);
  const files = encodeDirectory({...index, entries: projects});
  const root = files.get(transportPath);
  const [inline, chunks, searchHash] = decode(root).slice(9);
  assert.equal(files.size, 12);
  assert.equal(inline.length, 10);
  assert.deepEqual(chunks.map(([, issues]) => issues.length), [99, ...Array(8).fill(100), 91]);
  const remaining = projects.slice(0, 990).map(item => item.issue);
  assert.deepEqual(chunks.flatMap(([, issues]) => issues), remaining);
  assert.deepEqual(inline.map(row => row[0]), projects.slice(-10).reverse().map(item => item.issue));
  const combined = chunks.flatMap(([digest, issues], group) => {
    const [version, rows] = decode(files.get('chunks/' + digest + '.bjson'));
    assert.equal(version, 2);
    assert.ok(rows.every(row => row.length === 15 && Math.floor(row[0] / 100) === group));
    assert.deepEqual(rows.map(row => row[0]), issues);
    return rows;
  });
  const search = files.get('chunks/' + searchHash + '.bjson');
  assert.deepEqual(decode(search), [2, combined]);
  assert.ok(root.length < search.length);
});
