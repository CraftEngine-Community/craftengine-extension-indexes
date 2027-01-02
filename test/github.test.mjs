import assert from 'node:assert/strict';
import test from 'node:test';
import {GitHub, gitBlobSha} from '../src/github.mjs';
import {previewPath} from '../src/previews.mjs';
import {encodeTransport, transportPath} from '../src/transport.mjs';

const repository = 'Owner/registry';
const token = 'test-token';
const topic = 'craftengine-extension';
const head = 'a'.repeat(40);
const sha = 'b'.repeat(40);
const blob = 'c'.repeat(40);
const index = {
  version: 1, updatedAt: '2026-08-01T00:00:00.000Z',
  types: {plugin: {en: 'Plugin', 'zh-Hans': '插件'}}, entries: [],
};
const content = JSON.stringify(index, null, 2) + '\n';
const compressed = encodeTransport(index).toString('base64');
const message = 'Update index';

function mock(responses, auth = token) {
  const calls = [];
  const github = new GitHub({
    repository, token: auth,
    async fetchImpl(url, options) {
      const {method, headers, body, redirect} = options;
      const {origin, pathname, searchParams} = new URL(url);
      assert.equal(origin, 'https://api.github.com');
      assert.equal(redirect, 'manual');
      const response = responses[calls.length];
      assert.notEqual(response, undefined, `Unexpected request ${method} ${pathname}`);
      calls.push({method, pathname, headers, query: Object.fromEntries(searchParams), body: body && JSON.parse(body)});
      return response instanceof Response ? response : Response.json(response);
    },
  });
  return {github, calls};
}

test('repository requests paginate individual items, encode parameters and send JSON writes', async () => {
  const items = Array.from({length: 101}, (_, id) => ({id}));
  const {github, calls} = mock([items.slice(0, 100), items.slice(100), {id: 10}, new Response(null, {status: 204})]);
  const query = {state: 'all', labels: 'extension & review'};
  assert.deepEqual(await Array.fromAsync(github.pages('/issues', query)), items);
  assert.deepEqual(calls[0].query, {...query, per_page: '100', page: '1'});
  assert.deepEqual(calls[1].query, {...query, per_page: '100', page: '2'});
  assert.equal(calls[0].pathname, '/repos/Owner/registry/issues');
  assert.equal(calls[0].headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(await github.post('/issues', {title: 'Review'}), {id: 10});
  assert.equal(await github.patch('/issues/10', {state: 'closed'}), null);
  assert.deepEqual(calls.slice(2).map(({method, body}) => [method, body]), [
    ['POST', {title: 'Review'}], ['PATCH', {state: 'closed'}],
  ]);
});

test('unauthenticated previews are read-only and unsafe paths or inputs never reach fetch', async () => {
  const {github, calls} = mock([[]], null);
  await github.get('/issues');
  assert.equal(calls[0].headers.Authorization, undefined);
  await assert.rejects(github.post('/issues', {}), /GITHUB_TOKEN/);
  await assert.rejects(github.writeIndex(head, index, message), /GITHUB_TOKEN/);
  for (const path of ['https://example.org', '//example.org', '/../foo', '/%2e%2e/foo', '/foo\\..', '/foo?a']) {
    await assert.rejects(github.get(path), /relative/);
  }
  assert.throws(() => new GitHub({repository: 'Owner/..'}), /owner\/name/);
  await assert.rejects(github.searchTopic('test is:private'), /topic/);
  await assert.rejects(github.writeIndex('main', index, message), /SHA/);
  await assert.rejects(github.writeIndex(null, null, message), /JSON object/);
  assert.equal(calls.length, 1);
});

const repos = Array.from({length: 101}, (_, i) => ({
  id: i + 1, full_name: `Owner/Project-${i + 1}`, owner: {id: 3}, description: null,
  private: false, topics: [topic], fork: i === 100,
}));
const page = (items, total = items.length) => ({items, total_count: total, incomplete_results: false});

test('topic search includes forks and limits results to matching public repositories', async () => {
  const {github, calls} = mock([page(repos.slice(0, 100), 101), page(repos.slice(100), 101)]);
  assert.deepEqual(await github.searchTopic(topic), repos);
  assert.equal(calls[0].pathname, '/search/repositories');
  assert.deepEqual(calls[1].query, {q: `topic:${topic} is:public fork:true`, page: '2', per_page: '100'});
  const mixed = [repos[0], {...repos[1], private: true}, {...repos[2], topics: []}, {...repos[3], visibility: 'internal'}];
  assert.deepEqual(await mock([page(mixed)]).github.searchTopic(topic), [repos[0]]);
  assert.deepEqual(await mock([page([])]).github.searchTopic(topic), []);
});

test('invalid search rows are skipped without changing pagination or logging untrusted text', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const invalid = [{id: token}, {full_name: token}, {owner: null}, {topics: [null]}, {description: {value: token}}];
  const first = repos.slice(0, 100).map((repo, i) => ({...repo, ...invalid[i]}));
  const {github} = mock([page(first, 101), page(repos.slice(100), 101)]);
  assert.deepEqual(await github.searchTopic(topic), repos.slice(invalid.length));
  assert.equal(warn.mock.callCount(), invalid.length);
  for (const call of warn.mock.calls) assert.ok(!call.arguments[0].includes(token));
});

