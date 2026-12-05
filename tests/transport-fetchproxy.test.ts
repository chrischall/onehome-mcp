import { describe, it, expect, vi, beforeEach } from 'vitest';
import type {
  FetchproxyServer,
  FetchproxyServerOpts,
} from '@chrischall/mcp-utils/fetchproxy';
import {
  FetchproxyTransport,
  FetchproxyAuthCaptureError,
  FetchproxyBridgeDownError,
  type FetchproxyTransportOptions,
  CAPTURE_TIMEOUT_MS,
} from '../src/transport-fetchproxy.js';
import {
  FetchproxyCapabilityUnavailableError,
  FetchproxyHelloRejectedError,
  FetchproxyProtocolVersionError,
} from '@fetchproxy/server';

// Adapter-level tests for the onehome FetchproxyTransport.
//
// As of @chrischall/mcp-utils 0.10.0, the FetchproxyServer construction, the
// listen() lifecycle, the canonical startup banner, and the status()
// serverVersion projection are factored into `createFetchproxyTransport`.
// onehome's FetchproxyTransport delegates those to the factory and keeps only
// its Pattern-B capture logic (snapshot the Authorization header, then DIRECT
// Node fetches to services.onehome.com).
//
// These tests inject a mock FetchproxyServer through the transport's
// `createServer` seam (forwarded to `createFetchproxyTransport`'s own
// `createServer`) — no `vi.mock('@chrischall/mcp-utils/fetchproxy')` needed.

const constructorCalls: FetchproxyServerOpts[] = [];
let captureBehavior: () => Promise<string> = async () => 'Bearer mock';
let captureCallCount = 0;

// The mock server the seam returns. `bridgeHealth()` carries serverVersion the
// factory's status() OVERRIDES with the version opt — so a status() assertion of
// '0.0.0-test' proves the version is sourced from the factory, not this stub.
function makeMockServer(opts: FetchproxyServerOpts): FetchproxyServer {
  const server = {
    role: 'mock' as string | null,
    // eslint-disable-next-line @typescript-eslint/no-empty-function -- test stub
    async listen(): Promise<void> {},
    // eslint-disable-next-line @typescript-eslint/no-empty-function -- test stub
    async close(): Promise<void> {},
    async captureRequestHeader(): Promise<string> {
      captureCallCount += 1;
      return captureBehavior();
    },
    bridgeHealth() {
      return {
        role: this.role,
        port: 0,
        serverVersion: 'ignored-stub-version',
        fetchTimeoutMs: 0,
        bridgeReviveDelayMs: 0,
        lastSuccessAt: null,
        lastFailureAt: null,
        lastFailureReason: null,
        consecutiveFailures: 0,
        lastExtensionMessageAt: null,
      };
    },
  };
  constructorCalls.push(opts);
  return server as unknown as FetchproxyServer;
}

// Helper: construct a transport wired to the mock server seam.
function newTransport(
  opts: Omit<FetchproxyTransportOptions, 'createServer'>,
): FetchproxyTransport {
  return new FetchproxyTransport({ ...opts, createServer: makeMockServer });
}

beforeEach(() => {
  constructorCalls.length = 0;
  captureBehavior = async () => 'Bearer mock';
  captureCallCount = 0;
});

