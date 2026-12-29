import { SignJWT, jwtVerify } from 'jose'
import { env } from '../config.js'

export type EmpTokenPayload = {
  sub: string
  typ: 'employee'
  emp_id: string
  emp_code: string
  role: 'employee'
  ver?: number
}

function secretKey() {
  return new TextEncoder().encode(env.EMP_JWT_SECRET)
}

export async function signEmpToken(input: {
  emp_id: string
  emp_code: string
  ver?: number
}): Promise<string> {
  return new SignJWT({
    typ: 'employee',
    emp_id: input.emp_id,
    emp_code: input.emp_code,
    role: 'employee',
    ...(input.ver != null ? { ver: input.ver } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(input.emp_id)
    .setIssuedAt()
    .setExpirationTime(`${env.EMP_JWT_TTL_HOURS}h`)
    .sign(secretKey())
}

export async function verifyEmpToken(token: string): Promise<EmpTokenPayload> {
  const { payload } = await jwtVerify(token, secretKey())
  if (payload.typ !== 'employee' || !payload.sub || !payload.emp_id) {
    throw new Error('Invalid employee token')
  }
  const ver = typeof payload.ver === 'number' && Number.isInteger(payload.ver) ? payload.ver : undefined
  return {
    sub: String(payload.sub),
    typ: 'employee',
    emp_id: String(payload.emp_id),
    emp_code: String(payload.emp_code ?? ''),
    role: 'employee',
    ...(ver != null ? { ver } : {}),
  }
}
