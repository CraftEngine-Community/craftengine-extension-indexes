import assert from 'node:assert/strict';
import test from 'node:test';
import blocklist from '../blocklist.json' with {type: 'json'};
import types from '../types.json' with {type: 'json'};
import {readRequest} from '../src/requests.mjs';
import {monitor, previewRequest, propose, review, skipDeclined, syncTypes} from '../src/workflows.mjs';

test.beforeEach(t => { t.mock.method(console, 'log', () => {}); });

function repo(id, name, ...tags) {
  return {id, full_name: `Owner/${name}`, owner: {id: 101}, private: false, topics: ['craftengine-extension', ...tags]};
}

function form({target, platform = 'github', source = 'Owner/Example', name = 'Example', types = 'plugin',
  description = '_No response_'} = {}) {
  return [
    ...(target ? [['Entry', target]] : []),
    ['Platform', platform], ['Source', source], ['Name', name], ['Types', types],
    ['Author', '_No response_'], ['Description', description],
  ].map(([label, value]) => `### ${label}\r\n\r\n${value}`).join('\r\n\r\n');
}

class Registry {
  repos = [repo(17, 'Example', 'plugin')];
  lookups = [];
  issues = [];
  comments = [];
  triggers = [];
  commentId = 0;
  commits = [];

  open(body, login = 'contributor') {
    const issue = {number: this.issues.length + 1, state: 'open', user: {login}, body};
    this.issues.push(issue);
    return issue;
  }

  async searchTopic(topic) {
    assert.equal(topic, 'craftengine-extension');
    return this.repos.filter(repo => repo.topics.includes(topic));
  }

  async repository({source, url, repositoryId}) {
    assert.equal(source, 'github');
    this.lookups.push(repositoryId ?? url);
    const live = this.repos.find(repo => repositoryId ? repo.id === repositoryId
      : repo.full_name.toLowerCase() === new URL(url).pathname.slice(1).toLowerCase());
    if (!live) throw Object.assign(new Error('Repository unavailable'), {status: 404});
    return structuredClone(live);
  }

  async ownerId(login) {
    return this.repos.find(repo => repo.full_name.startsWith(login + '/')).owner.id;
  }

  async *pages(path, query) {
    const thread = /^\/issues\/(\d+)\/comments$/.exec(path);
    if (thread) {
      yield* structuredClone(this.comments.filter(reply => reply.issue === Number(thread[1])));
      return;
    }
    assert.equal(path, '/issues');
    assert.ok(['open', 'all'].includes(query.state));
    const issues = this.issues.filter(issue => query.state === 'all' || issue.state === query.state);
    yield* structuredClone(query.direction === 'desc' ? issues.reverse() : issues);
  }

  async get(path) {
    if (path.startsWith('/issues/comments/')) {
      const id = Number(path.split('/').at(-1));
      const comment = [...this.triggers, ...this.comments].find(item => item.id === id);
      if (!comment) throw Object.assign(new Error('Comment removed'), {status: 404});
      return structuredClone(comment);
    }
    const actor = /^\/collaborators\/reviewer-(\w+)\/permission$/.exec(path);
    if (actor) return {permission: actor[1]};
    assert.match(path, /^\/issues\/\d+$/);
    return structuredClone(this.issues[path.split('/')[2] - 1]);
  }

  async post(path, {body, labels}) {
    if (path === '/issues') return Object.assign(this.open(body, 'github-actions[bot]'), {labels});
    if (path.endsWith('/labels')) {
      const issue = this.issues[path.split('/')[2] - 1];
      issue.labels = [...(issue.labels ?? []), ...labels.map(name => ({name}))];
      return;
    }
    assert.match(path, /^\/issues\/\d+\/comments$/);
    const reply = {id: ++this.commentId, issue: Number(path.split('/')[2]), user: {login: 'github-actions[bot]'}, body};
    this.comments.push(reply);
    return structuredClone(reply);
  }

  async patch(path, changes) {
    assert.match(path, /^\/issues\/\d+$/);
    Object.assign(this.issues[path.split('/')[2] - 1], changes);
  }

  get head() { return this.commits.length ? `commit-${this.commits.length}` : null; }
  get index() { return this.commits.at(-1) ?? null; }

  async readIndex() {
    return {sha: this.head, index: structuredClone(this.index)};
  }

  async syncTransport(sha, index) {
    assert.equal(sha, this.head);
    assert.deepEqual(index, this.index);
  }

  async writeIndex(sha, index) {
    if (sha !== this.head) throw new Error('Concurrent update');
    this.commits.push(structuredClone(index));
    return {sha: this.head, verified: true};
  }

  command(issue, body, permission = 'write', type = 'User') {
    const id = {write: 501, maintain: 502, admin: 503}[permission] ?? 504;
    const comment = {id: ++this.commentId, body, user: {id, login: `reviewer-${permission}`, type}};
    this.triggers.push(structuredClone(comment));
    return review(this, types, {issue: structuredClone(issue), comment});
  }

  async prepare(issue, permission = 'write') {
    const {head, commentId} = this;
    await this.command(issue, '/prepare', permission);
    assert.equal(this.head, head);
    const reply = this.comments.findLast(item => item.issue === issue.number && item.id > commentId);
    const draft = /^````text\n(\/merge \d+\n\{[\s\S]*?\})\n````$/m.exec(reply?.body ?? '');
    assert.ok(draft, reply?.body ?? 'Expected a merge draft');
    return draft[1];
  }

