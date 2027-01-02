import {readFile} from 'node:fs/promises';
import {checkTypes} from './catalog.mjs';
import {GitHub} from './github.mjs';
import {ensureLabels} from './labels.mjs';
import {migrateDirectory, monitor, previewRequest, propose, review, skipDeclined, syncTypes} from './workflows.mjs';

const [mode, option] = process.argv.slice(2);
const dryRun = option === '--dry-run';
const env = process.env;
if (!dryRun && (!env.GITHUB_TOKEN || env.GITHUB_REF !== 'refs/heads/main')) {
  throw new Error('Writes require the main branch and GITHUB_TOKEN.');
}

const types = checkTypes(JSON.parse(await readFile(new URL('../types.json', import.meta.url), 'utf8')));
const api = new GitHub({
  repository: env.GITHUB_REPOSITORY || 'CraftEngine-Community/craftengine-extension-indexes',
  token: env.GITHUB_TOKEN,
});
if (!dryRun && ['sync', 'discover', 'monitor', 'github', 'external', 'preview'].includes(mode)) {
  await ensureLabels(api);
}
if (['discover', 'github', 'external'].includes(mode)) {
  await propose(api, types, mode, {
    source: env.INPUT_SOURCE, name: env.INPUT_NAME, author: env.INPUT_AUTHOR,
    description: env.INPUT_DESCRIPTION, types: env.INPUT_TYPES,
    discord: env.INPUT_DISCORD, qq: env.INPUT_QQ, translations: env.INPUT_TRANSLATIONS,
  }, dryRun);
} else if (mode === 'monitor') {
  await monitor(api, types, dryRun);
} else if (mode === 'migrate-directory') {
  if ((option !== undefined && !dryRun) || process.argv.length > 4) {
    throw new Error('Unexpected option for migrate-directory.');
  }
  if (!dryRun && env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw new Error('Migrating the extension directory and images requires a manual workflow dispatch.');
  }
  await migrateDirectory(api, dryRun);
} else if (!dryRun && mode === 'sync') {
  await syncTypes(api, types);
} else if (!dryRun && ['review', 'preview', 'decline'].includes(mode)) {
  const event = JSON.parse(await readFile(env.GITHUB_EVENT_PATH, 'utf8'));
  if (mode === 'review') await review(api, types, event);
  else if (mode === 'decline') await skipDeclined(api, types, event.issue);
  else await previewRequest(api, types, event.issue, event.action === 'edited' || event.action === 'reopened');
} else {
  throw new Error('Unknown operation');
}
