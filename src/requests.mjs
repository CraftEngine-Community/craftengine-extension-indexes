import {checkEntry, identityKeys, manualSubmission} from './catalog.mjs';
import {retainFiltered} from './display.mjs';
import {hasLabel} from './labels.mjs';
import {approvedPath, reviewConflicts} from './tracking.mjs';

const entryLabel = 'Entry';
const fields = {
  source: 'Source',
  name: 'Name',
  types: 'Types',
  author: 'Author',
  description: 'Description',
  discord: 'Discord',
  qq: 'QQ',
};
const bot = 'github-actions[bot]';

export function instructions(types) {
  const choices = Object.keys(types).map(key => '`' + key + '`').join(', ');
  return [
    'Reviewers with write access can comment `/prepare` for an editable merge command or `/reject` to decline.',
    `Choose from ${choices} or use \`[]\` for Uncategorized.`,
    types.paid && 'Every paid project must include `paid` alongside its other types.',
  ].filter(Boolean).join('\n\n');
}

function mediaReview({display}, previous) {
  if (!['icon', 'background'].some(field => display?.[field] && display[field] !== previous?.display?.[field])) return '';
  const {GITHUB_REPOSITORY, GITHUB_RUN_ID} = process.env;
  const run = GITHUB_REPOSITORY && GITHUB_RUN_ID
    ? `[this workflow run](https://github.com/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID})`
    : 'the workflow run';
  return `Download the \`extension-media\` artifact from ${run}. Match the hash after \`sha256:\` in each proposed \`display\` field to its \`.avif\` filename.`;
}

const fieldNames = {
  ...fields, icon: 'Icon', background: 'Background',
  accent: 'Accent color', manifest: 'Display settings', translations: 'Translations',
  types: 'Unknown types', unknown: 'Unsupported fields', githubDescription: 'GitHub description',
};

export function fieldNotice(path, reason, previous, repository = false) {
  const keys = path.split('.');
  const name = keys.map(key => fieldNames[key] ?? key).join(' · ');
  if (typeof reason !== 'string') {
    return `**${name} shortened.** Display width ${reason.from} exceeds the limit of ${reason.limit}. The preview uses ${reason.to} units including the final \`…\`.`;
  }
  const base = repository ? previous?.display : previous;
  const old = path === 'githubDescription' ? previous?.description
    : path === 'manifest' ? base : keys.reduce((value, key) => value?.[key], base);
  const kept = old && path !== 'types' ? ' The last approved value stays in place.' : '';
  return `**${name} excluded.** ${reason}${kept}`;
}

export function filterNote(warnings, previous, repository = false) {
  if (!warnings) return '';
  const notes = Object.entries(warnings).map(([path, reason]) => '> ' + fieldNotice(path, reason, previous, repository));
  return notes.length ? '> [!WARNING]\n' + notes.join('\n>\n') : '';
}

export function issueFor(entry, automatic, types, warnings) {
  return {
    title: `[Index] ${entry.name}`,
    body: [
      `<!-- craftengine:${automatic ? 'discover' : 'manual'} -->`,
      `<${entry.url}>`,
      filterNote(warnings),
      '```json\n' + JSON.stringify(entry, null, 2) + '\n```',
      automatic && mediaReview(entry),
      instructions(types),
    ].filter(Boolean).join('\n\n'),
  };
}

function conflictValue(data, path) {
  const value = path.split('.').reduce((record, key) => record?.[key], data);
  if (value === undefined) return '_Absent_';
  const text = JSON.stringify(value).replaceAll('|', '\\u007c').replaceAll('`', '\\u0060');
  return '`' + text + '`';
}

export function conflictNote(paths, current, entry) {
  if (!paths.length) return '';
  const note = [
    '> [!IMPORTANT]',
    '> **Manual review required**',
    '> ' + paths.map(path => '`' + path + '`').join(', '),
    '> The draft keeps the approved values for these fields. To accept a change, use the new repository value in the final command. Omit an optional field to delete it.',
  ];
  if (current) {
    const overrides = new Set();
    note.push('', '| Field | Previous repository value | Approved listing | New repository value |', '| --- | --- | --- | --- |');
    for (const path of paths) {
      const approved = approvedPath(current, path);
      const row = [conflictValue(current.tracking.source, path), conflictValue(current, approved), conflictValue(entry, path)];
      note.push('| `' + path + '` | ' + row.join(' | ') + ' |');
      if (approved.startsWith('translations.') || approved === 'discord' || approved === 'qq') overrides.add(approved);
    }
    if (overrides.size) {
      const fields = [...overrides].map(path => '`' + path + '`').join(', ');
      note.push('', `Manual overrides take precedence. To use a repository value, also remove its corresponding override from the draft (${fields}).`);
    }
  }
  return note.join('\n');
}

