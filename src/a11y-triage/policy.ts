import type { ApproversFile, TriageConfigFile } from './config.js';

/**
 * Approval policy enforcement (S3.4).
 *
 * Two-person rule for critical and serious dismissals, one SME for moderate and minor.
 * Enforced here in code, not only in the runbook, and exercised by a negative test.
 */

export type Role = 'sme' | 'program' | string;

export function rolesOf(id: string, approvers: ApproversFile): Role[] {
  const match = approvers.approvers.find((a) => a.id.toLowerCase() === id.toLowerCase());
  return match ? match.roles : [];
}

export function requiredRoles(severity: string, policy: TriageConfigFile['governance']['policy']): Role[] {
  // Unknown severity is treated as the strictest tier. A missing severity must never be
  // the cheap path to a one-signature dismissal.
  const entry = policy[severity] ?? policy.critical;
  return entry ? entry.requiredRoles : ['sme', 'program'];
}

export interface ApprovalCheck {
  ok: boolean;
  problems: string[];
  satisfiedRoles: Role[];
  missingRoles: Role[];
}

export function checkApproval(
  approvedBy: string[],
  severity: string,
  approvers: ApproversFile,
  policy: TriageConfigFile['governance']['policy']
): ApprovalCheck {
  const problems: string[] = [];
  const needed = requiredRoles(severity, policy);

  if (!approvedBy.length) {
    return { ok: false, problems: ['approvedBy is empty'], satisfiedRoles: [], missingRoles: needed };
  }

  const satisfied = new Set<Role>();
  const seen = new Set<string>();

  for (const id of approvedBy) {
    const key = id.toLowerCase();
    if (seen.has(key)) {
      problems.push(`approver "${id}" is listed more than once; duplicates do not satisfy a two-person rule`);
      continue;
    }
    seen.add(key);

    const roles = rolesOf(id, approvers);
    if (!roles.length) {
      problems.push(`approver "${id}" is not listed in a11y/approvers.json`);
      continue;
    }
    for (const r of roles) satisfied.add(r);
  }

  const missing = needed.filter((r) => !satisfied.has(r));
  for (const r of missing) {
    problems.push(`severity "${severity}" requires an approver holding the "${r}" role`);
  }

  // Distinct-person check: two required roles must be held by two different people.
  if (needed.length > 1 && seen.size < 2) {
    problems.push(
      `severity "${severity}" requires ${needed.length} distinct approvers (${needed.join(' + ')}); only ${seen.size} supplied`
    );
  }

  return { ok: problems.length === 0, problems, satisfiedRoles: Array.from(satisfied), missingRoles: missing };
}
