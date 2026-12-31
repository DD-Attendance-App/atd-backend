const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** True when the immediate hop is local Nginx (Oracle) — not a public client spoofing X-Forwarded-For. */
export function isTrustedLoopbackProxyHop(address: string): boolean {
  return LOOPBACK.has(address)
}

/**
 * Trust X-Forwarded-For only from loopback reverse proxies (same-host Nginx).
 * Direct clients and Render-style edges keep socket IP — avoids blind trustProxy=true.
 */
export function loopbackOnlyTrustProxy(address: string): boolean {
  return isTrustedLoopbackProxyHop(address)
}

export function resolveTrustProxy(
  trustLoopbackProxy: boolean,
): boolean | typeof loopbackOnlyTrustProxy {
  return trustLoopbackProxy ? loopbackOnlyTrustProxy : false
}