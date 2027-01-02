import assert from 'node:assert/strict';
import test from 'node:test';
import {repositoryEntry, topic} from '../src/catalog.mjs';
import {RateLimitError} from '../src/github.mjs';
import {withSource} from '../src/patch.mjs';
import {planScan, runScan, serializeCheckpoint} from '../src/scan.mjs';
import {transportVersion} from '../src/transport.mjs';

const types = {plugin: {en: 'Plugin', 'zh-Hans': '插件'}};
const now = 1_800_000_000_000;
const retryAt = now + 300_000;
const fullScan = planScan('', true);
const repo = id => ({id, full_name: 'Owner/Project' + id, owner: {id: 101}, private: false, topics: [topic], description: null});

test.beforeEach(t => { t.mock.method(console, 'log', () => {}); });

function registry(count = 0) {
  const entries = Array.from({length: count}, (_, i) => {
    const source = repositoryEntry(repo(i + 1), types);
    return withSource({...source, issue: 1001 + i, revision: 1}, 101, source);
  });
  return {
    get store() { return this; },
    index: {version: 1, transportVersion, entries, types, updatedAt: new Date(now).toISOString()},
    issues: [], lookups: [], commits: [],
    async *pages(path) {
      if (path === '/labels') {
        for (const name of ['automated', 'manual', 'rejected', 'duplicate', 'superseded']) yield {name};
      } else {
        assert.equal(path, '/issues');
        yield* this.issues;
      }
    },
    async post(path, payload) {
      assert.equal(path, '/issues');
      const issue = {...payload, number: 2001 + this.issues.length, state: 'open', user: {login: 'github-actions[bot]'}};
      this.issues.push(issue);
      return issue;
    },
    async searchTopic() { return []; },
    async readIndex() { return {index: this.index}; },
    async writeIndex(etag, index) {
      this.index = index;
      const hash = String(this.commits.length + 1).padStart(64, '0');
      this.commits.push(hash);
      return {hash};
    },
    async repository(entry) {
      const id = entry.repositoryId;
      this.lookups.push(id);
      if (id === this.throttle) throw new RateLimitError(retryAt);
      return {...repo(id), topics: [topic, 'plugin']};
    },
  };
}

test('only due checkpoints or full scans start work, and caches carry only numeric IDs and retry metadata', t => {
  const warning = t.mock.method(console, 'warn', () => {});
  const saved = {phase: 'monitor', pending: [7, 7, 8], retryAt, backoff: 1};
  const raw = serializeCheckpoint({...saved, credentials: 'secret'});
  assert.deepEqual(JSON.parse(raw), saved);
  assert.equal(planScan(serializeCheckpoint(null), false), null);
  assert.deepEqual(fullScan, {phase: 'discover', pending: null, backoff: 0});
  for (const full of [false, true]) {
    assert.equal(planScan(raw, full, now), null);
    assert.deepEqual(planScan(raw, full, retryAt), {phase: 'monitor', pending: [7, 8], backoff: 1});
  }
  for (const bad of [{phase: 'review'}, {pending: []}, {pending: [0]}, {pending: ['8']},
    {pending: [Number.MAX_SAFE_INTEGER + 1]}, {retryAt: 'later'}, {backoff: 99}]) {
    assert.equal(planScan(JSON.stringify({...saved, ...bad}), false), null);
  }
  assert.deepEqual(planScan('bad json', true), fullScan);
  assert.ok(warning.mock.callCount());
});

test('replay of interrupted discovery deduplicates created issues and rechecks only still-eligible IDs', async () => {
  const api = registry();
  const repos = Array.from({length: 54}, (_, i) => repo(i + 1));
  const displays = [];
  api.searchTopic = async () => repos;
  api.display = async ({id}) => {
    displays.push(id);
    if (id === 52) throw new RateLimitError(retryAt);
  };
  const {checkpoint} = await runScan(api, types, fullScan);
  assert.deepEqual(checkpoint, {phase: 'discover', pending: [51, 52, 53, 54], retryAt, backoff: 0});
  assert.equal(api.issues.length, 51);
  assert.equal(displays.at(-1), 52);
  api.searchTopic = async () => [repo(55), repo(54), repo(52), repo(51), repo(52), repo(1)];
  api.display = async ({id}) => { displays.push(id); };
  const result = await runScan(api, types, planScan(serializeCheckpoint(checkpoint), false, retryAt));
  assert.deepEqual(result, {checkpoint: null, discoveryError: undefined});
  assert.deepEqual(displays.slice(52), [52, 54]);
  assert.equal(api.issues.length, 53);
});

test('one thousand matching repositories share issue history and metadata across batches', async t => {
  const api = registry(1001);
  const reads = t.mock.method(api, 'readIndex');
  const pages = api.pages;
  let issueReads = 0;
  api.pages = async function* (path, query) {
    if (path === '/issues') issueReads++;
    yield* pages.call(this, path, query);
  };
  api.searchTopic = t.mock.fn(async () => Array.from({length: 1000}, (_, i) => repo(i + 1)));
  api.display = t.mock.fn();
  const result = await runScan(api, types, fullScan, () => {});
  assert.deepEqual(result, {checkpoint: null, discoveryError: undefined});
  assert.equal(api.searchTopic.mock.callCount(), 1);
  assert.deepEqual(api.lookups, [1001]);
  assert.equal(api.display.mock.callCount(), 1001);
  assert.ok(reads.mock.callCount() <= 3);
  assert.ok(issueReads >= 1 && issueReads <= 2);
  assert.equal(api.issues.length, 0);
});

