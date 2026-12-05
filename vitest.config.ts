import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest';

export default defineFleetConfig({
  test: { coverage: { provider: 'v8', reporter: ['text', 'html'] } },
});
