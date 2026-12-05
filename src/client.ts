/**
 * Thin client wrapper over `OneHomeTransport`.
 *
 * Tools depend on `OneHomeClient`, not the transport directly, so the
 * test suite can swap in an in-memory `FakeTransport` without each
 * test having to mock `fetch` itself.
 *
 * Multi-session support
 * ---------------------
 * The client keeps a registry of transports keyed by `session_id`,
 * with one designated as active. The common single-session case is
 * just the registry with one entry; the active session always answers
 * unless a per-request routing hint matches another session's MLS.
 *
 * Routing rule: when a GraphQL request's variables include a
 * `listingId` / `id` (or `osks[]` / `listingIds[]`) carrying an
 * upper-case `~MLS` suffix (OneHome's OSKs end with `~CANOPY`,
 * `~HCAOR`, …), the suffix is compared case-insensitively with each
 * session's `sessionContext.mlsId`:
 *
 * - if the active session's MLS matches, the active session answers —
 *   so `onehome_set_active_session` picks between two shares in the
 *   same MLS;
 * - otherwise, if exactly one registered session matches, the request
 *   is routed to it;
 * - if several non-active sessions match, routing is ambiguous and the
 *   request throws, naming the candidates.
 *
 * Before the `~MLS` rule, a `savedSearchId` / `searchId` or `groupId`
 * variable is matched against each session's context (those ids are
 * unique per share): the active session wins if it owns the id, else the
 * single other owner answers. Tools default the missing id from
 * `sessionContextForIds` so a request never pairs one share's id with
 * another share's bearer.
 *
 * No suffix, or no matching session: the active session answers. See
 * `routeFor` for the implementation.
 */

import { messageOf } from '@chrischall/mcp-utils';
import { GraphqlResponseError } from '@chrischall/mcp-utils/graphql';
import { parseAuthInput } from './auth.js';
import { DirectTransport } from './transport-direct.js';
import type {
  BridgeStatus,
  GraphQLRequest,
  GraphQLResponse,
  OneHomeTransport,
  RestResponse,
  SessionContext,
} from './transport.js';

/**
 * OneHome answered with GraphQL `errors[]`. mcp-utils' `GraphqlResponseError`
 * (so `codes`, `errors` and `status` read the fleet way, and
 * `isGraphqlAuthError` / `graphqlErrorCode` apply), with OneHome's own message
 * and the operation name.
 */
export class GraphQLResponseError extends GraphqlResponseError {
  override readonly errors: NonNullable<GraphQLResponse['errors']>;
  readonly operationName: string;
  constructor(
    operationName: string,
    status: number,
    errors: NonNullable<GraphQLResponse['errors']>
  ) {
    const summary = errors
      .map((e) => e.message)
      .filter(Boolean)
      .slice(0, 3)
      .join('; ');
    super(
      `OneHome ${operationName} returned ${errors.length} GraphQL error(s) ` +
        `(HTTP ${status}): ${summary}`,
      { status, errors }
    );
    this.name = 'GraphQLResponseError';
    this.operationName = operationName;
    this.errors = errors;
  }
}

export interface OneHomeClientOptions {
  transport: OneHomeTransport;
}

/**
 * Public-facing summary of a registered session — used by
 * `client.listSessions()` and the `onehome_get_session_context` tool.
 */
export interface RegisteredSession {
  sessionId: string;
  status: BridgeStatus;
}

/**
 * Pull the `~MLS` suffix off a OneHome OSK. Returns the upper-case MLS
 * identifier (`CANOPY`, `HCAOR`, …) or null if the id doesn't carry
 * one. OneHome's OSKs are formed `<key>~<MLS>` — the suffix is the
 * stable MLS identifier the listing came from.
 *
 * Exported for tests / future routing helpers; not part of the
 * `OneHomeClient` API surface.
 */
