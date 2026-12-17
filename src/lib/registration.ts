import { env } from '../config.js'

export function registrationAllowed(): boolean {
  return env.PUBLIC_REGISTRATION || (env.NODE_ENV === 'development' && env.DEV_REGISTRATION)
}