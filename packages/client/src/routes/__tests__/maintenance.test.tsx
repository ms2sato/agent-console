import { describe, it, expect, mock, beforeEach, afterEach } from 'bun:test';
import { screen, cleanup, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { MaintenancePage } from '../maintenance';
import { renderWithRouter } from '../../test/renderWithRouter';
import { completeWireBody } from '../../test/wire-fixtures';

const originalFetch = globalThis.fetch;

type IssueType = 'directory_not_found' | 'not_git_repository' | 'branch_not_found';

function finding(sessionId: string, title: string, type: IssueType) {
  return {
    sessionId,
    session: { type: 'worktree', locationPath: `/worktrees/${sessionId}`, worktreeId: sessionId, title },
    valid: false,
    issues: [{ type, message: type }],
  };
}

let results: ReturnType<typeof finding>[];
let deleted: string[];

beforeEach(() => {
  results = [];
  deleted = [];
  globalThis.fetch = Object.assign(
    mock(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      const match = url.match(/\/sessions\/([^/]+)\/invalid/);
      const body = match && method === 'DELETE'
        ? (deleted.push(match[1]), { success: true })
        : completeWireBody({ hasIssues: results.length > 0, results });
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    }),
    { preconnect: () => {} },
  ) as typeof fetch;
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

async function renderPage() {
  await renderWithRouter(<MaintenancePage />);
  await waitFor(() => expect(screen.getByText(results[0].session.title)).toBeTruthy());
  return userEvent.setup();
}

function row(title: string): HTMLElement {
  return screen.getByText(title).closest('.rounded') as HTMLElement;
}

const bulkButton = () => screen.queryByRole('button', { name: 'Delete All Invalid Sessions' });

describe('MaintenancePage', () => {
  it('lists a branch-only finding with its message and no delete button', async () => {
    results = [finding('b1', 'Branch only', 'branch_not_found')];
    await renderPage();

    expect(within(row('Branch only')).getByText('Branch does not exist')).toBeTruthy();
    expect(within(row('Branch only')).queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(bulkButton()).toBeNull();
  });

  it('offers a per-row delete for both directory findings', async () => {
    results = [
      finding('d1', 'Gone', 'directory_not_found'),
      finding('n1', 'Not git', 'not_git_repository'),
    ];
    await renderPage();

    expect(within(row('Gone')).getByRole('button', { name: 'Delete' })).toBeTruthy();
    expect(within(row('Not git')).getByRole('button', { name: 'Delete' })).toBeTruthy();
  });

  it('counts and deletes only the sessions that may be force-deleted in the bulk action', async () => {
    results = [
      finding('d1', 'Gone', 'directory_not_found'),
      finding('b1', 'Branch only', 'branch_not_found'),
      finding('n1', 'Not git', 'not_git_repository'),
    ];
    const user = await renderPage();

    await user.click(bulkButton()!);
    expect(screen.getByText('Delete all 2 invalid sessions? This cannot be undone.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Delete All' }));

    await waitFor(() => expect(deleted).toEqual(['d1', 'n1']));
  });

  it('shows no bulk action when only one of several findings may be force-deleted', async () => {
    results = [
      finding('d1', 'Gone', 'directory_not_found'),
      finding('b1', 'Branch only', 'branch_not_found'),
    ];
    await renderPage();

    expect(bulkButton()).toBeNull();
  });
});
