/**
 * Deadline + cancellation for the direct services.onehome.com fetches
 * both transports make (GraphQL POST and LocalLogic REST GET).
 *
 * Without this a stalled upstream (connection accepted, response never
 * finishing) wedged the tool until the MCP client's multi-minute timeout,
 * and a cancelled tool call kept its request running. The checkToken
 * exchange already had a deadline (issue #55); this extends the same
 * guarantee to every other request.
 */

import { fetchBounded, RequestTimeoutError } from '@chrischall/mcp-utils';

/**
 * Per-request deadline. Well under the MCP client's tool timeout so the
 * caller gets an actionable error instead of a hang, and generous enough
 * for OneHome's slowest legitimate responses (200-listing pages).
 */
export const REQUEST_TIMEOUT_MS = 25_000;

/**
 * The request (fetch + body read) did not complete within its deadline.
 * A `RequestTimeoutError` (so `kind: 'timeout'`), keeping OneHome's own
 * label and retry advice in the message.
 */
export class OneHomeRequestTimeoutError extends RequestTimeoutError {
  constructor(label: string, timeoutMs: number) {
    super(label, timeoutMs);
    this.message =
      `${label} timed out after ${timeoutMs}ms — services.onehome.com did not ` +
      `answer in time. This is usually a transient upstream stall; retry.`;
    this.name = 'OneHomeRequestTimeoutError';
  }
}

export interface DeadlineOptions {
  /** Names the request in the timeout message, e.g. `OneHome GraphQL ListingById`. */
  label: string;
  timeoutMs?: number;
}

/**
 * `fetch` + `response.text()` under one deadline, combined with the
 * ambient MCP call cancellation — mcp-utils' `fetchBounded`, which races the
 * abort too, so a fetch implementation that ignores `signal` still cannot
 * hang the caller. A timeout rejects with `OneHomeRequestTimeoutError`; a
 * caller cancellation rejects with the signal's own reason.
 */
export async function fetchTextWithDeadline(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  opts: DeadlineOptions
): Promise<{ response: Response; text: string }> {
  const timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
  try {
    const { res, body } = await fetchBounded(url, init, {
      timeoutMs,
      read: 'text',
      service: opts.label,
      fetchImpl,
    });
    return { response: res, text: body };
  } catch (err) {
    if (err instanceof RequestTimeoutError) throw new OneHomeRequestTimeoutError(opts.label, timeoutMs);
    throw err;
  }
}