test('search fails on timeouts, overflow, dropped items, duplicates or changes during pagination', async () => {
  for (const responses of [
    [{...page([]), incomplete_results: true}],
    [page([], 1001)],
    [page([], 1)],
    [page([repos[0], repos[0]])],
    [page(repos.slice(0, 100), 101), page([], 100)],
  ]) {
    await assert.rejects(mock(responses).github.searchTopic(topic), /search/i);
  }
});

const project = {source: 'github', url: 'https://github.com/Owner/project'};
const metadata = {
  id: 42, owner: {id: 3}, full_name: 'owner/Project', private: false, visibility: 'public', topics: [], description: null,
};

test('manual entries resolve case-insensitively, while stable IDs survive repository transfers', async () => {
  const moved = {...metadata, full_name: 'New-Owner/moved', owner: {id: 4}};
  const {github, calls} = mock([metadata, moved]);
  assert.deepEqual(await github.repository(project), metadata);
  assert.deepEqual(await github.repository({...project, repositoryId: 42}), moved);
  assert.deepEqual(calls.map(call => [call.method, call.pathname]), [
    ['GET', '/repos/Owner/project'], ['GET', '/repositories/42'],
  ]);
  await assert.rejects(mock([moved]).github.repository(project), /matching public/);
  await assert.rejects(mock([metadata]).github.repository({...project, repositoryId: 43}), /matching public/);
});

