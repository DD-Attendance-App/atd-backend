// Phase 2B no longer accepts a database URL. Never infer ownership from a name.
export function requirePhase2bUrl() {
  throw new Error('External database targets disabled. Use run-isolated-audit.mjs --check or --run.')
}
export async function connectPg() { return requirePhase2bUrl() }