describe('FetchproxyTransport — capability declaration', () => {
  it("declares 'capture_request_header' on the FetchproxyServer constructor", () => {
    newTransport({ version: '0.0.0-test' });
    expect(constructorCalls.length).toBe(1);
    const opts = constructorCalls[0]!;
    expect(opts.capabilities).toEqual(['capture_request_header']);
  });

  it('declares the captureHeaders entry the runtime needs to snapshot the Authorization header', () => {
    newTransport({ version: '0.0.0-test' });
    const opts = constructorCalls[0]!;
    expect(opts.captureHeaders).toEqual([
      {
        host: 'services.onehome.com',
        path: '/graphql*',
        headerName: 'Authorization',
      },
    ]);
  });

  it("identifies the bridge as 'onehome-mcp' against the onehome.com domain", () => {
    newTransport({ version: '0.0.0-test' });
    const opts = constructorCalls[0]!;
    expect(opts.serverName).toBe('onehome-mcp');
    expect(opts.domains).toEqual(['onehome.com']);
  });

  it('does NOT pass bridgeReviveDelayMs (relies on server-side default)', () => {
    // 0.8.0+ server defaults bridgeReviveDelayMs to 2000. The adapter
    // doesn't override or expose a knob — anyone needing a different
    // value can construct their own FetchproxyServer.
    newTransport({ version: '0.0.0-test' });
    expect(constructorCalls[0]!.bridgeReviveDelayMs).toBeUndefined();
  });

  it('does NOT pass keepAliveIntervalMs (relies on the server-side 25s default)', () => {
    // Onehome is Pattern B: the bridge handles a single one-shot
    // Authorization capture at startup, but it stays held open and is
    // hit again whenever the captured JWT expires (see graphql() →
    // ensureToken() recapture path). Without a keep-alive ping the
    // browser SW can evict between refreshes, forcing a lazy-revive
    // round-trip on every token rollover. We used to pin a 25s cadence
    // here; @fetchproxy/server 0.10.0 now defaults keepAliveIntervalMs to
    // exactly 25_000, so the adapter no longer passes it (fetchproxy#72).
    newTransport({ version: '0.0.0-test' });
    expect(constructorCalls[0]!.keepAliveIntervalMs).toBeUndefined();
  });

  it('does NOT pin a defaultSubdomain (Pattern B uses direct fetches, not the verb adapters)', () => {
    newTransport({ version: '0.0.0-test' });
    // createFetchproxyTransport strips debugEnvVar/defaultSubdomain/etc. before
    // building the server opts, so the seam never sees defaultSubdomain — assert
    // it isn't smuggled into the FetchproxyServer construction either.
    expect(constructorCalls[0]!).not.toHaveProperty('defaultSubdomain');
  });
});