  async merge(issue, permission = 'write', changes) {
    const draft = await this.prepare(issue, permission);
    return this.command(issue, changes ? editDraft(draft, changes) : draft, permission);
  }
}

function draftEntry(draft) {
  return JSON.parse(draft.slice(draft.indexOf('\n') + 1));
}

function editDraft(draft, changes) {
  return draft.slice(0, draft.indexOf('\n') + 1) + JSON.stringify({...draftEntry(draft), ...changes}, null, 2);
}

async function approvedRegistry() {
  const api = new Registry();
  await propose(api, types, 'discover');
  await api.merge(api.issues[0]);
  return api;
}

test('discovery opens Issues and publishes only approved projects with the configured types', async () => {
  const api = new Registry();
  api.repos = [repo(17, 'Example', 'plugin', 'unrelated'), repo(18, 'Pending', 'resourcepack')];
  const preview = await propose(api, types, 'discover', {}, true);
  assert.equal(api.issues.length, 0);
  assert.deepEqual(await propose(api, types, 'discover'), preview);
  assert.equal(api.issues.length, 2);
  assert.deepEqual(await propose(api, types, 'discover'), []);
  assert.equal(api.index, null);

  await api.merge(api.issues[0], 'write', {types: ['plugin', 'craftengine-pack']});
  assert.deepEqual(api.index.types, types);
  assert.deepEqual(api.index.entries, [{
    source: 'github', url: 'https://github.com/Owner/Example', repositoryId: 17,
    name: 'Example', author: 'Owner', description: '', types: ['plugin', 'craftengine-pack'],
    tracking: {
      ownerId: 101, source: {name: 'Example', author: 'Owner', description: '', types: ['plugin']},
      patch: {types: ['plugin', 'craftengine-pack']},
    },
    issue: 1, revision: 1,
  }]);
  assert.equal(api.issues[0].state_reason, 'completed');
  assert.equal(api.issues[1].state, 'open');
  // The published ID still prevents duplicates if the original Issue no longer contains the proposal.
  api.issues[0].body = 'Archived';
  api.repos = [repo(17, 'Renamed', 'plugin')];
  assert.deepEqual(await propose(api, types, 'discover'), []);
});

test('an admin can edit the draft and publish only the final listing', async () => {
  const api = new Registry();
  await propose(api, types, 'discover');
  const [issue] = api.issues;
  const draft = await api.prepare(issue, 'admin');
  const original = draftEntry(draft);
  assert.deepEqual(original, {
    source: 'github', url: 'https://github.com/Owner/Example', name: 'Example',
    author: 'Owner', description: '', types: ['plugin'],
  });
  const changes = {name: 'Showcase', author: 'Team', description: 'Reviewed summary', types: [],
    translations: {name: {'zh-Hans': '展示'}}};
  await api.command(issue, editDraft(draft, changes), 'admin');
  assert.equal(api.commits.length, 1);
  assert.deepEqual(api.index.entries, [{
    ...original, ...changes, issue: issue.number, revision: 1, repositoryId: 17,
    tracking: {
      ownerId: 101, source: {name: 'Example', author: 'Owner', description: '', types: ['plugin']},
      patch: changes,
    },
  }]);
});

test('syncing type labels preserves approved entries and skips unchanged data', async () => {
  const api = new Registry();
  await api.merge(api.open(form()));
  api.open(form({source: 'Owner/Pending'}));
  await syncTypes(api, types);
  assert.equal(api.commits.length, 1);
  const updated = {...types, plugin: {...types.plugin, en: 'Plugin extension'}};
  await syncTypes(api, updated);
  assert.deepEqual(api.index.types, updated);
  assert.deepEqual(api.index.entries, api.commits[0].entries);
});

test('untyped discoveries can be approved but unknown type IDs are rejected', async () => {
  const api = new Registry();
  api.repos = [repo(17, 'Example', 'other')];
  await propose(api, types, 'discover');
  const [issue] = api.issues;
  assert.deepEqual(issue.labels, ['automated']);
  await api.merge(issue, 'write', {types: ['unknown']});
  assert.equal(issue.state, 'open');
  assert.equal(api.index, null);
  await api.merge(issue);
  assert.deepEqual(api.index.entries[0].types, []);
});

test('a rejected repository stays suppressed after a rename until the label is removed for manual resubmission', async () => {
  const api = new Registry();
  await propose(api, types, 'discover');
  await api.command(api.issues[0], '/reject');
  assert.equal(api.issues[0].state_reason, 'not_planned');
  assert.equal(api.index, null);
  api.repos = [repo(17, 'Renamed', 'plugin')];
  assert.deepEqual(await propose(api, types, 'discover'), []);
  assert.deepEqual(await propose(api, types, 'github', {source: 'Owner/Example', types: 'plugin'}), []);
  api.issues[0].labels = [];
  await propose(api, types, 'github', {source: 'Owner/Renamed', types: 'plugin'});
  await api.merge(api.issues[1], 'maintain', {types: ['resourcepack']});
  assert.deepEqual(api.index.entries[0].types, ['resourcepack']);
});

