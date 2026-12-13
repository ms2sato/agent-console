import { describe, it, expect, mock, beforeEach, afterEach, afterAll } from 'bun:test';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { Session } from '@agent-console/shared';
import { useConvertToSharedEligibility } from '../useConvertToSharedEligibility';
import { setCurrentUser, _reset as resetAuth } from '../../../../lib/auth';
import { completeWireBody } from '../../../../test/wire-fixtures';

const originalFetch = globalThis.fetch;
const mockFetch = mock(() =>
  Promise.resolve(
    new Response(
      JSON.stringify(completeWireBody({ repositories: [{ id: 'repo-1', sharedAccountUsername: 'team-shared' }] })),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  ),
);
globalThis.fetch = Object.assign(mockFetch, { preconnect: () => {} });

afterAll(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  setCurrentUser({ id: 'user-1', username: 'alice', homeDir: '/home/alice' });
});

afterEach(() => {
  cleanup();
  resetAuth();
  mockFetch.mockClear();
});

const session = (createdBy: string): Session => ({
  id: 's1',
  type: 'worktree',
  repositoryId: 'repo-1',
  repositoryName: 'repo',
  worktreeId: 'feat/x',
  isMainWorktree: false,
  locationPath: '/tmp/s1',
  status: 'active',
  activationState: 'running',
  createdAt: '2026-01-01T00:00:00Z',
  workers: [],
  isShared: false,
  prepareForConversion: null,
  recoveryState: 'healthy',
  createdBy,
});

function renderEligibility(value: Session) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(() => useConvertToSharedEligibility(value, 'repo-1'), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

describe('useConvertToSharedEligibility', () => {
  it('offers the owner the conversion to the repository\'s shared account', async () => {
    const { result } = renderEligibility(session('user-1'));
    await waitFor(() => expect(result.current.canConvert).toBe(true));
    expect(result.current.sharedAccountUsername).toBe('team-shared');
  });

  it('offers nothing to another viewer, without reading the repositories', () => {
    const { result } = renderEligibility(session('someone-else'));
    expect(result.current.canConvert).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
