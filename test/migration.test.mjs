import assert from 'node:assert/strict';
import {splitIndex} from '../src/storage.mjs';
import test from 'node:test';
import {withSource} from '../src/patch.mjs';
import {issueFor} from '../src/requests.mjs';
import {encodeDirectory} from '../src/transport.mjs';
import {migrateDirectory, monitor, review, syncTypes} from '../src/workflows.mjs';

const types = {plugin: {en: 'Plugin', 'zh-Hans': '插件'}};
const index = {
  version: 1, updatedAt: '2026-12-31T16:00:00.000Z', types,
  entries: Array.from({length: 31}, (_, i) => ({
    issue: i + 1, revision: 1, source: 'external', url: 'https://example.org/' + i,
    name: 'Project ' + i, author: 'Team', description: 'Approved', types: ['plugin'],
  })),
};

function registry(source) {
  return {
    index: structuredClone(source), writes: [], syncs: [],
    async readIndex() { return {sha: this.index ? 'observed' : null, index: this.index}; },
    async writeIndex(sha, next, message, options) {
      this.writes.push({sha, next, options});
      this.index = next;
      return {sha: 'published', verified: true};
    },
    async syncTransport(sha, current) {
      this.syncs.push({sha, current});
      return this.repair;
    },
  };
}

test('dry run lists the expected files and byte counts without publishing or repairing anything', async t => {
  const output = t.mock.method(console, 'log', () => {});
  const next = {...index, transportVersion: 2};
  for (const original of [index, next]) {
    output.mock.resetCalls();
    const api = registry(original);
    await migrateDirectory(api, true);
    assert.deepEqual(api.index, original);
    assert.deepEqual(api.writes, []);
    assert.deepEqual(api.syncs, []);
    const lines = output.mock.calls.map(call => call.arguments[0]);
    for (const [name, text] of splitIndex(next)) assert.ok(lines.includes(`${name} (${Buffer.byteLength(text)} bytes)`));
    const directory = encodeDirectory(next);
    assert.equal(directory.size, 2);
    for (const [path, bytes] of directory) assert.ok(lines.includes(`${path} (${bytes.length} bytes)`));
  }
});

test('manual migration publishes the directory once even with no legacy artwork, then checks for damage', async () => {
  const api = registry(index);
  const next = {...index, transportVersion: 2};
  assert.equal(await migrateDirectory(api), 'published');
  assert.deepEqual(api.writes, [{sha: 'observed', next, options: {updateTransport: true}}]);
  assert.deepEqual(api.syncs, []);
  assert.equal(await migrateDirectory(api), undefined);
  api.repair = {sha: 'repaired', verified: true};
  assert.equal(await migrateDirectory(api), 'repaired');
  assert.deepEqual(api.syncs, [{sha: 'observed', current: next}, {sha: 'observed', current: next}]);
  assert.equal(api.writes.length, 1);
});

test('already optimized AVIFs are reused without contacting the original repository', async t => {
  const approved = {
    ...index.entries[0], source: 'github', url: 'https://github.com/Owner/Project', repositoryId: 17,
    name: 'Project', author: 'Owner', display: {icon: 'sha256:' + 'a'.repeat(64)},
  };
  const published = {...withSource(approved, 42, approved), display: {icon: 'media/' + 'b'.repeat(64) + '.avif'}};
  const original = {...index, entries: [published]};
  const api = registry(original);
  api.repository = t.mock.fn();
  await migrateDirectory(api);
  assert.equal(api.repository.mock.callCount(), 0);
  assert.deepEqual(api.index, {...original, transportVersion: 2});
  assert.deepEqual(api.writes[0].options, {updateTransport: true});
});

test('automatic jobs wait for migration, while brand-new directories start with the marker', async t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const api = registry(index);
  await syncTypes(api, types);
  const updated = {...types, tool: {en: 'Tool', 'zh-Hans': '工具'}};
  await syncTypes(api, updated);
  await monitor(api, types);
  assert.equal(warning.mock.callCount(), 3);
  for (const {arguments: [line]} of warning.mock.calls) assert.match(line, /Migrate extension directory and images/);
  assert.deepEqual(api.writes, []);
  assert.deepEqual(api.syncs, []);
  await migrateDirectory(api);
  await syncTypes(api, updated);
  assert.deepEqual(api.index.types, updated);
  assert.equal(api.index.transportVersion, 2);

  const empty = registry(null);
  await syncTypes(empty, types);
  assert.equal(empty.writes[0].sha, null);
  assert.deepEqual(empty.writes[0].options, {updateTransport: true});
  assert.equal(empty.index.version, 1);
  assert.equal(empty.index.transportVersion, 2);
});

test('merge and removal cannot overwrite an unmigrated index or close an Issue early', async () => {
  const api = registry(index);
  const entry = index.entries[0];
  for (const [command, login, body] of [
    ['/merge 9\n{}', 'github-actions[bot]', issueFor(entry, false, types).body],
    ['/remove', 'contributor', `### Entry\n\n1@1\n\n### Source\n\n${entry.url}\n\n### Reason\n\nRetired`],
  ]) {
    const issue = {number: 32, state: 'open', user: {login}, body};
    const comment = {id: 11, body: command, user: {type: 'User', id: 42, login: 'reviewer'}};
    api.get = async path => path.endsWith('/permission') ? {permission: 'admin'} : issue;
    await assert.rejects(review(api, types, {issue, comment}), /Migrate extension directory and images/);
    assert.equal(issue.state, 'open');
  }
  assert.deepEqual(api.writes, []);
  assert.deepEqual(api.syncs, []);
});

test('invalid snapshots, unknown formats and failed writes stop migration', async () => {
  await assert.rejects(migrateDirectory(registry(null)), /No data:index.json/);
  await assert.rejects(migrateDirectory(registry({...index, version: 0})), /Invalid index.json/);
  await assert.rejects(migrateDirectory(registry({...index, transportVersion: 3})), /Unsupported transportVersion/);
  const api = registry(index);
  api.writeIndex = async () => { throw new Error('Concurrent update'); };
  await assert.rejects(migrateDirectory(api), /Concurrent update/);
  assert.deepEqual(api.index, index);
  assert.deepEqual(api.syncs, []);
});