test('time spent on setup and discovery counts towards the deadline, and only the unfinished IDs carry over', async t => {
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const api = registry();
  api.searchTopic = async () => Array.from({length: 52}, (_, i) => repo(i + 1));
  api.display = async ({id}) => { if (id === 50) clock += 60_000; };
  const {checkpoint, timedOut} = await runScan(api, types, fullScan, undefined, now - 9 * 60_000);
  assert.equal(timedOut, true);
  assert.deepEqual(checkpoint, {phase: 'discover', pending: [51, 52], retryAt: clock, backoff: 0});
  assert.equal(api.issues.length, 50);
  const resumed = planScan(serializeCheckpoint(checkpoint), false);
  assert.equal((await runScan(api, types, resumed)).checkpoint, null);
  assert.equal(api.issues.length, 52);
});

test('monitoring yields at a batch boundary without losing published updates or repeating finished work', async t => {
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const api = registry(51);
  const {checkpoint, timedOut} = await runScan(api, types, fullScan, () => { clock += 10 * 60_000; });
  assert.equal(timedOut, true);
  assert.deepEqual(checkpoint, {phase: 'monitor', pending: [1051], retryAt: clock, backoff: 0});
  assert.equal(api.lookups.length, 50);
  assert.equal(api.commits.length, 1);
  const resumed = planScan(serializeCheckpoint(checkpoint), false);
  assert.equal((await runScan(api, types, resumed, () => {})).checkpoint, null);
  assert.equal(api.lookups.length, 51);
  assert.equal(api.commits.length, 2);
});

test('monitoring resumes the interrupted batch by issue number and keeps prior publications', async () => {
  const api = registry(53);
  api.throttle = 52;
  const published = [];
  const {checkpoint} = await runScan(api, types, fullScan, hash => published.push(hash));
  assert.deepEqual(checkpoint, {phase: 'monitor', pending: [1051, 1052, 1053], retryAt, backoff: 0});
  assert.equal(api.lookups.length, 52);
  assert.equal(api.commits.length, 1);
  assert.deepEqual(published, api.commits);
  api.throttle = null;
  api.searchTopic = () => assert.fail('Discovery is complete');
  const resumed = planScan(serializeCheckpoint(checkpoint), true, retryAt);
  const result = await runScan(api, types, resumed, hash => published.push(hash));
  assert.deepEqual(result, {checkpoint: null, discoveryError: undefined});
  assert.deepEqual(api.lookups.slice(52), [51, 52, 53]);
  assert.deepEqual(published, api.commits);
  assert.equal(api.commits.length, 2);
  assert.ok(api.index.entries.every(entry => entry.revision === 2));
});

test('a limit reading Issues after a successful publication replays the batch without a second commit', async () => {
  const api = registry(1);
  const pages = api.pages;
  api.pages = async function* (path) {
    if (path === '/issues') throw new RateLimitError(retryAt);
    yield* pages.call(this, path);
  };
  const published = [];
  const {checkpoint} = await runScan(api, types, fullScan, hash => published.push(hash));
  assert.deepEqual(checkpoint.pending, [1001]);
  assert.equal(published.length, 1);
  api.pages = pages;
  const resumed = planScan(serializeCheckpoint(checkpoint), false, retryAt);
  const result = await runScan(api, types, resumed, () => assert.fail('Already published'));
  assert.equal(result.checkpoint, null);
  assert.deepEqual(api.lookups, [1, 1]);
  assert.deepEqual(api.commits, published);
});

test('limits before enumeration preserve the phase, respect server time and back off without hints', async t => {
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const api = registry();
  api.readIndex = async () => { throw new RateLimitError(); };
  let plan = fullScan;
  for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
    const {checkpoint} = await runScan(api, types, plan);
    assert.equal(checkpoint.phase, 'monitor');
    assert.equal(checkpoint.pending, null);
    assert.equal(checkpoint.retryAt, clock + minutes * 60_000);
    clock = checkpoint.retryAt;
    plan = planScan(serializeCheckpoint(checkpoint), false);
  }
  api.pages = async function* () { throw new RateLimitError(clock + 30_000); };
  const {checkpoint} = await runScan(api, types, plan);
  assert.deepEqual(checkpoint, {...plan, retryAt: clock + 30_000});
});

test('ordinary errors stay visible and failed discovery does not prevent independent monitoring', async () => {
  const api = registry(1);
  const denied = Object.assign(new Error('Permission denied'), {status: 403});
  api.searchTopic = async () => { throw denied; };
  api.throttle = 1;
  const {checkpoint, discoveryError} = await runScan(api, types, fullScan, () => {});
  assert.equal(discoveryError, denied);
  assert.deepEqual(checkpoint, {phase: 'monitor', pending: [1001], retryAt, backoff: 0});
  api.readIndex = async () => { throw denied; };
  await assert.rejects(runScan(api, types, planScan(serializeCheckpoint(checkpoint), false, retryAt)), denied);
});
