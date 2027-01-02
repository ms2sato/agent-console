import { describe, expect, it } from 'bun:test';
import { classifyGitHubAuthor, isInsiderWorkflowRun, safeLogin } from '../github-author-relation.js';

const publicUser = { userType: 'User', repositoryPrivate: false };

describe('classifyGitHubAuthor', () => {
  it.each([
    ['OWNER', 'insider'],
    ['MEMBER', 'insider'],
    ['COLLABORATOR', 'insider'],
    ['CONTRIBUTOR', 'outsider'],
    ['FIRST_TIMER', 'outsider'],
    ['FIRST_TIME_CONTRIBUTOR', 'outsider'],
    ['MANNEQUIN', 'outsider'],
    ['NONE', 'outsider'],
    ['', 'outsider'],
    [null, 'outsider'],
    [undefined, 'outsider'],
    ['SOMETHING_NEW', 'outsider'],
    ['member', 'outsider'],
  ] as const)('association %p is %s', (association, expected) => {
    expect(classifyGitHubAuthor({ ...publicUser, association })).toBe(expected);
  });

  it.each([
    [true, 'insider'],
    [false, 'outsider'],
    [null, 'outsider'],
    [undefined, 'outsider'],
  ] as const)('repositoryPrivate %p with association NONE is %s', (repositoryPrivate, expected) => {
    expect(classifyGitHubAuthor({ association: 'NONE', userType: 'User', repositoryPrivate })).toBe(expected);
  });

  it.each([
    ['Bot', 'insider'],
    ['User', 'outsider'],
    ['Organization', 'outsider'],
    ['bot', 'outsider'],
    ['', 'outsider'],
    [null, 'outsider'],
    [undefined, 'outsider'],
  ] as const)('userType %p with association NONE on a public repository is %s', (userType, expected) => {
    expect(classifyGitHubAuthor({ association: 'NONE', userType, repositoryPrivate: false })).toBe(expected);
  });

  it('does not read the login: a User is judged by type, not by a [bot] suffix', () => {
    const input = { association: 'NONE', userType: 'User', repositoryPrivate: false, login: 'example[bot]' };
    expect(classifyGitHubAuthor(input)).toBe('outsider');
  });
});

describe('isInsiderWorkflowRun', () => {
  const repositoryFullName = 'owner/repo';

  it.each([
    [false, 'owner/repo', true],
    [false, 'someone/repo', false],
    [false, '', false],
    [false, null, false],
    [false, undefined, false],
    [null, null, false],
    [true, 'someone/repo', true],
    [true, undefined, true],
  ] as const)('private %p, head repository %p -> %p', (repositoryPrivate, headRepositoryFullName, expected) => {
    expect(isInsiderWorkflowRun({ repositoryPrivate, headRepositoryFullName, repositoryFullName })).toBe(expected);
  });
});

describe('safeLogin', () => {
  it.each(['a', 'example-user', 'A1-b2', 'x'.repeat(39), 'example-app[bot]'])('keeps %p', (login) => {
    expect(safeLogin(login)).toBe(login);
  });

  it.each([
    '',
    'x'.repeat(40),
    'two words',
    'under_score',
    'line\nbreak',
    'name[bot]x',
    '[bot]',
    'example[BOT]',
    'ünicode',
    null,
    undefined,
  ])('replaces %p with unknown', (login) => {
    expect(safeLogin(login)).toBe('unknown');
  });
});
