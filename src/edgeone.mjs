import {createHash, createHmac} from 'node:crypto';
import {appendFileSync} from 'node:fs';
import {setTimeout as sleep} from 'node:timers/promises';
import {GitHub, gitBlobSha, readBytes} from './github.mjs';

const repository = 'CraftEngine-Community/craftengine-extension-indexes';
const raw = `https://raw.githubusercontent.com/${repository}/data/index.bjson`;
const mirror = 'https://craftengine-extension-indexes.gtemc.cn/index.bjson';
const host = 'teo.tencentcloudapi.com';
const action = 'CreatePurgeTask';
const contentType = 'application/json; charset=utf-8';

// TC3 signs the exact JSON bytes sent to Tencent Cloud, using the UTC request date.
function authorization(id, key, timestamp, body) {
  const hash = value => createHash('sha256').update(value).digest('hex');
  const sign = (secret, value) => createHmac('sha256', secret).update(value).digest();
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const scope = `${date}/teo/tc3_request`;
  const headers = `content-type:${contentType}\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signed = 'content-type;host;x-tc-action';
  const request = ['POST', '/', '', headers, signed, hash(body)].join('\n');
  const toSign = ['TC3-HMAC-SHA256', timestamp, scope, hash(request)].join('\n');
  const signingKey = sign(sign(sign(`TC3${key}`, date), 'teo'), 'tc3_request');
  const signature = sign(signingKey, toSign).toString('hex');
  return `TC3-HMAC-SHA256 Credential=${id}/${scope}, SignedHeaders=${signed}, Signature=${signature}`;
}

export async function purgeIndex({EDGEONE_ZONE_ID: zone, TENCENT_SECRET_ID: id, TENCENT_SECRET_KEY: key}, send = fetch) {
  if (!/^zone-[a-z0-9]+$/i.test(zone) || !id?.trim() || !key?.trim()) {
    throw new Error('Check EDGEONE_ZONE_ID and the Tencent Cloud credentials in Actions settings.');
  }
  const body = JSON.stringify({ZoneId: zone, Type: 'purge_url', Targets: [mirror]});
  const timestamp = Math.floor(Date.now() / 1000);
  let result, status;
  try {
    const response = await send(`https://${host}/`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000), body,
      headers: {
        'Content-Type': contentType,
        'X-TC-Action': action,
        'X-TC-Version': '2022-09-01',
        'X-TC-Timestamp': String(timestamp),
        Authorization: authorization(id, key, timestamp, body),
      },
    });
    status = response.status;
    result = (await response.json()).Response;
  } catch {
    // A transport error can include the signed request headers.
    throw new Error('Could not complete the EdgeOne purge request.');
  }
  const code = result?.Error?.Code;
  if (result?.FailedList != null && (!Array.isArray(result.FailedList) || result.FailedList.length)) {
    throw new Error('EdgeOne rejected the index URL. Check the zone and its purge quota.');
  }
  if (status !== 200 || result?.Error || !result?.JobId) {
    const reason = typeof code === 'string' && /^[\w.-]{1,100}$/.test(code) ? code : `HTTP ${status}`;
    throw new Error(`EdgeOne did not accept the index purge (${reason}).`);
  }
}

export async function waitForIndex(api, phase, publishedSha, get = fetch, pause = sleep) {
  const head = async () => (await api.get('/git/ref/heads/data')).object.sha;
  const sha = publishedSha || await head();
  const expected = await api.transportBlob(sha);
  if (!expected?.size || expected.size > 16 * 1024 * 1024) throw new Error('Could not read the published index.bjson.');
  const origin = phase === 'origin';
  if (origin && publishedSha) {
    const {parents} = await api.get(`/git/commits/${sha}`);
    if (parents.length && (await api.transportBlob(parents[0].sha))?.sha === expected.sha) {
      console.log('index.bjson is unchanged. Skipping the automatic refresh.');
      return;
    }
  }

  // Check the same public URLs used by EdgeOne and the Wiki, including their normal caches.
  const url = origin ? raw : mirror;
  const delays = origin ? [0, 5, 15, 30, 60, 60, 60, 60, 25] : [3, 5, 10, 15, 30];
  for (const seconds of delays) {
    if (seconds) await pause(seconds * 1000);
    let bytes;
    try {
      const response = await get(url, {redirect: 'error', signal: AbortSignal.timeout(8000)});
      if (response.status === 200) bytes = await readBytes(response, expected.size);
      else await response.body?.cancel();
    } catch {
      // Retry transient failures within the same bounded propagation window.
    }
    const latest = await head();
    if (latest !== sha && (await api.transportBlob(latest))?.sha !== expected.sha) {
      console.log('A newer index has been published. Skipping this revision.');
      return;
    }
    if (bytes && gitBlobSha(bytes) === expected.sha) {
      console.log(`${origin ? 'GitHub Raw' : 'EdgeOne'} serves index.bjson from ${sha}.`);
      return sha;
    }
  }
  throw new Error(origin ? 'GitHub Raw did not serve the published index in time. Skipping the purge.'
    : 'The purge was submitted, but the mirrored index could not be verified before timeout.');
}

async function run(phase, env) {
  if (env.GITHUB_REPOSITORY?.toLowerCase() !== repository.toLowerCase() ||
      env.GITHUB_REF !== 'refs/heads/main' || !env.GITHUB_OUTPUT) {
    throw new Error('EdgeOne refresh requires the index repository’s main branch in GitHub Actions.');
  }
  if (phase === 'purge') {
    await purgeIndex(env);
    appendFileSync(env.GITHUB_OUTPUT, 'submitted=true\n');
    return;
  }
  if (phase !== 'origin' && phase !== 'verify') throw new Error('Unknown cache refresh phase.');
  if (phase === 'origin' && env.CONFIGURED !== 'true') {
    throw new Error('EdgeOne refresh skipped. Check the three repository secrets in Actions settings.');
  }
  const api = new GitHub({repository, token: env.GITHUB_TOKEN});
  const sha = await waitForIndex(api, phase, env.PUBLISHED_SHA);
  if (phase === 'origin' && sha) appendFileSync(env.GITHUB_OUTPUT, `ready_sha=${sha}\n`);
}

if (import.meta.main) {
  try {
    await run(process.argv[2], process.env);
  } catch (error) {
    if (process.env.MANUAL_REFRESH === 'true') {
      console.error(`::error::${error.message}`);
      process.exitCode = 1;
    } else {
      console.warn(`::warning::${error.message}`);
    }
  }
}
