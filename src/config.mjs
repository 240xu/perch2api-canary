/** Runtime configuration, all from environment variables with sane defaults. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// Minimal .env loader: `node src/server.mjs` should pick up a local .env without
// pulling in a dependency or requiring `--env-file`. Real environment variables
// always win, so `PERCH2API_KEY=… node src/server.mjs` still overrides the file.
(() => {
  const file = path.join(process.cwd(), '.env');
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    if (process.env[key] !== undefined) continue;
    process.env[key] = raw.trim().replace(/^(['"])(.*)\1$/, '$2');
  }
})();

function bool(value, fallback) {
  if (value === undefined || value === '') return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
}

function int(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? n : fallback;
}

function enumv(value, allowed, fallback) {
  const v = String(value ?? '').trim().toLowerCase();
  return allowed.includes(v) ? v : fallback;
}

const home = os.homedir();
const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');

/** Where a logged-in Perch CLI/Desktop session may live, most specific first. */
export const SESSION_CANDIDATES = [
  ...(process.env.PERCH_CLI_AUTH_DIR ? [path.join(process.env.PERCH_CLI_AUTH_DIR, 'cli-auth-session.json')] : []),
  path.join(home, '.perch', 'cli-auth-session.json'),
  path.join(appData, 'Perch AI Desktop', 'cli-auth-session.json'),
];

