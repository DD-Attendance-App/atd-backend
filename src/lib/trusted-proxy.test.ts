import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { isTrustedLoopbackProxyHop, loopbackOnlyTrustProxy } from './trusted-proxy.js'

const trustLoopback = loopbackOnlyTrustProxy

describe('trusted-proxy', () => {
  it('recognizes loopback proxy hops only', () => {
    expect(isTrustedLoopbackProxyHop('127.0.0.1')).toBe(true)
    expect(isTrustedLoopbackProxyHop('::1')).toBe(true)
    expect(isTrustedLoopbackProxyHop('::ffff:127.0.0.1')).toBe(true)
    expect(isTrustedLoopbackProxyHop('203.0.113.50')).toBe(false)
    expect(isTrustedLoopbackProxyHop('8.8.8.8')).toBe(false)
  })

  it('uses distinct client IPs via X-Forwarded-For when the proxy is loopback', async () => {
    const app = Fastify({ trustProxy: trustLoopback })
    app.get('/who', async (req) => ({ ip: req.ip }))
    await app.ready()

    const a = await app.inject({
      method: 'GET',
      url: '/who',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.10' },
    })
    const b = await app.inject({
      method: 'GET',
      url: '/who',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.11' },
    })

    expect(a.json().ip).toBe('198.51.100.10')
    expect(b.json().ip).toBe('198.51.100.11')
    await app.close()
  })

  it('ignores spoofed X-Forwarded-For from non-loopback clients', async () => {
    const app = Fastify({ trustProxy: trustLoopback })
    app.get('/who', async (req) => ({ ip: req.ip }))
    await app.ready()

    const res = await app.inject({
      method: 'GET',
      url: '/who',
      remoteAddress: '203.0.113.50',
      headers: { 'x-forwarded-for': '1.2.3.4' },
    })

    expect(res.json().ip).toBe('203.0.113.50')
    await app.close()
  })

  it('does not trust X-Forwarded-For when trustProxy is disabled', async () => {
    const app = Fastify({ trustProxy: false })
    app.get('/who', async (req) => ({ ip: req.ip }))
    await app.ready()

    const res = await app.inject({
      method: 'GET',
      url: '/who',
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.10' },
    })

    expect(res.json().ip).toBe('127.0.0.1')
    await app.close()
  })
})