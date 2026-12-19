import { describe, it, expect, mock, beforeEach, afterEach, afterAll, spyOn } from 'bun:test'
import type { Session, Worker, AgentActivityState, WorkerActivityInfo, WorkerMessage } from '@agent-console/shared'
import { renderHook, act, cleanup, waitFor } from '@testing-library/react'
import { createElement, type ReactNode, useRef } from 'react'
import { SessionDataContext, type SessionDataContextValue } from '../../../../contexts/root-contexts'
import { useSessionPageState, type UseSessionPageStateOptions } from '../useSessionPageState'
import { useTabManagement } from '../useTabManagement'
import {
  resolveActiveEmbeddedAgentId,
  resolveActiveEmbeddedAutoCompaction,
  resolveActiveEmbeddedContextWindowTokens,
} from '../../SessionPage'
import * as useAppWsModule from '../../../../hooks/useAppWs'
import { completeWireBody } from '../../../../test/wire-fixtures'

// --- useAppWsEvent spy ---
//
// We replace useAppWsEvent per-test via `spyOn` (NOT `mock.module`, which is
// process-global in bun:test and would poison every other test file that
// real-imports hooks/useAppWs in the same process -- testing.md Anti-Pattern #2;
// routes/__tests__/index.test.tsx and __tests__/routes/agents/index.test.tsx both
// real-import this module for the same spyOn pattern) to capture the callbacks the
// hook registers. This avoids coupling to the WebSocket transport layer (already
// tested in useAppWs.test.ts).

interface CapturedCallbacks {
  onSessionsSync?: (sessions: Session[], activityStates: WorkerActivityInfo[]) => void
  onWorkerActivity?: (sessionId: string, workerId: string, state: AgentActivityState) => void
  onWorkerRestarted?: (sessionId: string, workerId: string, activityState: AgentActivityState) => void
  onWorkerMessage?: (message: WorkerMessage) => void
  onSessionUpdated?: (session: Session) => void
  onSessionPaused?: (session: Session) => void
  onSessionDeleted?: (sessionId: string) => void
  onSessionResumed?: (session: Session, activityStates: WorkerActivityInfo[]) => void
}

let capturedCallbacks: CapturedCallbacks = {}

let useAppWsEventSpy: ReturnType<typeof spyOn>
let useAppWsStateSpy: ReturnType<typeof spyOn>

// --- Fetch-level mocking ---

const originalFetch = globalThis.fetch

type SessionResponse = Session | null | 'throw' | 'throw-server-unavailable'

let getSessionResponse: SessionResponse = null

/**
 * Configurable response for POST /sessions/:id/workers (createWorker), used
 * only by the "worker creation without session-updated" describe block below
 * (Issue #1586). Other tests in this file never trigger a POST, so this
 * default is never read outside that block.
 */
let createWorkerResponse: () => { worker: Worker } = () => {
  throw new Error('createWorkerResponse not configured for this test')
}

