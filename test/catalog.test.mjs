import assert from 'node:assert/strict';
import test from 'node:test';
import types from '../types.json' with {type: 'json'};
import {
  checkEntry, checkIndex, checkTypes, discoveredEntry, identityKeys, manualEntry, parseTypes, topic,
} from '../src/catalog.mjs';
import {issueFor, parseCommand, readRequest} from '../src/requests.mjs';
import {readDisplay, retainFiltered} from '../src/display.mjs';
import {changesFor, observe} from '../src/tracking.mjs';

test('type registration drives discovery, localized labels and manual selection', () => {
  const base = {plugin: types.plugin, resourcepack: types.resourcepack};
  const registry = checkTypes({...base, tool: types.tool});
  assert.deepEqual(registry.tool, {en: 'Tool', 'zh-Hans': '工具'});
  const project = discoveredEntry({
    id: 45, private: false, full_name: 'Owner/Tools',
    topics: ['plugin', topic, 'java', 'tool', 'resourcepack', 'plugin'],
  }, registry);
  assert.deepEqual(project.types, ['plugin', 'resourcepack', 'tool']);
  assert.deepEqual(parseTypes(' Plugin, resourcepack，tool   Plugin ', registry), project.types);
  const editor = manualEntry('external', {source: 'https://example.org/editor', name: 'Pack Editor', types: 'tool'}, types);
  assert.deepEqual(editor.types, ['tool']);
  assert.throws(() => parseTypes('tool', base));
  assert.throws(() => parseTypes('constructor', base));
  assert.throws(() => checkTypes({[topic]: types.plugin}));
  assert.throws(() => checkTypes({newtype: {en: 'Tools'}}));
});

test('manual sources are explicit, normalized and compared without contacting their hosts', () => {
  const make = (kind, source) => manualEntry(kind, {source, name: 'Test', types: 'plugin'}, types);
  const github = make('github', 'https://github.com/Example/Repo.git/');
  assert.equal(github.url, 'https://github.com/Example/Repo');
  assert.deepEqual(identityKeys(github), identityKeys(make('github', 'example/repo')));
  const external = make('external', 'https://EXAMPLE.org:443/path/');
  assert.deepEqual(identityKeys(external), identityKeys(make('external', 'https://example.org/path')));
  for (const url of [' ', 'github.com/a/b', 'owner/..', 'owner/repo/issues', 'https://example.org/user/repo']) {
    assert.throws(() => make('github', url));
  }
  for (const url of [' ', 'javascript:alert(1)', 'https://user:pass@foo.com', 'http://foo.com', 'https://github.com/a/b']) {
    assert.throws(() => make('external', url));
  }
  assert.throws(() => make('unknown', 'https://example.org'));
  assert.deepEqual(manualEntry('github', {source: 'Owner/Repo'}, types).types, []);
});

test('a proposal round-trips as data, including Markdown, without accepting untrusted fields', () => {
  const description = 'See ``` or /approve. <script>alert(1)</script>';
  const entry = manualEntry('github', {source: 'owner/repo', types: 'plugin', description}, types);
  const issue = {...issueFor(entry, false, types), user: {login: 'github-actions[bot]'}};
  assert.deepEqual(readRequest(issue, types).entry, entry);
  assert.deepEqual(checkEntry({...entry, issue: 5, revision: 999, hidden: true}, types), entry);
  assert.throws(() => checkEntry({...entry, types: ['plugin', 'plugin']}, types));
  assert.throws(() => checkEntry({...entry, url: 'data:text/plain,hello'}, types));
  assert.deepEqual(checkEntry({...entry, types: []}, types).types, []);
  assert.equal(readRequest({...issue, user: {login: 'stranger'}}, types), null);
  assert.equal(parseCommand('/approve plugin\n/reject'), null);
  assert.equal(parseCommand('/approved'), null);
});

test('bad snapshots and removal of a type still in use fail validation', () => {
  const entry = {...manualEntry('external', {source: 'https://example.com/repo', name: 'Pack', types: 'plugin'}, types), issue: 4, revision: 1};
  const index = {version: 1, updatedAt: '2026-08-01T00:00:00Z', types, entries: [entry]};
  checkIndex(index);
  assert.throws(() => checkIndex({...index, version: 2}));
  assert.throws(() => checkIndex({...index, entries: [{...entry, revision: 0}]}));
  assert.throws(() => checkIndex({...index, entries: [entry, {...entry, issue: 5}]}));
  assert.throws(() => checkIndex({...index, entries: [entry, {...entry, url: 'https://example.com/another'}]}));
  assert.throws(() => checkIndex({...index, entries: [{...entry, source: 'github', url: 'https://github.com/owner/repo'}]}));
  assert.throws(() => checkIndex({...index, types: {resourcepack: types.resourcepack}}));
});

test('a mixed update removes deleted fields but holds replacements and additions for review', () => {
  const repo = {id: 42, owner: {id: 1}, private: false, full_name: 'Owner/Example', description: 'Original', topics: ['plugin']};
  const {entry, tracking} = observe(repo, types);
  const current = {
    ...entry, tracking, issue: 1, revision: 1,
    display: {
      background: `media/${'a'.repeat(64)}.png`,
      description: {en: 'Approved', 'zh-Hans': '原简介'},
      accent: '#ffeedd',
    },
  };
  tracking.source.display = current.display;
  const upstream = observe({...repo, description: null, topics: []}, types);
  upstream.entry.display = {description: {en: 'Replacement'}, discord: 'https://discord.gg/example'};
  const {listed, proposal} = changesFor(current, upstream, types);
  assert.equal(listed.description, '');
  assert.deepEqual(listed.types, []);
  assert.deepEqual(listed.display, {description: {en: 'Approved'}});
  assert.deepEqual(proposal.display, upstream.entry.display);
  assert.deepEqual(changesFor(listed, upstream, types), {listed, proposal});
  assert.equal(changesFor(current, upstream, types, false).listed.display, current.display);
});

test('review previews exclude invalid display fields without losing valid siblings or previous approvals', async () => {
  const manifest = {
    name: {en: 'Lanterns', 'zh-Hans': ''}, author: 'Studio', qq: 12345678,
    discord: 'https://untrusted.example/invite', accent: 'red', icon: 'https://untrusted.example/icon.png',
  };
  const {display, warnings, media} = await readDisplay(Buffer.from(JSON.stringify(manifest)));
  assert.deepEqual(display, {name: {en: 'Lanterns'}, author: {en: 'Studio'}, qq: '12345678'});
  assert.equal(media.size, 0);
  const entry = {...manualEntry('github', {source: 'Owner/Repo'}, types), display};
  const issue = issueFor(entry, true, types, warnings);
  assert.ok(issue.body.indexOf('[!WARNING]') >= 0 && issue.body.indexOf('[!WARNING]') < issue.body.indexOf('```json'));
  assert.match(issue.body, /Discord excluded.*discord\.gg/);
  assert.match(issue.body, /Icon excluded.*repository-relative/);
  assert.doesNotMatch(issue.body, /untrusted/);
  const old = {name: {en: 'Old', 'zh-Hans': '灯笼'}, discord: 'https://discord.gg/Good', accent: '#123456'};
  const restored = retainFiltered(display, old, warnings);
  assert.deepEqual(restored.name, {en: 'Lanterns', 'zh-Hans': '灯笼'});
  assert.equal(restored.discord, old.discord);
  assert.equal(restored.accent, old.accent);
  const broken = await readDisplay(Buffer.from('{'));
  assert.match(broken.warnings.manifest, /JSON/);
  assert.deepEqual(retainFiltered(broken.display, old, broken.warnings), old);
});
