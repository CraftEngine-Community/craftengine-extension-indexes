import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {blocked} from './blocklist.mjs';
import {DisplayFileError, readDisplay} from './display.mjs';
import {previewPath, referencedMedia} from './previews.mjs';
import {isRecordPath, joinIndex, splitIndex} from './storage.mjs';
import {encodeDirectory, transportPath} from './transport.mjs';

const commitMutation = `mutation PublishIndex($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid signature { isValid wasSignedByGitHub } }
  }
}`;

function requireSha(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/i.test(value)) {
    throw new Error('Expected a full Git object SHA');
  }
  return value;
}

function requireIndexObject(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    throw new Error('Expected a JSON object in data:index.json');
  }
}

function validId(id) {
  return Number.isSafeInteger(id) && id > 0;
}

function validName(name) {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/i.test(name) &&
    !/\.git$/i.test(name);
}

function isPublic(repo) {
  return repo?.private === false && (repo.visibility === undefined || repo.visibility === 'public');
}

function repositoryProblem(repo) {
  if (!validId(repo?.id)) return 'Expected a positive integer repository ID.';
  if (!validName(repo.full_name)) return 'Expected full_name in owner/repository format.';
  if (!validId(repo.owner?.id)) return 'Expected a positive integer owner ID.';
  if (!Array.isArray(repo.topics) || repo.topics.some(topic => typeof topic !== 'string')) {
    return 'Expected topics to be an array of strings.';
  }
  if (repo.description !== null && typeof repo.description !== 'string') {
    return 'Expected description to be a string or null.';
  }
}

export async function readBytes(response, limit) {
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) break;
      chunks.push(chunk);
    }
  } catch {
    throw new Error('Could not read file from GitHub');
  }
  return size > limit ? null : Buffer.concat(chunks);
}

async function readText(response) {
  try {
    return await response.text();
  } catch {
    throw new Error('Could not read file from GitHub');
  }
}