/** Extra session files for multi-account rotation. */
export const EXTRA_SESSION_FILES = (process.env.PERCH_SESSION_FILES || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

/**
 * Legacy 200-char prefix policy. Kept because `full` still honours it; the
 * canary modes ignore it entirely.
 */
export const LEGACY_PREFIX_MODES = ['prepend', 'verbatim', 'verbatim-append', 'off'];

export const config = {
  host: process.env.HOST || '127.0.0.1',
  port: int(process.env.PORT, 8790),

  /** Bearer key clients must present. Empty string disables the check (loopback only). */
  apiKey: process.env.PERCH2API_KEY || '',

  appUrl: (process.env.PERCH_APP_URL || 'https://app.perchai.app').replace(/\/+$/, ''),
  /** Public gateway base the console shows clients; not the upstream. */
  publicApiBase: (process.env.PERCH_PUBLIC_API_BASE || 'https://perch.sepic.space/v1').replace(/\/+$/, ''),

  /**
   * User-Agent sent upstream. The official CLI builds this from the version in
   * its own package.json and falls back to "unknown" when it is absent. We do
   * the same and never invent a version: claiming a build that is not installed
   * is one of the three ban reasons Perch stated in writing.
   */
  userAgent: `perchai-cli/${process.env.PERCH_CLI_VERSION?.trim() || 'unknown'}`,
  locale: process.env.PERCH_LOCALE || 'en',
  clientSurface: process.env.PERCH_CLIENT_SURFACE || 'cli',

  // OBSERVED: Perch attaches its operator persona prompt to the chat and worker
  // lanes, but not to `code`. Every lane still needs the gate paragraph; the lane
  // is what keeps the persona out of the context.
  lane: enumv(process.env.PERCH_LANE, ['chat', 'code', 'worker'], 'chat'),

  // -- Prompt shaping (canary modes by default) ------------------------------
  /** canary | canary-merge | canary-scrub | full | full-agents | off */
  promptMode: enumv(process.env.PERCH_PROMPT_MODE, [
    'canary', 'canary-merge', 'canary-scrub', 'full', 'full-agents', 'off',
  ], 'canary'),
  /** Legacy behaviour retained only for `full`/`full-agents`. */
  /** Append the per-turn context block to the first user message. */
  turnContext: bool(process.env.PERCH_TURN_CONTEXT, true),

  /**
   * Value substituted into the operator prompt's `Workspace root:` line when a
   * `full` mode is active. Defaults to the gateway's own cwd, which is what the
   * official client would report for itself. Empty leaves the captured line alone.
   */
  workspaceRoot: (process.env.PERCH_WORKSPACE_ROOT || process.cwd()).trim(),

  /** Scrub third-party agent self-names out of caller system text. */
  scrubIdentity: bool(process.env.PERCH_SCRUB_IDENTITY, true),

  /**
   * Envelope dialect.
   *   honeypot — the 8 top-level keys of the 2.4.108 capture (2026-10-13)
   *   magpie   — the 9–13 key shape of 2.4.130/2.4.134: resendAfterOutput always,
   *              manualModelOptionId on a pin, effort/roost only on request
   * `magpie` is the default because 2.4.108 is 26 versions behind the client that
   * actually exists. The panel can flip this without a restart, and the honeypot
   * dialect is kept so A/B against the old capture stays possible.
   */
  envelopeMode: enumv(process.env.PERCH_ENVELOPE_MODE, ['honeypot', 'magpie'], 'magpie'),
  /** Legacy switch, superseded by magpie: manualModelOptionId is unconditional. */
  sendManualOption: bool(process.env.PERCH_SEND_MANUAL_OPTION, true),
  /**
   * Send effort / roostModelChoice / roostReasoning. Measured: the official client
   * emits all three only when invoked with `--effort`, and none by default. So this
   * defaults to false — sending them when the CLI would not is itself a tell.
   */
  sendRoostExtras: bool(process.env.PERCH_SEND_ROOST_EXTRAS, false),
  /** off | low | medium | high — only meaningful when sendRoostExtras is on. */
  effortLevel: enumv(process.env.PERCH_EFFORT_LEVEL, ['off', 'low', 'medium', 'high'], 'off'),

  /** off | best-effort | required — tickets are not required by the surface. */
  ticketMode: enumv(process.env.PERCH_TICKET_MODE, ['off', 'best-effort', 'required'], 'off'),

  // -- Guards ---------------------------------------------------------------
  /** Queue width upstream. 1 = strictly serial. */
  maxConcurrency: int(process.env.PERCH_MAX_CONCURRENCY, 1),
  /** Minimum gap between the start of two upstream calls. */
  minIntervalMs: int(process.env.PERCH_MIN_INTERVAL_MS, 1_000),
  /** Consecutive failures that trip the breaker. */
  breakerThreshold: int(process.env.PERCH_BREAKER_THRESHOLD, 5),
  /** Check account-deletion at startup and after every 403. */
  banCheck: bool(process.env.PERCH_BAN_CHECK, true),
  /** Skip a session whose 5h/7d manual windows are used up. */
  usagePreflight: bool(process.env.PERCH_USAGE_PREFLIGHT, true),


  /** Upstream request timeout. Perch turns can be slow; streaming keeps the socket warm. */
  requestTimeoutMs: int(process.env.PERCH_TIMEOUT_MS, 300_000),

  /** SSE comment ping while upstream is silent; 0 disables. */
  heartbeatMs: int(process.env.PERCH_HEARTBEAT_MS, 10_000),
  /** How many times to retry a 5xx/timeout before giving up. */
  maxRetries: int(process.env.PERCH_MAX_RETRIES, 2),
  /** Stop retrying a stream once this many bytes of answer text were already sent. */
  retryAfterBytes: int(process.env.PERCH_RETRY_AFTER_BYTES, 0),

  /** Pass Perch reasoning deltas through as `reasoning_content`. */
  exposeReasoning: bool(process.env.PERCH_EXPOSE_REASONING, true),
  /** Ask the model proxy to disable thinking when the caller did not ask for it. */
  disableThinkingByDefault: bool(process.env.PERCH_DISABLE_THINKING, false),

  logRequests: bool(process.env.PERCH2API_LOG, true),

  // -- Panel ----------------------------------------------------------------
  /** Developer panel; loopback only, reached through `ssh -L`. */
  panelEnabled: bool(process.env.PERCH_PANEL, true),
  panelHost: process.env.PERCH_PANEL_HOST || '127.0.0.1',
  panelPort: int(process.env.PERCH_PANEL_PORT, 8802),

  /** WorkBuddy-style console mounted at /direct-admin/ on the panel port. */
  consoleEnabled: bool(process.env.PERCH_CONSOLE, false),
  consolePassword: process.env.PERCH_ADMIN_PASSWORD || '',

  /** Additional session directory; every *.json in it is a Perch session. */
  sessionDir: process.env.PERCH_SESSION_DIR || path.join(process.cwd(), 'accounts'),
  /** Pool state: enabled flags, sticky pins, cooldowns, per-account stats. */
  poolStateFile: process.env.PERCH_POOL_STATE || path.join(process.cwd(), 'pool.json'),
  /** A conversation stays on one account for this long. */
  stickyTtlMs: int(process.env.PERCH_STICKY_TTL_MS, 30 * 60_000),
  /** How long a 429/5xx account is skipped. */
  accountCooldownMs: int(process.env.PERCH_ACCOUNT_COOLDOWN_MS, 2 * 60_000),
  /** For a stream, how long to wait for upstream headers before committing the client 200. */
  streamHeadersTimeoutMs: int(process.env.PERCH_STREAM_HEADERS_TIMEOUT_MS, 35_000),
  /** How many other accounts to try before the first byte of a stream. */
  accountRetries: int(process.env.PERCH_ACCOUNT_RETRIES, 2),

  /** Copy the system message into the first user message (opt-in). */
  systemEchoUser: bool(process.env.PERCH_SYSTEM_ECHO_USER, false),

  /** Runtime overrides written by the panel (survives restarts). */
  runtimeFile: process.env.PERCH_RUNTIME_FILE || path.join(process.cwd(), 'runtime.json'),
};

/**
 * Fields the panel may change at runtime. Everything else is deployment
 * configuration and stays in `.env` where systemd owns it.
 */
export const RUNTIME_FIELDS = {
  promptMode: { type: 'enum', values: ['canary', 'canary-merge', 'canary-scrub', 'full', 'full-agents', 'off'] },
  lane: { type: 'enum', values: ['chat', 'code', 'worker'] },
  ticketMode: { type: 'enum', values: ['off', 'best-effort', 'required'] },
  envelopeMode: { type: 'enum', values: ['honeypot', 'magpie'] },
  maxConcurrency: { type: 'int', min: 1, max: 8 },
  minIntervalMs: { type: 'int', min: 0, max: 60_000 },
  breakerThreshold: { type: 'int', min: 1, max: 50 },
  sendManualOption: { type: 'bool' },
  sendRoostExtras: { type: 'bool' },
  effortLevel: { type: 'enum', values: ['off', 'low', 'medium', 'high'] },
  scrubIdentity: { type: 'bool' },
  systemEchoUser: { type: 'bool' },
  turnContext: { type: 'bool' },
  paused: { type: 'bool' },
};

function coerce(field, spec, raw) {
  if (spec.type === 'bool') return Boolean(raw);
  if (spec.type === 'int') {
    const n = Number.parseInt(String(raw), 10);
    if (!Number.isFinite(n)) return null;
    return Math.max(spec.min, Math.min(spec.max, n));
  }
  if (spec.type === 'enum') {
    const v = String(raw ?? '').trim().toLowerCase();
    return spec.values.includes(v) ? v : null;
  }
  return null;
}

/** Read runtime.json, ignoring anything malformed: a broken file must not stop boot. */
export function readRuntimeOverrides(file = config.runtimeFile) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = {};
    for (const [key, value] of Object.entries(parsed || {})) {
      const spec = RUNTIME_FIELDS[key];
      if (!spec) continue;
      const next = coerce(key, spec, value);
      if (next !== null) out[key] = next;
    }
    return out;
  } catch {
    return {};
  }
}

