import { describe, expect, it } from 'bun:test';
import { GitHubServiceParser } from '../github-service-parser.js';

describe('GitHubServiceParser: issues event dispatch', () => {
  const parser = new GitHubServiceParser('secret-token');
  const issuesHeaders = new Headers({ 'x-github-event': 'issues' });

  // ---------- Regression: `closed` must remain byte-identical after the
  // `parseIssue` dispatch refactor (the real risk of this refactor is
  // "closed stops working", not "labeled doesn't work"). ----------

  it('parses issue closed events unchanged by the parseIssue dispatch refactor', async () => {
    const payload = JSON.stringify({
      action: 'closed',
      issue: {
        number: 42,
        title: 'Fix bug',
        author_association: 'MEMBER',
        html_url: 'https://example.com/issues/42',
      },
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).not.toBeNull();
    expect(event!.type).toBe('issue:closed');
    expect(event!.source).toBe('github');
    expect(event!.metadata.repositoryName).toBe('owner/repo');
    expect(event!.metadata.url).toBe('https://example.com/issues/42');
    expect(event!.summary).toBe('Issue #42 closed: Fix bug');
  });

  // ---------- opened (with labels present at creation) ----------

  it('parses an opened issue with labels into issue:labeled carrying the full label set', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      issue: {
        number: 100,
        title: 'New feature request',
        author_association: 'MEMBER',
        html_url: 'https://example.com/issues/100',
        updated_at: '2024-06-01T12:00:00Z',
        labels: [{ name: 'enhancement' }, { name: 'needs-triage' }],
      },
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).not.toBeNull();
    expect(event!.type).toBe('issue:labeled');
    expect(event!.metadata.repositoryName).toBe('owner/repo');
    expect(event!.metadata.labels).toEqual(['enhancement', 'needs-triage']);
    // Distinct from the `labeled` summary: GitHub sends both `opened` and `labeled`
    // when an Issue is created with a label, and the receiver must be able to tell them apart.
    expect(event!.summary).toBe("Issue #100 opened with label 'enhancement': New feature request");
  });

  it('returns null for an opened issue with an empty label set (vacuous boundary)', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      issue: {
        number: 101,
        title: 'No labels yet',
        labels: [],
      },
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).toBeNull();
  });

  // ---------- labeled (a single label added to an existing issue) ----------

  it('parses a labeled issue into issue:labeled carrying only the single ADDED label', async () => {
    const payload = JSON.stringify({
      action: 'labeled',
      label: { name: 'orchestrator-trigger' },
      issue: {
        number: 200,
        title: 'Existing issue',
        author_association: 'MEMBER',
        html_url: 'https://example.com/issues/200',
        updated_at: '2024-06-02T00:00:00Z',
      },
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).not.toBeNull();
    expect(event!.type).toBe('issue:labeled');
    expect(event!.metadata.labels).toEqual(['orchestrator-trigger']);
    expect(event!.summary).toBe("Issue #200 labeled 'orchestrator-trigger': Existing issue");
  });

  // ---------- unrecognized action ----------

  it('returns null for an unrecognized issues action', async () => {
    const payload = JSON.stringify({
      action: 'reopened',
      issue: { number: 1, title: 'Some issue' },
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).toBeNull();
  });

  it('returns null when the payload has no recognizable action field at all', async () => {
    const payload = JSON.stringify({
      issue: { number: 1, title: 'Some issue' },
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).toBeNull();
  });

  // ---------- malformed payloads per action-specific schema ----------

  it('returns null for a malformed closed payload (missing issue)', async () => {
    const payload = JSON.stringify({
      action: 'closed',
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).toBeNull();
  });

  it('returns null for a malformed opened payload (labels not an array)', async () => {
    const payload = JSON.stringify({
      action: 'opened',
      issue: { number: 1, title: 'Bad shape', labels: 'not-an-array' },
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).toBeNull();
  });

  it('returns null for a malformed labeled payload (missing label)', async () => {
    const payload = JSON.stringify({
      action: 'labeled',
      issue: { number: 1, title: 'Bad shape' },
      repository: { full_name: 'owner/repo' },
    });

    const event = await parser.parse(payload, issuesHeaders);

    expect(event).toBeNull();
  });
});

// ---------- Author relation: see docs/design/integration-inbound.md, "GitHub notices: author relation" ----------

const TEXT = 'INVENTED FREE TEXT';
const PATH_TEXT = 'invented/path.ts';
const WITHHELD = 'author is not a repository member';
const TITLE_WITHHELD = 'title withheld: author <login> is not a repository member';

type Fields = Record<string, unknown>;
type Author = { author_association?: unknown; user?: { login?: string; type?: string } };

const member: Author = { author_association: 'MEMBER', user: { login: 'insider-person', type: 'User' } };
const stranger: Author = { author_association: 'NONE', user: { login: 'outside-person', type: 'User' } };
const app: Author = { author_association: 'NONE', user: { login: 'example-app[bot]', type: 'Bot' } };
const noRelation: Author = { user: { login: 'outside-person', type: 'User' } };
const unknownRelation: Author = { author_association: 'SOMETHING_NEW', user: { login: 'outside-person', type: 'SomethingNew' } };

const publicRepo: Fields = { full_name: 'owner/repo', private: false };
const privateRepo: Fields = { full_name: 'owner/repo', private: true };

async function summaryOf(githubEvent: string, payload: Fields): Promise<string> {
  const event = await new GitHubServiceParser('secret-token').parse(
    JSON.stringify(payload),
    new Headers({ 'x-github-event': githubEvent }),
  );
  expect(event).not.toBeNull();
  return event!.summary;
}

interface AuthoredCase {
  name: string;
  githubEvent: string;
  payload: (author: Author, repository: Fields) => Fields;
  insider: string;
  outsider: string;
}

const AUTHORED_CASES: AuthoredCase[] = [
  {
    name: 'issue closed',
    githubEvent: 'issues',
    payload: (author, repository) => ({ action: 'closed', issue: { number: 1, title: TEXT, ...author }, repository }),
    insider: `Issue #1 closed: ${TEXT}`,
    outsider: `Issue #1 closed (${TITLE_WITHHELD})`,
  },
  {
    name: 'issue opened with a label',
    githubEvent: 'issues',
    payload: (author, repository) => ({
      action: 'opened',
      issue: { number: 2, title: TEXT, labels: [{ name: 'triage' }], ...author },
      repository,
    }),
    insider: `Issue #2 opened with label 'triage': ${TEXT}`,
    outsider: `Issue #2 labeled 'triage' (${TITLE_WITHHELD})`,
  },
  {
    name: 'issue labeled',
    githubEvent: 'issues',
    payload: (author, repository) => ({
      action: 'labeled',
      label: { name: 'triage' },
      issue: { number: 3, title: TEXT, ...author },
      // The person who added the label is not the author of the title.
      sender: { login: 'insider-person', type: 'User' },
      repository,
    }),
    insider: `Issue #3 labeled 'triage': ${TEXT}`,
    outsider: `Issue #3 labeled 'triage' (${TITLE_WITHHELD})`,
  },
  {
    name: 'pr merged',
    githubEvent: 'pull_request',
    payload: (author, repository) => ({
      action: 'closed',
      pull_request: { merged: true, number: 4, title: TEXT, ...author },
      repository,
    }),
    insider: `PR #4 merged: ${TEXT}`,
    outsider: `PR #4 merged (${TITLE_WITHHELD})`,
  },
  {
    name: 'pr comment',
    githubEvent: 'issue_comment',
    payload: (author, repository) => ({
      action: 'created',
      issue: { number: 5, pull_request: {} },
      comment: { body: TEXT, ...author },
      repository,
    }),
    insider: `Comment on PR #5 by <login>: ${TEXT}`,
    outsider: `Comment on PR #5 by <login> (body withheld: ${WITHHELD})`,
  },
];

function withLogin(expected: string, author: Author): string {
  return expected.replace('<login>', author.user?.login ?? 'unknown');
}

describe.each(AUTHORED_CASES)('GitHubServiceParser author relation: $name', (testCase) => {
  const { githubEvent, payload } = testCase;

  it('shows the text of a member', async () => {
    const summary = await summaryOf(githubEvent, payload(member, publicRepo));
    expect(summary).toBe(withLogin(testCase.insider, member));
  });

  it('shows the text of an app', async () => {
    const summary = await summaryOf(githubEvent, payload(app, publicRepo));
    expect(summary).toBe(withLogin(testCase.insider, app));
  });

  it('shows the text of anyone in a private repository', async () => {
    const summary = await summaryOf(githubEvent, payload(stranger, privateRepo));
    expect(summary).toBe(withLogin(testCase.insider, stranger));
  });

  it.each([
    ['a non-member', stranger],
    ['an author with no relation field', noRelation],
    ['an author with an unknown relation value', unknownRelation],
  ])('withholds the text of %s', async (_label, author) => {
    const summary = await summaryOf(githubEvent, payload(author, publicRepo));
    expect(summary).not.toContain(TEXT);
    expect(summary).toBe(withLogin(testCase.outsider, author));
  });

  it('withholds the text when the payload has neither author fields nor repository.private', async () => {
    const summary = await summaryOf(githubEvent, payload({}, { full_name: 'owner/repo' }));
    expect(summary).not.toContain(TEXT);
  });
});

describe.each(AUTHORED_CASES.filter((testCase) => testCase.outsider.includes(TITLE_WITHHELD)))(
  'GitHubServiceParser withheld title: $name',
  ({ githubEvent, payload, outsider }) => {
    it('reads unknown for an outsider payload without a user', async () => {
      const summary = await summaryOf(githubEvent, payload({ author_association: 'NONE' }, publicRepo));
      expect(summary).toBe(outsider.replace('<login>', 'unknown'));
      expect(summary).toContain('author unknown is not a repository member');
    });
  },
);

describe('GitHubServiceParser author relation: review comment', () => {
  function reviewComment(commentAuthor: Author, prAuthor: Author, repository: Fields = publicRepo): Fields {
    return {
      action: 'created',
      comment: { body: TEXT, path: PATH_TEXT, line: 7, ...commentAuthor },
      pull_request: { number: 6, ...prAuthor },
      repository,
    };
  }
  const summary = (payload: Fields) => summaryOf('pull_request_review_comment', payload);

  it('shows the path and the body of members', async () => {
    expect(await summary(reviewComment(member, member))).toBe(
      `Review comment on PR #6 by insider-person (${PATH_TEXT}:7): ${TEXT}`,
    );
  });

  it('shows the path and the body of anyone in a private repository', async () => {
    expect(await summary(reviewComment(stranger, stranger, privateRepo))).toBe(
      `Review comment on PR #6 by outside-person (${PATH_TEXT}:7): ${TEXT}`,
    );
  });

  it('omits the path when the PR author is not a member, keeping a member body', async () => {
    const result = await summary(reviewComment(member, stranger));
    expect(result).not.toContain(PATH_TEXT);
    expect(result).toBe(`Review comment on PR #6 by insider-person: ${TEXT}`);
  });

  it.each([
    ['a member', member],
    ['an app', app],
  ])("withholds a non-member's body and shows the path on the PR of %s", async (_label, prAuthor) => {
    const result = await summary(reviewComment(stranger, prAuthor));
    expect(result).not.toContain(TEXT);
    expect(result).toBe(`Review comment on PR #6 by outside-person (${PATH_TEXT}:7) (body withheld: ${WITHHELD})`);
  });

  it.each([
    ['no relation field', noRelation],
    ['an unknown relation value', unknownRelation],
  ])('withholds the body and the path with %s', async (_label, author) => {
    const result = await summary(reviewComment(author, author));
    expect(result).not.toContain(TEXT);
    expect(result).not.toContain(PATH_TEXT);
    expect(result).toBe(`Review comment on PR #6 by outside-person (body withheld: ${WITHHELD})`);
  });
});

describe('GitHubServiceParser author relation: changes requested', () => {
  const review = (author: Author, repository: Fields = publicRepo) =>
    summaryOf('pull_request_review', {
      action: 'submitted',
      review: { state: 'changes_requested', body: TEXT, ...author },
      pull_request: { number: 7 },
      repository,
    });

  it.each([
    ['a member', member, publicRepo, 'insider-person'],
    ['an app', app, publicRepo, 'example-app[bot]'],
    ['anyone in a private repository', stranger, privateRepo, 'outside-person'],
  ] as const)('keeps the line for %s', async (_label, author, repository, login) => {
    expect(await review(author, repository)).toBe(`Changes requested on PR #7 by ${login}`);
  });

  it.each([
    ['a non-member', stranger],
    ['an author with no relation field', noRelation],
    ['an author with an unknown relation value', unknownRelation],
  ])('marks %s', async (_label, author) => {
    const result = await review(author);
    expect(result).not.toContain(TEXT);
    expect(result).toBe(`Changes requested on PR #7 by outside-person (${WITHHELD})`);
  });
});

describe('GitHubServiceParser author login and label', () => {
  const comment = (login: string | undefined) =>
    summaryOf('issue_comment', {
      action: 'created',
      issue: { number: 8, pull_request: {} },
      comment: { body: 'ok', author_association: 'MEMBER', user: { login, type: 'User' } },
      repository: publicRepo,
    });

  it.each([
    ['with spaces', 'two words here'],
    ['too long', 'x'.repeat(40)],
    ['absent', undefined],
  ])('shows unknown for a login %s', async (_label, login) => {
    expect(await comment(login)).toBe('Comment on PR #8 by unknown: ok');
  });

  it('shows unknown for a non-matching login on the other two author lines', async () => {
    const author: Author = { author_association: 'MEMBER', user: { login: 'not a login', type: 'User' } };
    const review = await summaryOf('pull_request_review', {
      action: 'submitted',
      review: { state: 'changes_requested', ...author },
      pull_request: { number: 8 },
      repository: publicRepo,
    });
    const inline = await summaryOf('pull_request_review_comment', {
      action: 'created',
      comment: { body: 'ok', ...author },
      pull_request: { number: 8 },
      repository: publicRepo,
    });
    expect(review).toBe('Changes requested on PR #8 by unknown');
    expect(inline).toBe('Review comment on PR #8 by unknown: ok');
  });

  it.each([
    ['labeled', { label: { name: 'l'.repeat(101) }, issue: { number: 9, title: 't', ...member } }],
    ['opened', { issue: { number: 9, title: 't', labels: [{ name: 'l'.repeat(101) }], ...member } }],
  ])('cuts the label name at 100 on %s', async (action, rest) => {
    const summary = await summaryOf('issues', { action, ...rest, repository: publicRepo });
    expect(summary).toContain(`'${'l'.repeat(100)}...'`);
    expect(summary).not.toContain('l'.repeat(101));
  });

  it('keeps the full label name in the routing metadata', async () => {
    const name = 'l'.repeat(101);
    const event = await new GitHubServiceParser('secret-token').parse(
      JSON.stringify({ action: 'labeled', label: { name }, issue: { number: 9, title: 't' }, repository: publicRepo }),
      new Headers({ 'x-github-event': 'issues' }),
    );
    expect(event!.metadata.labels).toEqual([name]);
  });
});

describe('GitHubServiceParser author relation: workflow run', () => {
  const run = (headRepository: unknown, repository: Fields = publicRepo, conclusion = 'success') =>
    summaryOf('workflow_run', {
      action: 'completed',
      workflow_run: { name: TEXT, conclusion, ...(headRepository === undefined ? {} : { head_repository: headRepository }) },
      repository,
    });

  it('shows the workflow name of a run from the repository itself', async () => {
    expect(await run({ full_name: 'owner/repo' })).toBe(`${TEXT} success`);
  });

  it('shows the workflow name of any run in a private repository', async () => {
    expect(await run({ full_name: 'someone/repo' }, privateRepo)).toBe(`${TEXT} success`);
  });

  it.each([
    ['another head repository', { full_name: 'someone/repo' }],
    ['no head_repository', undefined],
    ['a null head_repository', null],
    ['a head repository without a name', {}],
  ])('withholds the workflow name with %s', async (_label, headRepository) => {
    const summary = await run(headRepository);
    expect(summary).not.toContain(TEXT);
    expect(summary).toBe('CI run success');
  });

  it.each([
    'success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale', 'startup_failure',
  ])('keeps the conclusion %p', async (conclusion) => {
    expect(await run({ full_name: 'owner/repo' }, publicRepo, conclusion)).toBe(`${TEXT} ${conclusion}`);
  });

  it.each([
    ['of the repository itself', 'owner/repo', `${TEXT} unknown`],
    ['of a fork', 'someone/repo', 'CI run unknown'],
  ])('shows unknown for a conclusion outside the set on a run %s', async (_label, head, expected) => {
    expect(await run({ full_name: head }, publicRepo, TEXT + ' conclusion')).toBe(expected);
  });
});
