import {hash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {checkEntry} from './catalog.mjs';
import {conflictNote, filterNote} from './requests.mjs';
import {keepReviewedFields, reviewConflicts} from './tracking.mjs';

const required = ['source', 'url', 'name', 'author', 'description', 'types'];
const fields = [...required, 'discord', 'qq', 'translations', 'display'];
const marker = '<!-- craftengine:draft ';

export function mergeDraft(id, issue, candidate, current, warnings, upstream, refresh = false) {
  const conflicts = refresh ? reviewConflicts(current, candidate) : [];
  const draft = keepReviewedFields(candidate, current, conflicts);
  const content = Object.fromEntries(fields.filter(key => Object.hasOwn(draft, key)).map(key => [key, draft[key]]));
  const version = hash('sha256', JSON.stringify([
    issue.number, issue.body.replaceAll('\r\n', '\n'), candidate.issue, candidate.revision, candidate.repositoryId, upstream,
  ]));
  return [
    `${marker}${id} ${version} -->`,
    current ? `### Merge draft for listing #${current.issue}, revision ${current.revision}` : '### New listing draft',
    conflictNote(conflicts, current, candidate),
    filterNote(warnings, current),
    'Copy the entire block into a **new comment on this issue**. Edit the JSON to show the final listing, then post it to publish. Keep the source and URL unchanged.',
    'Only the fields in your command will be published. Omit optional fields to remove them. Use `[]` to clear the types.',
    '````text\n/merge ' + id + '\n' + JSON.stringify(content, null, 2) + '\n````',
  ].filter(Boolean).join('\n\n');
}

export async function currentDraft(api, number, expected, trigger) {
  let latest;
  for await (const reply of api.pages(`/issues/${number}/comments`)) {
    if (reply.user?.login !== 'github-actions[bot]' || !reply.body?.startsWith(marker)) continue;
    if (!latest || latest.id < reply.id) latest = reply;
  }
  return latest && latest.id < trigger.id && latest.body.replaceAll('\r\n', '\n') === expected;
}

// Listing fields come exclusively from the reviewer's comment. IDs and tracking stay server-side.
export function confirmedEntry(json, candidate, types, current) {
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error('Use the complete JSON object below the /merge line.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new Error('The command may only contain listing fields.');
  }
  const missing = required.filter(field => !Object.hasOwn(value, field));
  if (missing.length) throw new Error(`Missing required fields: ${missing.join(', ')}.`);
  if (value.source !== candidate.source || value.url !== candidate.url) {
    throw new Error('The project source and URL must match the draft.');
  }
  for (const field of ['icon', 'background']) {
    const path = value.display?.[field];
    const previous = current?.repositoryId === candidate.repositoryId && current?.display?.[field];
    if (path !== undefined && path !== candidate.display?.[field] && path !== previous) {
      throw new Error(`The ${field} must match the proposed or currently approved file, or be omitted.`);
    }
  }
  const entry = checkEntry(value, types);
  if (!isDeepStrictEqual(entry, value)) {
    throw new Error('Remove blank optional fields and use the canonical text and links shown in the draft.');
  }
  for (const field of ['issue', 'revision', 'lastEdit', 'repositoryId', 'tracking']) {
    if (Object.hasOwn(candidate, field)) entry[field] = candidate[field];
  }
  return entry;
}
