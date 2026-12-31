import {appendFileSync, lstatSync, mkdirSync, realpathSync, writeFileSync} from 'node:fs';
import {isAbsolute, join, sep} from 'node:path';
import {mediaPath} from './display.mjs';

export function stageReviewMedia(api, entry) {
  const env = process.env;
  if (env.GITHUB_ACTIONS !== 'true' || !isAbsolute(env.RUNNER_TEMP ?? '') || !isAbsolute(env.GITHUB_ENV ?? '')) return;

  for (const path of [entry.display?.icon, entry.display?.background]) {
    if (typeof path !== 'string' || !mediaPath.test(path)) continue;
    const bytes = api.media?.get(path);
    if (!Buffer.isBuffer(bytes)) continue;

    const temp = realpathSync(env.RUNNER_TEMP);
    const workspace = realpathSync(env.GITHUB_WORKSPACE ?? process.cwd());
    if (temp === workspace || temp.startsWith(workspace + sep)) {
      throw new Error('Expected runner temp outside the workspace');
    }
    const root = join(temp, 'extension-media');
    const media = join(root, 'media');
    const first = env.EXTENSION_MEDIA_STAGED !== 'true';
    if (first) {
      mkdirSync(root, {mode: 0o700});
      mkdirSync(media);
    }
    if (realpathSync(media) !== media) throw new Error('Unexpected review media directory');
    const file = join(root, path);
    if (lstatSync(file, {throwIfNoEntry: false})?.isFile()) continue;
    writeFileSync(file, bytes, {flag: 'wx'});

    // Discovery and monitoring run in separate steps of the same job.
    if (first) {
      appendFileSync(env.GITHUB_ENV, 'EXTENSION_MEDIA_STAGED=true\n');
      env.EXTENSION_MEDIA_STAGED = 'true';
    }
  }
}