describe('FetchproxyTransport — capture error surface (post-server-retry)', () => {
  it('re-throws FetchproxyBridgeDownError from the server unwrapped', async () => {
    captureBehavior = async () => {
      throw new FetchproxyBridgeDownError({
        originalError: 'Could not establish connection.',
        retryAttempted: true,
        op: 'capture_request_header',
      });
    };
    const t = newTransport({ version: '0.0.0-test' });
    await t.start();
    await expect(
      t.graphql({ operationName: 'X', query: 'query X { ok }' }),
    ).rejects.toBeInstanceOf(FetchproxyBridgeDownError);
    await expect(
      t.graphql({ operationName: 'X', query: 'query X { ok }' }),
    ).rejects.toMatchObject({ retryAttempted: true });
  });

  it('wraps non-bridge-down errors as FetchproxyAuthCaptureError (e.g. user-interaction timeout)', async () => {
    captureBehavior = async () => {
      throw new Error('timeout: no matching request observed within 120000ms');
    };
    const t = newTransport({ version: '0.0.0-test' });
    await t.start();
    await expect(
      t.graphql({ operationName: 'X', query: 'query X { ok }' }),
    ).rejects.toBeInstanceOf(FetchproxyAuthCaptureError);
  });

  // @fetchproxy 3.3: a browser that cannot serve a capability (e.g. Safari)
  // rejects with its own "this browser can't do that" remedy. Wrapping it in
  // the "interact with the page within 120s" guidance would blame the user's
  // tab for a browser limitation, so it must pass through untouched.
  it('re-throws FetchproxyCapabilityUnavailableError unwrapped (browser limitation, not a capture timeout)', async () => {
    captureBehavior = async () => {
      throw new FetchproxyCapabilityUnavailableError('capability_unavailable', {
        capability: 'capture_request_header',
        platform: 'safari',
      });
    };
    const t = newTransport({ version: '0.0.0-test' });
    await t.start();
    const err = await t
      .graphql({ operationName: 'X', query: 'query X { ok }' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchproxyCapabilityUnavailableError);
    expect(err).not.toBeInstanceOf(FetchproxyAuthCaptureError);
    expect(err).toMatchObject({ platform: 'safari' });
  });

  it('re-throws FetchproxyHelloRejectedError unwrapped (carries its own remedy)', async () => {
    captureBehavior = async () => {
      throw new FetchproxyHelloRejectedError({
        mcpId: 'onehome-mcp',
        reason:
          'unsupported-capability: capture_request_header (not available in this browser)',
        platform: 'safari',
      });
    };
    const t = newTransport({ version: '0.0.0-test' });
    await t.start();
    await expect(
      t.graphql({ operationName: 'X', query: 'query X { ok }' }),
    ).rejects.toBeInstanceOf(FetchproxyHelloRejectedError);
  });

  // A bridge protocol mismatch names both versions and says which side to
  // update. Wrapping it in "interact with the page within 120s" would hide
  // that remedy behind a capture-timeout diagnosis.
  it('re-throws FetchproxyProtocolVersionError unwrapped (version mismatch, not a capture timeout)', async () => {
    captureBehavior = async () => {
      throw new FetchproxyProtocolVersionError({
        ourVersion: 3,
        theirVersion: 2,
        peer: 'extension',
      });
    };
    const t = newTransport({ version: '0.0.0-test' });
    await t.start();
    const err = await t
      .graphql({ operationName: 'X', query: 'query X { ok }' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FetchproxyProtocolVersionError);
    expect(err).not.toBeInstanceOf(FetchproxyAuthCaptureError);
    expect(err).toMatchObject({ ourVersion: 3, theirVersion: 2, peer: 'extension' });
  });

  it('names ContextMint Bridge (not the old fetchproxy extension) in the capture guidance', async () => {
    captureBehavior = async () => {
      throw new Error('timeout: no matching request observed within 120000ms');
    };
    const t = newTransport({ version: '0.0.0-test' });
    await t.start();
    const err = await t
      .graphql({ operationName: 'X', query: 'query X { ok }' })
      .then(
        () => new Error('expected graphql() to reject'),
        (e: unknown) => e as Error
      );
    expect(err.message).toContain('ContextMint Bridge');
    expect(err.message).not.toMatch(/fetchproxy browser extension|Transporter/);
  });

  // fleet-audit#11: a rejected capture must not be memoised. Before the fix,
  // one capture timeout (user hadn't touched the portal yet) poisoned every
  // later call with the same stale error until the process restarted.
  it('recaptures on the next graphql() call after a capture timeout', async () => {
    let captures = 0;
    captureBehavior = async () => {
      captures += 1;
      if (captures === 1) {
        throw new Error('timeout: no matching request observed within 120000ms');
      }
      return 'Bearer eyJ.after.signin';
    };
    const stubFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
    );
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    await expect(
      t.graphql({ operationName: 'X', query: 'query X { ok }' }),
    ).rejects.toBeInstanceOf(FetchproxyAuthCaptureError);
    await expect(
      t.graphql({ operationName: 'X', query: 'query X { ok }' }),
    ).resolves.toBeDefined();
    expect(captures).toBe(2);
    const headers = (stubFetch.mock.calls[0][1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers.Authorization).toBe('Bearer eyJ.after.signin');
  });

  it('recaptures on the next rest() call after a bridge-down capture failure', async () => {
    let captures = 0;
    captureBehavior = async () => {
      captures += 1;
      if (captures === 1) {
        throw new FetchproxyBridgeDownError({
          originalError: 'Could not establish connection.',
          retryAttempted: true,
          op: 'capture_request_header',
        });
      }
      return 'Bearer eyJ.bridge.back';
    };
    const stubFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    await expect(t.rest('/locallogic/scores?lat=1&lng=2')).rejects.toBeInstanceOf(
      FetchproxyBridgeDownError,
    );
    const res = await t.rest('/locallogic/scores?lat=1&lng=2');
    expect(res.ok).toBe(true);
    expect(captures).toBe(2);
  });

  it('still shares one in-flight capture between concurrent callers, even when it fails', async () => {
    let rejectCapture!: (e: Error) => void;
    captureBehavior = () =>
      new Promise<string>((_, reject) => {
        rejectCapture = reject;
      });
    const t = newTransport({ version: '0.0.0-test' });
    await t.start();
    const a = t.graphql({ operationName: 'X', query: 'query X { ok }' });
    const b = t.graphql({ operationName: 'X', query: 'query X { ok }' });
    await vi.waitFor(() => expect(rejectCapture).toBeTypeOf('function'));
    rejectCapture(new Error('timeout'));
    await expect(a).rejects.toBeInstanceOf(FetchproxyAuthCaptureError);
    await expect(b).rejects.toBeInstanceOf(FetchproxyAuthCaptureError);
    expect(captureCallCount).toBe(1);
  });

  it('re-exports FetchproxyBridgeDownError so callers importing from this module keep working', async () => {
    const fp = await import('@fetchproxy/server');
    expect(FetchproxyBridgeDownError).toBe(fp.FetchproxyBridgeDownError);
  });
});

describe('FetchproxyTransport — status() surface', () => {
  it('surfaces bridgeHealth().lastExtensionMessageAt under fetchproxy', () => {
    const t = newTransport({ version: '0.0.0-test' });
    const s = t.status();
    expect(s.fetchproxy).toBeDefined();
    expect(s.fetchproxy).toMatchObject({
      role: 'mock',
      // serverVersion comes from the factory (it overrides bridgeHealth()'s),
      // proving status().serverVersion is sourced from createFetchproxyTransport.
      serverVersion: '0.0.0-test',
      lastExtensionMessageAt: null,
    });
  });
});

describe('FetchproxyTransport — successful capture', () => {
  it('strips the Bearer prefix and uses the JWT as the Authorization', async () => {
    captureBehavior = async () => 'Bearer eyJ.mock.token';
    const stubFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
    );
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    await t.graphql({ operationName: 'X', query: 'query X { ok }' });
    expect(captureCallCount).toBe(1);
    const headers = (stubFetch.mock.calls[0][1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers.Authorization).toBe('Bearer eyJ.mock.token');
  });

  it.each([
    ['a bare token, padded', '  eyJ.bare.token  '],
    ['a lower-case prefix with extra spaces', '  bearer   eyJ.bare.token '],
  ])('normalises %s to the bare JWT', async (_label, header) => {
    captureBehavior = async () => header;
    const stubFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
    );
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    await t.graphql({ operationName: 'X', query: 'query X { ok }' });
    const headers = (stubFetch.mock.calls[0][1] as RequestInit).headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer eyJ.bare.token');
  });
});

// A JWT whose `exp` claim is already in the past — used to drive the
// token-expiry-drop branch. The transport reads `exp` (seconds) via
// decodeJwtExpiresAtMs and compares `exp*1000 < Date.now()`.
function expiredJwt(): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) - 60 }),
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