export function gitBlobSha(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function regularBlob(file) {
  return file.type === 'blob' && (file.mode === undefined || file.mode === '100644');
}

function blobInfo(file) {
  if (!file) return;
  if (!regularBlob(file) || !Number.isSafeInteger(file.size) || file.size < 0) {
    throw new Error('Expected a Git blob for the extension directory');
  }
  return {sha: requireSha(file.sha), size: file.size};
}

function binaryFile([path, bytes]) {
  return {path, contents: bytes.toString('base64')};
}

export class RateLimitError extends Error {
  constructor(retryAt, status = 429) {
    super('GitHub API rate limit reached');
    this.name = 'RateLimitError';
    this.status = status;
    this.retryAfterProvided = Number.isSafeInteger(retryAt);
    this.retryAt = this.retryAfterProvided ? retryAt : Date.now() + 60_000;
  }
}

function rateLimitMessage(message) {
  if (typeof message !== 'string') return false;
  return /\b(?:secondary rate limit|rate[- ]limited|abuse detection mechanism|too many requests)\b/i.test(message) ||
    /\b(?:rate limit (?:exceeded|reached)|exceeded (?:your |the )?(?:API )?rate limit)\b/i.test(message);
}

function deadlineFromSeconds(value, base = 0) {
  if (!/^\d+$/.test(value)) return 0;
  return new Date(base + Number(value) * 1000).getTime() || 0;
}

function checkRateLimit({status, headers}, result, graphql) {
  // A successful request may use the last unit of quota. Only defer rejected operations.
  const limited = graphql && Array.isArray(result?.errors) && result.errors.some(error =>
    error?.type === 'RATE_LIMITED' || error?.code === 'RATE_LIMITED' ||
    error?.extensions?.code === 'RATE_LIMITED' || rateLimitMessage(error?.message));
  if (!limited && status !== 403 && status !== 429) return;
  const now = Date.now();
  const exhausted = headers.get('x-ratelimit-remaining') === '0';
  const after = headers.get('retry-after');
  const retry = / GMT$/i.test(after) ? Date.parse(after) : deadlineFromSeconds(after, now);
  if (!limited && status === 403 && !exhausted && !retry && !rateLimitMessage(result?.message)) return;

  // The primary reset header is also sent when quota remains. In that case only Retry-After applies.
  const reset = exhausted ? deadlineFromSeconds(headers.get('x-ratelimit-reset')) : 0;
  const retryAt = Math.max(retry || 0, reset);
  throw new RateLimitError(retryAt > now ? retryAt : undefined, status);
}

export class GitHub {
  #repository;
  #token;
  #fetch;
  #preferRaw;
  #published;
  media = new Map();
  displayWarnings = new Map();

  constructor({repository, token, fetchImpl = globalThis.fetch, preferRaw = false}) {
    if (!validName(repository)) {
      throw new TypeError('Expected a GitHub repository in owner/name format');
    }
    if (token && (typeof token !== 'string' || /[^\x21-\x7e]/.test(token))) {
      throw new TypeError('Invalid GitHub token');
    }
    this.#repository = repository;
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#preferRaw = preferRaw === true;
  }

  #repoPath(path) {
    if (typeof path !== 'string' || !path.startsWith('/') || /[?#\s]/.test(path) ||
        path.slice(1).split('/').some(part => !part || /^\.{1,2}$|[\\/\x00-\x1f]/.test(decodeURIComponent(part)))) {
      throw new TypeError('Expected a repository-relative GitHub API path');
    }
    return `/repos/${this.#repository}${path}`;
  }

  async #send(url, method = 'GET', headers = {}, body) {
    const path = url.pathname;
    const options = {
      method, headers, body: JSON.stringify(body),
      redirect: 'manual', signal: AbortSignal.timeout(30_000),
    };
    let response;
    try {
      response = await this.#fetch(url, options);
    } catch {
      // Transport errors may include the original request, including authorization.
      const reason = options.signal.aborted ? 'timed out' : 'failed before receiving a response';
      throw new Error(`GitHub ${method} ${path} ${reason}`);
    }
    if (!response.ok) {
      // Keep API responses and request bodies out of workflow logs.
      const details = await response.json().catch(() => null);
      checkRateLimit(response, details, path === '/graphql');
      const error = new Error(`GitHub ${method} ${path} failed (HTTP ${response.status})`);
      error.status = response.status;
      error.emptyRepository = response.status === 409 && /^(?:Git )?repository is empty\.?$/i.test(details?.message);
      throw error;
    }
    return response;
  }

  async #request(method, path, {query, body, raw = false, maxBytes} = {}) {
    if (!this.#token && method !== 'GET') throw new Error('GITHUB_TOKEN is required for writes');
    const url = new URL(`https://api.github.com${path}`);
    url.search = new URLSearchParams(query);
    const headers = {
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'User-Agent': 'craftengine-extension-indexes',
      'X-GitHub-Api-Version': '2026-03-10',
    };
    if (this.#token) headers.Authorization = `Bearer ${this.#token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await this.#send(url, method, headers, body);
    if (maxBytes) return readBytes(response, maxBytes);
    if (raw) return readText(response);
    if (response.status === 204) return null;
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`Invalid JSON from GitHub ${method} ${path}`);
    }
    if (path === '/graphql') checkRateLimit(response, result, true);
    return result;
  }

  async #graphql(query, variables) {
    const result = await this.#request('POST', '/graphql', {body: {query, variables}});
    if (!result?.data || (result.errors !== undefined && (!Array.isArray(result.errors) || result.errors.length))) {
      throw new Error('GitHub GraphQL request failed');
    }
    return result.data;
  }

  async get(path, query = {}) {
    return this.#request('GET', this.#repoPath(path), {query});
  }

  async post(path, body) {
    return this.#request('POST', this.#repoPath(path), {body});
  }

  async patch(path, body) {
    return this.#request('PATCH', this.#repoPath(path), {body});
  }

  async *pages(path, query = {}) {
    for (let page = 1; ; page++) {
      const items = await this.get(path, {...query, per_page: 100, page});
      if (!Array.isArray(items)) throw new Error(`Expected an array from GitHub ${path}`);
      yield* items;
      if (items.length < 100) return;
    }
  }

  async searchTopic(topic) {
    if (typeof topic !== 'string' || !/^[a-z0-9][a-z0-9-]{0,49}$/.test(topic)) {
      throw new TypeError('Invalid GitHub topic');
    }
    const query = `topic:${topic} is:public fork:true`;
    const repositories = [];
    const ids = new Set();
    const stamp = seconds => new Date(seconds * 1000).toISOString().replace('.000Z', '+00:00');
    // Leave room for other searches in the same minute. GitHub can still ask
    // for a longer cooldown, in which case the scan will save a checkpoint.
    const budget = this.#token ? 25 : 9;
    let windowStart = Date.now(), requests = 0;
    const collect = async (start, end, q) => {
      let received = 0, total;
      for (let page = 1; ; page++) {
        if (requests >= budget) {
          const remaining = windowStart + 61_000 - Date.now();
          if (remaining > 0) await delay(remaining);
          windowStart = Date.now();
          requests = 0;
        }
        requests++;
        const result = await this.#request('GET', '/search/repositories', {query: {q, page, per_page: 100}});
        total ??= result?.total_count;
        if (!Number.isSafeInteger(total) || total < 0 || result?.total_count !== total ||
            result.incomplete_results !== false || !Array.isArray(result.items) ||
            result.items.length !== Math.min(100, total - received)) {
          throw new Error('Incomplete GitHub search results');
        }
        if (total > 1000) {
          // GitHub exposes at most 1,000 repositories per query. Split into
          // disjoint creation times and check both halves before returning.
          if (start >= end) throw new Error('GitHub search exceeds 1,000 repositories in one second');
          const sample = result.items.map(repo => Math.floor(Date.parse(repo?.created_at) / 1000))
            .filter(time => time >= start && time < end).sort((a, b) => a - b);
          const split = sample[Math.floor(sample.length / 2)] ?? Math.floor((start + end) / 2);
          const lower = await collect(start, split, `${query} created:${stamp(start)}..${stamp(split)}`);
          const upper = await collect(split + 1, end, `${query} created:${stamp(split + 1)}..${stamp(end)}`);
          if (lower + upper !== total) throw new Error('GitHub search results changed while partitioning');
          return total;
        }
        // Count all rows for pagination, including repositories excluded below.
        received += result.items.length;
        for (const [row, repo] of result.items.entries()) {
          if (validId(repo?.id)) {
            if (ids.has(repo.id)) throw new Error('Duplicate GitHub search result');
            ids.add(repo.id);
          }
          const owner = typeof repo?.full_name === 'string' ? repo.full_name.split('/')[0] : '';
          if (blocked(owner, repo?.owner?.id) ||
              (typeof repo?.owner?.login === 'string' && blocked(repo.owner.login))) continue;
          const problem = repositoryProblem(repo);
          if (problem) {
            const ref = validId(repo?.id) ? `repository ID ${repo.id}` : `page ${page}, item ${row + 1}`;
            const prefix = process.env.GITHUB_ACTIONS === 'true' ? '::warning::' : '';
            console.warn(`${prefix}Skipped GitHub search result (${ref}). ${problem}`);
            continue;
          }
          if (isPublic(repo) && repo.topics.includes(topic)) repositories.push(repo);
        }
        if (received === total) return total;
      }
    };
    await collect(0, Math.ceil(Date.now() / 1000), query);
    return repositories;
  }

  async ownerId(login) {
    if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(login)) throw new TypeError('Invalid GitHub login');
    const user = await this.#request('GET', `/users/${login}`);
    if (!validId(user?.id) || user.login?.toLowerCase() !== login.toLowerCase()) {
      throw new Error('Expected a matching GitHub owner');
    }
    return user.id;
  }

  async repository(entry) {
    const prefix = 'https://github.com/';
    const name = typeof entry?.url === 'string' && entry.url.startsWith(prefix) && entry.url.slice(prefix.length);
    const id = entry?.repositoryId;
    if (entry?.source !== 'github' || !validName(name) || (id !== undefined && !validId(id))) {
      throw new TypeError('Invalid GitHub repository entry');
    }

    // A previous owner/name can be reused by another project after a rename or transfer.
    const path = id === undefined ? `/repos/${name}` : `/repositories/${id}`;
    const repo = await this.#request('GET', path);
    const problem = repositoryProblem(repo);
    if (problem) throw new Error(`Expected matching public GitHub repository metadata. ${problem}`);
    if (!isPublic(repo) ||
        (id === undefined ? repo.full_name.toLowerCase() !== name.toLowerCase() : repo.id !== id)) {
      throw new Error('Expected matching public GitHub repository metadata');
    }
    return repo;
  }

  async #displayFile(name, path, maxBytes, previous) {
    if (this.#preferRaw) {
      const url = new URL(`https://raw.githubusercontent.com/${name}/HEAD/${path}`);
      try {
        const response = await this.#send(url);
        return await readBytes(response, maxBytes);
      } catch (error) {
        if (error instanceof RateLimitError) throw error;
        if (error.status === 404) {
          // A stale Raw 404 must not remove an existing display without API confirmation.
          if (!previous) throw error;
        } else if (!error.status || error.status >= 500) {
          // Don't spend the rest of this scan timing out on the same host.
          this.#preferRaw = false;
          console.warn('GitHub Raw is unavailable. Using the Contents API for the rest of this scan.');
        } else throw error;
      }
    }
    return this.#request('GET', `/repos/${name}/contents/${path}`, {raw: true, maxBytes});
  }

  async display(repo, options) {
    this.displayWarnings.delete(repo?.id);
    if (!isPublic(repo) || !validName(repo.full_name)) throw new TypeError('Expected a public GitHub repository');
    // Only validated local paths reach this callback.
    const file = async (path, maxBytes) => {
      const bytes = await this.#displayFile(repo.full_name, path, maxBytes, options?.previous);
      if (bytes === null) throw new DisplayFileError(`The file exceeds ${maxBytes} bytes.`);
      return bytes;
    };
    let manifest;
    try {
      manifest = await file('craftengine-extension.json', 16 * 1024);
    } catch (error) {
      if (error.status === 404 || error.emptyRepository) return undefined;
      if (error instanceof DisplayFileError) {
        this.displayWarnings.set(repo.id, {manifest: 'craftengine-extension.json exceeds the 16 KiB limit.'});
        return undefined;
      }
      throw error;
    }
    const {display, media, warnings} = await readDisplay(manifest, file, options);
    if (Object.keys(warnings).length && validId(repo.id)) this.displayWarnings.set(repo.id, warnings);
    for (const [path, bytes] of media) this.media.set(path, bytes);
    return display;
  }

  async readIndex() {
    let ref;
    try {
      ref = await this.get('/git/ref/heads/data');
    } catch (error) {
      if (error.status === 404 || error.emptyRepository) return {sha: null, index: null};
      throw error;
    }
    // Resolve the branch just once so this content belongs to the exact head we later compare.
    const sha = requireSha(ref?.object?.sha);
    const {index} = await this.#publishedAt(sha);
    return {sha, index: structuredClone(index)};
  }

  async #publishedAt(sha) {
    if (this.#published?.sha === sha) return this.#published;
    const text = await this.#request('GET', this.#repoPath('/contents/index.json'), {query: {ref: sha}, raw: true});
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      throw new Error('Invalid JSON in data:index.json');
    }
    requireIndexObject(manifest);
    const files = new Map([['index.json', text]]);
    let index = manifest;
    if (Object.hasOwn(manifest, 'projects')) {
      index = await joinIndex(manifest, async paths => {
        const records = await this.#readRecords(sha, paths);
        for (const [path, value] of records) files.set(path, value);
        return records;
      });
    } else if (manifest.transportVersion !== undefined || !Array.isArray(manifest.entries)) {
      // Only the original unversioned transport may supply a single-file migration input.
      throw new Error('Invalid directory manifest in data:index.json');
    }
    this.#published = {sha, index, files, media: referencedMedia(index)};
    return this.#published;
  }

  async #readRecords(sha, paths) {
    requireSha(sha);
    if (!paths.every(isRecordPath)) throw new Error('Invalid directory record path');
    const files = new Map();
    const batchSize = this.#token ? 50 : 4;
    for (let offset = 0; offset < paths.length; offset += batchSize) {
      const batch = paths.slice(offset, offset + batchSize);
      const rows = this.#token ? await this.#queryRecords(sha, batch)
        : await Promise.all(batch.map(path => this.#readPublicRecord(sha, path)));
      for (const [i, path] of batch.entries()) files.set(path, rows[i]);
    }
    return files;
  }

  // Local previews can read public immutable URLs without API credentials.
  async #readPublicRecord(sha, path) {
    const url = new URL(`https://raw.githubusercontent.com/${this.#repository}/${sha}/${path}`);
    return readText(await this.#send(url));
  }

  async #queryRecords(sha, batch) {
    const [owner, name] = this.#repository.split('/');
    const variables = {owner, name};
    const keys = batch.map((_, i) => `row${i}`);
    for (const [i, key] of keys.entries()) variables[key] = `${sha}:${batch[i]}`;
    const params = keys.map(key => `$${key}: String!`).join(', ');
    const fields = keys.map(key => `${key}: object(expression: $${key}) { ... on Blob { text isTruncated } }`);
    const query = `query ReadIndexRows($owner: String!, $name: String!, ${params}) {
      repository(owner: $owner, name: $name) { ${fields.join('\n')} }
    }`;
    const {repository} = await this.#graphql(query, variables);
    return keys.map((key, i) => {
      const file = repository?.[key];
      if (file?.isTruncated !== false || typeof file.text !== 'string') {
        throw new Error(`Missing or truncated GitHub blob for ${batch[i]}`);
      }
      return file.text;
    });
  }

  async #tree(sha) {
    const result = await this.get(`/git/trees/${requireSha(sha)}`);
    if (result?.truncated || !Array.isArray(result?.tree)) throw new Error('Incomplete Git tree for the index');
    return result.tree;
  }

  // The Contents API can transcode binary data. EdgeOne only needs the root blob ID and size.
  async transportBlob(sha) {
    const root = await this.#tree(sha);
    return blobInfo(root.find(entry => entry.path === transportPath));
  }

  async #transportChanges(expectedHead, index) {
    const files = encodeDirectory(index);
    const current = new Map();
    if (expectedHead !== null) {
      // Both shallow reads refer to the same snapshot and never traverse media/.
      const root = await this.#tree(expectedHead);
      current.set(transportPath, blobInfo(root.find(entry => entry.path === transportPath)));
      const chunks = root.find(entry => entry.path === 'chunks');
      if (chunks) {
        if (chunks.type !== 'tree') throw new Error('Expected a Git tree for chunks');
        for (const file of await this.#tree(chunks.sha)) {
          if (typeof file.path !== 'string' || !/^[a-f0-9]{64}\.bjson$/.test(file.path)) continue;
          const path = `chunks/${file.path}`;
          if (!files.has(path) && !regularBlob(file)) continue;
          current.set(path, blobInfo(file));
        }
      }
    }
    const additions = [...files].filter(([path, bytes]) => {
      const blob = current.get(path);
      return !blob || blob.size !== bytes.length || blob.sha !== gitBlobSha(bytes);
    });
    const deletions = [...current.keys()].filter(path => !files.has(path));
    return {additions, deletions};
  }

  // A matching root alone does not guarantee that all referenced chunks are intact.
  async syncTransport(expectedHead, index) {
    const changes = await this.#transportChanges(requireSha(expectedHead), index);
    if (!changes.additions.length && !changes.deletions.length) return;
    return this.#commitChanges(expectedHead, 'Sync compressed extension index', changes);
  }

  async writeIndex(expectedHead, index, message, {updateTransport = true} = {}) {
    requireIndexObject(index);
    if (typeof message !== 'string' || !message.trim() || /[\r\n\0]/.test(message)) {
      throw new TypeError('Expected a single-line commit message');
    }
    if (expectedHead !== null) requireSha(expectedHead);
    if (!this.#token) throw new Error('GITHUB_TOKEN is required for writes');
    // Keep a private snapshot for subsequent scan batches, even if the caller edits its copy.
    index = structuredClone(index);
    const files = splitIndex(index);
    const previous = expectedHead === null ? null : await this.#publishedAt(expectedHead);
    // A monitor run may also hold images for pending reviews. Only publish new approved references.
    const referenced = referencedMedia(index);
    const {additions, deletions} = updateTransport || !previous?.index.transportVersion
      ? await this.#transportChanges(expectedHead, index) : {additions: [], deletions: []};
    for (const file of referenced.keys()) {
      if (previous?.media.has(file)) continue;
      const bytes = this.media.get(file);
      if (previewPath(bytes) !== file) throw new Error('Missing or mismatched display image');
      additions.push([file, bytes]);
    }
    let commit;
    if (expectedHead === null) {
      commit = await this.#createBranch(message, files, additions);
    } else {
      const changed = [];
      for (const [path, text] of files) {
        if (previous.files.get(path) !== text) changed.push([path, Buffer.from(text)]);
      }
      for (const path of previous.files.keys()) if (!files.has(path)) deletions.push(path);
      // A shared image stays live until its last reference is removed.
      for (const file of previous.media.keys()) if (!referenced.has(file)) deletions.push(file);
      if (!changed.length && !additions.length && !deletions.length) return;
      commit = await this.#commitChanges(expectedHead, message, {additions: [...changed, ...additions], deletions});
    }
    this.#published = {sha: commit.sha, index, files, media: referenced};
    return commit;
  }

  async #createBranch(message, files, additions) {
    // No base tree or parents. Leave identities and signing to the authenticated GitHub App.
    const entries = Array.from(files, ([path, content]) => ({path, mode: '100644', type: 'blob', content}));
    for (const [path, bytes] of additions) {
      const blob = await this.post('/git/blobs', {encoding: 'base64', content: bytes.toString('base64')});
      if (blob?.sha !== gitBlobSha(bytes)) throw new Error('Unexpected Git blob SHA');
      entries.push({path, mode: '100644', type: 'blob', sha: blob.sha});
    }
    const tree = await this.post('/git/trees', {tree: entries});
    const commit = await this.post('/git/commits', {message, tree: requireSha(tree?.sha), parents: []});
    const sha = requireSha(commit?.sha);
    await this.post('/git/refs', {ref: 'refs/heads/data', sha});
    return {sha, verified: commit.verification?.verified === true};
  }

  async #commitChanges(expectedHead, message, {additions, deletions}) {
    const input = {
      branch: {repositoryNameWithOwner: this.#repository, branchName: 'data'},
      expectedHeadOid: requireSha(expectedHead),
      message: {headline: message},
      fileChanges: {
        ...(additions.length && {additions: additions.map(binaryFile)}),
        ...(deletions.length && {deletions: deletions.map(path => ({path}))}),
      },
    };
    const data = await this.#graphql(commitMutation, {input});
    const commit = data.createCommitOnBranch?.commit;
    const sha = requireSha(commit?.oid);
    const verified = commit.signature?.isValid === true && commit.signature.wasSignedByGitHub === true;
    return {sha, verified};
  }
}