test('a closed public submission without a rejection label cannot block rediscovery', async () => {
  const api = new Registry();
  const issue = api.open(form({source: 'owner/EXAMPLE.git'}));
  assert.deepEqual(await propose(api, types, 'discover'), []);
  issue.state = 'closed';
  assert.equal((await propose(api, types, 'discover')).length, 1);
  const forged = api.open(api.issues[1].body);
  await api.command(forged, '/prepare');
  assert.equal(api.comments.length, 0);
  assert.equal(api.index, null);
  await api.merge(api.issues[1]);
  const listed = api.open(form());
  await api.command(listed, '/prepare');
  assert.match(api.comments.at(-1).body, /already listed/i);
  assert.equal(listed.state, 'closed');
  assert.equal(api.commits.length, 1);
});

test('duplicate submissions and identical edits point to the open original while distinct edits stay open', async () => {
  const api = new Registry();
  async function expectDuplicate(original, body) {
    const duplicate = api.open(body);
    await previewRequest(api, types, duplicate);
    assert.equal(original.state, 'open');
    assert.equal(duplicate.state, 'closed');
    assert.ok(duplicate.labels.some(label => label.name === 'duplicate'));
    const reply = api.comments.at(-1);
    assert.equal(reply.issue, duplicate.number);
    assert.match(reply.body, new RegExp('#' + original.number + '\\b'));
  }

  await propose(api, types, 'discover');
  const [first] = api.issues;
  await expectDuplicate(first, form({source: 'owner/EXAMPLE.git'}));
  await api.merge(first);
  api.repos[0].description = 'New summary';
  await monitor(api, types);
  const update = api.issues.at(-1);
  await expectDuplicate(update, form({target: '1@1', description: 'New summary'}));
  const different = api.open(form({target: '1@1', description: 'Alternative summary'}));
  await previewRequest(api, types, different);
  assert.equal(different.state, 'open');
  assert.equal(update.state, 'open');
  assert.equal(api.commits.length, 1);
});

test('manual and public submissions require a source and reject unregistered types', async () => {
  const api = new Registry();
  for (const [platform, source] of [['github', 'Owner/Example'], ['external', 'https://example.org/project']]) {
    const valid = {platform, source, name: 'Example', types: 'plugin'};
    for (const invalid of [{source: ''}, {types: 'unknown'}]) {
      const input = {...valid, ...invalid};
      await assert.rejects(propose(api, types, platform, input), /source|type/i);
      const issue = api.open(form(input));
      await previewRequest(api, types, issue);
      assert.match(api.comments.at(-1).body, /check the form/i);
      await api.command(issue, '/prepare', 'admin');
      assert.equal(issue.state, 'open');
    }
  }
  assert.equal(api.index, null);
  await propose(api, types, 'external', {source: 'https://example.org/project', name: 'Example'});
  assert.deepEqual(api.issues.at(-1).labels, ['manual']);
  await api.merge(api.issues.at(-1));
  assert.equal(api.index.entries[0].source, 'external');
});

test('only authorized humans can prepare and merge a public form on an open Issue', async () => {
  const api = new Registry();
  const issue = api.open(form({platform: 'external', source: 'https://example.org/project'}));
  await previewRequest(api, types, issue);
  assert.deepEqual(issue.labels, [{name: 'manual'}]);
  assert.match(api.comments[0].body, /example\.org\/project/);
  for (const role of ['none', 'read', 'triage']) await api.command(issue, '/prepare', role);
  await api.command(issue, '/reject', 'read');
  await api.command(issue, '/prepare', 'admin', 'Bot');
  await api.command(issue, 'Looks good\n/prepare');
  assert.equal(api.comments.length, 1);
  await api.command(issue, '/approve');
  assert.equal(api.comments.length, 2);
  assert.match(api.comments.at(-1).body, /\/prepare/);
  assert.equal(api.index, null);
  const draft = await api.prepare(issue);
  for (const role of ['none', 'read', 'triage']) await api.command(issue, draft, role);
  await api.command(issue, draft, 'admin', 'Bot');
  await api.command({...issue, pull_request: {}}, draft);
  await api.command({...issue, state: 'closed'}, draft);
  assert.equal(api.index, null);
  assert.equal(issue.state, 'open');

  const stale = structuredClone(issue);
  issue.state = 'closed';
  await api.command(stale, draft);
  assert.equal(api.index, null);
  issue.state = 'open';
  issue.body = issue.body.replace('Example', 'Changed');
  await api.command(stale, draft);
  assert.match(api.comments.at(-1).body, /issue changed/i);
  assert.equal(api.index, null);
  await api.command(issue, draft);
  assert.match(api.comments.at(-1).body, /\/prepare/);
  assert.equal(api.index, null);
  assert.equal(issue.state, 'open');
  await api.merge(issue);
  assert.equal(api.index.entries[0].name, 'Changed');
});

test('/prepare shows the filtered draft and explains excluded fields before merging', async () => {
  const api = new Registry();
  const issue = api.open(form({platform: 'external', source: 'https://example.org/project'}) +
    '\n\n### Discord\n\nhttps://untrusted.example/invite\n\n### QQ\n\n12345678');
  const draft = await api.prepare(issue);
  assert.equal(api.index, null);
  assert.match(api.comments[0].body, /Discord excluded.*discord\.gg/);
  assert.doesNotMatch(api.comments[0].body, /untrusted/);
  assert.match(draft, /"qq":\s*"12345678"/);
  assert.doesNotMatch(draft, /"discord"/);
  await api.command(issue, draft);
  assert.equal(api.index.entries[0].qq, '12345678');
  assert.equal(api.index.entries[0].discord, undefined);
});

