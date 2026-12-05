import { createTestHarness } from '@chrischall/mcp-utils/test';
import { describe, it, expect, afterEach } from 'vitest';
import { OneHomeClient } from '../../src/client.js';
import {
  registerByAddressTools,
  buildAddressQuery,
} from '../../src/tools/by-address.js';
import { FakeTransport, ok } from '../helpers.js';

let harness: Awaited<ReturnType<typeof createTestHarness>> | undefined;
afterEach(async () => {
  if (harness) {
    await harness.close();
    harness = undefined;
  }
});

interface ByAddressResult {
  resolved: boolean;
  url?: string;
  listing_id?: string;
  address?: string;
  error?: string;
  query?: string;
  matched_via?: 'suggestions' | 'search_fallback';
  matched_outside_saved_area?: boolean;
}

async function callBy(
  transport: FakeTransport,
  args: Record<string, unknown>
): Promise<ByAddressResult> {
  const client = new OneHomeClient({ transport });
  harness = await createTestHarness((server) =>
    registerByAddressTools(server, client)
  );
  const result = await harness.callTool('onehome_get_by_address', args);
  const first = result.content[0]!;
  if (first.type !== 'text') throw new Error('expected text');
  return JSON.parse(first.text);
}

describe('buildAddressQuery', () => {
  it('joins all provided parts with comma-space', () => {
    expect(
      buildAddressQuery({
        address: '126 Sleeping Bear Ln',
        city: 'Lake Lure',
        state: 'NC',
        zip: '28746',
      })
    ).toBe('126 Sleeping Bear Ln, Lake Lure, NC, 28746');
  });

  it('omits absent optional parts', () => {
    expect(buildAddressQuery({ address: '126 Main St' })).toBe('126 Main St');
  });
});

