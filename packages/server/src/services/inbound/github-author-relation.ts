/**
 * Whether the author of text in a GitHub webhook payload is handled as a member
 * of the repository. Specified in docs/design/integration-inbound.md, "GitHub
 * notices: author relation". A missing or unknown value never makes an insider.
 */
export type GitHubAuthorRelation = 'insider' | 'outsider';

const INSIDER_ASSOCIATIONS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** GitHub logins, with the `[bot]` suffix apps carry. */
const LOGIN_PATTERN = /^[A-Za-z0-9-]{1,39}(\[bot\])?$/;

export function classifyGitHubAuthor(author: {
  association: string | null | undefined;
  userType: string | null | undefined;
  repositoryPrivate: boolean | null | undefined;
}): GitHubAuthorRelation {
  const isInsider =
    author.repositoryPrivate === true ||
    INSIDER_ASSOCIATIONS.has(author.association ?? '') ||
    author.userType === 'Bot';
  return isInsider ? 'insider' : 'outsider';
}

/** A run is an insider's when the repository is private or the run's head is the repository itself. */
export function isInsiderWorkflowRun(run: {
  repositoryPrivate: boolean | null | undefined;
  headRepositoryFullName: string | null | undefined;
  repositoryFullName: string;
}): boolean {
  return run.repositoryPrivate === true || run.headRepositoryFullName === run.repositoryFullName;
}

/** The login when it has the shape of a GitHub login, otherwise `unknown`. */
export function safeLogin(login: string | null | undefined): string {
  return login && LOGIN_PATTERN.test(login) ? login : 'unknown';
}
