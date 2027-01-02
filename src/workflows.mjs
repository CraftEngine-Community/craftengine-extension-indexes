import {appendFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {blockedEntry, blockedRepo, blockedSubmission} from './blocklist.mjs';
import {checkEntry, checkIndex, discoveredEntry, identityKeys, manualSubmission, removalRecord, removedProject, topic} from './catalog.mjs';
import {checkDisplay} from './display.mjs';
import {RateLimitError} from './github.mjs';
import {approvedEntry, legacyPath, previewPath, publishedEntries, referencedMedia} from './previews.mjs';
import {withSource} from './patch.mjs';
import {confirmedEntry, currentDraft, mergeDraft} from './drafts.mjs';
import {closeDuplicate, sameEdit} from './duplicates.mjs';
import {createRequest, hasLabel, isDeclined, labelSubmission} from './labels.mjs';
import {
  applyRequest, conflictNote, fieldNotice, filterNote, instructions, issueFor, parseCommand, readRequest, refreshIssue,
  removalIssue, removalProblem, restorationNote,
} from './requests.mjs';
import {stageReviewMedia} from './review-media.mjs';
import {changeKey, changesFor, confirmSource, observe, observeDisplay, reviewConflicts} from './tracking.mjs';
import {encodeDirectory, transportVersion} from './transport.mjs';
import {joinIndex, splitIndex} from './storage.mjs';

const declined = 'rejected';
const unavailable = error => error.status === 404 || error.status === 410;
const migrationHint = 'Run "Migrate extension directory and images" manually on main before publishing.';

function needsMigration(index) {
  return index && index.transportVersion !== transportVersion;
}

function skipAutomaticSync(index) {
  if (!needsMigration(index)) return false;
  annotate('warning', 'Skipping automatic sync. ' + migrationHint);
  return true;
}

async function load(api) {
  const {sha, index} = await api.readIndex();
  if (index) checkIndex(index);
  if (index?.transportVersion !== undefined && index.transportVersion !== transportVersion) {
    throw new Error('Unsupported transportVersion in data:index.json');
  }
  return {sha, index, entries: index?.entries.map(approvedEntry) ?? [], removed: index?.removed ?? []};
}

async function publish(api, {sha, index, entries, removed}, types, message, onPublished) {
  if (needsMigration(index)) throw new Error(migrationHint);
  // Updating a repository baseline alone doesn't advance the public listing revision.
  const updateTransport = !index || !isDeepStrictEqual(index.types, types) || entries.length !== index.entries.length ||
    entries.some(({issue, revision}, i) => issue !== index.entries[i].issue || revision !== index.entries[i].revision);
  const updatedAt = updateTransport ? new Date().toISOString() : index.updatedAt;
  const next = {...index, version: 1, transportVersion, updatedAt, types, entries: publishedEntries(entries, index, api.media)};
  if (removed.length || index?.removed) next.removed = removed;
  checkIndex(next);
  const commit = await api.writeIndex(sha, next, message, {updateTransport});
  return reportPublication(commit, entries, updateTransport, onPublished);
}

function reportPublication(commit, entries, updateTransport = true, onPublished) {
  if (!commit) return;
  console.log(`Published ${entries.length} extensions at ${commit.sha}`);
  if (!commit.verified) console.warn('GitHub did not report a verified signature for this commit.');
  if (updateTransport && onPublished) onPublished(commit.sha);
  else if (updateTransport && process.env.GITHUB_OUTPUT && /^[0-9a-f]{40}$/.test(commit.sha)) {
    try {
      appendFileSync(process.env.GITHUB_OUTPUT, `published_sha=${commit.sha}\n`);
    } catch {
      annotate('warning', 'Index published, but the cache refresh job could not be notified.');
    }
  }
  return commit.sha;
}

async function syncDirectory(api, {sha, index, entries}) {
  const commit = await api.syncTransport(sha, index);
  if (commit) return reportPublication(commit, entries);
  console.log('The extension directory is unchanged. Skipping publication and cache refresh.');
}

export async function syncTypes(api, types) {
  const state = await load(api);
  if (skipAutomaticSync(state.index)) return;
  if (!isDeepStrictEqual(state.index?.types, types)) return publish(api, state, types, 'Sync extension types');
  return syncDirectory(api, state);
}

function previewMigration(next, images) {
  const files = encodeDirectory(next);
  console.log(`Dry run for ${next.entries.length} listings. Expected directory and new images, no files written.`);
  for (const [path, text] of splitIndex(next)) console.log(`${path} (${Buffer.byteLength(text)} bytes)`);
  for (const [path, bytes] of [...files, ...images]) console.log(`${path} (${bytes.length} bytes)`);
}

// Migrate only verified sources. Each project must still belong to the approved
// owner and reproduce its approved fingerprint, even when images are shared.
export async function migrateDirectory(api, dryRun = false) {
  const state = await load(api);
  const {sha, index, entries} = state;
  if (!index) throw new Error('No data:index.json to migrate. Initialize the directory with Sync index configuration.');
  if (/^[0-9a-f]{40}$/.test(sha)) console.log(`Original data branch commit: ${sha}`);
  const published = [...index.entries];
  const checked = new Map();
  const replacements = new Map();
  for (const [i, entry] of entries.entries()) {
    const fields = ['icon', 'background'].filter(field => legacyPath.test(entry.display?.[field]));
    if (!fields.length || blockedEntry(entry)) continue;
    const migration = new Map();
    let display;
    try {
      const repo = await api.repository(entry);
      if (blockedRepo(repo) || repo.owner.id !== entry.tracking.ownerId) continue;
      display = await api.display(repo, {previous: entry.display, migration});
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      annotate('warning', `Could not read source for #${entry.issue}. Keeping published images.`);
      continue;
    }
    const source = structuredClone(entry.tracking.source);
    const reviewed = {...entry.display};
    const delivered = {...published[i].display};
    for (const field of fields) {
      if (!migration.has(field)) {
        annotate('warning', `Skipped #${entry.issue} ${field}. The approved source could not be verified.`);
        continue;
      }
      const old = reviewed[field];
      const id = display[field];
      const bytes = api.media.get(id);
      const size = migration.get(field);
      const path = previewPath(bytes);
      // Remember the original SHA even when the existing WebP is smaller.
      if (source.display?.[field] === old) source.display[field] = id;
      reviewed[field] = id;
      if (bytes.length < size) {
        delivered[field] = path;
        api.media.set(path, bytes);
        replacements.set(path, bytes);
      }
      checked.set(old, size);
    }
    if (!migration.size) continue;
    const updated = withSource({...entry, display: reviewed}, entry.tracking.ownerId, source);
    published[i] = {...updated, display: delivered};
  }
  const updateTransport = needsMigration(index) || replacements.size > 0;
  const next = {...index, transportVersion, entries: published};
  if (replacements.size) next.updatedAt = new Date().toISOString();
  checkIndex(next);

  // Verify the same records a fresh checkout would read before publishing anything.
  const files = splitIndex(next);
  const restored = await joinIndex(JSON.parse(files.get('index.json')), paths =>
    new Map(paths.map(path => [path, files.get(path)])));
  if (!isDeepStrictEqual(restored, next)) throw new Error('Directory migration did not round-trip');

  // Shared files contribute to the size only once. An unverifiable listing can
  // keep an old WebP live even when another listing replaces the same image.
  const retained = referencedMedia(next);
  let before = 0, after = 0;
  for (const [path, size] of checked) {
    before += size;
    if (retained.has(path)) after += size;
  }
  const previous = referencedMedia(index);
  const added = new Map([...replacements].filter(([path]) => !previous.has(path)));
  for (const bytes of added.values()) after += bytes.length;
  console.log(`Checked ${checked.size} images, ${added.size} new AVIFs. ${before} bytes to ${after} bytes.`);
  if (dryRun) return previewMigration(next, added);
  if (!updateTransport && !checked.size) return syncDirectory(api, state);
  const commit = await api.writeIndex(sha, next, 'Migrate extension directory and images', {updateTransport});
  return reportPublication(commit, published, updateTransport);
}

// Only a successful read can establish that the author removed the manifest.
async function attachDisplay(api, repo, entry, previous) {
  try {
    const display = checkDisplay(await api.display?.(repo, {previous: previous?.tracking.source.display}));
    if (display) entry.display = display;
    return true;
  } catch (error) {
    if (error instanceof RateLimitError) throw error;
    console.warn(`Could not verify display settings for ${repo.full_name}: ${error.message}`);
    return false;
  }
}

async function readSource(api, repo, types, previous) {
  const observed = observe(repo, types, previous);
  const verified = await attachDisplay(api, repo, observed.entry, previous);
  const warnings = reviewWarnings(api, repo, observed.warnings);
  if (verified) observeDisplay(observed, previous, warnings);
  return {observed, verified, warnings};
}

function annotate(level, message) {
  const line = process.env.GITHUB_ACTIONS === 'true' ? `::${level}::${message}` : message;
  if (level === 'error') console.error(line);
  else console.warn(line);
}

function reviewWarnings(api, repo, warnings) {
  const display = repo && api.displayWarnings?.get(repo.id);
  const all = {...warnings, ...display};
  if (Object.keys(all).length) return all;
}

async function proposalHistory(api, types, automatic) {
  const {entries, removed} = await load(api);
  const known = new Set(entries.flatMap(identityKeys));
  const discussions = new Map();
  // A rejection suppresses rediscovery. Merely closing a public request is
  // insufficient, since anyone can close their own issue.
  for await (const issue of api.pages('/issues', {state: 'all'})) {
    if (issue.pull_request || (issue.state === 'closed' && hasLabel(issue, 'duplicate'))) continue;
    if (issue.state !== 'open' && !isDeclined(issue) && !(automatic && issue.user?.login === 'github-actions[bot]')) continue;
    let request;
    try {
      request = readRequest(issue, types);
    } catch {
      continue; // Unrelated or invalid public submission.
    }
    if (!request || request.target) continue;
    for (const key of identityKeys(request.entry)) {
      known.add(key);
      if (issue.state === 'open' && !isDeclined(issue)) {
        discussions.set(key, Math.min(discussions.get(key) ?? Infinity, issue.number));
      }
    }
  }
  return {known, discussions, removed};
}

export async function propose(api, types, mode, input = {}, dryRun = false, repositories, context = {}) {
  const automatic = mode === 'discover';
  const candidates = [];
  if (automatic) {
    for (const repo of repositories ?? await api.searchTopic(topic)) {
      if (blockedRepo(repo)) continue;
      const warnings = {};
      candidates.push({repo, entry: discoveredEntry(repo, types, warnings), warnings});
    }
  } else {
    try {
      candidates.push(manualSubmission(mode, input, types));
    } catch (error) {
      annotate('error', `Not submitted for review. ${error.message}`);
      throw error;
    }
  }
  if (!candidates.length || (!automatic && await blockedSubmission(api, candidates[0].entry))) return [];
  const {known, discussions, removed} = context.proposals ??= await proposalHistory(api, types, automatic);

  const proposed = [];
  for (const {entry, repo, warnings: inputWarnings} of candidates) {
    if (automatic && removedProject(removed, entry)) continue;
    const keys = identityKeys(entry);
    if (keys.some(key => known.has(key))) {
      const existing = keys.map(key => discussions.get(key)).find(Boolean);
      if (!automatic && existing) {
        const repository = process.env.GITHUB_REPOSITORY || 'CraftEngine-Community/craftengine-extension-indexes';
        annotate('warning', `Already submitted. Continue the discussion at https://github.com/${repository}/issues/${existing}`);
      } else console.log(`Already listed or proposed: ${entry.url}`);
      continue;
    }
    if (automatic && !await attachDisplay(api, repo, entry)) continue;
    const warnings = reviewWarnings(api, repo, inputWarnings);
    for (const [field, reason] of Object.entries(warnings ?? {})) {
      annotate('warning', `${automatic ? repo.full_name : 'Submission'} — ${fieldNotice(field, reason)}`);
    }
    keys.forEach(key => known.add(key));
    if (dryRun) {
      console.log(JSON.stringify(entry));
    } else {
      const payload = issueFor(entry, automatic, types, warnings);
      const issue = await createRequest(api, payload, automatic);
      if (automatic) stageReviewMedia(api, entry);
      console.log(`Opened #${issue.number}`);
    }
    proposed.push(entry);
  }
  console.log(`${proposed.length} new proposals from ${candidates.length} candidates.`);
  return proposed;
}

async function reportOnce(api, number, note) {
  if (!note) return;
  const issue = await api.get(`/issues/${number}`);
  if (isDeclined(issue) || issue.body?.includes(note)) return;
  for await (const reply of api.pages(`/issues/${number}/comments`)) {
    if (reply.user?.login === 'github-actions[bot]' && reply.body === note) return;
  }
  await comment(api, number, note);
}

function matchesSourceEdit(request, listed, proposal, ownerId, types, rejected = false) {
  if (!proposal || request.target?.issue !== listed.issue) return false;
  // A topic sync can advance the listing revision without changing a declined description.
  if (rejected && request.target.revision < listed.revision && proposal.description !== listed.description &&
      isDeepStrictEqual(proposal.types, listed.types)) {
    request = {...request, target: listed, entry: {...request.entry, types: listed.types}};
  }
  return sameEdit(request, {entry: proposal, target: listed, ownerId, refresh: true}, listed, types);
}

function filterNoteChanged(body, warnings, previous) {
  const shown = body.replaceAll('\r\n', '\n').split('\n\n').find(block => block.startsWith('> [!WARNING]\n'));
  return (shown ?? '') !== filterNote(warnings, previous, true);
}

async function closeSuperseded(api, issue, replacement) {
  const path = '/issues/' + issue.number;
  const live = await api.get(path);
  if (live.user?.login !== 'github-actions[bot]' || live.state !== 'open' || live.body !== issue.body ||
      isDeclined(live) || live.pull_request) return;
  const note = replacement
    ? `The repository changed again. Continue the review in #${replacement}.`
    : 'The current repository no longer requires this review. This issue did not publish any changes.';
  if (!hasLabel(live, 'superseded')) await api.post(path + '/labels', {labels: ['superseded']});
  await reportOnce(api, issue.number, note);
  await close(api, issue.number, 'not_planned');
}

// Every monitored listing is handled by a single batch. Reuse its Issue history
// during this run only, and re-read live state before closing an existing thread.
async function monitorHistory(api, context, includeClosed) {
  if (!context.history || (includeClosed && !context.includesClosed)) {
    const state = includeClosed ? 'all' : 'open';
    context.history = await Array.fromAsync(api.pages('/issues', {state}));
    context.includesClosed = includeClosed;
  }
  return context.history;
}

export async function monitor(api, types, dryRun = false, issues, onPublished, context = {}) {
  const state = context.state ??= await load(api);
  if (!dryRun && skipAutomaticSync(state.index)) return;
  const reviews = new Map();
  const missing = new Map();
  const verifiedSources = new Map();
  const superseded = [];
  const updated = [];
  let indexChanged = false;
  for (const current of state.entries) {
    updated.push(current);
    if (issues && !issues.has(current.issue)) continue;
    if (current.source !== 'github' || blockedEntry(current)) continue;
    let repo;
    try {
      // A name can be reassigned after a transfer. Reuse only an exact numeric ID match.
      repo = context.repositories?.get(current.repositoryId) ?? await api.repository(current);
    } catch (error) {
      if (error instanceof RateLimitError) throw error;
      if (unavailable(error)) missing.set(current.issue, current);
      else annotate('warning', `Skipped listing #${current.issue}. ${error.message} Keeping the approved listing.`);
      continue;
    }
    if (blockedRepo(repo)) continue;
    const {observed, verified, warnings} = await readSource(api, repo, types, current);
    const {listed, proposal} = changesFor(current, observed, types, verified);
    if (listed !== current) {
      updated[updated.length - 1] = listed;
      indexChanged = true;
    }
    if (!verified) continue;
    const key = proposal ? changeKey(listed, observed) : undefined;
    if (!warnings) verifiedSources.set(listed.issue, {key, listed});
    if (proposal) {
      const {ownerId} = observed.tracking;
      reviews.set(key, {listed, proposal, ownerId, warnings});
    } else if (warnings) {
      // There is no publishable change to approve. Notify the existing issue once.
      if (dryRun) console.log(warnings);
      else await reportOnce(api, current.lastEdit ?? current.issue, filterNote(warnings, current, true));
    }
  }
  if (indexChanged && !dryRun) {
    await publish(api, {...state, entries: updated}, types, 'Sync GitHub topics, removals and source baselines', onPublished);
    context.state = undefined;
  }
  const checkHistory = reviews.size || missing.size;
  if (!checkHistory && !verifiedSources.size) return;

  for (const issue of await monitorHistory(api, context, !!checkHistory)) {
    if (issue.pull_request || (issue.state === 'closed' && hasLabel(issue, 'duplicate'))) continue;
    if (!issue.body?.startsWith('<!-- craftengine:refresh -->') && !issue.body?.startsWith('### Entry') &&
        !(missing.size && issue.body?.startsWith('<!-- craftengine:remove -->'))) continue;
    let request;
    try {
      request = readRequest(issue, types);
    } catch {
      continue;
    }
    if (request?.removal) {
      // A closed public form alone cannot suppress a subsequent automated review.
      if ((request.removal.repositoryId || issue.state === 'open' || isDeclined(issue)) &&
          !removalProblem(missing.get(request.target.issue), request)) {
        missing.delete(request.target.issue);
      }
      continue;
    }
    if (!request?.refresh) {
      if (request?.target && (issue.state === 'open' || isDeclined(issue))) {
        for (const [key, {listed, proposal, ownerId, warnings}] of reviews) {
          if (!matchesSourceEdit(request, listed, proposal, ownerId, types, isDeclined(issue))) continue;
          if (!dryRun && !isDeclined(issue)) {
            const source = verifiedSources.get(listed.issue);
            if (source) source.thread = issue.number;
            const conflicts = conflictNote(reviewConflicts(listed, proposal), listed, proposal);
            const filtered = filterNote(warnings, listed, true);
            await reportOnce(api, issue.number, [conflicts, filtered].filter(Boolean).join('\n\n'));
          }
          reviews.delete(key);
        }
      }
      continue;
    }
    if (issue.state === 'closed' && !isDeclined(issue) &&
        (issue.state_reason === 'completed' || hasLabel(issue, 'superseded'))) continue;
    const key = request.change;
    const source = verifiedSources.get(request.target.issue);
    if (source && issue.state === 'open' && !isDeclined(issue) &&
        source.listed.repositoryId === request.entry.repositoryId && source.listed.lastEdit !== issue.number) {
      if (key !== source.key) {
        superseded.push({issue, source});
        continue;
      }
      source.thread = issue.number;
    }
    const review = reviews.get(key);
    if (!review) continue;
    const warningChanged = filterNoteChanged(issue.body, review.warnings, review.listed);
    if (issue.state === 'open' && !isDeclined(issue) &&
        (warningChanged || request.target.revision !== review.listed.revision || !isDeepStrictEqual(request.entry, review.proposal))) {
      // Keep review context current without opening another issue.
      review.pending = issue.number;
    } else {
      reviews.delete(key);
    }
  }
  for (const [key, {listed, proposal, ownerId, pending, warnings}] of reviews) {
    const body = refreshIssue(listed, proposal, ownerId, key, types, warnings);
    if (dryRun) {
      console.log(body.body);
      continue;
    }
    if (pending) await api.patch(`/issues/${pending}`, body);
    else {
      const issue = await createRequest(api, body, true);
      const source = verifiedSources.get(listed.issue);
      if (source) source.thread = issue.number;
    }
    stageReviewMedia(api, proposal);
  }
  if (!dryRun) {
    for (const {issue, source} of superseded) await closeSuperseded(api, issue, source.thread);
  }
  for (const current of missing.values()) {
    const payload = removalIssue(current, true);
    if (dryRun) console.log(payload.body);
    else await createRequest(api, payload, true);
  }
}

function comment(api, number, body) {
  return api.post(`/issues/${number}/comments`, {body});
}

async function close(api, number, reason) {
  return api.patch(`/issues/${number}`, {state: 'closed', state_reason: reason});
}

export async function skipDeclined(api, types, issue) {
  if (issue.state !== 'open' || !isDeclined(issue)) return;
  const live = await api.get(`/issues/${issue.number}`);
  if (!isDeclined(live) || live.state !== 'open' || live.pull_request) return;
  let request;
  try {
    request = readRequest(live, types);
  } catch {
    return;
  }
  if (!request || (request.entry && await blockedSubmission(api, request.entry))) return;
  if (request.target) {
    const {entries} = await load(api);
    if (blockedEntry(entries.find(item => item.issue === request.target.issue))) return;
  }
  await close(api, issue.number, 'not_planned');
}

function invalidForm(reason) {
  return '> [!WARNING]\n> **Not submitted for review.** Check the form. ' + reason;
}

function formPreview(entries, request, number, types, previous) {
  const note = filterNote(request.warnings, previous);
  let data = request.entry;
  try {
    const after = applyRequest(entries, request, number);
    if (previous) {
      data = {before: checkEntry(previous, types), after: checkEntry(after, types)};
      if (note && isDeepStrictEqual(data.before, data.after)) {
        return {body: note + '\n\nNo changes remain for review. Edit the form to try again.'};
      }
    }
  } catch (error) {
    return {body: [note, invalidForm(error.message)].filter(Boolean).join('\n\n')};
  }
  const body = [
    note,
    '```json\n' + JSON.stringify(data, null, 2) + '\n```',
    instructions(types),
  ].filter(Boolean).join('\n\n');
  return {body, ready: true};
}

export async function previewRequest(api, types, issue, edited = false) {
  if (isDeclined(issue)) return;
  let request;
  try {
    request = readRequest(issue, types);
  } catch (error) {
    return comment(api, issue.number, invalidForm(error.message));
  }
  if (!request || (request.entry && await blockedSubmission(api, request.entry))) return;
  const state = await load(api);
  const {entries} = state;
  const {target} = request;
  const previous = target && entries.find(item => item.issue === target.issue);
  if (blockedEntry(previous)) return;
  await labelSubmission(api, issue);
  if (await closeDuplicate(api, issue, request, state, types, edited)) return;
  if (request.removal) {
    return comment(api, issue.number, removalProblem(previous, request) ?? removalIssue(previous, false).body);
  }
  return comment(api, issue.number, formPreview(entries, request, issue.number, types, previous).body);
}

async function unchangedComment(api, trigger) {
  if (!Number.isSafeInteger(trigger.id) || !Number.isSafeInteger(trigger.user.id)) return false;
  try {
    const live = await api.get(`/issues/comments/${trigger.id}`);
    return live.user?.id === trigger.user.id && live.body === trigger.body && live.updated_at === trigger.updated_at;
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
}

async function publishReview(api, state, types, issue, trigger, action) {
  const final = await api.get(`/issues/${issue.number}`);
  if (final.state !== 'open' || final.pull_request || isDeclined(final) ||
      final.body !== issue.body || !await unchangedComment(api, trigger)) return;
  const commit = await publish(api, state, types, `${action} extension (#${issue.number})`);
  if (!commit) return;
  await comment(api, issue.number, `Published to the \`data\` branch in ${commit}`);
  await close(api, issue.number, 'completed');
}

export async function review(api, types, {issue, comment: trigger}) {
  if (issue.pull_request || issue.state !== 'open' || isDeclined(issue) || trigger.user?.type !== 'User') return;
  const command = parseCommand(trigger.body);
  if (!command) return;

  const {permission} = await api.get(`/collaborators/${encodeURIComponent(trigger.user.login)}/permission`);
  if (!['write', 'maintain', 'admin'].includes(permission)) return;
  const live = await api.get(`/issues/${issue.number}`);
  if (live.state !== 'open' || live.pull_request || isDeclined(live)) return;
  if (live.body !== issue.body) {
    return comment(api, issue.number, 'Issue changed. Please review again.');
  }

  let request;
  try {
    request = readRequest(live, types);
  } catch (error) {
    return comment(api, issue.number, invalidForm(error.message));
  }
  if (!request || blockedEntry(request.entry) || (command.remove && !request.removal)) return;
  const state = await load(api);
  const {entries, removed} = state;
  const current = request.target && entries.find(entry => entry.issue === request.target.issue);
  if (blockedEntry(current)) return;
  if (request.removal && permission !== 'admin') {
    return comment(api, issue.number, 'Only admins can review removal requests.');
  }
  if (command.reject) {
    if (!await unchangedComment(api, trigger)) return;
    await api.post(`/issues/${issue.number}/labels`, {labels: [declined]});
    await close(api, issue.number, 'not_planned');
    return;
  }
  if (request.removal && !command.remove) {
    return comment(api, issue.number, 'Use `/remove` on its own to remove the listing.');
  }
  if (command.invalid) {
    return comment(api, issue.number, 'Use `/prepare` to generate a draft. Post the complete `/merge` command and edited JSON in a new comment to publish.');
  }
  if (!command.prepare && needsMigration(state.index)) throw new Error(migrationHint);
  // Retry safely if the previous run committed but failed to close the Issue.
  if (entries.some(item => item.issue === issue.number || item.lastEdit === issue.number) ||
      removed.some(item => item.request === issue.number)) {
    return close(api, issue.number, 'completed');
  }
  const priorRemoval = removed.find(item => item.issue === issue.number);
  if (priorRemoval) return comment(api, issue.number, restorationNote(priorRemoval));
  if (await closeDuplicate(api, live, request, state, types)) return;
  if (request.removal) {
    const problem = removalProblem(current, request);
    if (problem) return comment(api, issue.number, problem);
    if (request.removal.repositoryId) {
      try {
        const repo = await api.repository(current);
        if (blockedRepo(repo)) return;
        return comment(api, issue.number, 'The repository is available again. The listing stays published.');
      } catch (error) {
        if (!unavailable(error)) {
          return comment(api, issue.number, 'Could not confirm the repository is unavailable. Please retry later.');
        }
      }
    }
    state.entries = entries.filter(entry => entry !== current);
    state.removed = [...removed, removalRecord(current, issue.number)];
    return publishReview(api, state, types, issue, trigger, 'Remove');
  }

  if (request.warnings) {
    const preview = formPreview(entries, request, issue.number, types, current);
    if (!preview.ready) return comment(api, issue.number, preview.body);
  }
  let next;
  try {
    next = applyRequest(entries, request, issue.number);
  } catch (error) {
    return comment(api, issue.number, error.message);
  }
  let repo;
  if (next.source === 'github') {
    try {
      repo = await api.repository(next);
    } catch (error) {
      const reason = unavailable(error) ? 'The GitHub repository is unavailable.' : 'Could not verify the public GitHub repository.';
      return comment(api, issue.number, `${reason} Check the source and try again.`);
    }
  }
  if (repo && blockedRepo(repo)) return;
  if (repo) next.repositoryId = repo.id;
  const previous = removedProject(removed, next);
  if (previous) {
    if (request.target || request.discovered || issue.number <= previous.request) {
      return comment(api, issue.number, restorationNote(next));
    }
    if (permission !== 'admin') return comment(api, issue.number, 'Only admins can restore a removed project.');
    state.removed = removed.filter(item => item !== previous);
  }
  let observed;
  let reviewingSource = !!request.refresh;
  if (repo) {
    if (request.discovered && !repo.topics.includes(topic)) {
      return comment(api, issue.number, `Restore the \`${topic}\` topic on the public repository, then retry this review.`);
    }
    const sameRepository = current?.repositoryId === repo.id;
    const source = await readSource(api, repo, types, sameRepository ? current : undefined);
    if (!source.verified) {
      return comment(api, issue.number, 'Could not verify the project display settings. Check the workflow log and retry.');
    }
    observed = source.observed;
    const {warnings} = source;
    if (sameRepository && !request.refresh) {
      if (current.display) next.display = current.display;
      const {listed, proposal} = changesFor(current, observed, types);
      reviewingSource = matchesSourceEdit(request, listed, proposal, observed.tracking.ownerId, types);
    }
    if (request.refresh) {
      const {listed, proposal} = changesFor(current, observed, types);
      if (listed !== current || observed.tracking.ownerId !== request.ownerId ||
          request.change !== changeKey(current, observed) ||
          !isDeepStrictEqual(proposal, request.entry)) {
        return comment(api, issue.number, 'Source changed. Wait for the next review Issue.');
      }
      if (filterNoteChanged(live.body, warnings, current)) {
        await api.patch(`/issues/${issue.number}`, refreshIssue(
          current, proposal, request.ownerId, request.change, types, warnings));
        stageReviewMedia(api, proposal);
        return comment(api, issue.number, 'The filtered fields have changed. Please review the updated proposal.');
      }
    } else if (request.discovered &&
        (!isDeepStrictEqual(observed.entry, request.entry) || filterNoteChanged(live.body, warnings))) {
      // The reviewer saw an earlier revision.
      await api.patch(`/issues/${issue.number}`, issueFor(observed.entry, true, types, warnings));
      stageReviewMedia(api, observed.entry);
      return comment(api, issue.number, 'Source changed. Please review again.');
    }
  }
  const snapshot = observed?.tracking;
  const draft = mergeDraft(command.draft ?? trigger.id, live, next, current, request.warnings, snapshot, reviewingSource);
  if (command.prepare) {
    if (!await unchangedComment(api, trigger)) return;
    return comment(api, issue.number, draft);
  }
  if (!command.draft || !await currentDraft(api, issue.number, draft, trigger)) {
    return comment(api, issue.number, 'This draft is missing or out of date. Use `/prepare` to review the latest listing.');
  }
  let confirmed;
  try {
    confirmed = confirmedEntry(command.json, next, types, current);
  } catch (error) {
    return comment(api, issue.number, `Nothing was published. ${error.message} Post the corrected command in a new comment.`);
  }
  if (observed) confirmed = confirmSource(confirmed, next, current, observed, reviewingSource);
  state.entries = [...entries.filter(item => item !== current), confirmed]
    .sort((a, b) => a.name.localeCompare(b.name, 'en') || a.issue - b.issue);
  return publishReview(api, state, types, issue, trigger, request.target ? 'Update' : 'Add');
}