export function extractMlsSuffix(listingId: string): string | null {
  const idx = listingId.lastIndexOf('~');
  if (idx < 0 || idx === listingId.length - 1) return null;
  const suffix = listingId.slice(idx + 1);
  // Sanity guard: legitimate MLS codes are short upper-case alpha
  // tokens (CANOPY, HCAOR, TRIANGLE …). Don't route on noise.
  return /^[A-Z][A-Z0-9]{1,15}$/.test(suffix) ? suffix : null;
}

/**
 * Inspect GraphQL variables for a listing-id-shaped value and pull the
 * MLS suffix off the first match. Looks at `listingId`, `id`, and any
 * `osks[]` / `listingIds[]` array entry.
 */
function extractRoutingMls(
  variables: Record<string, unknown> | undefined
): string | null {
  if (!variables) return null;
  const candidates: unknown[] = [];
  if (typeof variables.listingId === 'string') candidates.push(variables.listingId);
  if (typeof variables.id === 'string') candidates.push(variables.id);
  if (Array.isArray(variables.osks)) candidates.push(...variables.osks);
  if (Array.isArray(variables.listingIds)) candidates.push(...variables.listingIds);
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const suffix = extractMlsSuffix(candidate);
    if (suffix) return suffix;
  }
  return null;
}

export class OneHomeClient {
  private sessions = new Map<string, OneHomeTransport>();
  private activeSessionId: string;
  private nextSessionSeq = 1;
  private fetchImpl: typeof fetch | undefined;

  constructor(opts: OneHomeClientOptions) {
    this.activeSessionId = this.allocateSessionId();
    this.sessions.set(this.activeSessionId, opts.transport);
  }

  private allocateSessionId(): string {
    const id = `session-${this.nextSessionSeq}`;
    this.nextSessionSeq += 1;
    return id;
  }

  /**
   * Register an additional transport under a new `session_id` without
   * changing which session is active. Returns the freshly-allocated id.
   *
   * Intentionally NOT used by `setAuthFromInput` — that helper *does*
   * mark the new session active (it's the runtime "switch me to this
   * link" UX). Use `registerSession` directly when you want to wire up
   * a session without making it the default.
   */
  registerSession(transport: OneHomeTransport): string {
    const id = this.allocateSessionId();
    this.sessions.set(id, transport);
    return id;
  }

  /**
   * Switch which registered session answers requests by default.
   * Throws if `sessionId` isn't a known id.
   */
  setActiveSession(sessionId: string): void {
    if (!this.sessions.has(sessionId)) {
      throw new Error(
        `OneHomeClient: no session registered with id "${sessionId}". ` +
          `Known: ${Array.from(this.sessions.keys()).join(', ')}`
      );
    }
    this.activeSessionId = sessionId;
  }

  getActiveSessionId(): string {
    return this.activeSessionId;
  }

  /**
   * Snapshot of every registered session — its id + current status.
   * Returned in registration order (Map insertion order).
   */
  listSessions(): RegisteredSession[] {
    return Array.from(this.sessions.entries()).map(([sessionId, transport]) => ({
      sessionId,
      status: transport.status(),
    }));
  }

  /**
   * Bring up all registered sessions. Safe to call repeatedly — each
   * transport's `start()` is idempotent.
   */
  async start(): Promise<void> {
    for (const transport of this.sessions.values()) {
      await transport.start();
    }
  }

  async close(): Promise<void> {
    for (const transport of this.sessions.values()) {
      try {
        await transport.close();
      } catch (err) {
        console.error(
          `[onehome-mcp] warning: transport close failed: ${messageOf(err)}`
        );
      }
    }
  }

  /**
   * Status of a specific session, or the active session when no id is
   * provided. Throws for an unknown id.
   */
  bridgeStatus(sessionId?: string): BridgeStatus {
    const id = sessionId ?? this.activeSessionId;
    const transport = this.sessions.get(id);
    if (!transport) {
      throw new Error(
        `OneHomeClient: no session registered with id "${id}". ` +
          `Known: ${Array.from(this.sessions.keys()).join(', ')}`
      );
    }
    return transport.status();
  }

