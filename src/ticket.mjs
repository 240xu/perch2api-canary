/**
 * Turn tickets.
 *
 * The gateway fetches one before every model call when `PERCH_TICKET_MODE` says so
 * and attaches it as `x-perch-turn-ticket`, then adopts the `runId` the ticket
 * returns — the run id the server will bill against is the ticket's, not ours.
 *
 * The probes did none of that: they built a body, posted it, and reported the
 * result under a `ticketMode` that was never actually exercised. Two callers
 * claiming the same configuration while sending different requests makes every
 * comparison between them meaningless, so the fetch lives here and everybody
 * imports it.
 *
 * Everything in this file that is not obvious is quoted from the official client,
 * because the point is to send what it sends. Package 2.4.141 verified
 * 2026-11-21; the constants below are unchanged since 2.4.134.
 */

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * The Starter plan rate-limits ticket minting, and a proxy that turns the first
 * 429 into a hard failure fails on a schedule the account did not choose.
 *
 * MEASURED elsewhere (`ErfanBagheri404/PerchAI2API`), not by us: they back off
 * `(0, 2, 5, 9)` seconds over four attempts, which is the only third-party
 * evidence that a 429 here is transient rather than terminal. The official CLI
 * does not retry the ticket at all — it treats `enforced: true` as fatal and
 * everything else as "carry on without one" — so this sits between the two: a
 * bounded retry, then the same `enforced` rule the CLI uses.
 */
const RATE_LIMIT_BACKOFF_MS = [0, 2_000, 5_000, 9_000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ask the server for a ticket.
 *
 * Retries 429 with the backoff above. Every other failure is returned to the
 * caller, because a 5xx or a 401 is an answer about the account, not a busy signal.
 *
 * `enforced: false` is the server's own statement that this turn may proceed
 * without a ticket. The official client honours that and only that — it never
 * infers the fallback from a timeout, a network error, a 401/403/429 or a missing
 * field, because each of those means something else. So `degradable` here is set
 * only by an explicit `enforced: false`, and `maybeRequestTurnTicket` refuses to
 * take that branch unless the operator opted into `best-effort`.
 *
 * @returns {Promise<{token:string, ticketId:string, runId:string, expiresAt:number}>}
 * @throws an object with `status`, `code` and `degradable` — callers branch on
 *   `code`, not text.
 */
export async function requestTurnTicket({ baseUrl, token, userAgent, locale, timeoutMs = DEFAULT_TIMEOUT_MS, path }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  // A test or a caller may point at a non-standard base (the replay recorder does).
  const url = path || `${base}/api/perch-terminal/turn-ticket`;

  let lastError = null;
  for (const [attempt, waitMs] of RATE_LIMIT_BACKOFF_MS.entries()) {
    if (waitMs) await sleep(waitMs);

    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          'User-Agent': userAgent,
          'x-perch-locale': locale,
        },
        // `ticketClient: 2` is what 2.4.141 sends; it is appended rather than
        // spread so a future field cannot silently reorder this body.
        body: JSON.stringify({ surface: 'cli', profile: 'standard', ticketClient: 2 }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw Object.assign(new Error(`turn-ticket unreachable: ${error?.cause?.code || error.message}`), {
        status: 503, code: 'turn_ticket_network', degradable: false,
      });
    }

    const data = await res.json().catch(() => null);

    if (res.status === 429) {
      lastError = Object.assign(new Error(data?.error || 'turn ticket rate limited'), {
        status: 429,
        code: data?.errorCode || 'turn_rate_limited',
        // `enforced` on a 429 means the plan's own turn limit was hit. Retrying
        // that spends more of the thing that is already exhausted.
        degradable: false,
        enforced: data?.enforced === true,
      });
      if (lastError.enforced) throw lastError;
      continue;
    }

    if (res.ok && data?.ticket && data?.ticketId && data?.runId) {
      const expiresAt = data.expiresAt ? Date.parse(data.expiresAt) : Date.now() + 300_000;
      return {
        token: data.ticket,
        ticketId: data.ticketId,
        runId: data.runId,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + 300_000,
        enforced: data.enforced === true,
      };
    }

    throw Object.assign(new Error(data?.error || `turn ticket HTTP ${res.status}`), {
      status: res.status,
      code: data?.errorCode || 'turn_ticket_unavailable',
      // The only signal that permits a ticketless turn.
      degradable: data?.enforced === false,
      enforced: data?.enforced === true,
    });
  }

  throw lastError ?? Object.assign(new Error('turn ticket rate limited'), {
    status: 429, code: 'turn_rate_limited', degradable: false,
  });
}

/**
 * Ticket or no ticket, according to `mode`.
 *
 * - `off`         — never asks.
 * - `best-effort` — asks; on any failure the turn proceeds without a ticket.
 * - `required`    — asks; a failure is fatal *unless* the server said
 *                   `enforced: false`, in which case skipping is the correct
 *                   response rather than a tolerated error.
 *
 * `required` honouring `enforced: false` is not a weakening of the policy: the
 * server is the authority on whether a ticket is mandatory for this turn, and
 * `required` exists to stop us from silently degrading on *our* failures (a
 * timeout, a 401, an unknown 5xx), which is what it still does.
 *
 * @param {object} options
 * @param {'off'|'best-effort'|'required'} options.mode
 * @param {(info:object)=>void} [options.onWarn] called when a ticket was skipped
 */
export async function maybeRequestTurnTicket({ mode, onWarn, ...rest }) {
  if (mode === 'off') return null;
  try {
    return await requestTurnTicket(rest);
  } catch (error) {
    const serverPermitsSkipping = error?.degradable === true;
    if (mode === 'required' && !serverPermitsSkipping) throw error;

    onWarn?.({
      code: serverPermitsSkipping ? 'ticket_not_enforced' : 'ticket_failed',
      message: serverPermitsSkipping
        ? 'Server marked this turn as not ticket-enforced; continuing without one.'
        : `Turn ticket unavailable, continuing without one: ${error.message}`,
      status: error.status ?? null,
    });
    return null;
  }
}

/** How many model calls one ticket is good for. Quoted from the official client. */
export const TICKET_CALL_BUDGET = Object.freeze({ standard: 40, flock: 250 });
