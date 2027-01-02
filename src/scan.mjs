import {checkIndex, topic} from './catalog.mjs';
import {RateLimitError} from './github.mjs';
import {ensureLabels} from './labels.mjs';
import {monitor, propose} from './workflows.mjs';

const batchSize = 50;
const maxBackoff = 6;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

// An empty file supersedes older caches. A null ID list means enumeration itself was interrupted.
export function serializeCheckpoint(checkpoint) {
  if (!checkpoint) return '';
  const {phase, pending, retryAt, backoff} = checkpoint;
  return JSON.stringify({phase, pending, retryAt, backoff});
}

export function planScan(raw, full, now = Date.now()) {
  if (raw) {
    let saved;
    try {
      saved = JSON.parse(raw);
    } catch {
      // Never log the contents of an untrusted cache.
    }
    const {phase, pending, retryAt, backoff} = saved ?? {};
    if (['discover', 'monitor'].includes(phase) && positiveInteger(retryAt) &&
        Number.isInteger(backoff) && backoff >= 0 && backoff <= maxBackoff &&
        (pending === null || (Array.isArray(pending) && pending.length && pending.every(positiveInteger)))) {
      if (now < retryAt) return null;
      return {phase, pending: pending && [...new Set(pending)], backoff};
    }
    console.warn('Ignoring an invalid scan checkpoint. The next full scan will rebuild the queue.');
  }
  return full ? {phase: 'discover', pending: null, backoff: 0} : null;
}

async function runBatches(work, deadline, handle) {
  while (work.pending.length && Date.now() < deadline) {
    // A write can succeed before a later request is throttled. Replay that batch
    // against the live index and Issues, advancing only after all writes succeed.
    await handle(work.pending.slice(0, batchSize));
    work.pending.splice(0, batchSize);
    work.backoff = 0;
  }
}

export async function runScan(api, types, plan, onPublished, startedAt = Date.now()) {
  // Leave five minutes of the job for the final batch, checkpoint and media upload.
  const deadline = startedAt + 10 * 60_000;
  const context = {};
  const work = structuredClone(plan);
  let discoveryError;
  const defer = () => ({checkpoint: {...work, retryAt: Date.now()}, discoveryError, timedOut: true});
  if (Date.now() >= deadline) return defer();
  try {
    await ensureLabels(api);
    if (Date.now() >= deadline) return defer();
    if (work.phase === 'discover') {
      try {
        const repos = await api.searchTopic(topic);
        context.repositories = new Map(repos.map(repo => [repo.id, repo]));
        work.pending ??= [...context.repositories.keys()];
        await runBatches(work, deadline, ids => {
          const batch = ids.map(id => context.repositories.get(id)).filter(Boolean);
          if (batch.length) return propose(api, types, 'discover', {}, false, batch, context);
        });
        if (work.pending.length) return defer();
      } catch (error) {
        if (error instanceof RateLimitError) throw error;
        // A failed topic search should still allow the independent update check.
        discoveryError = error;
      }
      work.phase = 'monitor';
      work.pending = null;
      work.backoff = 0;
    }
    if (!work.pending) {
      if (Date.now() >= deadline) return defer();
      const {index} = await api.store.readIndex({reuse: true});
      if (index) checkIndex(index);
      work.pending = (index?.entries ?? []).filter(entry => entry.source === 'github').map(entry => entry.issue);
    }
    await runBatches(work, deadline, ids => monitor(api, types, false, new Set(ids), onPublished, context));
    if (work.pending.length) return defer();
    return {checkpoint: null, discoveryError};
  } catch (error) {
    if (!(error instanceof RateLimitError)) throw error;
    work.retryAt = error.retryAt;
    if (!error.retryAfterProvided) {
      const minutes = Math.min(60, 2 ** work.backoff);
      work.retryAt = Math.max(work.retryAt, Date.now() + minutes * 60_000);
      work.backoff = Math.min(maxBackoff, work.backoff + 1);
    }
    return {checkpoint: work, discoveryError};
  }
}
