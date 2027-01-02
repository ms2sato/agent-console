import { createHmac, timingSafeEqual } from 'node:crypto';
import type { InboundEventType, InboundSystemEvent } from '@agent-console/shared';
import * as v from 'valibot';
import { createLogger } from '../../lib/logger.js';
import { serverConfig } from '../../lib/server-config.js';
import { classifyGitHubAuthor, isInsiderWorkflowRun, safeLogin } from './github-author-relation.js';
import type { ServiceParser } from './service-parser.js';

const logger = createLogger('github-service-parser');

const RepositorySchema = v.object({
  full_name: v.string(),
  private: v.nullish(v.boolean()),
});

// Who wrote a payload object's text. Optional throughout: a missing field must
// not fail the parse, it makes the author an outsider.
const authorEntries = {
  author_association: v.nullish(v.string()),
  user: v.nullish(v.object({
    login: v.nullish(v.string()),
    type: v.nullish(v.string()),
  })),
};

const HeadRepositorySchema = v.nullish(v.object({
  full_name: v.nullish(v.string()),
}));

const HeadRefSchema = v.nullish(v.object({
  ref: v.nullish(v.string()),
}));

const WorkflowRunPayloadSchema = v.object({
  action: v.literal('completed'),
  workflow_run: v.object({
    conclusion: v.string(),
    name: v.string(),
    html_url: v.nullish(v.string()),
    head_branch: v.nullish(v.string()),
    head_sha: v.nullish(v.string()),
    updated_at: v.nullish(v.string()),
    head_repository: HeadRepositorySchema,
  }),
  repository: RepositorySchema,
});

const IssueClosedPayloadSchema = v.object({
  action: v.literal('closed'),
  issue: v.object({
    number: v.number(),
    title: v.string(),
    html_url: v.nullish(v.string()),
    updated_at: v.nullish(v.string()),
    ...authorEntries,
  }),
  repository: RepositorySchema,
});

const IssueOpenedPayloadSchema = v.object({
  action: v.literal('opened'),
  issue: v.object({
    number: v.number(),
    title: v.string(),
    html_url: v.nullish(v.string()),
    updated_at: v.nullish(v.string()),
    labels: v.array(v.object({ name: v.string() })),
    ...authorEntries,
  }),
  repository: RepositorySchema,
});

const IssueLabeledPayloadSchema = v.object({
  action: v.literal('labeled'),
  label: v.object({ name: v.string() }),
  issue: v.object({
    number: v.number(),
    title: v.string(),
    html_url: v.nullish(v.string()),
    updated_at: v.nullish(v.string()),
    ...authorEntries,
  }),
  repository: RepositorySchema,
});

const PullRequestMergedPayloadSchema = v.object({
  action: v.literal('closed'),
  pull_request: v.object({
    merged: v.literal(true),
    number: v.number(),
    title: v.string(),
    html_url: v.nullish(v.string()),
    head: HeadRefSchema,
    merged_at: v.nullish(v.string()),
    ...authorEntries,
  }),
  repository: RepositorySchema,
});

const ReviewCommentPayloadSchema = v.object({
  action: v.literal('created'),
  comment: v.object({
    body: v.string(),
    path: v.nullish(v.string()),
    line: v.nullish(v.number()),
    original_line: v.nullish(v.number()),
    html_url: v.nullish(v.string()),
    created_at: v.nullish(v.string()),
    ...authorEntries,
  }),
  pull_request: v.object({
    number: v.number(),
    head: HeadRefSchema,
    ...authorEntries,
  }),
  repository: RepositorySchema,
});

const PullRequestReviewPayloadSchema = v.object({
  action: v.literal('submitted'),
  review: v.object({
    state: v.literal('changes_requested'),
    ...authorEntries,
    html_url: v.nullish(v.string()),
  }),
  pull_request: v.object({
    number: v.number(),
    head: HeadRefSchema,
  }),
  repository: RepositorySchema,
});

const IssueCommentPayloadSchema = v.object({
  action: v.literal('created'),
  issue: v.object({
    number: v.number(),
    pull_request: v.object({}),
    html_url: v.nullish(v.string()),
  }),
  comment: v.object({
    body: v.string(),
    html_url: v.nullish(v.string()),
    created_at: v.nullish(v.string()),
    ...authorEntries,
  }),
  repository: RepositorySchema,
});

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