const mockFetch = mock(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input)
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()

  // GET /api/sessions/:sessionId -> getSession
  if (method === 'GET' && /\/sessions\/[^/]+$/.test(url)) {
    if (getSessionResponse === 'throw') {
      throw new TypeError('fetch failed')
    }
    if (getSessionResponse === 'throw-server-unavailable') {
      return new Response(JSON.stringify({ error: 'Server unavailable' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    if (getSessionResponse === null) {
      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify(completeWireBody({ session: getSessionResponse })), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  // POST /api/sessions/:sessionId/workers -> createWorker (real useTabManagement.addAgentTab path)
  if (method === 'POST' && /\/sessions\/[^/]+\/workers$/.test(url)) {
    return new Response(JSON.stringify(createWorkerResponse()), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }

  return new Response('Not Found', { status: 404 })
})

// Install fetch mock at module level (consistent with useTabManagement.test.ts)
globalThis.fetch = Object.assign(mockFetch, { preconnect: () => {} }) as typeof fetch

afterAll(() => {
  globalThis.fetch = originalFetch
})

// --- Test helpers ---

function createMockSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    type: 'worktree',
    repositoryId: 'repo-1',
    repositoryName: 'my-repo',
    worktreeId: 'feat/test',
    isMainWorktree: false,
    locationPath: '/path/to/worktree',
    status: 'active',
    activationState: 'running',
    createdAt: new Date().toISOString(),
    workers: [
      { id: 'agent-worker-1', type: 'agent', name: 'Claude Code', agentId: 'claude-code', createdAt: new Date().toISOString(), activated: true },
      { id: 'terminal-worker-1', type: 'terminal', name: 'Terminal', createdAt: new Date().toISOString(), activated: true },
    ],
    ...overrides,
  } as Session
}

function createMockRefs() {
  const updateTabsFromSession = mock(() => {})
  const updateTabsFromSessionRef = { current: updateTabsFromSession } as React.MutableRefObject<(w: Worker[]) => void>
  const activeTabIdRef = { current: 'agent-worker-1' } as React.MutableRefObject<string | null>
  return { updateTabsFromSession, updateTabsFromSessionRef, activeTabIdRef }
}

function createDefaultOptions(overrides: Partial<UseSessionPageStateOptions> = {}): UseSessionPageStateOptions {
  const refs = createMockRefs()
  return {
    sessionId: 'session-1',
    updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
    activeTabIdRef: refs.activeTabIdRef,
    ...overrides,
  }
}

/** Create a SessionDataContext wrapper for renderHook */
function createContextWrapper(rootActivityStates: Record<string, Record<string, AgentActivityState>> = {}) {
  const contextValue: SessionDataContextValue = {
    sessions: [],
    wsInitialized: true,
    workerActivityStates: rootActivityStates,
  }
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(SessionDataContext.Provider, { value: contextValue }, children)
  }
}

/**
 * Mount the hook and wait for initial load to complete.
 * After mounting, capturedCallbacks contains the WS event handlers registered by the hook.
 */
async function mountHook(
  options: UseSessionPageStateOptions,
  rootActivityStates: Record<string, Record<string, AgentActivityState>> = {},
) {
  const wrapper = createContextWrapper(rootActivityStates)
  const hookResult = renderHook(() => useSessionPageState(options), { wrapper })

  // Wait for the initial load to leave 'loading' (the observable every caller
  // asserts on), instead of flushing one empty act and hoping the fetch landed.
  await waitFor(() => expect(hookResult.result.current.state.type).not.toBe('loading'))

  return hookResult
}

// --- Test suite ---

describe('useSessionPageState', () => {
  let consoleErrorSpy: ReturnType<typeof spyOn>

  // Order matters: `spyOn` on a module export is process-global, and the mock
  // below is hook-less while the real `useAppWsEvent` has useRef + effects. A
  // component still mounted (from the previous test, or from an earlier file in
  // this bun process) that re-renders while the spy is installed sees a different
  // hook list and throws `prevDeps.length` TypeErrors into whatever test is running.
  // So unmount everything BEFORE installing the spies (beforeEach) and BEFORE
  // restoring them (afterEach), i.e. only ever while the spy shape matches what
  // was rendered.
  beforeEach(() => {
    cleanup()
    consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {})
    useAppWsEventSpy = spyOn(useAppWsModule, 'useAppWsEvent').mockImplementation(
      (options = {}) => {
        capturedCallbacks = options as CapturedCallbacks
      },
    )
    // useAppWsState<T>(selector) is generic; useSessionPageState does not call it
    // directly today, so the cast-returned value is never observed by production code.
    useAppWsStateSpy = spyOn(useAppWsModule, 'useAppWsState').mockImplementation(
      <T,>() => false as T
    )

    capturedCallbacks = {}
    mockFetch.mockClear()
    getSessionResponse = null
    createWorkerResponse = () => {
      throw new Error('createWorkerResponse not configured for this test')
    }
  })

  afterEach(() => {
    cleanup()
    consoleErrorSpy.mockRestore()
    useAppWsEventSpy.mockRestore()
    useAppWsStateSpy.mockRestore()
  })

  describe('initial load', () => {
    it('should transition to active when session is active', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      expect(result.current.state.type).toBe('active')
      if (result.current.state.type === 'active') {
        expect(result.current.state.session.id).toBe('session-1')
      }
    })

    it('should transition to paused when session has pausedAt', async () => {
      const session = createMockSession({ status: 'inactive', pausedAt: '2026-01-01T00:00:00Z' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      expect(result.current.state.type).toBe('paused')
    })

    it('should transition to disconnected when session is inactive', async () => {
      const session = createMockSession({ status: 'inactive' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      expect(result.current.state.type).toBe('disconnected')
    })

    it('should transition to orphaned when session recoveryState is orphaned', async () => {
      const session = createMockSession({ status: 'inactive', recoveryState: 'orphaned' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      expect(result.current.state.type).toBe('orphaned')
      if (result.current.state.type === 'orphaned') {
        expect(result.current.state.session.id).toBe('session-1')
      }
    })

    it('should transition to not_found when session does not exist', async () => {
      getSessionResponse = null

      const { result } = await mountHook(createDefaultOptions())

      expect(result.current.state.type).toBe('not_found')
    })

    it('should transition to server_unavailable when fetch throws TypeError', async () => {
      getSessionResponse = 'throw'

      const { result } = await mountHook(createDefaultOptions())

      expect(result.current.state.type).toBe('server_unavailable')
    })

    it('should initialize workerActivityStates from root context', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const rootActivityStates = {
        'session-1': {
          'agent-worker-1': 'active' as AgentActivityState,
          'terminal-worker-1': 'idle' as AgentActivityState,
        },
      }

      const { result } = await mountHook(createDefaultOptions(), rootActivityStates)

      expect(result.current.workerActivityStates).toEqual({
        'agent-worker-1': 'active',
        'terminal-worker-1': 'idle',
      })
    })

    it('should initialize activityState from root context for active tab', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const refs = createMockRefs()
      refs.activeTabIdRef.current = 'agent-worker-1'
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const rootActivityStates = {
        'session-1': {
          'agent-worker-1': 'idle' as AgentActivityState,
        },
      }

      const { result } = await mountHook(options, rootActivityStates)

      expect(result.current.activityState).toBe('idle')
    })

    it('should default to unknown when root context has no data for session', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions(), {})

      expect(result.current.activityState).toBe('unknown')
      expect(result.current.workerActivityStates).toEqual({})
    })
  })

  describe('session switching', () => {
    it('should reset activity states when sessionId changes', async () => {
      // Start with session-1 which has known activity states
      const session1 = createMockSession({ id: 'session-1', status: 'active' })
      const session2 = createMockSession({ id: 'session-2', status: 'active' })
      getSessionResponse = session1

      const rootActivityStates = {
        'session-1': {
          'agent-worker-1': 'active' as AgentActivityState,
        },
        'session-2': {
          'agent-worker-1': 'idle' as AgentActivityState,
        },
      }

      const refs = createMockRefs()
      refs.activeTabIdRef.current = 'agent-worker-1'

      // Mount with session-1
      const { result, rerender } = renderHook(
        (props: { sessionId: string }) => useSessionPageState({
          sessionId: props.sessionId,
          updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
          activeTabIdRef: refs.activeTabIdRef,
        }),
        {
          wrapper: createContextWrapper(rootActivityStates),
          initialProps: { sessionId: 'session-1' },
        },
      )

      await act(async () => {})

      expect(result.current.activityState).toBe('active')

      // Switch to session-2
      getSessionResponse = session2
      await act(async () => {
        rerender({ sessionId: 'session-2' })
      })

      // Should show session-2's activity state, not session-1's
      expect(result.current.activityState).toBe('idle')
      expect(result.current.workerActivityStates).toEqual({
        'agent-worker-1': 'idle',
      })
    })

    it('should reset to unknown when new session has no activity data', async () => {
      const session1 = createMockSession({ id: 'session-1', status: 'active' })
      const session2 = createMockSession({ id: 'session-2', status: 'active' })
      getSessionResponse = session1

      const rootActivityStates = {
        'session-1': {
          'agent-worker-1': 'active' as AgentActivityState,
        },
      }

      const refs = createMockRefs()
      refs.activeTabIdRef.current = 'agent-worker-1'

      const { result, rerender } = renderHook(
        (props: { sessionId: string }) => useSessionPageState({
          sessionId: props.sessionId,
          updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
          activeTabIdRef: refs.activeTabIdRef,
        }),
        {
          wrapper: createContextWrapper(rootActivityStates),
          initialProps: { sessionId: 'session-1' },
        },
      )

      await act(async () => {})
      expect(result.current.activityState).toBe('active')

      // Switch to session-2 (no activity data in root context)
      getSessionResponse = session2
      await act(async () => {
        rerender({ sessionId: 'session-2' })
      })

      expect(result.current.activityState).toBe('unknown')
      expect(result.current.workerActivityStates).toEqual({})
    })
  })

  describe('retryLoadSession', () => {
    it('should re-trigger session load on retryLoadSession', async () => {
      getSessionResponse = 'throw-server-unavailable'

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('server_unavailable')

      // Fix the server
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      await act(async () => {
        result.current.retryLoadSession()
      })

      expect(result.current.state.type).toBe('active')
    })
  })

  describe('sessions-sync (session found in sync)', () => {
    it('should transition from disconnected to active', async () => {
      const disconnectedSession = createMockSession({ status: 'inactive' })
      getSessionResponse = disconnectedSession

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)
      expect(result.current.state.type).toBe('disconnected')

      const activeSession = createMockSession({ status: 'active' })
      act(() => {
        capturedCallbacks.onSessionsSync?.(
          [activeSession],
          [],
        )
      })

      expect(result.current.state.type).toBe('active')
      expect(refs.updateTabsFromSession).toHaveBeenCalledWith(activeSession.workers)
    })

    it('should transition from active to paused', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('active')

      const pausedSession = createMockSession({ status: 'inactive', pausedAt: '2026-01-01T00:00:00Z' })
      act(() => {
        capturedCallbacks.onSessionsSync?.([pausedSession], [])
      })

      expect(result.current.state.type).toBe('paused')
    })

    it('should transition from active to disconnected', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('active')

      const inactiveSession = createMockSession({ status: 'inactive' })
      act(() => {
        capturedCallbacks.onSessionsSync?.([inactiveSession], [])
      })

      expect(result.current.state.type).toBe('disconnected')
    })

    it('should preserve restarting state during sync', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const { result } = await mountHook(createDefaultOptions())

      act(() => {
        result.current.setState({ type: 'restarting' })
      })
      expect(result.current.state.type).toBe('restarting')

      act(() => {
        capturedCallbacks.onSessionsSync?.([activeSession], [])
      })

      expect(result.current.state.type).toBe('restarting')
    })

    it('should refresh activity states from sync data', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const refs = createMockRefs()
      refs.activeTabIdRef.current = 'agent-worker-1'
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)

      const activityStates: WorkerActivityInfo[] = [
        { sessionId: 'session-1', workerId: 'agent-worker-1', activityState: 'active' },
        { sessionId: 'session-1', workerId: 'terminal-worker-1', activityState: 'idle' },
        { sessionId: 'other-session', workerId: 'worker-x', activityState: 'asking' },
      ]

      act(() => {
        capturedCallbacks.onSessionsSync?.([activeSession], activityStates)
      })

      expect(result.current.workerActivityStates).toEqual({
        'agent-worker-1': 'active',
        'terminal-worker-1': 'idle',
      })
    })

    it('should call updateTabsFromSession with session workers', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      await mountHook(options)

      refs.updateTabsFromSession.mockClear()

      act(() => {
        capturedCallbacks.onSessionsSync?.([activeSession], [])
      })

      expect(refs.updateTabsFromSession).toHaveBeenCalledWith(activeSession.workers)
    })
  })

  describe('sessions-sync (REST fallback - session NOT in sync)', () => {
    it('should fetch from REST and transition to paused when fetched session is paused', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('active')

      const pausedSession = createMockSession({ status: 'inactive', pausedAt: '2026-01-01T00:00:00Z' })
      getSessionResponse = pausedSession

      await act(async () => {
        capturedCallbacks.onSessionsSync?.([], [])
      })

      expect(result.current.state.type).toBe('paused')
    })

    it('should transition to not_found when REST returns null', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('active')

      getSessionResponse = null

      await act(async () => {
        capturedCallbacks.onSessionsSync?.([], [])
      })

      expect(result.current.state.type).toBe('not_found')
    })

    it('should transition to active and call updateTabsFromSession when REST returns active', async () => {
      const inactiveSession = createMockSession({ status: 'inactive' })
      getSessionResponse = inactiveSession

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)
      expect(result.current.state.type).toBe('disconnected')

      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      refs.updateTabsFromSession.mockClear()

      await act(async () => {
        capturedCallbacks.onSessionsSync?.([], [])
      })

      expect(result.current.state.type).toBe('active')
      expect(refs.updateTabsFromSession).toHaveBeenCalledWith(activeSession.workers)
    })

    it('should transition to server_unavailable when REST throws ServerUnavailableError', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('active')

      getSessionResponse = 'throw-server-unavailable'

      await act(async () => {
        capturedCallbacks.onSessionsSync?.([], [])
      })

      expect(result.current.state.type).toBe('server_unavailable')
    })

    it('should preserve restarting state during REST fallback', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const { result } = await mountHook(createDefaultOptions())

      act(() => {
        result.current.setState({ type: 'restarting' })
      })

      getSessionResponse = createMockSession({ status: 'active' })

      await act(async () => {
        capturedCallbacks.onSessionsSync?.([], [])
      })

      expect(result.current.state.type).toBe('restarting')
    })

    it('should NOT call updateTabsFromSession when session has status=active but pausedAt set', async () => {
      const inactiveSession = createMockSession({ status: 'inactive' })
      getSessionResponse = inactiveSession

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)
      refs.updateTabsFromSession.mockClear()

      // Edge case: status=active but pausedAt set - sessionToPageState returns 'paused'
      const edgeCaseSession = createMockSession({ status: 'active', pausedAt: '2026-01-01T00:00:00Z' })
      getSessionResponse = edgeCaseSession

      await act(async () => {
        capturedCallbacks.onSessionsSync?.([], [])
      })

      expect(result.current.state.type).toBe('paused')
      expect(refs.updateTabsFromSession).not.toHaveBeenCalled()
    })
  })

  describe('full reconnect flow', () => {
    it('should reconcile state after WS disconnect and reconnect', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)
      expect(result.current.state.type).toBe('active')

      const pausedSession = createMockSession({ status: 'inactive', pausedAt: '2026-01-01T00:00:00Z' })
      act(() => {
        capturedCallbacks.onSessionsSync?.([pausedSession], [])
      })

      expect(result.current.state.type).toBe('paused')
    })

    it('should handle session deleted during disconnect', async () => {
      const activeSession = createMockSession({ status: 'active' })
      getSessionResponse = activeSession

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('active')

      getSessionResponse = null

      await act(async () => {
        capturedCallbacks.onSessionsSync?.([], [])
      })

      expect(result.current.state.type).toBe('not_found')
    })
  })

  describe('session-updated', () => {
    it('should update session data and call updateTabsFromSession', async () => {
      const session = createMockSession({ status: 'active', title: 'Original' })
      getSessionResponse = session

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)

      refs.updateTabsFromSession.mockClear()

      const updatedSession = createMockSession({
        status: 'active',
        title: 'Updated Title',
        workers: [
          { id: 'agent-worker-1', type: 'agent', name: 'Claude Code', agentId: 'claude-code', createdAt: new Date().toISOString(), activated: true },
          { id: 'terminal-worker-1', type: 'terminal', name: 'Terminal', createdAt: new Date().toISOString(), activated: true },
          { id: 'terminal-worker-2', type: 'terminal', name: 'Shell 2', createdAt: new Date().toISOString(), activated: true },
        ] as Worker[],
      })

      act(() => {
        capturedCallbacks.onSessionUpdated?.(updatedSession)
      })

      expect(result.current.state.type).toBe('active')
      if (result.current.state.type === 'active') {
        expect(result.current.state.session.title).toBe('Updated Title')
      }
      expect(refs.updateTabsFromSession).toHaveBeenCalledWith(updatedSession.workers)
    })

    it('should ignore events for other sessions', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)

      refs.updateTabsFromSession.mockClear()

      const otherSession = createMockSession({ id: 'other-session', title: 'Other' })

      act(() => {
        capturedCallbacks.onSessionUpdated?.(otherSession)
      })

      if (result.current.state.type === 'active') {
        expect(result.current.state.session.id).toBe('session-1')
      }
      expect(refs.updateTabsFromSession).not.toHaveBeenCalled()
    })

    it('should update session data when state is paused', async () => {
      const pausedSession = createMockSession({ status: 'inactive', pausedAt: '2026-01-01T00:00:00Z' })
      getSessionResponse = pausedSession

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('paused')

      const updatedSession = createMockSession({ status: 'inactive', pausedAt: '2026-01-01T00:00:00Z', title: 'Updated While Paused' })

      act(() => {
        capturedCallbacks.onSessionUpdated?.(updatedSession)
      })

      expect(result.current.state.type).toBe('paused')
      if (result.current.state.type === 'paused') {
        expect(result.current.state.session.title).toBe('Updated While Paused')
      }
    })
  })

  describe('session-paused', () => {
    it('should transition active to paused using server-provided session', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('active')

      const pausedAt = '2026-01-01T00:00:00.000Z'
      const pausedSession = createMockSession({ status: 'inactive', pausedAt, activationState: 'hibernated' })
      act(() => {
        capturedCallbacks.onSessionPaused?.(pausedSession)
      })

      expect(result.current.state.type).toBe('paused')
      if (result.current.state.type === 'paused') {
        expect(result.current.state.session.pausedAt).toBe(pausedAt)
      }
    })

    it('should transition disconnected to paused using server-provided session', async () => {
      const session = createMockSession({ status: 'inactive' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('disconnected')

      const pausedAt = '2026-01-01T00:00:00.000Z'
      const pausedSession = createMockSession({ status: 'inactive', pausedAt, activationState: 'hibernated' })
      act(() => {
        capturedCallbacks.onSessionPaused?.(pausedSession)
      })

      expect(result.current.state.type).toBe('paused')
      if (result.current.state.type === 'paused') {
        expect(result.current.state.session.pausedAt).toBe(pausedAt)
      }
    })

    it('should ignore events for other sessions', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      const otherPausedSession = createMockSession({ id: 'other-session', status: 'inactive', pausedAt: new Date().toISOString() })
      act(() => {
        capturedCallbacks.onSessionPaused?.(otherPausedSession)
      })

      expect(result.current.state.type).toBe('active')
    })
  })

  describe('session-deleted', () => {
    it('should transition to not_found', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.state.type).toBe('active')

      act(() => {
        capturedCallbacks.onSessionDeleted?.('session-1')
      })

      expect(result.current.state.type).toBe('not_found')
    })
  })

  describe('session-resumed', () => {
    it('should transition paused to active and call updateTabsFromSession', async () => {
      const pausedSession = createMockSession({ status: 'inactive', pausedAt: '2026-01-01T00:00:00Z' })
      getSessionResponse = pausedSession

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)
      expect(result.current.state.type).toBe('paused')

      refs.updateTabsFromSession.mockClear()

      const resumedSession = createMockSession({ status: 'active' })

      act(() => {
        capturedCallbacks.onSessionResumed?.(resumedSession, [])
      })

      expect(result.current.state.type).toBe('active')
      if (result.current.state.type === 'active') {
        expect(result.current.state.session).toEqual(resumedSession)
      }
      expect(refs.updateTabsFromSession).toHaveBeenCalledWith(resumedSession.workers)
    })

    it('should preserve restarting state', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      act(() => {
        result.current.setState({ type: 'restarting' })
      })

      const resumedSession = createMockSession({ status: 'active' })

      act(() => {
        capturedCallbacks.onSessionResumed?.(resumedSession, [])
      })

      expect(result.current.state.type).toBe('restarting')
    })

    it('should ignore events for other sessions', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      const otherSession = createMockSession({ id: 'other-session', status: 'active' })

      act(() => {
        capturedCallbacks.onSessionResumed?.(otherSession, [])
      })

      expect(result.current.state.type).toBe('active')
      if (result.current.state.type === 'active') {
        expect(result.current.state.session.id).toBe('session-1')
      }
    })

    it('should increment resumeKey on session-resumed', async () => {
      const pausedSession = createMockSession({ status: 'inactive', pausedAt: '2026-01-01T00:00:00Z' })
      getSessionResponse = pausedSession

      const refs = createMockRefs()
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)
      expect(result.current.resumeKey).toBe(0)

      const resumedSession = createMockSession({ status: 'active' })

      act(() => {
        capturedCallbacks.onSessionResumed?.(resumedSession, [])
      })

      expect(result.current.resumeKey).toBe(1)
    })

    it('should not increment resumeKey for other sessions', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.resumeKey).toBe(0)

      const otherSession = createMockSession({ id: 'other-session', status: 'active' })

      act(() => {
        capturedCallbacks.onSessionResumed?.(otherSession, [])
      })

      expect(result.current.resumeKey).toBe(0)
    })

    it('should not increment resumeKey during restarting state', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      act(() => {
        result.current.setState({ type: 'restarting' })
      })

      const resumedSession = createMockSession({ status: 'active' })

      act(() => {
        capturedCallbacks.onSessionResumed?.(resumedSession, [])
      })

      expect(result.current.resumeKey).toBe(0)
    })
  })

  describe('worker-activity', () => {
    it('should update workerActivityStates', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      act(() => {
        capturedCallbacks.onWorkerActivity?.('session-1', 'agent-worker-1', 'active')
      })

      expect(result.current.workerActivityStates['agent-worker-1']).toBe('active')
    })

    it('should sync activityState when worker matches activeTabIdRef', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const refs = createMockRefs()
      refs.activeTabIdRef.current = 'agent-worker-1'
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)

      act(() => {
        capturedCallbacks.onWorkerActivity?.('session-1', 'agent-worker-1', 'asking')
      })

      expect(result.current.activityState).toBe('asking')
    })

    it('should not sync activityState for non-active tab workers', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const refs = createMockRefs()
      refs.activeTabIdRef.current = 'agent-worker-1'
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)

      act(() => {
        capturedCallbacks.onWorkerActivity?.('session-1', 'terminal-worker-1', 'idle')
      })

      expect(result.current.activityState).toBe('unknown')
      expect(result.current.workerActivityStates['terminal-worker-1']).toBe('idle')
    })

    it('should ignore events for other sessions', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      act(() => {
        capturedCallbacks.onWorkerActivity?.('other-session', 'agent-worker-1', 'active')
      })

      expect(result.current.workerActivityStates).toEqual({})
    })
  })

  describe('worker-restarted', () => {
    it('should reset workerActivityStates for the restarted worker', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      // Set initial activity state
      act(() => {
        capturedCallbacks.onWorkerActivity?.('session-1', 'agent-worker-1', 'active')
      })
      expect(result.current.workerActivityStates['agent-worker-1']).toBe('active')

      // Restart the worker
      act(() => {
        capturedCallbacks.onWorkerRestarted?.('session-1', 'agent-worker-1', 'idle')
      })

      expect(result.current.workerActivityStates['agent-worker-1']).toBe('idle')
    })

    it('should sync activityState when restarted worker matches activeTabIdRef', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const refs = createMockRefs()
      refs.activeTabIdRef.current = 'agent-worker-1'
      const options = createDefaultOptions({
        updateTabsFromSessionRef: refs.updateTabsFromSessionRef,
        activeTabIdRef: refs.activeTabIdRef,
      })

      const { result } = await mountHook(options)

      act(() => {
        capturedCallbacks.onWorkerRestarted?.('session-1', 'agent-worker-1', 'idle')
      })

      expect(result.current.activityState).toBe('idle')
    })

    it('should ignore events for other sessions', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      act(() => {
        capturedCallbacks.onWorkerRestarted?.('other-session', 'agent-worker-1', 'idle')
      })

      expect(result.current.workerActivityStates).toEqual({})
    })
  })

  describe('worker-message', () => {
    it('should update lastMessage', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())
      expect(result.current.lastMessage).toBeNull()

      const message: WorkerMessage = {
        id: 'msg-1',
        sessionId: 'session-1',
        fromWorkerId: 'agent-worker-1',
        fromWorkerName: 'Claude Code',
        toWorkerId: 'terminal-worker-1',
        toWorkerName: 'Terminal',
        content: 'Hello',
        timestamp: new Date().toISOString(),
      }

      act(() => {
        capturedCallbacks.onWorkerMessage?.(message)
      })

      expect(result.current.lastMessage).toEqual(message)
    })

    it('should ignore messages for other sessions', async () => {
      const session = createMockSession({ status: 'active' })
      getSessionResponse = session

      const { result } = await mountHook(createDefaultOptions())

      const message: WorkerMessage = {
        id: 'msg-1',
        sessionId: 'other-session',
        fromWorkerId: 'agent-worker-1',
        fromWorkerName: 'Claude Code',
        toWorkerId: 'terminal-worker-1',
        toWorkerName: 'Terminal',
        content: 'Hello',
        timestamp: new Date().toISOString(),
      }

      act(() => {
        capturedCallbacks.onWorkerMessage?.(message)
      })

      expect(result.current.lastMessage).toBeNull()
    })
  })

  describe('worker creation without session-updated (Issue #1586)', () => {
    // Reproduces the real production wiring SessionPage.tsx uses to break the
    // circular dependency between the two hooks (see SessionPage.tsx's
    // `updateTabsFromSessionRef` / `sessionActiveTabIdRef` comment), so that
    // `addAgentTab`'s real fetch-driven POST and `useSessionPageState`'s real
    // `session-updated` handling interact exactly as they do in production.
    function useSessionPageAndTabs(sessionId: string) {
      // `useRef` (not a plain object literal) is required here: the ref must
      // keep a STABLE identity across re-renders of this combinator, because
      // useSessionPageState's callbacks close over the ref object once (via
      // useCallback) and read `.current` later, from inside a WS event
      // handler -- exactly SessionPage.tsx's own `updateTabsFromSessionRef` /
      // `sessionActiveTabIdRef` pattern (see SessionPage.tsx lines ~170-210).
      // A fresh object per render would silently break that wiring.
      const activeTabIdRef = useRef<string | null>(null)
      const updateTabsFromSessionRef = useRef<(w: Worker[]) => void>(() => {})

      const sessionPageState = useSessionPageState({
        sessionId,
        updateTabsFromSessionRef,
        activeTabIdRef,
      })

      const activeSession = sessionPageState.state.type === 'active' ? sessionPageState.state.session : null

      const tabManagement = useTabManagement({
        sessionId,
        activeSession,
        urlWorkerId: undefined,
        navigateToWorker: () => {},
        navigateToSession: () => {},
        showError: () => {},
        workerActivityStates: sessionPageState.workerActivityStates,
        setActivityState: sessionPageState.setActivityState,
        setExitInfo: () => {},
      })

      activeTabIdRef.current = tabManagement.activeTabId
      updateTabsFromSessionRef.current = tabManagement.updateTabsFromSession

      return { sessionPageState, tabManagement }
    }

    it('does not add the new worker to session.workers from the tab-added response alone (no session-updated delivered)', async () => {
      const initialSession = createMockSession({ status: 'active' })
      getSessionResponse = initialSession

      const newEmbeddedWorker: Worker = {
        id: 'new-embedded-1',
        type: 'embedded-agent',
        name: 'Local GPT',
        embeddedAgentId: 'embedded-def-1',
        createdAt: new Date().toISOString(),
        activated: false,
        autoCompaction: true, reasoningEffort: null, hasParameterOverride: false,
        contextWindowTokens: 128_000,
      }
      createWorkerResponse = () => ({ worker: newEmbeddedWorker })

      const { result } = renderHook(() => useSessionPageAndTabs('session-1'), {
        wrapper: createContextWrapper(),
      })

      // Flush initial session load
      await act(async () => {})
      expect(result.current.sessionPageState.state.type).toBe('active')

      // Real production path: useTabManagement.addAgentTab -> createWorker POST.
      // No session-updated WS event is delivered as part of this sequence.
      await act(async () => {
        await result.current.tabManagement.addAgentTab({
          type: 'embedded-agent',
          embeddedAgentId: 'embedded-def-1',
        })
      })

      // This is the stable architectural fact this test guards: the tab was
      // added (activeTabId moved to the new worker) but session.workers --
      // owned exclusively by useSessionPageState's session-updated handling
      // -- is never touched by the tab-added response alone. R1 (server-side,
      // worker-lifecycle-manager.ts) is what closes this gap by emitting a
      // session-updated event after worker creation; this test pins the
      // client-side half of the contract that R1 relies on (session.workers
      // does NOT update itself from any other signal), so a future client
      // change that starts mutating session.workers from addAgentTab's
      // response directly -- reintroducing a second, inconsistent source of
      // truth -- would break this pin.
      expect(result.current.tabManagement.activeTabId).toBe('new-embedded-1')
      const state = result.current.sessionPageState.state
      const workers = state.type === 'active' ? state.session.workers : []
      expect(workers.some(w => w.id === 'new-embedded-1')).toBe(false)
    })

    it('resolves the three embedded-agent derivations once session-updated delivers the new worker (Issue #1586)', async () => {
      const initialSession = createMockSession({ status: 'active' })
      getSessionResponse = initialSession

      const newEmbeddedWorker: Worker = {
        id: 'new-embedded-1',
        type: 'embedded-agent',
        name: 'Local GPT',
        embeddedAgentId: 'embedded-def-1',
        createdAt: new Date().toISOString(),
        activated: false,
        autoCompaction: true, reasoningEffort: null, hasParameterOverride: false,
        contextWindowTokens: 128_000,
      }
      createWorkerResponse = () => ({ worker: newEmbeddedWorker })

      const { result } = renderHook(() => useSessionPageAndTabs('session-1'), {
        wrapper: createContextWrapper(),
      })

      await act(async () => {})

      await act(async () => {
        await result.current.tabManagement.addAgentTab({
          type: 'embedded-agent',
          embeddedAgentId: 'embedded-def-1',
        })
      })

      // Now deliver the session-updated event through the REAL app-WS message
      // handling path (the captured onSessionUpdated callback registered by
      // useSessionPageState's useAppWsEvent call), carrying the session with
      // the new worker present in session.workers -- what R1 (server-side,
      // worker-lifecycle-manager.ts createWorker) now emits after worker
      // creation.
      const updatedSession: Session = {
        ...initialSession,
        workers: [...initialSession.workers, newEmbeddedWorker],
      }

      act(() => {
        capturedCallbacks.onSessionUpdated?.(updatedSession)
      })

      const state = result.current.sessionPageState.state
      const workers = state.type === 'active' ? state.session.workers : []
      expect(workers.some(w => w.id === 'new-embedded-1')).toBe(true)

      expect(resolveActiveEmbeddedAgentId(workers, result.current.tabManagement.activeTabId)).toBe('embedded-def-1')
      expect(resolveActiveEmbeddedAutoCompaction(workers, result.current.tabManagement.activeTabId)).toBe(true)
      expect(resolveActiveEmbeddedContextWindowTokens(workers, result.current.tabManagement.activeTabId)).toBe(128_000)
    })
  })
})
