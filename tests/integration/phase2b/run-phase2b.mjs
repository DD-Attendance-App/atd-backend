// The former URL-based modes allowed a schema reset on an unverified target.
console.error('Legacy Phase 2B entry point disabled. Use node tests/integration/phase2b/run-isolated-audit.mjs --check or --run. Migration verification remains separate.')
process.exitCode = 2
