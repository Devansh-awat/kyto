import { readFile } from 'node:fs/promises';
import nodePath from 'node:path';
import type { SandboxContext } from '@repo/ai';
import { tool } from 'ai';
import { z } from 'zod';
import { sitesRoot } from '@/lib/sites/paths';
import { errorMessage } from '@/lib/utils/error';

// Written every hour by the host (tooling/host/push-proxies.py, OPS.md): the
// 10 best of the owner's proxy scan and 100 random ones from outside its top
// 100, never the list itself (owner's call 2026-12-23). A dotfile, which the
// sites server never serves.
const PROXY_FILE = '.proxies.json';
const SANDBOX_FILE = 'proxies.txt';
const BEST = 10;

const proxyListSchema = z.object({
  generated: z.string(),
  proxies: z.array(
    z.object({
      anonymity: z.string(),
      country: z.string(),
      latencyMs: z.number(),
      network: z.string(),
      proxy: z.string(),
    })
  ),
});

export function getProxiesTool({
  getSandboxContext,
}: {
  getSandboxContext: () => SandboxContext;
}) {
  return tool({
    description: `Get about 110 working public proxies (http, https, socks4, socks5), checked every hour, for when a site blocks or rate-limits this sandbox's address or needs a visitor from another country. Saves them all to ${SANDBOX_FILE} in the sandbox, one URL per line with the best ${BEST} first, and shows you those ${BEST}. Use one with \`curl -x <url>\`, or \`launch({ proxy: { server: '<url>' } })\` in a cloakbrowser script (one with a login, http://user:pass@host:port, needs it taken out of \`server\` and passed as \`username\` and \`password\`); expect some to be dead, so try a few. They are run by strangers, who can read and change anything not on https: if a password, key or login would go through one, say so to the person first.`,
    inputSchema: z.object({}),
    execute: async () => {
      try {
        const { generated, proxies } = proxyListSchema.parse(
          JSON.parse(
            await readFile(nodePath.join(sitesRoot(), PROXY_FILE), 'utf8')
          )
        );
        const context = getSandboxContext();
        await context.session.writeBinaryFile({
          content: new TextEncoder().encode(
            `${proxies.map(({ proxy }) => proxy).join('\n')}\n`
          ),
          path: nodePath.join(context.sessionWorkDir, SANDBOX_FILE),
        });
        return {
          best: proxies.slice(0, BEST),
          checkedAt: generated,
          count: proxies.length,
          file: SANDBOX_FILE,
          success: true,
        };
      } catch (error) {
        return {
          error: `No proxy list right now: ${errorMessage(error)}`,
          success: false,
        };
      }
    },
  });
}