test('writers and maintainers can review public edits only at the current revision', async () => {
  const api = await approvedRegistry();
  const original = api.index.entries[0];
  const edit = api.open(form({target: '1@1', name: 'Changed'}));
  const stale = api.open(form({target: '1@1', name: 'Stale'}));
  await previewRequest(api, types, edit);
  assert.match(api.comments.at(-1).body, /"before"[\s\S]*"after"/);
  const first = await api.prepare(edit, 'maintain');
  const second = await api.prepare(stale);
  assert.equal(api.commits.length, 1);
  assert.equal(edit.state, 'open');

  await api.command(edit, first, 'write');
  await api.command(stale, second, 'maintain');
  assert.match(api.comments.at(-1).body, /entry changed/i);
  assert.equal(stale.state, 'open');
  assert.equal(api.commits.length, 2);
  assert.deepEqual(api.index.entries, [{
    ...original, name: 'Changed', revision: 2, lastEdit: edit.number,
    tracking: {...original.tracking, patch: {name: 'Changed'}},
  }]);
});

test('retrying a published addition or edit closes the Issue without committing twice', async t => {
  const api = new Registry();
  for (const input of [{name: 'Original'}, {target: '1@1', name: 'Edited'}]) {
    const issue = api.open(form(input));
    const draft = await api.prepare(issue, 'admin');
    const merge = () => api.command(issue, draft, 'admin');
    t.mock.method(api, 'patch', async () => { throw new Error('Close failed'); }, {times: 1});
    await assert.rejects(merge(), /Close failed/);
    assert.equal(issue.state, 'open');
    assert.equal(api.index.entries[0].name, input.name);
    const published = api.head;
    await merge();
    assert.equal(issue.state_reason, 'completed');
    assert.equal(api.head, published);
  }
});

test('a concurrent commit leaves the failed merge open for a retry against the new head', async () => {
  const api = new Registry();
  api.repos = [repo(1, 'One'), repo(2, 'Two')];
  await syncTypes(api, types);
  const issues = ['One', 'Two'].map(name => api.open(form({name, source: `Owner/${name}`})));
  const drafts = await Promise.all(issues.map(issue => api.prepare(issue)));
  const results = await Promise.allSettled(issues.map((issue, i) => api.command(issue, drafts[i])));
  const failed = results.filter(result => result.status === 'rejected');
  assert.equal(failed.length, 1);
  assert.match(failed[0].reason.message, /Concurrent update/);
  assert.equal(api.index.entries.length, 1);
  const pending = issues.find(issue => issue.state === 'open');
  assert.notEqual(pending.number, api.index.entries[0].issue);
  await api.merge(pending);
  assert.deepEqual(api.index.entries.map(item => item.name), ['One', 'Two']);
});

test('manual approval records a baseline without replacing curated fields or requiring the discovery topic', async t => {
  const api = await approvedRegistry();
  const live = {...repo(18, 'Manual'), topics: ['resourcepack', 'other']};
  api.repos.push(live);
  t.mock.method(api, 'searchTopic', () => assert.fail('Manual intake and monitoring must not search'));
  api.lookups = [];
  await propose(api, types, 'github', {
    source: 'Owner/Manual', name: 'Showcase', author: 'Team', description: 'Curated', types: 'plugin',
  });
  assert.deepEqual(api.lookups, []);
  live.description = 'Upstream at approval';
  await api.merge(api.issues[1]);
  assert.deepEqual(api.index.entries[1], {
    source: 'github', url: 'https://github.com/Owner/Manual', repositoryId: 18,
    name: 'Showcase', author: 'Team', description: 'Curated', types: ['plugin'], issue: 2, revision: 1,
    tracking: {
      ownerId: 101,
      source: {name: 'Manual', author: 'Owner', description: 'Upstream at approval', types: ['resourcepack']},
      patch: {name: 'Showcase', author: 'Team', description: 'Curated', types: ['plugin']},
    },
  });
  await api.merge(api.open(form({platform: 'external', source: 'https://example.org', name: 'External'})));
  const approved = api.index;
  api.lookups = [];
  live.topics = ['ignored', 'resourcepack'];
  await monitor(api, types);
  assert.deepEqual(api.lookups, [17, 18]);
  assert.equal(api.index, approved);
  assert.equal(api.issues.length, 3);

  live.topics = ['craftengine-pack'];
  await monitor(api, types);
  const manual = () => api.index.entries.find(entry => entry.repositoryId === 18);
  assert.deepEqual(manual().types, ['plugin']);
  const conflict = api.issues[3];
  assert.deepEqual(readRequest(conflict, types).entry.types, ['craftengine-pack']);
  const draft = await api.prepare(conflict);
  assert.deepEqual(draftEntry(draft).types, ['plugin']);
  await api.command(conflict, editDraft(draft, {types: ['craftengine-pack']}));
  await monitor(api, types);
  assert.deepEqual(manual().types, ['craftengine-pack']);
  assert.equal(manual().description, 'Curated');
  assert.equal(manual().tracking.patch.types, undefined);
  assert.equal(api.issues.length, 4);
});

