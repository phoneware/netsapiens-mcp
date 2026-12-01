import { reportEntryFor } from './redirect.js';
import type { RegistryClient } from './registry-client.js';
import type { AccessIdentity } from './types.js';

const WINDOW_MS = 10 * 60 * 1000;
const TIMEOUT_MS = 15 * 1000;
const MAX_KEYS = 1000;
const MAX_COUNT = 1000;

type Sender = Pick<RegistryClient, 'report'>;
interface Pending {
  platform: string;
  tenant: string;
  entry: string;
  count: number;
  disabled: boolean;
  timer?: NodeJS.Timeout;
}

/** Coalesces verified redirect refusals without holding up sign-in. */
export function createBlockedRedirectReporter(client: Sender): (identity: AccessIdentity, uri: string) => void {
  const entries = new Map<string, Pending>();
  let disabled = false;

  function schedule(key: string, pending: Pending): void {
    pending.timer = setTimeout(() => {
      pending.timer = undefined;
      if (disabled || pending.disabled) return;
      if (pending.count === 0) {
        entries.delete(key);
      } else {
        send(key, pending);
      }
    }, WINDOW_MS);
    pending.timer.unref();
  }

  function send(key: string, pending: Pending): void {
    const count = pending.count;
    pending.count = 0;
    schedule(key, pending);
    let timeout: NodeJS.Timeout;
    const controller = new AbortController();
    const timed = new Promise<'timeout'>((resolve) => {
      timeout = setTimeout(() => { controller.abort(); resolve('timeout'); }, TIMEOUT_MS);
      timeout.unref();
    });
    const request = Promise.resolve().then(() => client.report({
      platform: pending.platform, tenant: pending.tenant, entry: pending.entry, count,
    }, controller.signal)).catch(() => 'network' as const);
    void Promise.race([request, timed]).then((result) => {
      clearTimeout(timeout);
      if (result === 404 || result === 405 || result === 501) {
        disabled = true;
        for (const item of entries.values()) clearTimeout(item.timer);
        entries.clear();
      } else if (result === 400) {
        pending.disabled = true;
        pending.count = 0;
        clearTimeout(pending.timer);
      } else if (result === 'network' || (typeof result === 'number' && (result === 429 || result >= 500))) {
        pending.count = Math.min(MAX_COUNT, pending.count + count);
      }
    }).catch(() => {});
  }

  return (identity, uri) => {
    try {
      if (disabled) return;
      const entry = reportEntryFor(uri);
      if (entry === undefined) return;
      const key = JSON.stringify([identity.platform, identity.tenant, entry]);
      let pending = entries.get(key);
      if (pending === undefined) {
        if (entries.size >= MAX_KEYS) return;
        pending = { platform: identity.platform, tenant: identity.tenant, entry, count: 1, disabled: false };
        entries.set(key, pending);
        send(key, pending);
      } else if (!pending.disabled) {
        pending.count = Math.min(MAX_COUNT, pending.count + 1);
      }
    } catch {
      // Reporting never changes sign-in.
    }
  };
}