describe('FetchproxyTransport — rest() token lifecycle (parity with graphql())', () => {
  it('drops an expired captured token and recaptures before the REST fetch', async () => {
    // First capture yields an already-expired JWT; the rest() path must
    // notice and recapture (matching graphql()'s expiry-drop branch)
    // rather than firing a doomed request with a dead bearer.
    let captures = 0;
    captureBehavior = async () => {
      captures += 1;
      return captures === 1 ? expiredJwt() : 'Bearer fresh.token';
    };
    const stubFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    await t.rest('/locallogic/scores?lat=1&lng=2');
    expect(captures).toBe(2); // initial expired capture + one recapture
    const headers = (stubFetch.mock.calls[0][1] as RequestInit).headers as Record<
      string,
      string
    >;
    expect(headers.Authorization).toBe('Bearer fresh.token');
  });

  it('recaptures and retries once when the first REST call returns 401', async () => {
    // A 401 means the captured bearer was revoked. Mirror graphql()'s
    // recapture intent: drop the dead token, recapture, and retry the
    // request once — so a stale capture self-heals instead of leaking a
    // hard failure to the caller.
    captureBehavior = async () => 'Bearer stale.token';
    const stubFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
      );
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    captureBehavior = (() => {
      let n = 0;
      return async () => (++n === 1 ? 'Bearer stale.token' : 'Bearer fresh.token');
    })();
    const res = await t.rest('/locallogic/schools?lat=1&lng=2');
    expect(stubFetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    const retryHeaders = (stubFetch.mock.calls[1][1] as RequestInit)
      .headers as Record<string, string>;
    expect(retryHeaders.Authorization).toBe('Bearer fresh.token');
  });

  it('surfaces a persistent 403 as { ok:false } after one recapture+retry (schools policy denial)', async () => {
    // The LocalLogic schools endpoint is agent-only on consumer-share
    // sessions and returns a *policy* 403 that recapturing can't fix. The
    // transport must still recover gracefully: recapture+retry once, then
    // hand the non-ok response back so the schools tool can surface its
    // friendly "agent-only dataset" message rather than throwing.
    captureBehavior = async () => 'Bearer good.token';
    // Fresh Response per call — real fetch never reuses a body.
    const stubFetch = vi
      .fn()
      .mockImplementation(async () => new Response('Forbidden', { status: 403 }));
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    const res = await t.rest('/locallogic/schools?lat=1&lng=2');
    expect(stubFetch).toHaveBeenCalledTimes(2); // initial + one retry
    expect(res.status).toBe(403);
    expect(res.ok).toBe(false);
  });
});

