import { describe, it, expect } from 'vitest'
import { buildApp } from './app.js'

describe('app smoke', () => {
  it('GET /health', async () => {
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/health' })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.ok).toBe(true)
    await app.close()
  })

  it('rejects employee login without body', async () => {
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/employee/login',
      payload: {},
    })
    expect(res.statusCode).toBe(400)
    await app.close()
  })
})