describe('onehome_get_by_address', () => {
  it('resolves an address to the top suggestion url + listing_id', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', (variables) => {
      expect(variables.browseParameter).toBe(
        '126 Sleeping Bear Ln, Lake Lure, NC, 28746'
      );
      return ok({
        listingSuggestionsSearch: [
          {
            id: 'EYxAbC123',
            listingId: '4276702',
            city: 'Lake Lure',
            stateOrProvince: 'NC',
            postalCode: '28746',
            streetNumber: '126',
            streetName: 'Sleeping Bear',
            streetSuffix: 'Lane',
          },
        ],
      });
    });
    const result = await callBy(transport, {
      address: '126 Sleeping Bear Ln',
      city: 'Lake Lure',
      state: 'NC',
      zip: '28746',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('EYxAbC123');
    expect(result.url).toBe(
      'https://portal.onehome.com/en-US/properties/EYxAbC123'
    );
    expect(result.address).toContain('Sleeping Bear');
  });

  it('returns resolved:false when no suggestion matches', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    const result = await callBy(transport, { address: '999 Nowhere Rd' });
    expect(result.resolved).toBe(false);
    expect(result.error).toBe('no listing found');
    expect(result.query).toBe('999 Nowhere Rd');
  });

  it('returns resolved:false when the top suggestion has no id', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [{ city: 'Lake Lure', stateOrProvince: 'NC' }],
      })
    );
    const result = await callBy(transport, { address: '1 Main St' });
    expect(result.resolved).toBe(false);
  });

  it('falls back to listingId when id is absent on the top match', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          { listingId: 'FALLBACK_LID', city: 'X', stateOrProvince: 'NY' },
        ],
      })
    );
    const result = await callBy(transport, { address: '1 Main St' });
    expect(result.listing_id).toBe('FALLBACK_LID');
    expect(result.url).toBe(
      'https://portal.onehome.com/en-US/properties/FALLBACK_LID'
    );
  });

  it('forwards group_id from session context when not explicitly passed', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx' },
    });
    transport.on('ListingSuggestionsSearch', (variables) => {
      expect(variables.groupId).toBe('g-ctx');
      return ok({
        listingSuggestionsSearch: [{ id: 'X', city: 'Y', stateOrProvince: 'NC' }],
      });
    });
    const result = await callBy(transport, { address: '1 Main St' });
    expect(result.resolved).toBe(true);
  });

  it('explicit group_id overrides session context', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx' },
    });
    transport.on('ListingSuggestionsSearch', (variables) => {
      expect(variables.groupId).toBe('g-explicit');
      return ok({ listingSuggestionsSearch: [{ id: 'X' }] });
    });
    await callBy(transport, { address: '1 Main St', group_id: 'g-explicit' });
  });

  it('formats address with postalCity fallback when city is absent', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          {
            id: 'X',
            streetNumber: '1',
            streetName: 'Main',
            streetSuffix: 'St',
            postalCity: 'Brooklyn',
            stateOrProvince: 'NY',
            postalCode: '11201',
          },
        ],
      })
    );
    const result = await callBy(transport, { address: '1 Main St' });
    expect(result.address).toBe('1 Main St, Brooklyn, NY, 11201');
  });

  it('formats #unitNumber when present', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          {
            id: 'X',
            streetNumber: '155',
            streetName: 'Quail Cove',
            streetSuffix: 'Blvd',
            unitNumber: '1601',
            city: 'Lake Lure',
            stateOrProvince: 'NC',
            postalCode: '28746',
          },
        ],
      })
    );
    const result = await callBy(transport, { address: '155 Quail Cove Blvd' });
    expect(result.address).toBe(
      '155 Quail Cove Blvd #1601, Lake Lure, NC, 28746'
    );
  });

  it('falls back to the query string when the top match has no usable address parts', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [{ id: 'X' }] })
    );
    const result = await callBy(transport, { address: '1 Sparse Rd' });
    expect(result.address).toBe('1 Sparse Rd');
  });

  it('does not pick an entry where id is the empty string and listingId is also missing', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          { id: '' }, // skipped — empty string id
          { id: 'REAL', city: 'X', stateOrProvince: 'NY' },
        ],
      })
    );
    const result = await callBy(transport, { address: '1 Main St' });
    expect(result.listing_id).toBe('REAL');
  });

  it('surfaces matched_via: "suggestions" when the first rung hits', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          { id: 'SUGG_HIT', city: 'Lake Lure', stateOrProvince: 'NC' },
        ],
      })
    );
    const result = await callBy(transport, { address: '1 Main St' });
    expect(result.resolved).toBe(true);
    expect(result.matched_via).toBe('suggestions');
  });
});

