import type { SessionValidationIssue } from '../types/session.js';

// A Record so that a new issue type cannot be added without deciding here.
const ALLOWS_FORCE_DELETE: Record<SessionValidationIssue['type'], boolean> = {
  directory_not_found: true,
  not_git_repository: true,
  branch_not_found: false,
};

/** Whether the findings make a session eligible for force-delete. */
export function allowsForceDelete(issues: ReadonlyArray<Pick<SessionValidationIssue, 'type'>>): boolean {
  return issues.some((issue) => ALLOWS_FORCE_DELETE[issue.type]);
}