/** Merged view: `.env` defaults with runtime.json layered on top. */
export function loadRuntime() {
  const overrides = readRuntimeOverrides();
  const applied = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (config[key] !== value) applied.push({ key, from: config[key], to: value });
    config[key] = value;
  }
  return { overrides, applied, file: config.runtimeFile };
}

/** Persist one runtime override, atomically. */
export function writeRuntimeOverride(key, value) {
  const spec = RUNTIME_FIELDS[key];
  if (!spec) throw Object.assign(new Error(`"${key}" is not a runtime field`), { status: 400 });
  const next = coerce(key, spec, value);
  if (next === null) throw Object.assign(new Error(`invalid value for "${key}"`), { status: 400 });
  const current = readRuntimeOverrides();
  current[key] = next;
  // The service unit's ReadWritePaths names runtime.json itself, not its
  // directory, so a temp file beside it is EROFS; accounts/ is a different
  // filesystem, so renaming from there is EXDEV. Write the temp in the private
  // /tmp and copy over the existing file, which is the writable path.
  const tmp = path.join(os.tmpdir(), `perch-runtime-${process.pid}.json`);
  fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.copyFileSync(tmp, config.runtimeFile);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  config[key] = next;
  return next;
}

export function requireSessionPath() {
  return SESSION_CANDIDATES.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  });
}
