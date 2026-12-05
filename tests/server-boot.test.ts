import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

// With no credential the server boots in fetchproxy-capture mode, which loads
// (or mints) a bridge identity. Point it at a throwaway dir so the suite never
// touches the real ~/.fetchproxy.
const scratch = mkdtempSync(join(tmpdir(), 'onehome-boot-'));

defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 20,
  mustInclude: ['onehome_healthcheck', 'onehome_get_saved_search_with_listings'],
  blankEnv: ['ONEHOME_TOKEN', 'ONEHOME_MAGIC_LINK'],
  env: { HOME: scratch, FETCHPROXY_IDENTITY_DIR: join(scratch, 'identity') },
  // The npm bin IS the bundle (package.json#bin → dist/bundle.js).
  bin: 'dist/bundle.js',
});
