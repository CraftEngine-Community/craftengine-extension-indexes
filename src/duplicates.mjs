import {isDeepStrictEqual} from 'node:util';
import {checkEntry, identityKeys, removedProject} from './catalog.mjs';
import {hasLabel, isDeclined} from './labels.mjs';
import {applyRequest, editSourceProblem, readRequest, removalProblem} from './requests.mjs';

function sameProject(a, b) {
  if (a.repositoryId && b.repositoryId) return a.repositoryId === b.repositoryId;
  return identityKeys(a)[0] === identityKeys(b)[0];
}

function proposedEdit(request, current, types) {
  if (!current || request.target?.issue !== current.issue || request.target.revision !== current.revision) return;
  if (editSourceProblem(current, request)) return;
  const entry = applyRequest([current], request, current.issue);
  const result = checkEntry(entry, types);
  result.types.sort();
  return {...result, ownerId: request.ownerId ?? current.tracking?.ownerId};
}

export function sameEdit(left, right, current, types) {
  if (!left.entry || !right.entry || !left.target || !right.target) return false;
  const proposal = proposedEdit(left, current, types);
  return !!proposal && isDeepStrictEqual(proposal, proposedEdit(right, current, types));
}

function matches(request, other, current, types) {
  if (!other) return false;
  if (!request.target) return !other.target && sameProject(request.entry, other.entry);
  if (request.removal) {
    return other.removal && !removalProblem(current, request) && !removalProblem(current, other) &&
      request.removal.repositoryId === other.removal.repositoryId;
  }
  return sameEdit(request, other, current, types);
}

function open(issue) {
  return issue.state === 'open' && !issue.pull_request && !isDeclined(issue);
}

async function originalIssue(api, issue, request, state, types, edited) {
  if (issue.number === 1 && !edited) return;
  const current = request.target && state.entries.find(item => item.issue === request.target.issue);
  if (request.target && current?.revision !== request.target.revision) return;
  // Always prefer the oldest open request when two submissions arrive together.
  for await (const other of api.pages('/issues', {state: 'open', sort: 'created', direction: 'asc'})) {
    if (!edited && other.number >= issue.number) break;
    if (other.number === issue.number || !open(other)) continue;
    if (state.entries.some(item => item.issue === other.number || item.lastEdit === other.number)) continue;
    let candidate;
    try {
      candidate = readRequest(other, types);
      if (!matches(request, candidate, current, types)) continue;
    } catch {
      continue;
    }
    if (!candidate.target) {
      const removed = removedProject(state.removed, candidate.entry);
      if (removed && (candidate.discovered || other.number <= removed.request)) continue;
    }
    return other;
  }
}

// A duplicate is not a rejection. The original issue remains the only active discussion.
export async function closeDuplicate(api, issue, request, state, types, edited = false) {
  const listed = !request.target && state.entries.find(item => sameProject(item, request.entry));
  if (listed?.issue === issue.number) return false;
  const original = !listed && await originalIssue(api, issue, request, state, types, edited);
  if (!listed && !original) return false;
  const path = '/issues/' + issue.number;
  const live = await api.get(path);
  if (!open(live) || live.body !== issue.body) return true;
  if (original) {
    const first = await api.get('/issues/' + original.number);
    if (!open(first) || first.body !== original.body) return false;
  }
  const message = original
    ? `Duplicate of #${original.number}\n\nPlease continue the discussion in #${original.number}. This request will be closed.`
    : 'Already listed. To propose a change, open the project in the [extension directory](https://momirealms.net/craft-engine-wiki/extensions) and choose **Edit**.';
  let posted = false;
  if (hasLabel(live, 'duplicate')) {
    for await (const reply of api.pages(path + '/comments')) {
      if (reply.user?.login === 'github-actions[bot]' && reply.body === message) {
        posted = true;
        break;
      }
    }
  } else {
    await api.post(path + '/labels', {labels: ['duplicate']});
  }
  if (!posted) await api.post(path + '/comments', {body: message});
  await api.patch(path, {state: 'closed', state_reason: 'not_planned'});
  return true;
}
