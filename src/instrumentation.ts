// ─── Neon Arcade · Startup security checks ────────────────────────────────────
// Next.js calls register() once when the server process boots. We validate
// critical environment configuration and emit structured diagnostics without
// breaking `next build`.

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const { validateSecurityEnv, isProduction } = await import('./lib/security/config');
  const { securityLog } = await import('./lib/security/logging/security-logger');

  const result = validateSecurityEnv();
  for (const warning of result.warnings) {
    securityLog('warn', 'security.env_warning', { message: warning });
  }
  for (const error of result.errors) {
    securityLog('error', 'security.env_error', { message: error });
  }

  const isBuildPhase = process.env.NEXT_PHASE === 'phase-production-build';
  if (!result.ok && isProduction() && !isBuildPhase && process.env.SECURITY_FAIL_FAST === 'true') {
    throw new Error(`Insecure production configuration: ${result.errors.join(' ')}`);
  }
}
