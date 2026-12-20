import { request as httpReq, type IncomingMessage } from 'node:http';
import { request as httpsReq } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { ErrorCode } from '@shared/errors.js';
import { AppError } from '../errors.js';

/**
 * SSRF protection for provider endpoints (INV-19).
 *
 * Validation runs (1) when provider config is loaded/edited and (2) at every
 * outbound request: the hostname is resolved via DNS at request time, every
 * resolved address is checked against the policy, and the connection is
 * pinned to a checked address so a rebinding attacker cannot swap in a
 * different one mid-flight. Redirects are never followed.
 */

export interface ProviderUrlPolicy {
  /** Allow loopback/RFC1918 hosts (default true: local llama.cpp is the
   * primary deployment). Link-local and cloud metadata are blocked even
   * when this is true. */
  allowPrivateHosts: boolean;
  /** Optional hostname allowlist (lowercased exact match). */
  hostAllowlist: string[] | null;
}

/** Injectable DNS resolver for tests (DNS rebinding). */
export type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

export const defaultResolver: Resolver = async (hostname) => {
  const results = await lookup(hostname, { all: true });
  return results.map((r) => ({ address: r.address, family: r.family }));
};

const ALWAYS_BLOCK_HOSTNAMES = new Set(['metadata.google.internal', 'metadata.goog']);

/** IPv4 ranges always blocked: link-local (incl. 169.254.169.254 metadata). */
const V4_LINK_LOCAL = ipRange('169.254.0.0', 16);
/** Carrier-grade NAT (incl. Alibaba metadata 100.100.100.100). */
const V4_CGNAT = ipRange('100.64.0.0', 10);
const V4_LOOPBACK = ipRange('127.0.0.0', 8);
const V4_RFC1918 = [ipRange('10.0.0.0', 8), ipRange('172.16.0.0', 12), ipRange('192.168.0.0', 16)];

function ipRange(cidrBase: string, prefixBits: number): (ip: string) => boolean {
  const baseLong = ipToLong(cidrBase);
  const base = baseLong === null ? 0 : baseLong >>> 0;
  const size = 2 ** (32 - prefixBits);
  const mask = (size - 1) >>> 0;
  return (ip: string) => {
    const v = ipToLong(ip);
    if (v === null) return false;
    // >>> 0 keeps the masked value unsigned for comparison.
    return (v & ~mask) >>> 0 === base;
  };
}

function ipToLong(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let v = 0;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    v = v * 256 + n;
  }
  return v;
}

function isV6(ip: string): boolean {
  return ip.includes(':');
}

/**
 * Policy check for a single resolved IP address. Link-local and cloud
 * metadata ranges are ALWAYS blocked; loopback/private/unique-local are
 * blocked when the deployment disallows private provider hosts.
 */
export function isAddressAllowed(ip: string, policy: ProviderUrlPolicy): boolean {
  if (V4_LINK_LOCAL(ip) || V4_CGNAT(ip)) return false;
  if (isV6(ip)) {
    const lower = ip.toLowerCase();
    // IPv6 link-local fe80::/10 (fe8*, fe9*, fea*, feb*) is always blocked.
    if (/^fe[89ab]/.test(lower)) return false;
    if (lower === '::1') return policy.allowPrivateHosts;
    // GCP IPv6 metadata is always blocked.
    if (lower.startsWith('fd00:ec2:')) return false;
    // Unique-local fc00::/7 is private.
    if (/^f[cd]/.test(lower)) return policy.allowPrivateHosts;
    return true;
  }
  if (V4_LOOPBACK(ip)) return policy.allowPrivateHosts;
  if (V4_RFC1918.some((inRange) => inRange(ip))) return policy.allowPrivateHosts;
  if (ip === '0.0.0.0') return false;
  return true;
}

/**
 * URL-string-level validation, run at config load/edit time: scheme
 * allowlist, no credentials, no fragments, host present, optional hostname
 * allowlist. (DNS-level checks run again at request time.)
 */