export function refreshIssue(current, entry, ownerId, change, types, warnings) {
  const target = {issue: current.issue, revision: current.revision};
  const before = {...checkEntry(current, types), ownerId: current.tracking.ownerId};
  const conflicts = reviewConflicts(current, entry);
  return {
    title: `[${conflicts.length ? 'Conflict' : 'Review'}] ${current.name}`,
    body: [
      '<!-- craftengine:refresh -->',
      `GitHub source changed (#${current.issue})`,
      `<${entry.url}>`,
      conflictNote(conflicts, current, entry),
      filterNote(warnings, current, true),
      '```json\n' + JSON.stringify({target, before, entry, ownerId, change}, null, 2) + '\n```',
      mediaReview(entry, current),
      instructions(types),
    ].filter(Boolean).join('\n\n'),
  };
}

// GitHub serializes Issue Form inputs as ordered Markdown sections. Accept one
// value per field and reject missing, repeated or additional sections.
function parseForm(body, types) {
  const sections = body.split(/^### /m);
  if (sections.shift() !== '') throw new Error('Use the extension Issue form.');
  function take(label, multiline = false) {
    const [key, ...lines] = (sections.shift() ?? '').split('\n');
    const value = lines.join('\n').trim();
    if (key.trim() !== label || (!multiline && value.includes('\n'))) throw new Error(`Invalid field: ${label}`);
    return value === '_No response_' || value === '*No response*' ? '' : value;
  }
  let target;
  if (body.startsWith(`### ${entryLabel}`)) {
    const match = /^([1-9]\d*)@([1-9]\d*)$/.exec(take(entryLabel));
    if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[2]))) {
      throw new Error('Invalid entry. Open a fresh form from the Wiki.');
    }
    target = {issue: Number(match[1]), revision: Number(match[2])};
    if (sections[0]?.startsWith('Source\n')) {
      const source = take('Source');
      const reason = take('Reason', true);
      if (sections.length) throw new Error('Unexpected Issue form sections.');
      if (!source.startsWith('https://') || source.length > 2048) throw new Error('Use the exact listed source URL.');
      if (!reason || [...reason].length > 1000 || /[\x00-\x08\x0b-\x1f\x7f]/.test(reason)) {
        throw new Error('Provide a reason of 1–1,000 characters.');
      }
      return {target, removal: {source, reason}};
    }
  }
  const platform = target ? take('Platform') : 'external';
  const input = Object.fromEntries(Object.entries(fields).map(([key, label]) => [key, take(label)]));
  if (!input.name) throw new Error('Provide a project name.');
  input.translations = take('Translations', true);
  if (sections.length) throw new Error('Unexpected Issue form sections.');
  return {...manualSubmission(platform, input, types), target};
}

export function readRequest(issue, types) {
  const body = (issue.body ?? '').trim().replaceAll('\r\n', '\n');
  const marker = /^<!-- craftengine:(discover|manual|refresh|remove) -->\n/.exec(body);
  if (marker && issue.user?.login === bot) {
    const payload = /^```json\n([\s\S]+?)\n```$/m.exec(body);
    if (!payload) throw new Error('Missing project data.');
    const kind = marker[1];
    let data;
    try {
      data = JSON.parse(payload[1]);
    } catch {
      throw new Error('Invalid JSON in the project data.');
    }
    if (kind === 'refresh' || kind === 'remove') {
      if (!Number.isSafeInteger(data?.target?.issue) || data.target.issue < 1 ||
          !Number.isSafeInteger(data.target.revision) || data.target.revision < 1) {
        throw new Error('Invalid review target.');
      }
    }
    if (kind === 'remove') {
      const {target, source, repositoryId} = data;
      if (typeof source !== 'string' || !Number.isSafeInteger(repositoryId) || repositoryId < 1) {
        throw new Error('Invalid GitHub removal request.');
      }
      return {target, removal: {source, repositoryId}};
    }
    if (kind === 'manual' && data?.display !== undefined) {
      throw new Error('Manual submissions cannot set display settings.');
    }
    const entry = checkEntry(kind === 'refresh' ? data?.entry : data, types);
    if (kind !== 'manual' && entry.source !== 'github') {
      throw new Error('Automatic reviews require a GitHub project.');
    }
    if (kind === 'refresh') {
      if (!Number.isSafeInteger(data.ownerId)) throw new Error('Invalid review target.');
      return {entry, target: data.target, ownerId: data.ownerId, change: data.change, refresh: true};
    }
    return {entry, discovered: kind === 'discover'};
  }
  if (body.startsWith(`### ${entryLabel}`) || body.startsWith(`### ${fields.source}`)) {
    const request = parseForm(body, types);
    if (request.removal && issue.user?.login === bot) throw new Error('Missing automated removal data.');
    return request;
  }
  if (issue.user?.login !== bot && hasLabel(issue, 'manual')) {
    throw new Error('Restore the original form headings. Start with `### Entry` for edits or deletions, or `### Source` for new listings.');
  }
  return null;
}

