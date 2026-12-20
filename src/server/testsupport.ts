/**
 * Shared composition helpers for server tests (Phase 5+): provider instances
 * with the permissive test policy and a real ProviderRegistry backed by a
 * temp data root.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config.js';
import type { Logger } from './logger.js';
import { ProviderRegistry, type ProviderConfig } from './providers/registry.js';
import { LlamaCppProvider } from './providers/llamacpp.js';
import type { ProviderUrlPolicy } from './providers/ssrf.js';

/** Private hosts allowed (mock providers listen on 127.0.0.1). */
export const TEST_POLICY: ProviderUrlPolicy = { allowPrivateHosts: true, hostAllowlist: null };

export function testProvider(
  baseUrl: string,
  opts: { apiKey?: string; timeoutMs?: number } = {},
): LlamaCppProvider {
  return new LlamaCppProvider({
    baseUrl,
    apiKey: opts.apiKey,
    timeoutMs: opts.timeoutMs ?? 2000,
    policy: TEST_POLICY,
  });
}

/** Writes providers.json under root/_system and loads a real registry. */
export async function testRegistry(
  root: string,
  config: Config,
  logger: Logger,
  providers: ProviderConfig[],
): Promise<ProviderRegistry> {
  await mkdir(join(root, '_system'), { recursive: true });
  await writeFile(
    join(root, '_system', 'providers.json'),
    JSON.stringify({ providers }, null, 2),
    'utf8',
  );
  const registry = new ProviderRegistry({ dataRoot: root, config, logger });
  await registry.load();
  return registry;
}

export function mockProviderConfig(
  id: string,
  baseUrl: string,
  extra: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id,
    name: id,
    kind: 'openai-compatible',
    baseUrl,
    ...extra,
  };
}
