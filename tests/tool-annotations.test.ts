import { describe, it, expect, beforeAll } from 'vitest';
import { annotationProblems, listRegisteredTools } from '@chrischall/mcp-utils/test';
import { OneHomeClient } from '../src/client.js';
import { TOOL_REGISTRARS } from '../src/tools/register-all.js';
import { FakeTransport } from './helpers.js';

/**
 * Fleet annotation rules (mcp-utils' `annotationProblems`), read off the
 * REGISTERED surface (tools/list), plus this server's own classifications.
 */
type Ann = { readOnlyHint?: unknown; destructiveHint?: unknown; openWorldHint?: unknown };
let tools: Awaited<ReturnType<typeof listRegisteredTools>> = [];

beforeAll(async () => {
  const client = new OneHomeClient({ transport: new FakeTransport() });
  tools = await listRegisteredTools(TOOL_REGISTRARS.map((r) => (server) => r(server, client)));
});

const names = (pred: (a: Ann) => boolean) =>
  tools.filter((t) => pred((t.annotations ?? {}) as Ann)).map((t) => t.name).sort();

describe('tool annotations', () => {
  it('meets the fleet annotation rules', () => {
    expect(annotationProblems(tools)).toEqual([]);
  });

  it('classifies the two session writes by the inverse test', () => {
    // onehome_set_active_session only moves the process-local active pointer,
    // and calling it again with the previous session_id restores it.
    // onehome_set_auth ADDS a session to the registry and nothing in this tool
    // set removes one; the extra session changes `~MLS` routing (and can make
    // a two-shares-in-one-MLS request error), so it stays destructive.
    expect(names((a) => a.readOnlyHint === false)).toEqual([
      'onehome_set_active_session',
      'onehome_set_auth',
    ]);
    expect(names((a) => a.readOnlyHint === false && a.destructiveHint === true)).toEqual([
      'onehome_set_auth',
    ]);
  });

  it('marks only the process-local tools closed-world', () => {
    expect(names((a) => a.openWorldHint === false)).toEqual([
      'onehome_calculate_affordability',
      'onehome_calculate_mortgage',
      'onehome_get_session_context',
      'onehome_set_active_session',
    ]);
  });
});
