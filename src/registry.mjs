import {GitHub} from './github.mjs';
import {R2Index} from './r2-index.mjs';

export function registry(env, bucket, preferRaw = false) {
  const github = new GitHub({
    repository: env.GITHUB_REPOSITORY || 'CraftEngine-Community/craftengine-extension-indexes',
    token: env.GITHUB_TOKEN, preferRaw,
  });
  return Object.assign(github, {store: new R2Index(bucket)});
}