const NOT_A_MEMBER = 'author is not a repository member';

const WORKFLOW_CONCLUSIONS: ReadonlySet<string> = new Set([
  'success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure',
]);

function isInsiderAuthor(
  author: { author_association?: string | null; user?: { type?: string | null } | null },
  repository: { private?: boolean | null },
): boolean {
  return classifyGitHubAuthor({
    association: author.author_association,
    userType: author.user?.type,
    repositoryPrivate: repository.private,
  }) === 'insider';
}

const WorkflowRunRelationSchema = v.object({
  repository: RepositorySchema,
  workflow_run: v.object({ head_repository: HeadRepositorySchema }),
});

/**
 * {@link isInsiderWorkflowRun} read from a raw `workflow_run` payload, for a
 * consumer that rebuilds the summary after parsing. An unreadable payload is an
 * outsider's.
 */
export function isInsiderWorkflowRunPayload(payload: unknown): boolean {
  const result = v.safeParse(WorkflowRunRelationSchema, payload);
  if (!result.success) return false;

  const { repository, workflow_run: workflowRun } = result.output;
  return isInsiderWorkflowRun({
    repositoryPrivate: repository.private,
    headRepositoryFullName: workflowRun.head_repository?.full_name,
    repositoryFullName: repository.full_name,
  });
}

/** `login` is the title's author, not whoever performed the action. */
function titleWithheld(login: string | null | undefined): string {
  return `(title withheld: author ${safeLogin(login)} is not a repository member)`;
}

function issueSummary(
  issue: {
    number: number;
    title: string;
    author_association?: string | null;
    user?: { login?: string | null; type?: string | null } | null;
  },
  repository: { private?: boolean | null },
  insiderHead: string,
  outsiderHead: string,
): string {
  return isInsiderAuthor(issue, repository)
    ? `Issue #${issue.number} ${insiderHead}: ${issue.title}`
    : `Issue #${issue.number} ${outsiderHead} ${titleWithheld(issue.user?.login)}`;
}

export class GitHubServiceParser implements ServiceParser {
  readonly serviceId = 'github';

  constructor(private webhookSecret: string = serverConfig.GITHUB_WEBHOOK_SECRET) {}

  async authenticate(payload: string, headers: Headers): Promise<boolean> {
    if (!this.webhookSecret) {
      logger.warn('GitHub webhook secret not configured');
      return false;
    }

    const signature = headers.get('x-hub-signature-256');
    if (!signature) {
      return false;
    }

    const expected = `sha256=${createHmac('sha256', this.webhookSecret)
      .update(payload)
      .digest('hex')}`;

    const signatureBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);

    if (signatureBuffer.length !== expectedBuffer.length) {
      return false;
    }

