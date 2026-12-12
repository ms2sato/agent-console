import { describe, it, expect, mock, afterEach, afterAll } from 'bun:test';
import { renderHook, act, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useBannerConversion } from '../useBannerConversion';

const originalFetch = globalThis.fetch;
const mockFetch = mock(() =>
  Promise.resolve(
    new Response(JSON.stringify({ error: 'refused' }), { status: 403, headers: { 'Content-Type': 'application/json' } }),
  ),
);
globalThis.fetch = Object.assign(mockFetch, { preconnect: () => {} }) as unknown as typeof fetch;

afterAll(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  cleanup();
  mockFetch.mockClear();
});

describe('useBannerConversion', () => {
  it('keeps the account and the prepare the request was made for, until dismissed', async () => {
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useBannerConversion('session-1'), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      ),
    });
    await act(async () => {
      await result.current.convert('team-shared', '2026-01-01T00:00:00Z');
    });
    expect(result.current.account).toBe('team-shared');
    expect(result.current.preparedAt).toBe('2026-01-01T00:00:00Z');
    expect(result.current.result).toEqual({ kind: 'rejected', message: 'refused' });

    act(() => result.current.dismiss());
    expect(result.current.result).toBeNull();
  });
});