export function validateProviderUrl(raw: string, policy: ProviderUrlPolicy): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(ErrorCode.ENDPOINT_NOT_ALLOWED, 'Provider endpoint is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError(ErrorCode.ENDPOINT_NOT_ALLOWED, 'Provider endpoint must use http or https');
  }
  if (url.username !== '' || url.password !== '') {
    throw new AppError(
      ErrorCode.ENDPOINT_NOT_ALLOWED,
      'Provider endpoint must not embed credentials',
    );
  }
  if (url.hash !== '') {
    throw new AppError(
      ErrorCode.ENDPOINT_NOT_ALLOWED,
      'Provider endpoint must not contain a fragment',
    );
  }
  const hostname = url.hostname.toLowerCase();
  if (hostname.length === 0) {
    throw new AppError(ErrorCode.ENDPOINT_NOT_ALLOWED, 'Provider endpoint has no host');
  }
  if (ALWAYS_BLOCK_HOSTNAMES.has(hostname)) {
    throw new AppError(ErrorCode.ENDPOINT_NOT_ALLOWED, 'Provider endpoint host is not allowed');
  }
  if (policy.hostAllowlist && !policy.hostAllowlist.includes(hostname)) {
    throw new AppError(
      ErrorCode.ENDPOINT_NOT_ALLOWED,
      'Provider endpoint host is not on the allowlist',
    );
  }
  // An IP literal is checked against the address policy immediately.
  if (isIP(hostname) !== 0 && !isAddressAllowed(hostname, policy)) {
    throw new AppError(ErrorCode.ENDPOINT_NOT_ALLOWED, 'Provider endpoint address is not allowed');
  }
  return url;
}

export interface PinnedRequestInit {
  method: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface PinnedResponse {
  status: number;
  headers: IncomingMessage['headers'];
  /** The raw response stream. Never follows redirects. */
  stream: IncomingMessage;
}

/**
 * Outbound provider request with request-time SSRF validation (INV-19):
 * resolve → check every address → connect pinned to a checked address.
 * Redirects (3xx) are returned as-is; callers treat them as errors.
 */
export async function pinnedRequest(
  rawUrl: string,
  init: PinnedRequestInit,
  policy: ProviderUrlPolicy,
  resolver: Resolver = defaultResolver,
): Promise<PinnedResponse> {
  const url = validateProviderUrl(rawUrl, policy);
  const hostname = url.hostname.toLowerCase();

  let addresses: { address: string; family: number }[];
  try {
    addresses = await resolver(hostname);
  } catch {
    throw new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider host could not be resolved');
  }
  if (addresses.length === 0) {
    throw new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider host could not be resolved');
  }
  // EVERY resolved address must pass the policy: a single blocked sibling
  // (round-robin DNS to an internal range) rejects the request.
  for (const { address } of addresses) {
    if (!isAddressAllowed(address, policy)) {
      throw new AppError(
        ErrorCode.ENDPOINT_NOT_ALLOWED,
        'Provider endpoint address is not allowed',
      );
    }
  }
  const pinned = addresses[0];
  if (!pinned) {
    throw new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider host could not be resolved');
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  const doRequest = url.protocol === 'https:' ? httpsReq : httpReq;
  const pathAndQuery = `${url.pathname}${url.search}`;

  return new Promise<PinnedResponse>((resolve, reject) => {
    const req = doRequest(
      {
        // Pin the connection to the checked address…
        host: pinned.address,
        port,
        method: init.method,
        path: pathAndQuery,
        headers: {
          ...(init.headers ?? {}),
          // …while presenting the original hostname to the origin.
          Host: url.host,
        },
        // TLS SNI + certificate check stay on the real hostname.
        ...(url.protocol === 'https:' ? { servername: hostname } : {}),
      },
      (res: IncomingMessage) => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, stream: res });
      },
    );
    req.on('error', () => {
      if (init.signal?.aborted) {
        reject(new AppError(ErrorCode.PROVIDER_TIMEOUT, 'Provider request aborted'));
        return;
      }
      reject(new AppError(ErrorCode.PROVIDER_UNAVAILABLE, 'Provider endpoint unreachable'));
    });
    if (init.signal) {
      init.signal.addEventListener(
        'abort',
        () => {
          req.destroy();
          reject(new AppError(ErrorCode.PROVIDER_TIMEOUT, 'Provider request aborted'));
        },
        { once: true },
      );
    }
    if (init.body !== undefined) req.write(init.body);
    req.end();
  });
}
