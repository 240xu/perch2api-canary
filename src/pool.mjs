/**
 * Account pool for Perch sessions.
 *
 * The gateway can hold more than one logged-in Perch account. Two behaviours
 * matter more than round-robin:
 *
 *  1. **Sticky sessions.** A conversation that lands on account A should keep
 *     using A while A is healthy, because Perch's upstream prompt cache is
 *     account-scoped: moving mid-conversation throws that cache away. The key
 *     is the caller's `X-Session-Id`/`user`, or a hash of the system + first
 *     user message when the caller supplies neither.
 *
 *  2. **Bounded failure memory.** A 429 or a 5xx puts one account on a short
 *     cooldown, not the whole gateway. A ban is permanent and survives a
 *     restart. Disabled accounts never enter selection.
 *
 * State lives in a small JSON file (`pool.json`) so the console, a restart and
 * the gateway all see the same enabled flags, bans and counters.
 */
import fs from 'node:fs';
import path from 'node:path';

import { SessionStore } from './session.mjs';

const VERSION = 1;
const DEFAULT_STICKY_MS = 30 * 60_000;
const DEFAULT_COOLDOWN_MS = 2 * 60_000;

export class AccountPool {
  /**
   * @param {{
   *   store: import('./session.mjs').SessionStore,
   *   stateFile: string,
   *   stickyTtlMs?: number,
   *   cooldownMs?: number,
   * }} options
   */
  constructor({
    store, stateFile,
    stickyTtlMs = DEFAULT_STICKY_MS,
    cooldownMs = DEFAULT_COOLDOWN_MS,
    usagePreflight = true,
  }) {
    if (!store) throw new Error('AccountPool needs a SessionStore');
    this.store = store;
    this.stateFile = stateFile;
    this.stickyTtlMs = stickyTtlMs;
    this.cooldownMs = cooldownMs;
    this.usagePreflight = usagePreflight;
    this.state = { version: VERSION, accounts: {}, sticky: {} };
  }