describe('onehome_get_by_address — search-fallback rung', () => {
  it('falls through to the saved-search pool when suggestions misses', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['EYx111', 'EYx222'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          pageInfo: { totalElements: 2, totalPages: 1, pageNumber: 0, pageSize: 2 },
          listings: [
            {
              id: 'EYx111',
              property: {
                StreetNumber: '212',
                StreetName: 'Ridgeway',
                StreetSuffix: 'Rd',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
                PostalCode: '28746',
              },
            },
            {
              id: 'EYx222',
              property: {
                StreetNumber: '999',
                StreetName: 'Other',
                StreetSuffix: 'St',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '212 Ridgeway Rd',
      city: 'Lake Lure',
      state: 'NC',
      zip: '28746',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('EYx111');
    expect(result.matched_via).toBe('search_fallback');
    expect(result.address).toContain('Ridgeway');
  });

  // Issue #25 restored (regression from #56): the fuzzy haystack again
  // includes the listingDetail-level `UnparsedAddress` (a sibling of
  // customProperty). Pin that a fallback hit can resolve on a token that
  // lives ONLY in UnparsedAddress, not in the structured street fields.
  it('search-fallback haystack includes the listing-level UnparsedAddress', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['EYx111'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              id: 'EYx111',
              property: {
                StreetNumber: '212',
                StreetName: 'Ridgeway',
                StreetSuffix: 'Rd',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
                PostalCode: '28746',
              },
              // The distinctive token "Quarry" appears ONLY here, at the
              // listingDetail level — proving the haystack reads it again.
              UnparsedAddress: '212 Quarry Ridgeway Rd, Lake Lure, NC 28746',
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: 'Quarry Ridgeway',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('EYx111');
    expect(result.matched_via).toBe('search_fallback');
  });

  it('fuzzy-matches the right listing when the fallback pool has multiple hits', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['A', 'B', 'C'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              id: 'A',
              property: {
                StreetNumber: '99',
                StreetName: 'Bluebird',
                StreetSuffix: 'Rd',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
            {
              id: 'B',
              property: {
                StreetNumber: '231',
                StreetName: 'Bluebird',
                StreetSuffix: 'Rd',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
            {
              id: 'C',
              property: {
                StreetNumber: '1',
                StreetName: 'Highland',
                StreetSuffix: 'Heights',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '231 Bluebird Rd',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('B');
    expect(result.matched_via).toBe('search_fallback');
  });

  it('falls through to raw listings when no savedSearchId on session', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetListings', () =>
      ok({
        listings: {
          listings: [
            {
              id: 'RAW_HIT',
              property: {
                StreetNumber: '181',
                StreetName: 'Highland',
                StreetSuffix: 'Heights',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '181 Highland Heights',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('RAW_HIT');
    expect(result.matched_via).toBe('search_fallback');
  });

  it("does not pair an explicit group_id with the session's saved_search_id from another group", async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['WRONG'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({ listingsBySavedSearchId: { listings: [] } })
    );
    transport.on('GetListings', (variables) => {
      expect(variables.groupId).toBe('g-other');
      return ok({
        listings: {
          listings: [
            {
              id: 'OTHER_HIT',
              property: {
                StreetNumber: '181',
                StreetName: 'Highland',
                StreetSuffix: 'Heights',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      });
    });
    const result = await callBy(transport, {
      address: '181 Highland Heights',
      city: 'Lake Lure',
      state: 'NC',
      group_id: 'g-other',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('OTHER_HIT');
    const calls = transport.calls.map((c) => c.operationName);
    expect(calls).not.toContain('GetSavedSearchBySearchId');
    expect(calls).not.toContain('GetSavedListings');
  });

  it('returns resolved:false when both rungs miss', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['A'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              id: 'A',
              property: {
                StreetNumber: '1',
                StreetName: 'Unrelated',
                StreetSuffix: 'St',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '999 Nowhere Rd',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(false);
    expect(result.error).toBe('no listing found');
  });

  it('skips the search-fallback rung when no groupId is available at all', async () => {
    const transport = new FakeTransport();
    // No session context, no explicit group_id => no fallback scope.
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    const result = await callBy(transport, { address: '1 Nowhere' });
    expect(result.resolved).toBe(false);
    expect(result.error).toBe('no listing found');
    // search-fallback ops should NOT have been called.
    const calls = transport.calls.map((c) => c.operationName);
    expect(calls).not.toContain('GetListings');
    expect(calls).not.toContain('GetSavedListings');
  });

  it('skips id-less hits during the fallback pool walk', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['NOID', 'GOOD'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              // id-less hit that would otherwise token-match — must be skipped
              // so we don't return a broken { listing_id: "" } result.
              property: {
                StreetNumber: '231',
                StreetName: 'Bluebird',
                StreetSuffix: 'Rd',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
            {
              id: 'GOOD',
              property: {
                StreetNumber: '231',
                StreetName: 'Bluebird',
                StreetSuffix: 'Rd',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '231 Bluebird Rd',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('GOOD');
    expect(result.matched_via).toBe('search_fallback');
  });

  it('returns resolved:false when only id-less hits token-match', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['NOID'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              property: {
                StreetNumber: '231',
                StreetName: 'Bluebird',
                StreetSuffix: 'Rd',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '231 Bluebird Rd',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(false);
    expect(result.error).toBe('no listing found');
  });

  // Substring → addressMatch correctness: the old matcher dropped the
  // short numeric token "26" (< 3 chars) and then substring-matched the
  // remaining "bear" inside the haystack — so "26 Bear Ln" wrongly
  // resolved to a pool listing at "126 Bear Ln". The canonical
  // realty-core addressMatch keeps the leading numeric token and anchors
  // on it as a whole token, so "26" no longer matches inside "126".
  it('does NOT match "26 Bear Ln" against a pool listing at "126 Bear Ln"', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['A'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              id: 'A',
              property: {
                StreetNumber: '126',
                StreetName: 'Bear',
                StreetSuffix: 'Ln',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '26 Bear Ln',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(false);
    expect(result.error).toBe('no listing found');
  });

  it('still matches "126 Bear Ln" against the same pool listing', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['A'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              id: 'A',
              property: {
                StreetNumber: '126',
                StreetName: 'Bear',
                StreetSuffix: 'Ln',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '126 Bear Ln',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('A');
    expect(result.matched_via).toBe('search_fallback');
  });

  // realty-core <=0.4.2 ignored directionals, so "126 N Bear Ln" matched
  // the only pool listing, 126 S Bear Ln, with a perfect score and the tool
  // resolved to the wrong house. 0.4.8 treats N vs S as a different street.
  it('rejects the opposite-directional "126 S Bear Ln" for "126 N Bear Ln" (realty-core 0.4.8)', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['S'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              id: 'S',
              property: {
                StreetNumber: '126',
                StreetDirPrefix: 'S',
                StreetName: 'Bear',
                StreetSuffix: 'Ln',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '126 N Bear Ln',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.listing_id).not.toBe('S');
    expect(result.resolved).toBe(false);
  });

  // realty-core 0.4.7 anchored on EVERY number, so the unit id "5" in
  // "Apt 5" had to appear in the listing's street line and the right house
  // was hard-rejected. 0.4.8 strips the unit designator before matching.
  it('matches a unit-bearing "126 Bear Ln Apt 5" against the street listing (realty-core 0.4.8)', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['A'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              id: 'A',
              property: {
                StreetNumber: '126',
                StreetName: 'Bear',
                StreetSuffix: 'Ln',
                City: 'Lake Lure',
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '126 Bear Ln Apt 5',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('A');
    expect(result.matched_via).toBe('search_fallback');
  });

  it('flags matched_outside_saved_area when fallback hit lacks the input city', async () => {
    const transport = new FakeTransport();
    transport.setStatus({
      authMode: 'magic_link',
      sessionContext: { groupId: 'g-ctx', savedSearchId: 'ss-1' },
    });
    transport.on('ListingSuggestionsSearch', () =>
      ok({ listingSuggestionsSearch: [] })
    );
    transport.on('GetSavedSearchBySearchId', () =>
      ok({ savedSearch: { id: 'ss-1', listingIds: ['A'] } })
    );
    transport.on('GetSavedListings', () =>
      ok({
        listingsBySavedSearchId: {
          listings: [
            {
              id: 'A',
              property: {
                StreetNumber: '231',
                StreetName: 'Bluebird',
                StreetSuffix: 'Rd',
                City: 'Asheville', // remapped away from caller's "Lake Lure"
                StateOrProvince: 'NC',
              },
            },
          ],
        },
      })
    );
    const result = await callBy(transport, {
      address: '231 Bluebird Rd',
      city: 'Lake Lure',
      state: 'NC',
    });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('A');
    expect(result.matched_via).toBe('search_fallback');
    expect(result.matched_outside_saved_area).toBe(true);
  });
});

/**
 * `onehome_get_by_address` hands its WHOLE input object on to
 * `resolveByAddressOnce`, which builds the address query. That is the exact
 * shape in which two sibling repos leaked `view=compact` to a live API, so
 * `view` is destructured off the args before anything downstream sees them —
 * and this test is what keeps it that way.
 */
describe('onehome_get_by_address — view', () => {
  const suggestion = () =>
    ok({
      listingSuggestionsSearch: [
        { id: 'L-1', streetAddress: '126 Sleeping Bear Ln', city: 'Lake Lure' },
      ],
    });

  it('never lets `view` reach the address query sent upstream', async () => {
    const transport = new FakeTransport().on('ListingSuggestionsSearch', suggestion);
    await callBy(transport, {
      address: '126 Sleeping Bear Ln',
      city: 'Lake Lure',
      view: 'full',
    });
    expect(transport.calls).toHaveLength(1);
    const sent = JSON.stringify(transport.calls[0]!.variables ?? {});
    expect(sent).not.toContain('view');
    expect(sent).not.toContain('full');
  });

  // The resolved record names its own fields and none of them is a picture, so
  // compact and full must agree. Pinned because a `view` that quietly changed
  // a resolved listing id would be far worse than one that did nothing.
  it('resolves identically on compact and full', async () => {
    const compact = await callBy(
      new FakeTransport().on('ListingSuggestionsSearch', suggestion),
      { address: '126 Sleeping Bear Ln' }
    );
    await harness?.close();
    harness = undefined;
    const full = await callBy(
      new FakeTransport().on('ListingSuggestionsSearch', suggestion),
      { address: '126 Sleeping Bear Ln', view: 'full' }
    );
    expect(compact).toEqual(full);
    expect(compact.listing_id).toBe('L-1');
  });
});

// chrischall/fleet-audit#191: ListingSuggestionsSearch is a fuzzy
// type-ahead, so rung 1 must verify the suggestion's address before
// reporting resolved:true.
describe('onehome_get_by_address — suggestion address verification', () => {
  it('rejects a suggestion whose street number differs ("26" vs "126")', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          {
            id: 'WRONG',
            streetNumber: '126',
            streetName: 'Bear',
            streetSuffix: 'Ln',
            city: 'Lake Lure',
            stateOrProvince: 'NC',
          },
        ],
      })
    );
    const result = await callBy(transport, { address: '26 Bear Ln', city: 'Lake Lure' });
    expect(result.resolved).toBe(false);
    expect(result.listing_id).toBeUndefined();
  });

  it('rejects a suggestion on a different street', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          { id: 'WRONG', streetNumber: '212', streetName: 'Ridgeway', streetSuffix: 'Rd' },
        ],
      })
    );
    const result = await callBy(transport, { address: '212 Sleeping Bear Ln' });
    expect(result.resolved).toBe(false);
  });

  it('skips non-matching suggestions and accepts the first matching one', async () => {
    const transport = new FakeTransport();
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          { id: 'NEIGHBOUR', streetNumber: '128', streetName: 'Sleeping Bear', streetSuffix: 'Lane' },
          { id: 'RIGHT', streetNumber: '126', streetName: 'Sleeping Bear', streetSuffix: 'Lane' },
        ],
      })
    );
    const result = await callBy(transport, { address: '126 Sleeping Bear Ln' });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('RIGHT');
    expect(result.matched_via).toBe('suggestions');
  });

  it('falls through to the search-fallback rung when no suggestion matches', async () => {
    const transport = new FakeTransport();
    transport.setStatus({ sessionContext: { groupId: 'g-ctx' } });
    transport.on('ListingSuggestionsSearch', () =>
      ok({
        listingSuggestionsSearch: [
          { id: 'WRONG', streetNumber: '126', streetName: 'Bear', streetSuffix: 'Ln' },
        ],
      })
    );
    transport.on('GetListings', () =>
      ok({
        listings: {
          listings: [
            { id: 'POOL_HIT', property: { StreetNumber: '26', StreetName: 'Bear', StreetSuffix: 'Ln' } },
          ],
        },
      })
    );
    const result = await callBy(transport, { address: '26 Bear Ln' });
    expect(result.resolved).toBe(true);
    expect(result.listing_id).toBe('POOL_HIT');
    expect(result.matched_via).toBe('search_fallback');
  });
});
