// ─── Neon Arcade · Admin audit logger ─────────────────────────────────────────
// Records who changed what. Never log field values that could be sensitive.

import { securityLog } from './security-logger';

export type AuditEvent = {
  actorId: string;
  action: string;
  targetType?: string;
  targetId?: string;
  outcome: 'success' | 'denied' | 'failure';
  requestId?: string;
  ip?: string;
};

export function auditLog(event: AuditEvent): void {
  securityLog(event.outcome === 'success' ? 'info' : 'warn', `audit.${event.action}`, {
    actorId: event.actorId,
    targetType: event.targetType,
    targetId: event.targetId,
    outcome: event.outcome,
    requestId: event.requestId,
    ip: event.ip,
  });
}
