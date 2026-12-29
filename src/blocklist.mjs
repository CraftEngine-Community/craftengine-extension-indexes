import list from '../blocklist.json' with {type: 'json'};

if (!Array.isArray(list.owners) || !Array.isArray(list.ownerIds) ||
    list.owners.some(name => typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(name)) ||
    list.ownerIds.some(id => !Number.isSafeInteger(id) || id < 1)) {
  throw new Error('Invalid blocklist.json. Expected GitHub owner names and numeric IDs.');
}

export function blocked(owner, id) {
  return list.ownerIds.includes(id) || list.owners.some(name => name.toLowerCase() === owner.toLowerCase());
}

export function blockedEntry(entry) {
  // A display credit may differ from the GitHub owner.
  return entry?.source === 'github' &&
    blocked(new URL(entry.url).pathname.split('/')[1], entry.tracking?.ownerId);
}

export function blockedRepo(repo) {
  return blocked(repo.full_name.split('/')[0], repo.owner?.id);
}

export async function blockedSubmission(api, entry) {
  if (blockedEntry(entry)) return true;
  if (entry.source !== 'github' || !list.ownerIds.length) return false;
  const login = new URL(entry.url).pathname.split('/')[1];
  return list.ownerIds.includes(await api.ownerId(login));
}