test('repository lookups reject ambiguous URLs and invalid IDs before fetching', async () => {
  const {github, calls} = mock([]);
  for (const url of [
    'http://github.com/Owner/project', 'https://github.com@example.org/Owner/project',
    'https://github.com/Owner/..', 'https://github.com/Owner/%70roject', 'https://github.com/Owner/x/../project',
    ...['/', '.git', '?q', '#frag', '/issues', '\\name'].map(suffix => project.url + suffix),
  ]) {
    await assert.rejects(github.repository({...project, url}), /Invalid GitHub/);
  }
  for (const repositoryId of [0, -1, null, '42', 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(github.repository({...project, repositoryId}), /Invalid GitHub/);
  }
  await assert.rejects(github.repository({...project, source: 'external'}), /Invalid GitHub/);
  assert.equal(calls.length, 0);
});

test('repository metadata must be public, complete and unambiguous', async () => {
  for (const override of [
    {private: true}, {private: undefined}, {visibility: 'internal'}, {id: 0}, {owner: null},
    {owner: {id: '3'}}, {full_name: 'owner/..'}, {topics: null}, {topics: [null]},
    {description: undefined}, {description: 42},
  ]) {
    const {github} = mock([{...metadata, ...override}]);
    await assert.rejects(github.repository({...project, repositoryId: 42}), /matching public/);
  }
});

test('repository errors preserve HTTP status without following redirects, retrying names or logging bodies', async () => {
  for (const status of [301, 403, 404, 503]) {
    const response = Response.json({message: token}, {status, headers: {location: 'https://example.org'}});
    const {github, calls} = mock([response, metadata]);
    const entry = status === 301 ? project : {...project, repositoryId: 42};
    await assert.rejects(github.repository(entry), error => error.status === status && !error.stack.includes(token));
    assert.equal(calls.length, 1);
  }
});

test('reads raw index.json from the resolved commit, never a moving branch', async () => {
  const {github, calls} = mock([{object: {sha: head}}, new Response(content)]);
  assert.deepEqual(await github.readIndex(), {sha: head, index});
  assert.equal(calls[0].pathname, '/repos/Owner/registry/git/ref/heads/data');
  assert.equal(calls[1].pathname, '/repos/Owner/registry/contents/index.json');
  assert.deepEqual(calls[1].query, {ref: head});
  assert.equal(calls[1].headers.Accept, 'application/vnd.github.raw+json');
});

test('only an absent ref or empty repository is treated as uninitialized', async () => {
  for (const response of [new Response(null, {status: 404}), Response.json({message: 'Git Repository is empty.'}, {status: 409})]) {
    assert.deepEqual(await mock([response]).github.readIndex(), {sha: null, index: null});
  }
  const ref = {object: {sha: head}};
  for (const responses of [
    [new Response(null, {status: 409})], [new Response(null, {status: 403})],
    [{object: {sha: 'data'}}],
    [ref, new Response(null, {status: 404})], [ref, new Response('{')], [ref, null], [ref, []],
  ]) {
    await assert.rejects(mock(responses).github.readIndex(), /HTTP|SHA|JSON/);
  }
});

test('migration replaces files in one commit and shared images live until the last reference', async () => {
  const source = `media/${'a'.repeat(64)}.webp`;
  const before = {issue: 1, revision: 1, types: [], display: {icon: source}, tracking: {source: {display: {icon: source}}, patch: {}}};
  const bytes = Buffer.from('0000ftypavif');
  const icon = previewPath(bytes);
  const after = {...before, display: {icon}, tracking: {source: {display: {icon: 'sha256:' + 'b'.repeat(64)}}, patch: {}}};
  const shared = {...index, entries: [after, {...after, issue: 2}]};
  const migrate = mock([{object: {sha: head}}, {...index, entries: [before, {...before, issue: 2}]}, commitResult(null)]);
  await migrate.github.readIndex();
  migrate.github.media.set(icon, bytes);
  await migrate.github.writeIndex(head, shared, message);
  const changes = migrate.calls[2].body.variables.input.fileChanges;
  assert.deepEqual(changes.deletions, [{path: source}]);
  assert.deepEqual(changes.additions.map(file => file.path), ['index.json', transportPath, icon]);
  for (const entries of [[after], []]) {
    const {github, calls} = mock([{object: {sha: head}}, shared, commitResult(null)]);
    await github.readIndex();
    await github.writeIndex(head, {...index, entries}, message);
    assert.deepEqual(calls[2].body.variables.input.fileChanges.deletions, entries.length ? undefined : [{path: icon}]);
  }
});

test('initial publication commits JSON and compressed data together without parents or explicit identities', async () => {
  const {github, calls} = mock([{sha: blob}, {sha: head}, {sha, verification: {verified: true}}, {object: {sha}}]);
  assert.deepEqual(await github.writeIndex(null, index, message), {sha, verified: true});
  assert.deepEqual(calls.map(({method, pathname, body}) => [method, pathname, body]), [
    ['POST', '/repos/Owner/registry/git/blobs', {encoding: 'base64', content: compressed}],
    ['POST', '/repos/Owner/registry/git/trees', {tree: [
      {path: 'index.json', mode: '100644', type: 'blob', content},
      {path: transportPath, mode: '100644', type: 'blob', sha: blob},
    ]}],
    ['POST', '/repos/Owner/registry/git/commits', {message, tree: head, parents: []}],
    ['POST', '/repos/Owner/registry/git/refs', {ref: 'refs/heads/data', sha}],
  ]);
  const unsigned = mock([{sha: blob}, {sha: head}, {sha}, {object: {sha}}]);
  assert.deepEqual(await unsigned.github.writeIndex(null, index, message), {sha, verified: false});
});

const commitResult = signature => ({data: {createCommitOnBranch: {commit: {oid: sha, signature}}}});

test('transport sync writes only for a missing or changed blob at the observed head', async () => {
  const bytes = encodeTransport(index);
  const file = {path: transportPath, type: 'blob', sha: gitBlobSha(bytes), size: bytes.length};
  const {github, calls} = mock([{tree: [file]}]);
  assert.equal(await github.syncTransport(head, index), undefined);
  assert.deepEqual(calls.map(call => call.pathname), [`/repos/Owner/registry/git/trees/${head}`]);
  for (const tree of [[], [{...file, sha: blob}]]) {
    const update = mock([{tree}, commitResult(null)]);
    assert.equal((await update.github.syncTransport(head, index)).sha, sha);
    assert.deepEqual(update.calls[1].body.variables.input.fileChanges.additions, [{path: transportPath, contents: compressed}]);
  }
  await assert.rejects(mock([{tree: [], truncated: true}]).github.syncTransport(head, index), /Incomplete/);
});

test('updates require the observed head and check the reported GitHub signature', async () => {
  const {github, calls} = mock([commitResult({isValid: true, wasSignedByGitHub: true})]);
  assert.deepEqual(await github.writeIndex(head, index, message), {sha, verified: true});
  assert.equal(calls[0].pathname, '/graphql');
  assert.equal(calls[0].method, 'POST');
  assert.match(calls[0].body.query, /createCommitOnBranch/);
  assert.match(calls[0].body.query, /signature \{ isValid wasSignedByGitHub \}/);
  assert.deepEqual(calls[0].body.variables.input, {
    branch: {repositoryNameWithOwner: repository, branchName: 'data'},
    expectedHeadOid: head,
    message: {headline: message},
    fileChanges: {additions: [
      {path: 'index.json', contents: Buffer.from(content).toString('base64')},
      {path: transportPath, contents: compressed},
    ]},
  });
  for (const signature of [null, {isValid: false, wasSignedByGitHub: true}, {isValid: true, wasSignedByGitHub: false}]) {
    const result = await mock([commitResult(signature)]).github.writeIndex(head, index, message);
    assert.equal(result.verified, false);
  }
});

test('HTTP and GraphQL errors stop publication without force updates or response data in logs', async () => {
  const collision = mock([{sha: blob}, {sha: head}, {sha}, Response.json({message: token}, {status: 422})]);
  await assert.rejects(collision.github.writeIndex(null, index, message), error =>
    error.status === 422 && !error.message.includes(token));
  assert.equal(collision.calls.length, 4);
  const stale = mock([{...commitResult(null), errors: [{message: token}]}]);
  await assert.rejects(stale.github.writeIndex(head, index, message), error =>
    error.message.includes('GraphQL') && !error.message.includes(token));
  assert.equal(stale.calls.length, 1);
});

test('transport failures cannot expose authorization headers', async () => {
  const github = new GitHub({
    repository, token,
    async fetchImpl(url, options) {
      throw new Error(JSON.stringify(options.headers));
    },
  });
  await assert.rejects(github.readIndex(), error =>
    error.message.includes('GitHub GET') && !error.stack.includes(token));
});

test('numeric owner blocks can be checked without requesting project metadata', async () => {
  const {github, calls} = mock([{login: 'Owner', id: 77}, {login: 'other', id: 88}]);
  assert.equal(await github.ownerId('owner'), 77);
  assert.equal(calls[0].pathname, '/users/owner');
  await assert.rejects(github.ownerId('owner'), /matching GitHub owner/);
  await assert.rejects(github.ownerId('bad/path'), /login/);
  assert.equal(calls.length, 2);
});
