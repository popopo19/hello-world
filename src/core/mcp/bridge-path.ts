import { fileURLToPath } from 'node:url';

/** In the built app the main bundle sits beside mcp/, as in the source tree. */
export const BRIDGE = fileURLToPath(new URL('../mcp/bridge.mjs', import.meta.url));
