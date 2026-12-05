/**
 * Context-group hints, published on each tool as `_meta.mint` (mcp-host's
 * context-groups contract, typed and built by `@chrischall/mcp-utils/mint`).
 * Inert data: a host that does not read them sees an extra `_meta` key and
 * nothing else.
 *
 * Every tool here is in the `home` group; `onehome_healthcheck` carries no
 * hint and so joins no group.
 */
import type { McpServer } from '@modelcontextprotocol/server';
import { mintMeta, withMintMeta, type MintMeta } from '@chrischall/mcp-utils/mint';

/** `_meta` for a OneHome tool. */
export const homeMeta = mintMeta('home');

/** A read that looks something up (a listing, a search, a calculation). */
export const LOOKUP_META = homeMeta('lookup');

/** What a person says when they ask what is new in their house hunt. */
export const SAVED_SEARCH_ALIASES = [
  'new listings',
  'saved homes',
  'house hunt',
  'homes for sale',
  'listings',
  'real estate',
];

/**
 * The server, with every `registerTool` call through it gaining the hint.
 * For the shared registrars in `@chrischall/realty-core` (the mortgage and
 * affordability calculators), which build their own tool config and, as of
 * realty-core 0.6.4, take no `_meta` option. Any `_meta` the registrar did
 * set is kept beside the hint.
 */
export function withToolMeta(server: McpServer, meta: MintMeta): McpServer {
  return new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === 'registerTool') {
        return (name: string, config: { _meta?: Record<string, unknown> }, cb: unknown) =>
          (target.registerTool as (...a: unknown[]) => unknown).call(
            target,
            name,
            { ...config, _meta: withMintMeta(config._meta, meta) },
            cb
          );
      }
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}
