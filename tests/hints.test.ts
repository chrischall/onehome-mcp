import { describe, it, expect, afterEach, beforeAll, beforeEach } from 'vitest';
import {
  createTestHarness,
  expectMintHintContract,
  listRegisteredTools,
  mintHintReport,
  restoreEnvAfterEach,
} from '@chrischall/mcp-utils/test';
import { OneHomeClient } from '../src/client.js';
import { TOOL_REGISTRARS } from '../src/tools/register-all.js';
import { FakeTransport, ok } from './helpers.js';
import type { RawListingDetail } from '../src/format.js';

/**
 * Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
 * read off the served `tools/list` — what a host actually sees. The contract
 * rules come from the mcp-utils kit; this file keeps only this server's
 * decisions: the intent table and the one canonical read.
 */
type Listed = Awaited<ReturnType<typeof listRegisteredTools>>[number];

let tools: Listed[] = [];
beforeAll(async () => {
  const client = new OneHomeClient({ transport: new FakeTransport() });
  tools = await listRegisteredTools(TOOL_REGISTRARS.map((r) => (server) => r(server, client)));
});

/** The intent every tool declares — this table is the assertion. */
const EXPECTED_INTENT: Record<string, string> = {
  onehome_get_user: 'lookup',
  onehome_get_groups: 'lookup',
  onehome_get_session_context: 'lookup',
  onehome_get_saved_search: 'lookup',
  onehome_get_saved_search_with_listings: 'whats-new',
  onehome_search_properties: 'lookup',
  onehome_search_suggestions: 'lookup',
  onehome_get_property: 'lookup',
  onehome_get_property_photos: 'lookup',
  onehome_compare_properties: 'lookup',
  onehome_bulk_get: 'lookup',
  onehome_get_schools: 'lookup',
  onehome_get_walk_score: 'lookup',
  onehome_graphql: 'lookup',
  onehome_calculate_mortgage: 'lookup',
  onehome_calculate_affordability: 'lookup',
  onehome_get_by_address: 'lookup',
  onehome_resolve_addresses: 'lookup',
  onehome_set_auth: 'other',
  onehome_set_active_session: 'change',
};

describe('_meta.mint on tools/list', () => {
  it('meets the host contract, every hint in the home domain', () => {
    expectMintHintContract(tools, { prefix: 'onehome', domain: 'home' });
  });

  it('declares exactly the intent table, so a new tool cannot skip the decision', () => {
    const { byIntent } = mintHintReport(tools, { prefix: 'onehome' });
    const declared = Object.fromEntries(
      Object.entries(byIntent).flatMap(([intent, names]) => names.map((n) => [n, intent]))
    );
    expect(declared).toEqual(EXPECTED_INTENT);
  });

  it('leaves the healthcheck unhinted, so it joins no group', () => {
    expect(tools.find((t) => t.name === 'onehome_healthcheck')?._meta?.mint).toBeUndefined();
  });

  it('marks one canonical read: the saved search, for whats-new, with no subject or range', () => {
    expect(mintHintReport(tools, { prefix: 'onehome' }).canonical).toEqual([
      'onehome_get_saved_search_with_listings',
    ]);
    const t = tools.find((x) => x.name === 'onehome_get_saved_search_with_listings')!;
    expect(t._meta?.mint).toEqual({
      domain: 'home',
      intent: 'whats-new',
      canonical: true,
      aliases: ['new listings', 'saved homes', 'house hunt', 'homes for sale', 'listings', 'real estate'],
    });
    const props = t.inputSchema?.properties as Record<string, { enum?: unknown[] }> | undefined;
    expect(props?.view?.enum).toEqual(['full', 'brief']);
  });
});

function listing(id: string, opts: { street: string; status?: string; change?: { type: string; at?: string } }): RawListingDetail {
  return {
    id,
    property: {
      ListPrice: 425000,
      City: 'Testville',
      StateOrProvince: 'NC',
      PostalCode: '28000',
      StreetNumber: '1',
      StreetName: opts.street,
      StreetSuffix: 'Way',
      ...(opts.status ? { StandardStatus: opts.status } : {}),
      ...(opts.change
        ? { MajorChangeType: opts.change.type, ...(opts.change.at ? { MajorChangeTimestamp: opts.change.at } : {}) }
        : {}),
    },
    customProperty: {},
    media: [],
  };
}

type Envelope = { untrusted_content: boolean; note: string; data: string[] };

