import { join } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  checkManifestRoster,
  checkPackaging,
  checkReleaseFiles,
  listRegisteredTools,
  versionSyncTest,
} from '@chrischall/mcp-utils/test';
import { OneHomeClient } from '../src/client.js';
import { TOOL_REGISTRARS } from '../src/tools/register-all.js';
import { FakeTransport } from './helpers.js';

const root = join(import.meta.dirname, '..');

describe('packaging', () => {
  it('package.json, plugin.json, .mcp.json, server.json and manifest.json meet the publish invariants', () => {
    expect(checkPackaging({ root })).toEqual([]);
  });

  it('every version-bearing file is release-please managed and in step', () => {
    expect(checkReleaseFiles({ root, versionFiles: ['src/index.ts'] })).toEqual([]);
  });

  it('the release-please-marked VERSION literal matches package.json', () => {
    expect(versionSyncTest({ srcDir: join(root, 'src'), pkgPath: join(root, 'package.json') })).toEqual([]);
  });

  it('manifest.json lists exactly the tools the server registers (fleet-audit#618)', async () => {
    const client = new OneHomeClient({ transport: new FakeTransport() });
    const registered = await listRegisteredTools(TOOL_REGISTRARS.map((r) => (server) => r(server, client)));
    expect(checkManifestRoster({ root, registered })).toEqual([]);
  });
});