export function parseCommand(body) {
  if (typeof body !== 'string') return null;
  body = body.replaceAll('\r\n', '\n').trim();
  if (body === '/remove') return {remove: true};
  if (body === '/reject') return {reject: true};
  if (body === '/prepare') return {prepare: true};
  const merge = /^\/merge[ \t]+([1-9]\d*)[ \t]*\n([\s\S]+)$/.exec(body);
  if (merge && Number.isSafeInteger(Number(merge[1]))) return {draft: Number(merge[1]), json: merge[2]};
  return /^\/merge(?:\s|$)/.test(body) ? {invalid: true} : null;
}

export function removalProblem(current, request) {
  const {source, repositoryId} = request.removal;
  if (!current || current.revision !== request.target.revision || current.url !== source ||
      (repositoryId && current.repositoryId !== repositoryId)) {
    return 'The listing, revision or source no longer matches. Open a fresh removal form from the Wiki.';
  }
}

export function removalIssue(current, automatic) {
  const {issue, revision, name, url: source, repositoryId} = current;
  const data = {target: {issue, revision}, name, source, repositoryId};
  return {
    title: `[Remove] ${name}`,
    body: [
      automatic && '<!-- craftengine:remove -->',
      `Removal request for listing #${issue}, revision ${revision}.`,
      automatic && 'GitHub returned 404 or 410 for the repository ID. The project may have been deleted or made private. Approval checks the ID again.',
      '```json\n' + JSON.stringify(data, null, 2) + '\n```',
      'Only repository admins can remove a listing. Comment `/remove` on its own to delist this project or `/reject` to keep it listed.',
      restorationNote(current),
    ].filter(Boolean).join('\n\n'),
  };
}

export function restorationNote({repositoryId}) {
  return repositoryId
    ? 'To restore a removed repository, ask a maintainer to submit it through GitHub Actions for admin review.'
    : 'To restore a removed project, submit its third-party page again for admin review.';
}

export function editSourceProblem(current, {entry, refresh}) {
  if (entry.source !== current.source) return 'Keep the original platform when editing a listing.';
  if (entry.source !== 'github') return;
  if (refresh ? entry.repositoryId !== current.repositoryId : entry.url.toLowerCase() !== current.url.toLowerCase()) {
    return 'Keep the listed GitHub repository URL. The daily scan detects renames and transfers.';
  }
}

export function applyRequest(entries, request, number) {
  const {entry, target} = request;
  const current = target && entries.find(item => item.issue === target.issue);
  if (target && current?.revision !== target.revision) {
    throw new Error('Entry changed. Open a fresh edit link on the Wiki.');
  }
  const problem = current && editSourceProblem(current, request);
  if (problem) throw new Error(problem);
  const keys = identityKeys(entry);
  if (entries.some(item => item !== current && identityKeys(item).some(key => keys.includes(key)))) {
    throw new Error('Already listed. Use the edit form.');
  }

  const next = {
    ...entry,
    issue: current?.issue ?? number,
    revision: (current?.revision ?? 0) + 1,
  };
  if (current) {
    next.lastEdit = number;
    if (request.warnings) {
      const retained = retainFiltered(next, current, request.warnings);
      Object.assign(next, retained);
    }
    if (current.repositoryId && current.url.toLowerCase() === entry.url.toLowerCase()) {
      next.repositoryId = current.repositoryId;
      next.tracking = current.tracking;
      if (!request.refresh && current.display) next.display = current.display;
    }
  }
  return next;
}