  /**
   * Test-only hook so unit tests can inject a fetch mock that
   * `setAuthFromInput` will plumb into the new `DirectTransport`
   * (which goes straight to `services.onehome.com/checkToken`).
   * Production code never calls this.
   */
  _setFetchImplForTest(fetchImpl: typeof fetch): void {
    this.fetchImpl = fetchImpl;
  }

  /**
   * Pick a transport for a request by inspecting its variables for
   * `~MLS`-suffixed listing ids.
   *
   * - The active session wins whenever its MLS matches the suffix, so
   *   `onehome_set_active_session` selects between two shares in the
   *   same MLS (two agents in CANOPY, or one agent's two searches).
   * - Otherwise, when exactly one registered session matches, the
   *   request is routed to it.
   * - When several non-active sessions match, the choice is ambiguous:
   *   throw and name the candidates rather than silently picking the
   *   first-registered one.
   * - No suffix, or no match: the active session answers.
   */
  private routeFor(variables?: Record<string, unknown>): OneHomeTransport {
    const active = this.sessions.get(this.activeSessionId);
    if (!active) {
      throw new Error(
        `OneHomeClient: active session "${this.activeSessionId}" is not registered.`
      );
    }
    if (this.sessions.size > 1) {
      // Scope ids first (fleet-audit#1077): a saved-search or group id is
      // unique to the share that issued it, so it identifies the session
      // whose bearer can read it more precisely than an MLS suffix does.
      const scoped = this.routeByScope(active, variables);
      if (scoped) return scoped;
      const mls = extractRoutingMls(variables);
      if (mls) {
        const want = mls.toUpperCase();
        const matches = (t: OneHomeTransport): boolean =>
          t.status().sessionContext.mlsId?.toUpperCase() === want;
        if (matches(active)) return active;
        const candidates = Array.from(this.sessions.entries()).filter(([, t]) => matches(t));
        if (candidates.length === 1) return candidates[0]![1];
        if (candidates.length > 1) {
          throw new Error(
            `OneHomeClient: ambiguous routing for ~${mls} — sessions ` +
              `${candidates.map(([id]) => id).join(', ')} are all in that MLS. ` +
              'Call onehome_set_active_session with the one you mean, then retry.'
          );
        }
      }
    }
    return active;
  }

  /**
   * Route on a request's saved-search id (`savedSearchId` / `searchId`)
   * or `groupId` variable: the active session wins when its context owns
   * the id, else the single other session that owns it. No owner, or
   * several non-active owners: null, so the caller falls through to the
   * `~MLS` rule / the active session.
   */
  private routeByScope(
    active: OneHomeTransport,
    variables: Record<string, unknown> | undefined
  ): OneHomeTransport | null {
    if (!variables) return null;
    const ssId =
      typeof variables.savedSearchId === 'string'
        ? variables.savedSearchId
        : typeof variables.searchId === 'string'
          ? variables.searchId
          : undefined;
    const groupId = typeof variables.groupId === 'string' ? variables.groupId : undefined;
    const keys: Array<[keyof SessionContext, string | undefined]> = [
      ['savedSearchId', ssId],
      ['groupId', groupId],
    ];
    for (const [field, want] of keys) {
      if (!want) continue;
      const owns = (t: OneHomeTransport): boolean => t.status().sessionContext[field] === want;
      if (owns(active)) return active;
      const owners = Array.from(this.sessions.values()).filter(owns);
      if (owners.length === 1) return owners[0]!;
    }
    return null;
  }

  /**
   * Session context of the session that owns the given group /
   * saved-search id (see `routeByScope`), else the active one. Tools that
   * take a `group_id` / `saved_search_id` must default the OTHER id from
   * this — a saved search from session 2 paired with session 1's group
   * (or sent with session 1's bearer) is "Access Denied" upstream.
   */
  sessionContextForIds(ids: { groupId?: string; savedSearchId?: string }): SessionContext {
    const variables: Record<string, unknown> = {};
    if (ids.groupId) variables.groupId = ids.groupId;
    if (ids.savedSearchId) variables.savedSearchId = ids.savedSearchId;
    return this.routeFor(variables).status().sessionContext;
  }