describe('FetchproxyTransport — graphql() revoked-token recovery (parity with rest())', () => {
  it('recaptures and retries once when the first GraphQL call returns 401', async () => {
    const stubFetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('Unauthorized', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { ok: true } }), { status: 200 }),
      );
    let n = 0;
    captureBehavior = async () => (++n === 1 ? 'Bearer stale.token' : 'Bearer fresh.token');
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    const res = await t.graphql({ operationName: 'Op', query: 'q' });
    expect(stubFetch).toHaveBeenCalledTimes(2);
    expect(res.status).toBe(200);
    expect(res.data).toEqual({ ok: true });
    const retryHeaders = (stubFetch.mock.calls[1][1] as RequestInit)
      .headers as Record<string, string>;
    expect(retryHeaders.Authorization).toBe('Bearer fresh.token');
    expect(t.status().authReady).toBe(true);
  });

  it('throws after one recapture when the GraphQL 401/403 persists', async () => {
    captureBehavior = async () => 'Bearer good.token';
    const stubFetch = vi
      .fn()
      .mockImplementation(async () => new Response('Forbidden', { status: 403 }));
    const t = newTransport({
      version: '0.0.0-test',
      fetchImpl: stubFetch as unknown as typeof fetch,
    });
    await t.start();
    await expect(t.graphql({ operationName: 'Op', query: 'q' })).rejects.toThrow(
      /rejected the captured token \(HTTP 403\)/,
    );
    expect(stubFetch).toHaveBeenCalledTimes(2);
    expect(t.status().authReady).toBe(false);
  });
});

/**
 * chrischall/onehome-mcp#178 — the declared 120 s window was served as 30 s.
 *
 * A per-call `timeoutMs` reaches the extension, but the reply is ALSO raced
 * against the transport's `fetchTimeoutMs`, and a per-call value cannot raise
 * it. This transport set no `fetchTimeoutMs`, so it took the 30 s default and
 * the shorter deadline won — silently, on the one wait whose whole purpose is
 * to give a PERSON time to act.
 *
 * Asserted on the opts the server was constructed with, because that is where
 * the defect lived: the call site always looked correct.
 */
describe('the declared capture window reaches the transport (#178)', () => {
  const deadline = (): number => {
    newTransport({ version: '0.0.0-test' });
    return constructorCalls[0]!.fetchTimeoutMs!;
  };

  it('gives the extension the whole 120 s it asks for', () => {
    expect(deadline()).toBeGreaterThanOrEqual(CAPTURE_TIMEOUT_MS);
  });

  /**
   * Strictly greater, not equal. Equal is still a race the transport wins —
   * its timer starts first, since its frame has yet to travel — and losing it
   * costs the extension's rejection, the one carrying a remedy the user can
   * act on.
   */
  it('leaves the extension’s timer first, so its remedy survives', () => {
    expect(deadline()).toBeGreaterThan(CAPTURE_TIMEOUT_MS);
  });

  // The regression this replaces: 30 s, the server default, for a window the
  // code believed was 120 s.
  it('is no longer the server default', () => {
    expect(deadline()).not.toBe(30_000);
  });
});

describe('wsPortFromEnv — ONEHOME_WS_PORT via mcp-utils readPortEnv (fleet-audit#1081)', () => {
  it('reads a valid port', async () => {
    const { wsPortFromEnv } = await import('../src/transport-fetchproxy.js');
    expect(wsPortFromEnv({ ONEHOME_WS_PORT: '38001' })).toBe(38001);
  });

  it('never hands NaN / out-of-range / placeholder values to the server — falls back to fetchproxy\'s default', async () => {
    const { wsPortFromEnv } = await import('../src/transport-fetchproxy.js');
    for (const bad of ['abc', '0', '70000', '${ONEHOME_WS_PORT}', '', 'undefined']) {
      expect(wsPortFromEnv({ ONEHOME_WS_PORT: bad })).toBeUndefined();
    }
    expect(wsPortFromEnv({})).toBeUndefined();
  });
});

describe('FetchproxyTransport — port default (mcp-utils 3.13 port fix)', () => {
  it('passes no port when ONEHOME_WS_PORT is unset, so FETCHPROXY_WS_PORT and fetchproxy’s own default apply', () => {
    newTransport({ version: '0.0.0-test' });
    expect(constructorCalls).toHaveLength(1);
    expect(constructorCalls[0]!.port).toBeUndefined();
  });

  it('passes an explicit ONEHOME_WS_PORT through', () => {
    newTransport({ version: '0.0.0-test', port: 38001 });
    expect(constructorCalls[0]!.port).toBe(38001);
  });
});
