import {appendFileSync, lstatSync, readFileSync, writeFileSync} from 'node:fs';
import {isAbsolute, join} from 'node:path';
import {checkTypes} from './catalog.mjs';
import {openBucket} from './r2.mjs';
import {registry} from './registry.mjs';
import {planScan, runScan, serializeCheckpoint} from './scan.mjs';

const env = process.env;
if (!env.GITHUB_TOKEN || env.GITHUB_REF !== 'refs/heads/main') {
  throw new Error('Writes require the main branch and GITHUB_TOKEN.');
}
if (!isAbsolute(env.RUNNER_TEMP ?? '') || !isAbsolute(env.GITHUB_OUTPUT ?? '')) {
  throw new Error('Expected GitHub Actions runner paths.');
}

const file = join(env.RUNNER_TEMP, 'extension-scan.json');
const stat = lstatSync(file, {throwIfNoEntry: false});
if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024)) {
  throw new Error('Invalid scan checkpoint file.');
}
const saved = stat ? readFileSync(file, 'utf8') : '';
const plan = planScan(saved, env.FULL_SCAN === 'true');
if (plan) {
  const types = checkTypes(JSON.parse(readFileSync(new URL('../types.json', import.meta.url), 'utf8')));
  const api = registry(env, await openBucket(env), true);
  const startedAt = Number(env.SCAN_STARTED_AT) * 1000 || Date.now();
  const outputs = [];
  let published;
  try {
    const {checkpoint, discoveryError, timedOut} = await runScan(api, types, plan, hash => { published = hash; }, startedAt);
    if (checkpoint || saved) {
      writeFileSync(file, serializeCheckpoint(checkpoint));
      outputs.push('save_checkpoint=true');
    }
    if (checkpoint) {
      const {phase, pending, retryAt} = checkpoint;
      const remaining = pending ? pending.length + ' pending' : 'enumeration pending';
      const reason = timedOut ? 'Scan time budget reached' : 'GitHub rate limit';
      console.warn(`::warning::${reason} during ${phase}, ${remaining}. Resume after ${new Date(retryAt).toISOString()}.`);
    }
    if (discoveryError) throw discoveryError;
  } finally {
    // Even a later failed or deferred batch must refresh any changes already published.
    if (env.R2_EDGEONE_ENABLED === 'true' && /^[0-9a-f]{64}$/.test(published)) {
      outputs.push('published_hash=' + published);
    }
    if (outputs.length) appendFileSync(env.GITHUB_OUTPUT, outputs.join('\n') + '\n');
  }
}