  /**
   * Session context of the session a request for `listingId` would be
   * routed to (the `~MLS`-matching session, else the active one). Tools
   * must default `groupId` / `savedSearchId` from THIS rather than from
   * `bridgeStatus()` — otherwise a routed request carries the active
   * session's ids with another session's bearer.
   */
  sessionContextFor(listingId?: string): SessionContext {
    return this.routeFor(listingId ? { listingId } : undefined).status().sessionContext;
  }

  /**
   * Register an additional `DirectTransport` built from the supplied
   * input (magic-link URL, JWT bearer, or email-token — see
   * `parseAuthInput`), mark it active, and return its assigned
   * `session_id`. The previously-active session stays in the registry
   * — call `setActiveSession` to switch back, or let MLS-suffix
   * routing pick automatically per listing.
   *
   * Returns `{ sessionId, status, bearer }` so the caller can confirm
   * the resolved bearer (not the raw input) and tell the user which
   * id was assigned. The bearer must not be persisted or logged.
   */
  async setAuthFromInput(
    input: string
  ): Promise<{ sessionId: string; status: BridgeStatus; bearer: string }> {
    const parsed = parseAuthInput(input);
    const next = new DirectTransport({
      token: parsed.token,
      authMode: parsed.source,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    });
    await next.start();
    const sessionId = this.allocateSessionId();
    this.sessions.set(sessionId, next);
    this.activeSessionId = sessionId;
    return { sessionId, status: next.status(), bearer: next.currentBearer() };
  }

  /**
   * Send a GraphQL request and unwrap `data`. Throws
   * `GraphQLResponseError` if the upstream returned `errors`, or a
   * plain `Error` if the response shape was unexpected.
   *
   * Routing: when multiple sessions are registered and the request
   * carries a `~MLS`-suffixed listing id, the active session answers if
   * it is in that MLS, else the single matching session (ambiguity
   * throws — see `routeFor`);
   * otherwise the active session answers.
   */
  async graphql<T = unknown>(req: GraphQLRequest): Promise<T> {
    const transport = this.routeFor(req.variables);
    const result = await transport.graphql<T>(req);
    if (result.errors && result.errors.length > 0) {
      throw new GraphQLResponseError(req.operationName, result.status, result.errors);
    }
    if (result.status >= 400) {
      throw new Error(
        `OneHome ${req.operationName} returned HTTP ${result.status}: ` +
          `${JSON.stringify(result.data ?? null).slice(0, 200)}`
      );
    }
    if (result.data === undefined) {
      throw new Error(
        `OneHome ${req.operationName} returned no \`data\` (HTTP ${result.status}). ` +
          `Upstream response was empty.`
      );
    }
    return result.data;
  }

  /**
   * Raw form — returns the entire response envelope including
   * `errors`. Used by `onehome_graphql` for power users who want to
   * see error details directly.
   */
  async graphqlRaw<T = unknown>(req: GraphQLRequest): Promise<GraphQLResponse<T>> {
    const transport = this.routeFor(req.variables);
    return transport.graphql<T>(req);
  }

  /**
   * Authenticated GET against `services.onehome.com/api{path}`. Used
   * for LocalLogic schools / walk-score endpoints — the bundle wraps
   * them in a GraphQL `@rest` directive that's a client-side Apollo
   * construct (the server doesn't understand it), so we hit the REST
   * URLs directly.
   *
   * REST calls don't carry listing context, so they always go through
   * the active session.
   */
  async rest<T = unknown>(path: string): Promise<RestResponse<T>> {
    const transport = this.routeFor(undefined);
    return transport.rest<T>(path);
  }
}