test('rejecting a type conflict protects a manually added paid tag until a new proposal is reviewed', async () => {
  const api = new Registry();
  await propose(api, types, 'discover');
  await api.merge(api.issues[0], 'write', {types: ['plugin', 'paid']});
  api.repos[0].topics = ['resourcepack'];
  await monitor(api, types);
  const conflict = api.issues[1];
  assert.deepEqual(api.index.entries[0].types, ['plugin', 'paid']);
  assert.deepEqual(readRequest(conflict, types).entry.types, ['resourcepack']);
  await api.command(conflict, '/reject');
  await monitor(api, types);
  assert.equal(conflict.state, 'closed');
  assert.equal(api.issues.length, 2);

  api.repos[0].topics = ['craftengine-pack', 'resourcepack'];
  await monitor(api, types);
  const next = api.issues[2];
  assert.deepEqual(readRequest(next, types).entry.types, ['resourcepack', 'craftengine-pack']);
  await api.merge(next);
  await monitor(api, types);
  const [listing] = api.index.entries;
  assert.deepEqual(listing.types, ['plugin', 'paid']);
  assert.deepEqual(listing.tracking.source.types, ['resourcepack', 'craftengine-pack']);
  assert.deepEqual(listing.tracking.patch.types, ['plugin', 'paid']);
  assert.equal(api.issues.length, 3);
});

test('monitor syncs known topics while a transfer, rename and description await review', async () => {
  const api = await approvedRegistry();
  const [original] = api.index.entries;
  const live = api.repos[0];
  Object.assign(live, {
    full_name: 'Next/Renamed', owner: {id: 202}, description: 'New text', topics: ['resourcepack', 'ignored'],
  });
  await monitor(api, types, true);
  assert.equal(api.commits.length, 1);
  assert.equal(api.issues.length, 1);
  await monitor(api, types);
  await monitor(api, types);
  assert.equal(api.issues.length, 2);
  assert.equal(api.commits.length, 2);
  assert.deepEqual(api.index.entries, [{
    ...original, types: ['resourcepack'], revision: 2,
    tracking: {...original.tracking, source: {...original.tracking.source, types: ['resourcepack']}},
  }]);
  const pending = api.issues[1];
  const proposed = readRequest(pending, types);
  assert.deepEqual(proposed.target, {issue: 1, revision: 2});
  assert.equal(proposed.entry.url, 'https://github.com/Next/Renamed');
  assert.equal(proposed.entry.description, 'New text');
  const earlier = await api.prepare(pending, 'maintain');
  assert.equal(api.commits.length, 2);

  live.topics = ['craftengine-pack'];
  await monitor(api, types);
  assert.equal(api.issues.length, 2);
  assert.equal(readRequest(pending, types).target.revision, 3);
  await api.command(pending, earlier, 'maintain');
  assert.equal(api.commits.length, 3);
  assert.equal(pending.state, 'open');
  await api.merge(pending, 'maintain');
  assert.deepEqual(api.index.entries, [{
    ...original, name: 'Renamed', author: 'Next', url: 'https://github.com/Next/Renamed',
    description: 'New text', types: ['craftengine-pack'], revision: 4, lastEdit: pending.number,
    tracking: {
      ownerId: 202, source: {name: 'Renamed', author: 'Next', description: 'New text', types: ['craftengine-pack']},
      patch: {},
    },
  }]);
  assert.equal(pending.state_reason, 'completed');
});