    return timingSafeEqual(signatureBuffer, expectedBuffer);
  }

  async parse(payload: string, headers: Headers): Promise<InboundSystemEvent | null> {
    let body: unknown;
    try {
      body = JSON.parse(payload);
    } catch (error) {
      logger.warn({ err: error }, 'Failed to parse GitHub webhook JSON');
      return null;
    }

    const githubEvent = headers.get('x-github-event');
    if (!githubEvent) {
      return null;
    }

    switch (githubEvent) {
      case 'workflow_run':
        return this.parseWorkflowRun(body);
      case 'issues':
        return this.parseIssue(body);
      case 'pull_request':
        return this.parsePullRequest(body);
      case 'pull_request_review_comment':
        return this.parsePullRequestReviewComment(body);
      case 'pull_request_review':
        return this.parsePullRequestReview(body);
      case 'issue_comment':
        return this.parseIssueComment(body);
      default:
        return null;
    }
  }

  private parseWorkflowRun(body: unknown): InboundSystemEvent | null {
    const result = v.safeParse(WorkflowRunPayloadSchema, body);
    if (!result.success) {
      logger.debug({ issues: result.issues }, 'workflow_run payload did not match expected schema');
      return null;
    }

    const { workflow_run: workflowRun, repository } = result.output;
    const eventType: InboundEventType = workflowRun.conclusion === 'success' ? 'ci:completed' : 'ci:failed';
    const conclusion = WORKFLOW_CONCLUSIONS.has(workflowRun.conclusion) ? workflowRun.conclusion : 'unknown';
    const summary = isInsiderWorkflowRun({
      repositoryPrivate: repository.private,
      headRepositoryFullName: workflowRun.head_repository?.full_name,
      repositoryFullName: repository.full_name,
    })
      ? `${workflowRun.name} ${conclusion}`
      : `CI run ${conclusion}`;

    return {
      type: eventType,
      source: 'github',
      timestamp: workflowRun.updated_at ?? new Date().toISOString(),
      metadata: {
        repositoryName: repository.full_name,
        branch: workflowRun.head_branch ?? undefined,
        url: workflowRun.html_url ?? undefined,
        commitSha: workflowRun.head_sha ?? undefined,
      },
      payload: body,
      summary,
    };
  }

  /**
   * Dispatch on `issues` webhook `action`. Every other event type in this
   * parser (`workflow_run`, `pull_request`, ...) is emitted unconditionally
   * whenever the payload shape matches -- this parser never looks at
   * registered repositories or trigger-label configuration, because
   * matching a webhook's `repository.full_name` against a locally
   * registered repository requires an expensive async git-remote lookup,
   * and doing that here (to gate emission) plus again in `resolveTargets`
   * (to resolve the designated Orchestrator) would duplicate the org/repo
   * matching algorithm. That matching happens exactly once, in
   * `resolveTargets`.
   */
  private parseIssue(body: unknown): InboundSystemEvent | null {
    const actionResult = v.safeParse(v.object({ action: v.string() }), body);
    if (!actionResult.success) {
      logger.debug({ issues: actionResult.issues }, 'issues payload missing a recognizable action');
      return null;
    }

    switch (actionResult.output.action) {
      case 'closed':
        return this.parseIssueClosed(body);
      case 'opened':
        return this.parseIssueOpened(body);
      case 'labeled':
        return this.parseIssueLabeled(body);
      default:
        return null;
    }
  }

  private parseIssueClosed(body: unknown): InboundSystemEvent | null {
    const result = v.safeParse(IssueClosedPayloadSchema, body);
    if (!result.success) {
      logger.debug({ issues: result.issues }, 'issues payload did not match expected schema');
      return null;
    }

    const { issue, repository } = result.output;

    return {
      type: 'issue:closed',
      source: 'github',
      timestamp: issue.updated_at ?? new Date().toISOString(),
      metadata: {
        repositoryName: repository.full_name,
        url: issue.html_url ?? undefined,
      },
      payload: body,
      summary: issueSummary(issue, repository, 'closed', 'closed'),
    };
  }

  private parseIssueOpened(body: unknown): InboundSystemEvent | null {
    const result = v.safeParse(IssueOpenedPayloadSchema, body);
    if (!result.success) {
      logger.debug({ issues: result.issues }, 'issues (opened) payload did not match expected schema');
      return null;
    }

    const { issue, repository } = result.output;

    // Structural check only: "was any label present at creation" -- NOT
    // "does it match anyone's configured trigger labels". That match
    // happens once, in resolveTargets, against event.metadata.labels below.
    if (issue.labels.length === 0) {
      return null;
    }

    const labelNames = issue.labels.map((l) => l.name);

    return {
      type: 'issue:labeled',
      source: 'github',
      timestamp: issue.updated_at ?? new Date().toISOString(),
      metadata: {
        repositoryName: repository.full_name,
        url: issue.html_url ?? undefined,
        labels: labelNames,
      },
      payload: body,
      summary: issueSummary(
        issue,
        repository,
        `opened with label '${truncate(labelNames[0], 100)}'`,
        `labeled '${truncate(labelNames[0], 100)}'`,
      ),
    };
  }

  private parseIssueLabeled(body: unknown): InboundSystemEvent | null {
    const result = v.safeParse(IssueLabeledPayloadSchema, body);
    if (!result.success) {
      logger.debug({ issues: result.issues }, 'issues (labeled) payload did not match expected schema');
      return null;
    }

    const { label, issue, repository } = result.output;
    const head = `labeled '${truncate(label.name, 100)}'`;

    return {
      type: 'issue:labeled',
      source: 'github',
      timestamp: issue.updated_at ?? new Date().toISOString(),
      metadata: {
        repositoryName: repository.full_name,
        url: issue.html_url ?? undefined,
        // The ADDED label only -- never issue.labels[] (the issue's full
        // current set).
        labels: [label.name],
      },
      payload: body,
      summary: issueSummary(issue, repository, head, head),
    };
  }

  private parsePullRequest(body: unknown): InboundSystemEvent | null {
    const result = v.safeParse(PullRequestMergedPayloadSchema, body);
    if (!result.success) {
      logger.debug({ issues: result.issues }, 'pull_request payload did not match expected schema');
      return null;
    }

    const { pull_request: pr, repository } = result.output;

    return {
      type: 'pr:merged',
      source: 'github',
      timestamp: pr.merged_at ?? new Date().toISOString(),
      metadata: {
        repositoryName: repository.full_name,
        branch: pr.head?.ref ?? undefined,
        url: pr.html_url ?? undefined,
      },
      payload: body,
      summary: isInsiderAuthor(pr, repository)
        ? `PR #${pr.number} merged: ${pr.title}`
        : `PR #${pr.number} merged ${titleWithheld(pr.user?.login)}`,
    };
  }

  private parsePullRequestReviewComment(body: unknown): InboundSystemEvent | null {
    const result = v.safeParse(ReviewCommentPayloadSchema, body);
    if (!result.success) {
      logger.debug({ issues: result.issues }, 'pull_request_review_comment payload did not match expected schema');
      return null;
    }

    const { comment, pull_request: pr, repository } = result.output;
    const line = comment.line ?? comment.original_line ?? null;
    // The path is the PR author's text; the body is the commenter's.
    const summary = buildReviewCommentSummary({
      prNumber: pr.number,
      login: safeLogin(comment.user?.login),
      path: isInsiderAuthor(pr, repository) ? (comment.path ?? null) : null,
      line,
      body: isInsiderAuthor(comment, repository) ? comment.body : null,
    });

    return {
      type: 'pr:review_comment',
      source: 'github',
      timestamp: comment.created_at ?? new Date().toISOString(),
      metadata: {
        repositoryName: repository.full_name,
        branch: pr.head?.ref ?? undefined,
        url: comment.html_url ?? undefined,
      },
      payload: body,
      summary,
    };
  }

  private parsePullRequestReview(body: unknown): InboundSystemEvent | null {
    const result = v.safeParse(PullRequestReviewPayloadSchema, body);
    if (!result.success) {
      logger.debug({ issues: result.issues }, 'pull_request_review payload did not match expected schema');
      return null;
    }

    const { review, pull_request: pr, repository } = result.output;
    const line = `Changes requested on PR #${pr.number} by ${safeLogin(review.user?.login)}`;

    return {
      type: 'pr:changes_requested',
      source: 'github',
      timestamp: new Date().toISOString(),
      metadata: {
        repositoryName: repository.full_name,
        branch: pr.head?.ref ?? undefined,
        url: review.html_url ?? undefined,
      },
      payload: body,
      summary: isInsiderAuthor(review, repository) ? line : `${line} (${NOT_A_MEMBER})`,
    };
  }

  private parseIssueComment(body: unknown): InboundSystemEvent | null {
    const result = v.safeParse(IssueCommentPayloadSchema, body);
    if (!result.success) {
      logger.debug({ issues: result.issues }, 'issue_comment payload did not match expected schema');
      return null;
    }

    const { issue, comment, repository } = result.output;
    const line = `Comment on PR #${issue.number} by ${safeLogin(comment.user?.login)}`;

    return {
      type: 'pr:comment',
      source: 'github',
      timestamp: comment.created_at ?? new Date().toISOString(),
      metadata: {
        repositoryName: repository.full_name,
        url: comment.html_url ?? undefined,
      },
      payload: body,
      summary: isInsiderAuthor(comment, repository)
        ? `${line}: ${truncate(comment.body, 200)}`
        : `${line} (body withheld: ${NOT_A_MEMBER})`,
    };
  }
}

/** `path` and `body` are null when their author is not a member of the repository. */
function buildReviewCommentSummary(comment: {
  prNumber: number;
  login: string;
  path: string | null;
  line: number | null;
  body: string | null;
}): string {
  const { prNumber, login, path, line, body } = comment;
  let result = `Review comment on PR #${prNumber} by ${login}`;

  if (path) {
    const location = line != null ? `${truncate(path, 200)}:${line}` : truncate(path, 200);
    result += ` (${location})`;
  }

  return body === null ? `${result} (body withheld: ${NOT_A_MEMBER})` : `${result}: ${truncate(body, 200)}`;
}
