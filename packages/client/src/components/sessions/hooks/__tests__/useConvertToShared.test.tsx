import { describe, it, expect, mock, afterEach, afterAll } from 'bun:test';
import { renderHook, act, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useConvertToShared } from '../useConvertToShared';

const originalFetch = globalThis.fetch;
let responders: Array<(status: number, body: unknown) => void> = [];
const mockFetch = mock(
  () =>
    new Promise<Response>((resolve) => {
      responders.push((status, body) =>
        resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })),
      );
    }),
);
globalThis.fetch = Object.assign(mockFetch, { preconnect: () => {} });

afterAll(() => {
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  cleanup();
  mockFetch.mockClear();
  responders = [];
});

function renderFlow() {
  const queryClient = new QueryClient();
  return renderHook(() => useConvertToShared('session-1'), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
}

describe('useConvertToShared', () => {
  it('sends once while a request is in flight, and ignores reset until it answers', async () => {
    const { result } = renderFlow();
    let first!: Promise<void>;
    await act(async () => {
      first = result.current.convert();
      await result.current.convert();
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.current.isInFlight()).toBe(true);
    act(() => result.current.reset());

    await act(async () => {
      responders[0](403, { error: 'not the owner' });
      await first;
    });
    expect(result.current.result).toEqual({ kind: 'rejected', message: 'not the owner' });

    act(() => result.current.reset());
    expect(result.current.result).toBeNull();
  });

  it('a new attempt clears the previous answer while it is pending', async () => {
    const { result } = renderFlow();
    await act(async () => {
      const attempt = result.current.convert();
      await Promise.resolve();
      responders[0](403, { error: 'first' });
      await attempt;
    });
    let second!: Promise<void>;
    act(() => {
      second = result.current.convert();
    });
    expect(result.current.result).toBeNull();
    expect(result.current.isSubmitting).toBe(true);

    await act(async () => {
      responders[1](403, { error: 'second' });
      await second;
    });
    expect(result.current.result).toEqual({ kind: 'rejected', message: 'second' });
  });
});