test('merge rechecks both discovery and refresh proposals against current upstream data', async () => {
  const api = new Registry();
  await propose(api, types, 'discover');
  const live = api.repos[0];
  const initial = await api.prepare(api.issues[0]);
  live.description = 'First change';
  await api.command(api.issues[0], initial);
  assert.equal(api.index, null);
  assert.equal(readRequest(api.issues[0], types).entry.description, 'First change');
  await api.merge(api.issues[0]);
  const approved = api.index;
  live.description = 'Second change';
  await monitor(api, types);
  const update = await api.prepare(api.issues[1]);
  live.description = 'Third change';
  await api.command(api.issues[1], update);
  assert.match(api.comments.at(-1).body, /source changed/i);
  assert.equal(api.index, approved);
  assert.equal(api.issues[1].state, 'open');
  await monitor(api, types);
  assert.equal(readRequest(api.issues[2], types).entry.description, 'Third change');
  assert.equal(api.issues[1].state, 'closed');
  assert.ok(api.issues[1].labels.some(label => label.name === 'superseded'));
  assert.match(api.comments.at(-1).body, /#3/);

  live.description = 'First change';
  await monitor(api, types);
  assert.equal(api.issues[2].state, 'closed');
  assert.equal(api.index, approved);
  live.description = 'Second change';
  await monitor(api, types);
  assert.equal(api.issues[3].state, 'open');
});

test('a completed review cannot approve or suppress a later recurrence of the same change', async () => {
  const api = await approvedRegistry();
  for (const description of ['Changed', '', 'Changed']) {
    api.repos[0].description = description;
    await monitor(api, types);
    const pending = api.issues.at(-1);
    if (description) {
      assert.equal(pending.state, 'open');
      await api.merge(pending);
    } else {
      assert.equal(pending.state, 'closed');
    }
    assert.equal(api.index.entries[0].description, description);
  }
});

test('a rejection during merge blocks publication and suppresses repeat reviews across type changes', async t => {
  const api = await approvedRegistry();
  api.repos[0].description = 'Declined';
  await monitor(api, types);
  const pending = api.issues[1];
  const draft = await api.prepare(pending);
  const lookup = api.repository.bind(api);
  t.mock.method(api, 'repository', entry => {
    pending.labels = [{name: 'rejected'}];
    return lookup(entry);
  }, {times: 1});
  await api.command(pending, draft);
  await skipDeclined(api, types, pending);
  assert.equal(pending.state_reason, 'not_planned');
  assert.equal(api.commits.length, 1);
  api.repos[0].topics = ['resourcepack'];
  await monitor(api, types);
  assert.equal(api.issues.length, 2);
  assert.equal(api.index.entries[0].description, '');
  assert.deepEqual(api.index.entries[0].types, ['resourcepack']);
});

test('removing the last type keeps the listing visible without opening a review', async () => {
  const api = await approvedRegistry();
  api.repos[0].topics = ['unrelated'];
  await monitor(api, types);
  assert.deepEqual(api.index.entries[0].types, []);
  assert.deepEqual(api.index.entries[0].tracking.source.types, []);
  assert.equal(api.issues.length, 1);
});

test('an unavailable repository keeps its approved listing while other repositories continue to sync', async () => {
  const api = await approvedRegistry();
  const [original] = api.index.entries;
  api.repos = [repo(18, 'Other', 'plugin')];
  await propose(api, types, 'discover');
  await api.merge(api.issues[1]);
  api.repos[0].topics = ['resourcepack'];
  await monitor(api, types);
  assert.deepEqual(api.index.entries[0], original);
  assert.deepEqual(api.index.entries[1].types, ['resourcepack']);
  await monitor(api, types);
  assert.equal(api.issues.length, 3);
  const request = api.issues[2];
  assert.deepEqual(request.labels, ['automated']);
  assert.equal(readRequest(request, types).removal.repositoryId, original.repositoryId);
  await api.command(request, '/remove', 'write');
  assert.equal(request.state, 'open');
  api.repos.push(repo(original.repositoryId, original.name, 'plugin'));
  await api.command(request, '/remove', 'admin');
  assert.deepEqual(api.index.entries[0], original);
  api.repos.pop();
  await api.command(request, '/remove', 'admin');
  assert.deepEqual(api.index.entries.map(item => item.name), ['Other']);
  assert.equal(request.state, 'closed');
  api.repos.push(repo(original.repositoryId, 'Renamed', 'plugin'));
  assert.deepEqual(await propose(api, types, 'discover'), []);
});

for (const [field, value] of [['owners', 'bLoCkEd'], ['ownerIds', 202]]) {
  test(`blocklist ${field} prevent intake, approval and monitoring of transferred projects`, async t => {
    const existing = await approvedRegistry();
    const blocked = {...repo(17, 'Example', 'resourcepack'), full_name: 'Blocked/Example', owner: {id: 202}};
    const api = new Registry();
    api.repos = [blocked];
    const list = blocklist[field];
    const length = list.length;
    t.after(() => { list.length = length; });
    list.push(value);

    assert.deepEqual(await propose(api, types, 'discover'), []);
    assert.deepEqual(await propose(api, types, 'github', {source: 'Blocked/Example', types: 'plugin'}), []);
    assert.equal(api.issues.length, 0);
    await api.command(api.open(form({source: 'Blocked/Example'})), '/prepare', 'admin');
    assert.equal(api.comments.length, 0);
    assert.equal(api.index, null);

    existing.repos = [blocked];
    await monitor(existing, types);
    assert.equal(existing.commits.length, 1);
    assert.equal(existing.issues.length, 1);

    list.push(field === 'owners' ? 'Owner' : 101);
    existing.lookups = [];
    await monitor(existing, types);
    const edit = existing.open(form({target: '1@1', source: 'Other/Project'}));
    await existing.command(edit, '/prepare', 'admin');
    assert.deepEqual(existing.lookups, []);
    assert.equal(existing.commits.length, 1);
  });
}

test('a deleted or edited command cannot publish on a delayed run', async () => {
  const api = new Registry();
  const issue = api.open(form());
  const draft = await api.prepare(issue);
  for (const action of ['delete', 'edit']) {
    const task = api.command(issue, draft);
    if (action === 'delete') api.triggers.pop();
    else api.triggers.at(-1).body = 'Hold for review';
    await task;
    assert.equal(api.index, null);
    assert.equal(issue.state, 'open');
  }
});

test('initial discovery checks opt-in again and detects case-only renames after approval', async () => {
  const api = new Registry();
  await propose(api, types, 'discover');
  const live = api.repos[0];
  const draft = await api.prepare(api.issues[0]);
  live.topics = ['plugin'];
  await api.command(api.issues[0], draft);
  assert.equal(api.index, null);
  live.topics.push('craftengine-extension');
  await api.merge(api.issues[0]);
  live.full_name = 'Owner/EXAMPLE';
  await monitor(api, types);
  assert.equal(api.index.entries[0].name, 'Example');
  assert.equal(api.issues.length, 2);
  await api.merge(api.issues[1]);
  assert.equal(api.index.entries[0].name, 'EXAMPLE');
  assert.equal(api.index.entries[0].tracking.source.name, 'EXAMPLE');
});

test('a matching manual edit acknowledges the new description without a duplicate review', async () => {
  const api = await approvedRegistry();
  api.repos[0].description = 'Revised';
  api.displayWarnings = new Map([[17, {icon: 'Image is too small.'}]]);
  const edit = api.open(form({target: '1@1', description: 'Revised'}));
  await monitor(api, types);
  assert.equal(api.issues.length, 2);
  assert.equal(api.comments.at(-1).issue, edit.number);
  assert.match(api.comments.at(-1).body, /Image is too small/);
  await api.merge(edit, 'write', {description: 'Reviewed summary'});
  await monitor(api, types);
  assert.equal(api.index.entries[0].description, 'Reviewed summary');
  assert.equal(api.issues.length, 2);
});

test('a matching open edit hosts the three-way conflict and keeps the approved draft by default', async () => {
  const api = new Registry();
  api.repos[0].description = 'First';
  await propose(api, types, 'discover');
  await api.merge(api.issues[0], 'write', {description: 'Edited'});
  api.repos[0].description = 'Next';
  const edit = api.open(form({target: '1@1', description: 'Next'}));
  await monitor(api, types);
  assert.equal(api.comments.at(-1).issue, edit.number);
  assert.match(api.comments.at(-1).body, /First.*Edited.*Next/);
  const draft = await api.prepare(edit);
  assert.equal(draftEntry(draft).description, 'Edited');
  await api.command(edit, draft);
  await monitor(api, types);
  assert.equal(api.issues.length, 2);
  const [listing] = api.index.entries;
  assert.equal(listing.description, 'Edited');
  assert.equal(listing.tracking.source.description, 'Next');
  assert.equal(listing.tracking.patch.description, 'Edited');
});

test('a reviewed translation and omitted invite persist until their respective sources change', async () => {
  const api = new Registry();
  const manifest = {
    name: {en: 'Original', 'zh-Hans': '初稿'},
    description: {en: 'Summary'},
    discord: 'https://discord.gg/Example',
  };
  api.display = async () => structuredClone(manifest);
  api.displayWarnings = new Map();
  await propose(api, types, 'discover');
  await api.merge(api.issues[0], 'maintain', {
    display: {name: {en: 'Original', 'zh-Hans': '审核名'}, description: {en: 'Summary'}},
  });
  assert.deepEqual(api.index.entries[0].tracking.source.display, manifest);
  assert.deepEqual(api.index.entries[0].tracking.patch, {
    display: {name: {'zh-Hans': '审核名'}, discord: null},
  });
  await monitor(api, types);
  assert.equal(api.issues.length, 1);

  delete manifest.name['zh-Hans'];
  api.displayWarnings.set(17, {'name.zh-Hans': 'Invalid text.'});
  manifest.description.en = 'Changed';
  await monitor(api, types);
  const proposed = readRequest(api.issues[1], types).entry;
  assert.equal(proposed.display.description.en, 'Changed');
  assert.equal(proposed.display.name['zh-Hans'], '审核名');
  assert.equal(proposed.display.discord, undefined);
  await api.merge(api.issues[1]);
  assert.equal(api.index.entries[0].display.description.en, 'Changed');

  api.displayWarnings.clear();
  manifest.name['zh-Hans'] = '初稿';
  await monitor(api, types);
  assert.equal(api.issues.length, 2);
  manifest.name['zh-Hans'] = '新版';
  await monitor(api, types);
  assert.equal(readRequest(api.issues[2], types).entry.display.name['zh-Hans'], '新版');
  assert.equal(api.index.entries[0].display.name['zh-Hans'], '审核名');
  assert.equal(api.index.entries[0].display.discord, undefined);
});

test('editing a display name does not cause rejected upstream text to be proposed again', async () => {
  const api = await approvedRegistry();
  api.repos[0].description = 'Rejected upstream text';
  await monitor(api, types);
  const review = api.issues[1];
  review.labels = [{name: 'rejected'}];
  await skipDeclined(api, types, review);
  await api.merge(api.open(form({target: '1@1', name: 'New display name'})));
  await monitor(api, types);
  assert.equal(api.issues.length, 3);
  assert.equal(api.index.entries[0].description, '');
  api.repos[0].description = 'Different upstream change';
  await monitor(api, types);
  assert.equal(api.issues.length, 4);
});

test('manual GitHub listings omit existing display settings and can accept one later change', async () => {
  const api = new Registry();
  const manifest = {name: {en: 'Original', 'zh-Hans': '原名'}, discord: 'https://discord.gg/Example'};
  api.display = async () => structuredClone(manifest);
  await propose(api, types, 'github', {source: 'Owner/Example', name: 'Curated', types: 'plugin'});
  const [submission] = api.issues;
  assert.equal(readRequest(submission, types).entry.display, undefined);
  await api.merge(submission);
  assert.equal(api.index.entries[0].display, undefined);
  await monitor(api, types);
  assert.equal(api.issues.length, 1);

  manifest.name.en = 'Updated';
  await monitor(api, types);
  const update = api.issues[1];
  const {display} = readRequest(update, types).entry;
  assert.deepEqual(display, {name: {en: 'Updated'}});
  const draft = await api.prepare(update);
  const candidate = draftEntry(draft);
  assert.equal(candidate.name, 'Curated');
  assert.equal(candidate.display, undefined);
  await api.command(update, editDraft(draft, {display}));
  await monitor(api, types);
  assert.deepEqual(api.index.entries[0].display, display);
  assert.equal(api.issues.length, 2);
});

test('refresh drafts keep reviewed text and apply independent changes per language', async () => {
  const api = new Registry();
  const live = api.repos[0];
  live.description = 'Original summary';
  const manifest = {name: {en: 'Original', 'zh-Hans': '原名'}};
  api.display = async () => structuredClone(manifest);
  await propose(api, types, 'discover');
  await api.merge(api.issues[0], 'write', {
    description: 'Reviewed summary', display: {name: {en: 'Original', 'zh-Hans': '审核名'}},
  });

  live.description = 'New summary';
  manifest.name = {en: 'Updated', 'zh-Hans': '新名'};
  await monitor(api, types);
  const update = api.issues[1];
  const {entry} = readRequest(update, types);
  assert.equal(entry.description, live.description);
  assert.deepEqual(entry.display, manifest);
  const draft = await api.prepare(update);
  const candidate = draftEntry(draft);
  assert.equal(candidate.description, 'Reviewed summary');
  assert.deepEqual(candidate.display.name, {en: 'Updated', 'zh-Hans': '审核名'});
  await api.command(update, draft);
  await monitor(api, types);
  assert.equal(update.state, 'closed');
  assert.equal(api.issues.length, 2);
  assert.deepEqual(api.index.entries[0].display, candidate.display);

  live.description = '';
  api.display = async () => undefined;
  await monitor(api, types);
  assert.equal(api.index.entries[0].description, 'Reviewed summary');
  assert.deepEqual(api.index.entries[0].display, {name: {'zh-Hans': '审核名'}});
  const conflict = api.issues[2];
  const proposed = readRequest(conflict, types).entry;
  assert.equal(proposed.description, '');
  assert.equal(proposed.display, undefined);
  const decision = await api.prepare(conflict);
  const kept = draftEntry(decision);
  assert.equal(kept.description, 'Reviewed summary');
  assert.deepEqual(kept.display, {name: {'zh-Hans': '审核名'}});

  // Accept the removal of the summary but retain the reviewed Chinese title.
  await api.command(conflict, editDraft(decision, {description: ''}));
  await monitor(api, types);
  const [listing] = api.index.entries;
  assert.equal(listing.description, '');
  assert.deepEqual(listing.display, {name: {'zh-Hans': '审核名'}});
  assert.deepEqual(listing.tracking.patch, {display: {name: {'zh-Hans': '审核名'}}});
  assert.equal(api.issues.length, 3);
});

test('manual translation and community overrides participate in conflict resolution', async () => {
  const api = new Registry();
  const manifest = {name: {'zh-Hans': '仓库原名'}, discord: 'https://discord.gg/Source', qq: '1234567'};
  api.display = async () => structuredClone(manifest);
  await propose(api, types, 'discover');
  await api.merge(api.issues[0], 'write', {
    translations: {name: {'zh-Hans': '手工名称'}}, discord: 'https://discord.gg/Manual', qq: '1234568',
  });
  manifest.name['zh-Hans'] = '仓库新名';
  delete manifest.discord;
  manifest.qq = '1234568';
  await monitor(api, types);
  const pending = api.issues[1];
  assert.match(pending.body, /仓库原名.*手工名称.*仓库新名/);
  assert.match(pending.body, /discord\.gg\/Source.*discord\.gg\/Manual.*Absent/);
  const draft = await api.prepare(pending);
  const content = draftEntry(draft);
  assert.equal(content.translations.name['zh-Hans'], '手工名称');
  assert.equal(content.discord, 'https://discord.gg/Manual');
  assert.equal(content.display.qq, '1234568');
  assert.equal(content.qq, undefined);
  await api.command(pending, draft);
  await monitor(api, types);
  assert.equal(api.issues.length, 2);
  assert.equal(api.index.entries[0].tracking.patch.qq, undefined);
  assert.equal(api.index.entries[0].tracking.source.display.name['zh-Hans'], '仓库新名');
});

test('rejections follow the source revision, and matching values resume normal updates', async () => {
  const api = new Registry();
  const manifest = {name: {en: 'A'}};
  api.display = async () => structuredClone(manifest);
  await propose(api, types, 'discover');
  await api.merge(api.issues[0], 'write', {display: {name: {en: 'Reviewed'}}});
  manifest.name.en = 'B';
  await monitor(api, types);
  assert.match(api.issues[1].body, /display\.name\.en/);
  await api.command(api.issues[1], '/reject');

  const edit = api.open(form({target: '1@1'}));
  await api.merge(edit, 'maintain', {display: {name: {en: 'Reviewed', 'zh-Hans': '手工译名'}}});
  await monitor(api, types);
  assert.equal(api.issues.length, 3);

  manifest.name.en = 'Reviewed';
  await monitor(api, types);
  assert.equal(api.issues.length, 3);
  assert.equal(api.index.entries[0].revision, 2);
  manifest.name.en = 'A';
  await monitor(api, types);
  const draft = await api.prepare(api.issues[3]);
  assert.deepEqual(draftEntry(draft).display.name, {en: 'A', 'zh-Hans': '手工译名'});
  manifest.name.en = 'C';
  await api.command(api.issues[3], draft);
  assert.equal(api.index.entries[0].display.name.en, 'Reviewed');
  await monitor(api, types);
  assert.equal(readRequest(api.issues[4], types).entry.display.name.en, 'C');
});