  async load() {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(this.stateFile, 'utf8'));
      this.state = {
        version: VERSION,
        accounts: parsed?.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {},
        sticky: parsed?.sticky && typeof parsed.sticky === 'object' ? parsed.sticky : {},
      };
    } catch {
      this.state = { version: VERSION, accounts: {}, sticky: {} };
    }
    // Re-apply bans and cooldowns that outlived the process.
    for (const slot of this.store.slots) {
      const entry = this.state.accounts[this.store.accountId(slot)];
      if (!entry) continue;
      if (entry.banned) {
        slot.state = 'banned';
        slot.bannedAt = entry.bannedAt ?? Date.now();
        slot.blockedReason = entry.blockedReason ?? 'banned';
      }
      if (entry.cooldownUntil) slot.cooldownUntil = entry.cooldownUntil;
    }
    return this;
  }

  #entry(id) {
    if (!this.state.accounts[id]) {
      this.state.accounts[id] = {
        enabled: true,
        banned: false,
        bannedAt: null,
        blockedReason: null,
        success: 0,
        failed: 0,
        lastUsedAt: null,
        lastSelectedAt: null,
        cooldownUntil: 0,
      };
    }
    return this.state.accounts[id];
  }

  isEnabled(id) {
    return this.state.accounts[id]?.enabled !== false;
  }

  #usable(slot) {
    if (!this.store.isUsable(slot)) return false;
    if (this.usagePreflight && slot.account) {
      const usage = SessionStore.manualWindowState(slot.account);
      if (usage.exhausted) return false;
    }
    const id = this.store.accountId(slot);
    if (!this.isEnabled(id)) return false;
    return !this.state.accounts[id]?.banned;
  }

  #take(slot, sessionKey, sticky) {
    const id = this.store.accountId(slot);
    const now = Date.now();
    slot.inflight += 1;
    slot.lastUsed = now;
    const entry = this.#entry(id);
    entry.lastSelectedAt = now;
    if (sessionKey) {
      this.state.sticky[sessionKey] = { accountId: id, expiresAt: now + this.stickyTtlMs };
    }
    this.#save();
    return {
      slot,
      accountId: id,
      sticky,
      release: () => { slot.inflight = Math.max(0, slot.inflight - 1); },
    };
  }

  /**
   * Pick an account. A sticky pin wins while it is usable; otherwise the least
   * busy, least recently used account is taken.
   *
   * @param {{ sessionKey?: string|null, exclude?: string[] }} [options]
   */
  select({ sessionKey = null, exclude = [] } = {}) {
    const now = Date.now();
    this.#prune(now);

    const pinned = sessionKey ? this.state.sticky[sessionKey] : null;
    if (pinned && pinned.expiresAt > now && !exclude.includes(pinned.accountId)) {
      const slot = this.store.findById(pinned.accountId);
      if (slot && this.#usable(slot)) return this.#take(slot, sessionKey, true);
    }

    const candidates = this.store.slots.filter((slot) => this.#usable(slot)
      && !exclude.includes(this.store.accountId(slot)));
    const remaining = (slot) => {
      if (!slot.account) return Number.POSITIVE_INFINITY;
      const usage = SessionStore.manualWindowState(slot.account);
      const window = usage.windows?.[0];
      if (!window || window.cap == null || window.used == null) return Number.POSITIVE_INFINITY;
      return Math.max(0, window.cap - window.used);
    };
    candidates.sort((a, b) => (remaining(b) - remaining(a))
      || (a.inflight - b.inflight)
      || (a.lastUsed - b.lastUsed));

    if (!candidates.length) {
      const banned = this.store.slots.find((slot) => slot.state === 'banned');
      throw Object.assign(new Error(banned
        ? `All Perch sessions are unusable; ${banned.session?.email || banned.file} is banned upstream.`
        : 'No usable Perch session in the pool.'),
      { code: banned ? 'banned' : 'no_session', status: banned ? 403 : 503 });
    }

    return this.#take(candidates[0], sessionKey, false);
  }

  /** True when at least one usable, enabled account is not excluded. */
  hasUsable({ exclude = [] } = {}) {
    return this.store.slots.some((slot) => this.#usable(slot)
      && !exclude.includes(this.store.accountId(slot)));
  }

  markSuccess(slot) {
    const entry = this.#entry(this.store.accountId(slot));
    entry.success += 1;
    entry.lastUsedAt = Date.now();
    entry.cooldownUntil = 0;
    slot.cooldownUntil = 0;
    this.#save();
  }

  markFailure(slot, { cooldownMs = this.cooldownMs, banned = false, reason = null } = {}) {
    const id = this.store.accountId(slot);
    const entry = this.#entry(id);
    entry.failed += 1;
    // A rate limit or a ban invalidates the soft pin: keeping it would send the
    // next turn of the same conversation back to the account that just failed.
    for (const [key, pin] of Object.entries(this.state.sticky)) {
      if (pin?.accountId === id) delete this.state.sticky[key];
    }
    if (banned) {
      entry.banned = true;
      entry.bannedAt = Date.now();
      entry.blockedReason = reason || 'banned';
      slot.state = 'banned';
      slot.bannedAt = entry.bannedAt;
      slot.blockedReason = entry.blockedReason;
    } else if (cooldownMs > 0) {
      entry.cooldownUntil = Date.now() + cooldownMs;
      slot.cooldownUntil = entry.cooldownUntil;
    }
    this.#save();
  }

  /** Persist a ban detected by the startup check, the panel or the console. */
  persistBan(slot, reason = 'banned') {
    const id = this.store.accountId(slot);
    const entry = this.#entry(id);
    entry.banned = true;
    entry.bannedAt = Date.now();
    entry.blockedReason = reason;
    slot.state = 'banned';
    slot.bannedAt = entry.bannedAt;
    slot.blockedReason = reason;
    this.#save();
  }

  /** A fresh login for the same userId is a legitimate unban attempt. */
  clearBan(id) {
    const entry = this.#entry(id);
    entry.banned = false;
    entry.bannedAt = null;
    entry.blockedReason = null;
    entry.cooldownUntil = 0;
    const slot = this.store.findById(id);
    if (slot) {
      slot.state = 'ok';
      slot.bannedAt = null;
      slot.blockedReason = null;
      slot.cooldownUntil = 0;
    }
    this.#save();
  }

  isBanned(id) {
    return Boolean(this.state.accounts[id]?.banned);
  }

  setEnabled(id, enabled) {
    const entry = this.#entry(id);
    entry.enabled = Boolean(enabled);
    this.#save();
    return entry.enabled;
  }

  /** Drop every trace of an account that was deleted from the store. */
  forget(id) {
    delete this.state.accounts[id];
    for (const [key, pin] of Object.entries(this.state.sticky)) {
      if (pin?.accountId === id) delete this.state.sticky[key];
    }
    this.#save();
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.state));
  }

  #prune(now) {
    let changed = false;
    for (const [key, pin] of Object.entries(this.state.sticky)) {
      if (!pin || pin.expiresAt <= now) {
        delete this.state.sticky[key];
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  #save() {
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
    } catch {
      // The pool is a convenience; a read-only disk must not take the gateway down.
    }
  }
}