describe("the canonical read's brief view", () => {
  // A brief line's date is the change's calendar date in the USER's zone
  // (mcp-utils briefDate); pin it so the lines below do not depend on the host.
  restoreEnvAfterEach(['MCP_USER_TZ']);
  beforeEach(() => {
    process.env.MCP_USER_TZ = 'UTC';
  });
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function briefEnvelope(
    listings: RawListingDetail[],
    opts: { listingIds?: string[]; pageInfo?: Record<string, unknown> } = {},
  ): Promise<{ raw: string; env: Envelope }> {
    const transport = new FakeTransport();
    transport.on('GetSavedSearchBySearchId', () =>
      ok({
        savedSearch: { id: 'ss-1', name: 'Synthetic search', listingIds: opts.listingIds ?? listings.map((l) => l.id) },
      }),
    );
    transport.on('GetSavedListings', () =>
      ok({ listingsBySavedSearchId: { pageInfo: opts.pageInfo ?? {}, listings } }),
    );
    const client = new OneHomeClient({ transport });
    const h = await createTestHarness(async (server) => {
      for (const register of TOOL_REGISTRARS) await register(server, client);
    });
    close = () => h.close();
    const result = await h.callTool('onehome_get_saved_search_with_listings', {
      saved_search_id: 'ss-1',
      group_id: 'g-1',
      view: 'brief',
    });
    const first = result.content[0]!;
    if (first.type !== 'text') throw new Error('expected text');
    return { raw: first.text, env: JSON.parse(first.text) as Envelope };
  }

  async function brief(
    listings: RawListingDetail[],
    opts?: { listingIds?: string[]; pageInfo?: Record<string, unknown> },
  ): Promise<string[]> {
    return (await briefEnvelope(listings, opts)).env.data;
  }

  it('answers one line per listing: title — ISO date | no date — status', async () => {
    const lines = await brief([
      listing('A', { street: 'Alder', status: 'Active', change: { type: 'NewListing', at: '2026-10-30T14:05:00Z' } }),
      listing('B', { street: 'Birch', status: 'Pending', change: { type: 'PriceDecrease', at: '2026-10-28T09:00:00Z' } }),
      listing('C', { street: 'Cedar' }),
    ]);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('1 Alder Way, Testville, NC 28000 · $425,000 — 2026-10-30 — Active, new listing');
    expect(lines[1]).toBe('1 Birch Way, Testville, NC 28000 · $425,000 — 2026-10-28 — Pending, price decrease');
    expect(lines[2]).toBe('1 Cedar Way, Testville, NC 28000 · $425,000 — no date — unknown');
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(120);
      expect(line).toMatch(/^.+ — (\d{4}-\d{2}-\d{2}|no date) — .+$/);
    }
  });

  it('rides in the untrusted-data envelope, minified, note first — listing text is the MLS feed, not ours', async () => {
    const { raw, env } = await briefEnvelope([listing('A', { street: 'Alder', status: 'Active' })]);
    expect(raw.startsWith('{"untrusted_content":true,"note":')).toBe(true);
    expect(raw).not.toMatch(/\n/);
    expect(env.untrusted_content).toBe(true);
    expect(env.note).toMatch(/listing/i);
    expect(Array.isArray(env.data)).toBe(true);
  });

  it('keeps a long title within 120 chars and the date and status intact', async () => {
    const [line] = await brief([
      listing('L', { street: 'A'.repeat(150), status: 'Active', change: { type: 'NewListing', at: '2026-11-01T00:00:00Z' } }),
    ]);
    expect(line!.length).toBeLessThanOrEqual(120);
    expect(line!.endsWith(' — 2026-11-01 — Active, new listing')).toBe(true);
  });

  it('cuts the line as a WHOLE: an overlong status gives way too, never only the title', async () => {
    const [line] = await brief([
      listing('S', { street: 'Spruce', status: 'X'.repeat(200), change: { type: 'NewListing', at: '2026-11-01T00:00:00Z' } }),
    ]);
    expect(line!.length).toBeLessThanOrEqual(120);
    expect(line!.startsWith('1 Spruce')).toBe(true);
    expect(line).toContain(' — 2026-11-01 — X');
  });

  it('escapes a title that starts with "-- " or "\\" with one leading backslash', async () => {
    const lines = await brief([
      { id: '-- none', property: { StandardStatus: 'Active' }, customProperty: {}, media: [] } as RawListingDetail,
      { id: '\\x', property: { StandardStatus: 'Active' }, customProperty: {}, media: [] } as RawListingDetail,
    ]);
    expect(lines[0]).toBe('\\-- none — no date — Active');
    expect(lines[1]).toBe('\\\\x — no date — Active');
  });

  it("dates a zoned change in the user's zone, not UTC", async () => {
    process.env.MCP_USER_TZ = 'America/New_York';
    const [line] = await brief([
      listing('E', { street: 'Elm', status: 'Active', change: { type: 'NewListing', at: '2026-11-01T02:00:00Z' } }),
    ]);
    expect(line).toBe('1 Elm Way, Testville, NC 28000 · $425,000 — 2026-10-31 — Active, new listing');
  });

  it('answers the single note line "-- none" when the saved search is empty', async () => {
    expect(await brief([])).toEqual(['-- none']);
  });

  it('answers "-- none" when the listings read comes back empty', async () => {
    expect(await brief([], { listingIds: ['A'], pageInfo: { totalElements: 0 } })).toEqual(['-- none']);
  });

  it('says "-- N of M shown" when the page holds fewer listings than the saved search', async () => {
    const lines = await brief([listing('A', { street: 'Alder', status: 'Active' })], {
      listingIds: ['A', 'B', 'C'],
      pageInfo: { totalElements: 3 },
    });
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe('-- 1 of 3 shown');
  });

  it('falls back to the saved search\'s listing count when the page reports no total', async () => {
    const lines = await brief([listing('A', { street: 'Alder', status: 'Active' })], { listingIds: ['A', 'B'] });
    expect(lines.at(-1)).toBe('-- 1 of 2 shown');
  });

  it('adds no note when every listing is shown', async () => {
    const lines = await brief([listing('A', { street: 'Alder', status: 'Active' })], {
      pageInfo: { totalElements: 1 },
    });
    expect(lines).toHaveLength(1);
  });
});
