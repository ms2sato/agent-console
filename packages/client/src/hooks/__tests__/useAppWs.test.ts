import { describe, it, expect, mock, beforeEach, afterEach, spyOn } from 'bun:test';
import { renderHook, act } from '@testing-library/react';
import { API_SCHEMA_VERSION } from '@agent-console/shared';
import { useAppWsEvent, useAppWsState, FRAME_DRIVEN_HANDLERS } from '../useAppWs';
import { listReconnectInvalidationKeys, _resetReconnectInvalidation } from '../../lib/reconnect-invalidation';
import { todoKeys } from '../../lib/query-keys';
import { _reset as resetWebSocket, connect } from '../../lib/app-websocket';
import { MockWebSocket, installMockWebSocket } from '../../test/mock-websocket';

describe('useAppWsState', () => {
  let consoleLogSpy: ReturnType<typeof spyOn>;
  let consoleErrorSpy: ReturnType<typeof spyOn>;
  let restoreWebSocket: () => void;
  let originalLocation: Location;

  beforeEach(() => {
    originalLocation = window.location;
    restoreWebSocket = installMockWebSocket();

    // Mock window.location
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:', host: 'localhost:3000' },
      writable: true,
    });

    // Suppress console output
    consoleLogSpy = spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});

    // Reset singleton state
    resetWebSocket();
  });

  afterEach(() => {
    restoreWebSocket();
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
    });
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  describe('state selection', () => {
    it('should select connected state', () => {
      // First connect via useAppWsEvent
      renderHook(() => useAppWsEvent());

      const { result } = renderHook(() => useAppWsState(s => s.connected));

      expect(result.current).toBe(false);

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
      });

      expect(result.current).toBe(true);
    });

    it('should select sessionsSynced state', () => {
      renderHook(() => useAppWsEvent());

      const { result } = renderHook(() => useAppWsState(s => s.sessionsSynced));

      expect(result.current).toBe(false);

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'sessions-sync', sessions: [], activityStates: [] })
        );
      });

      expect(result.current).toBe(true);
    });

    it('should select agentsSynced state', () => {
      renderHook(() => useAppWsEvent());

      const { result } = renderHook(() => useAppWsState(s => s.agentsSynced));

      expect(result.current).toBe(false);

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'agents-sync', agents: [] })
        );
      });

      expect(result.current).toBe(true);
    });

    it('should support multiple concurrent subscriptions with different selectors', () => {
      renderHook(() => useAppWsEvent());

      const { result: connectedResult } = renderHook(() => useAppWsState(s => s.connected));
      const { result: syncedResult } = renderHook(() => useAppWsState(s => s.sessionsSynced));

      expect(connectedResult.current).toBe(false);
      expect(syncedResult.current).toBe(false);

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
      });

      // Only connected should change
      expect(connectedResult.current).toBe(true);
      expect(syncedResult.current).toBe(false);

      act(() => {
        ws?.simulateMessage(
          JSON.stringify({ type: 'sessions-sync', sessions: [], activityStates: [] })
        );
      });

      // Now both should be true
      expect(connectedResult.current).toBe(true);
      expect(syncedResult.current).toBe(true);
    });
  });
});

describe('useAppWsEvent', () => {
  let consoleLogSpy: ReturnType<typeof spyOn>;
  let consoleErrorSpy: ReturnType<typeof spyOn>;
  let restoreWebSocket: () => void;
  let originalLocation: Location;

  beforeEach(() => {
    originalLocation = window.location;
    restoreWebSocket = installMockWebSocket();

    // Mock window.location
    Object.defineProperty(window, 'location', {
      value: { protocol: 'http:', host: 'localhost:3000' },
      writable: true,
    });

    // Suppress console output
    consoleLogSpy = spyOn(console, 'log').mockImplementation(() => {});
    consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});

    // Reset singleton state
    resetWebSocket();
  });

  afterEach(() => {
    restoreWebSocket();
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
    });
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
  });

  describe('connection', () => {
    it('should connect on mount when not connected', () => {
      renderHook(() => useAppWsEvent());

      const ws = MockWebSocket.getLastInstance();
      expect(ws).toBeDefined();
      expect(ws?.url).toBe('ws://localhost:3000/ws/app');
    });

    it('should send request-sync on mount when already connected (navigation case)', () => {
      // Simulate: User was on Dashboard, navigated away, WebSocket stayed connected
      connect();
      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
      });

      // Clear send mock to isolate the request-sync call
      ws?.send.mockClear();

      // Now mount the hook (simulating returning to Dashboard)
      renderHook(() => useAppWsEvent());

      // Should send request-sync instead of creating new connection
      expect(ws?.send).toHaveBeenCalledWith(JSON.stringify({ type: 'request-sync' }));
      // Should not create a new WebSocket
      expect(MockWebSocket.getInstances().length).toBe(1);
    });

    it('should not send request-sync when connecting for the first time', () => {
      renderHook(() => useAppWsEvent());

      const ws = MockWebSocket.getLastInstance();
      // Before connection opens, send should not be called
      expect(ws?.send).not.toHaveBeenCalled();
    });
  });

  describe('message handling', () => {
    it('should call onSessionsSync for sessions-sync message', () => {
      const onSessionsSync = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionsSync }));

      const ws = MockWebSocket.getLastInstance();
      const mockSessions = [
        { id: 'session-1', type: 'quick', locationPath: '/path/1', status: 'active', activationState: 'running', createdAt: '2024-01-01', workers: [], isShared: false, prepareForConversion: null, recoveryState: 'healthy' },
        { id: 'session-2', type: 'quick', locationPath: '/path/2', status: 'active', activationState: 'running', createdAt: '2024-01-01', workers: [], isShared: false, prepareForConversion: null, recoveryState: 'healthy' },
      ];
      const mockActivityStates = [
        { sessionId: 'session-1', workerId: 'worker-1', activityState: 'active' },
      ];

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'sessions-sync',
            sessions: mockSessions,
            activityStates: mockActivityStates,
          })
        );
      });

      expect(onSessionsSync).toHaveBeenCalledWith(mockSessions, mockActivityStates);
    });

    it('should call onSessionCreated for session-created message', () => {
      const onSessionCreated = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionCreated }));

      const ws = MockWebSocket.getLastInstance();
      const mockSession = { id: 'session-1', type: 'quick', locationPath: '/path/1', status: 'active', activationState: 'running', createdAt: '2024-01-01', workers: [], isShared: false, prepareForConversion: null, recoveryState: 'healthy' };

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'session-created',
            session: mockSession,
          })
        );
      });

      expect(onSessionCreated).toHaveBeenCalledWith(mockSession);
    });

    it('should call onSessionUpdated for session-updated message', () => {
      const onSessionUpdated = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionUpdated }));

      const ws = MockWebSocket.getLastInstance();
      const mockSession = { id: 'session-1', type: 'quick', locationPath: '/path/1', status: 'active', activationState: 'running', createdAt: '2024-01-01', workers: [], title: 'Updated Title', isShared: false, prepareForConversion: null, recoveryState: 'healthy' };

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'session-updated',
            session: mockSession,
          })
        );
      });

      expect(onSessionUpdated).toHaveBeenCalledWith(mockSession);
    });

    it('should call onSessionDeleted for session-deleted message', () => {
      const onSessionDeleted = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionDeleted }));

      const ws = MockWebSocket.getLastInstance();

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'session-deleted',
            sessionId: 'session-1',
          })
        );
      });

      expect(onSessionDeleted).toHaveBeenCalledWith('session-1');
    });

    it('should call onWorkerActivity for worker-activity message', () => {
      const onWorkerActivity = mock(() => {});
      renderHook(() => useAppWsEvent({ onWorkerActivity }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'worker-activity',
            sessionId: 'session-1',
            workerId: 'worker-1',
            activityState: 'active',
          })
        );
      });

      expect(onWorkerActivity).toHaveBeenCalledWith('session-1', 'worker-1', 'active');
    });

    it('should handle invalid JSON gracefully', () => {
      const onSessionsSync = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionsSync }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage('not valid json');
      });

      expect(onSessionsSync).not.toHaveBeenCalled();
      expect(consoleErrorSpy).toHaveBeenCalled();
    });

    it('should handle unknown message types gracefully', () => {
      const onSessionsSync = mock(() => {});
      const onWorkerActivity = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionsSync, onWorkerActivity }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(JSON.stringify({ type: 'unknown-type', data: 'test' }));
      });

      expect(onSessionsSync).not.toHaveBeenCalled();
      expect(onWorkerActivity).not.toHaveBeenCalled();
    });

    it('should treat a schema-version frame as a no-op for app event handlers', () => {
      // The schema-version frame is a transport-layer concern: it must not
      // invoke any app event callback and must not surface a parse error.
      const onSessionsSync = mock(() => {});
      const onWorkerActivity = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionsSync, onWorkerActivity }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'schema-version', version: API_SCHEMA_VERSION })
        );
      });

      expect(onSessionsSync).not.toHaveBeenCalled();
      expect(onWorkerActivity).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('should treat an orchestrator-designation-changed frame as a no-op for unrelated app event handlers', () => {
      // This message only invokes onOrchestratorDesignationChanged; this pins
      // that an unrelated callback is left untouched and the frame parses
      // without surfacing a parse error.
      const onSessionsSync = mock(() => {});
      const onWorkerActivity = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionsSync, onWorkerActivity }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'orchestrator-designation-changed',
            repositoryId: 'repo-1',
            orchestratorSessionIds: ['session-1'],
            changedSessionId: 'session-1',
            action: 'added',
          })
        );
      });

      expect(onSessionsSync).not.toHaveBeenCalled();
      expect(onWorkerActivity).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('should call onAgentsSync for agents-sync message', () => {
      const onAgentsSync = mock(() => {});
      renderHook(() => useAppWsEvent({ onAgentsSync }));

      const ws = MockWebSocket.getLastInstance();
      const mockAgents = [
        {
          id: 'agent-1',
          name: 'Test Agent',
          commandTemplate: 'test {{prompt}}',
          isBuiltIn: false,
          createdAt: '2024-01-01',
          capabilities: { supportsContinue: false, supportsHeadlessMode: false, supportsActivityDetection: false },
        },
      ];

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'agents-sync',
            agents: mockAgents,
          })
        );
      });

      expect(onAgentsSync).toHaveBeenCalledWith(mockAgents);
    });

    it('should call onAgentCreated for agent-created message', () => {
      const onAgentCreated = mock(() => {});
      renderHook(() => useAppWsEvent({ onAgentCreated }));

      const ws = MockWebSocket.getLastInstance();
      const mockAgent = {
        id: 'agent-1',
        name: 'New Agent',
        commandTemplate: 'newagent {{prompt}}',
        isBuiltIn: false,
        createdAt: '2024-01-01',
        capabilities: { supportsContinue: false, supportsHeadlessMode: false, supportsActivityDetection: false },
      };

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'agent-created',
            agent: mockAgent,
          })
        );
      });

      expect(onAgentCreated).toHaveBeenCalledWith(mockAgent);
    });

    it('should call onAgentUpdated for agent-updated message', () => {
      const onAgentUpdated = mock(() => {});
      renderHook(() => useAppWsEvent({ onAgentUpdated }));

      const ws = MockWebSocket.getLastInstance();
      const mockAgent = {
        id: 'agent-1',
        name: 'Updated Agent',
        commandTemplate: 'updated {{prompt}}',
        isBuiltIn: false,
        createdAt: '2024-01-01',
        capabilities: { supportsContinue: true, supportsHeadlessMode: false, supportsActivityDetection: false },
      };

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'agent-updated',
            agent: mockAgent,
          })
        );
      });

      expect(onAgentUpdated).toHaveBeenCalledWith(mockAgent);
    });

    it('should call onAgentDeleted for agent-deleted message', () => {
      const onAgentDeleted = mock(() => {});
      renderHook(() => useAppWsEvent({ onAgentDeleted }));

      const ws = MockWebSocket.getLastInstance();

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'agent-deleted',
            agentId: 'agent-1',
          })
        );
      });

      expect(onAgentDeleted).toHaveBeenCalledWith('agent-1');
    });

    // The embedded-agent registry (packages/client/src/components/sessions/hooks/
    // useEmbeddedAgents.ts, consumed by AddAgentWorkerMenu) is the first real
    // consumer of these frames -- see useEmbeddedAgentRegistrySync.ts for the
    // handler wiring that keeps its query cache live.
    const makeEmbeddedAgent = () => ({
      id: 'embedded-agent-1',
      name: 'Local GPT',
      engine: 'openai-api',
      provider: { baseUrl: 'https://api.example.com/v1', model: 'gpt-4o' },
      isBuiltIn: false,
      createdBy: 'alice',
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
    });

    it('should call onEmbeddedAgentCreated for embedded-agent-created message', () => {
      const onEmbeddedAgentCreated = mock(() => {});
      renderHook(() => useAppWsEvent({ onEmbeddedAgentCreated }));

      const ws = MockWebSocket.getLastInstance();
      const mockEmbeddedAgent = makeEmbeddedAgent();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'embedded-agent-created', embeddedAgent: mockEmbeddedAgent })
        );
      });

      expect(onEmbeddedAgentCreated).toHaveBeenCalledWith(mockEmbeddedAgent);
    });

    it('should call onEmbeddedAgentUpdated for embedded-agent-updated message', () => {
      const onEmbeddedAgentUpdated = mock(() => {});
      renderHook(() => useAppWsEvent({ onEmbeddedAgentUpdated }));

      const ws = MockWebSocket.getLastInstance();
      const mockEmbeddedAgent = makeEmbeddedAgent();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'embedded-agent-updated', embeddedAgent: mockEmbeddedAgent })
        );
      });

      expect(onEmbeddedAgentUpdated).toHaveBeenCalledWith(mockEmbeddedAgent);
    });

    it('should call onEmbeddedAgentDeleted for embedded-agent-deleted message', () => {
      const onEmbeddedAgentDeleted = mock(() => {});
      renderHook(() => useAppWsEvent({ onEmbeddedAgentDeleted }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'embedded-agent-deleted', embeddedAgentId: 'embedded-agent-1' })
        );
      });

      expect(onEmbeddedAgentDeleted).toHaveBeenCalledWith('embedded-agent-1');
    });

    it('embedded-agent frames are not routed to the unrelated terminal-agent handlers', () => {
      const onSessionsSync = mock(() => {});
      const onAgentCreated = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionsSync, onAgentCreated }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'embedded-agent-created', embeddedAgent: makeEmbeddedAgent() })
        );
      });

      expect(onAgentCreated).not.toHaveBeenCalled();
      expect(onSessionsSync).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('should not disturb already-synced app state when an embedded-agent frame arrives', () => {
      renderHook(() => useAppWsEvent());
      const { result } = renderHook(() => useAppWsState(s => s.sessionsSynced));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'sessions-sync', sessions: [], activityStates: [] })
        );
      });
      expect(result.current).toBe(true);

      act(() => {
        ws?.simulateMessage(
          JSON.stringify({ type: 'embedded-agent-created', embeddedAgent: makeEmbeddedAgent() })
        );
      });

      // The embedded-agent frame must leave existing sync state untouched.
      expect(result.current).toBe(true);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    });

    it('should call onSessionPaused for session-paused message', () => {
      const onSessionPaused = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionPaused }));

      const ws = MockWebSocket.getLastInstance();
      const mockSession = {
        id: 'session-1',
        type: 'quick',
        locationPath: '/path/1',
        status: 'inactive',
        activationState: 'hibernated',
        createdAt: '2024-01-01',
        workers: [],
        pausedAt: '2026-01-01T00:00:00.000Z',
        isShared: false,
        prepareForConversion: null,
        recoveryState: 'healthy',
      };

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'session-paused',
            session: mockSession,
          })
        );
      });

      expect(onSessionPaused).toHaveBeenCalledWith(mockSession);
    });

    it('should call onSessionResumed for session-resumed message', () => {
      const onSessionResumed = mock(() => {});
      renderHook(() => useAppWsEvent({ onSessionResumed }));

      const ws = MockWebSocket.getLastInstance();
      const mockSession = { id: 'session-1', type: 'quick', locationPath: '/path/1', status: 'active', activationState: 'running', createdAt: '2024-01-01', workers: [], isShared: false, prepareForConversion: null, recoveryState: 'healthy' };
      const mockActivityStates = [
        { sessionId: 'session-1', workerId: 'worker-1', activityState: 'active' },
      ];

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'session-resumed',
            session: mockSession,
            activityStates: mockActivityStates,
          })
        );
      });

      expect(onSessionResumed).toHaveBeenCalledWith(mockSession, mockActivityStates);
    });

    it('should call onWorkerRestarted for worker-restarted message', () => {
      const onWorkerRestarted = mock(() => {});
      renderHook(() => useAppWsEvent({ onWorkerRestarted }));

      const ws = MockWebSocket.getLastInstance();

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'worker-restarted',
            sessionId: 'session-1',
            workerId: 'worker-1',
            activityState: 'idle',
          })
        );
      });

      expect(onWorkerRestarted).toHaveBeenCalledWith('session-1', 'worker-1', 'idle');
    });

    it('should call onWorktreePullCompleted for worktree-pull-completed message', () => {
      const onWorktreePullCompleted = mock(() => {});
      renderHook(() => useAppWsEvent({ onWorktreePullCompleted }));

      const ws = MockWebSocket.getLastInstance();
      const payload = {
        type: 'worktree-pull-completed' as const,
        taskId: 'task-1',
        worktreePath: '/path/to/worktree',
        branch: 'main',
        commitsPulled: 3,
      };

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(JSON.stringify(payload));
      });

      expect(onWorktreePullCompleted).toHaveBeenCalledWith(payload);
    });

    it('should call onWorktreePullFailed for worktree-pull-failed message', () => {
      const onWorktreePullFailed = mock(() => {});
      renderHook(() => useAppWsEvent({ onWorktreePullFailed }));

      const ws = MockWebSocket.getLastInstance();
      const payload = {
        type: 'worktree-pull-failed' as const,
        taskId: 'task-2',
        worktreePath: '/path/to/worktree',
        error: 'Merge conflict detected',
      };

      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(JSON.stringify(payload));
      });

      expect(onWorktreePullFailed).toHaveBeenCalledWith(payload);
    });

    // Issue #1520: realtime refresh triggers for HTML artifacts and
    // bookmarks. These messages carry only routing metadata (sessionId +
    // id), never renderable content -- see docs/design/notification-center.md's
    // N1.
    it('should call onArtifactCreated for artifact-created message', () => {
      const onArtifactCreated = mock(() => {});
      renderHook(() => useAppWsEvent({ onArtifactCreated, invalidateOnReconnect: [['test-family']] }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'artifact-created', sessionId: 'session-1', artifactId: 'artifact-1' })
        );
      });

      expect(onArtifactCreated).toHaveBeenCalledWith('session-1', 'artifact-1');
    });

    it('should call onArtifactDeleted for artifact-deleted message', () => {
      const onArtifactDeleted = mock(() => {});
      renderHook(() => useAppWsEvent({ onArtifactDeleted, invalidateOnReconnect: [['test-family']] }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'artifact-deleted', sessionId: 'session-1', artifactId: 'artifact-1' })
        );
      });

      expect(onArtifactDeleted).toHaveBeenCalledWith('session-1', 'artifact-1');
    });

    it('should call onBookmarkCreated for bookmark-created message', () => {
      const onBookmarkCreated = mock(() => {});
      renderHook(() => useAppWsEvent({ onBookmarkCreated, invalidateOnReconnect: [['test-family']] }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'bookmark-created', sessionId: 'session-1', bookmarkId: 'bookmark-1' })
        );
      });

      expect(onBookmarkCreated).toHaveBeenCalledWith('session-1', 'bookmark-1');
    });

    it('should call onBookmarkDeleted for bookmark-deleted message', () => {
      const onBookmarkDeleted = mock(() => {});
      renderHook(() => useAppWsEvent({ onBookmarkDeleted, invalidateOnReconnect: [['test-family']] }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({ type: 'bookmark-deleted', sessionId: 'session-1', bookmarkId: 'bookmark-1' })
        );
      });

      expect(onBookmarkDeleted).toHaveBeenCalledWith('session-1', 'bookmark-1');
    });

    it('should call onOrchestratorDesignationChanged with all four fields when a session is added', () => {
      const onOrchestratorDesignationChanged = mock(() => {});
      renderHook(() => useAppWsEvent({ onOrchestratorDesignationChanged }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'orchestrator-designation-changed',
            repositoryId: 'repo-1',
            orchestratorSessionIds: ['session-1', 'session-2'],
            changedSessionId: 'session-2',
            action: 'added',
          })
        );
      });

      expect(onOrchestratorDesignationChanged).toHaveBeenCalledWith(
        'repo-1',
        ['session-1', 'session-2'],
        'session-2',
        'added'
      );
    });

    it('should call onOrchestratorDesignationChanged with all four fields when a session is removed', () => {
      const onOrchestratorDesignationChanged = mock(() => {});
      renderHook(() => useAppWsEvent({ onOrchestratorDesignationChanged }));

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateMessage(
          JSON.stringify({
            type: 'orchestrator-designation-changed',
            repositoryId: 'repo-1',
            orchestratorSessionIds: [],
            changedSessionId: 'session-1',
            action: 'removed',
          })
        );
      });

      expect(onOrchestratorDesignationChanged).toHaveBeenCalledWith('repo-1', [], 'session-1', 'removed');
    });
  });

  // Note: Reconnection logic is now handled by the singleton module (app-websocket.ts)
  // Tests for reconnection should be in the module's test file

  describe('options updates', () => {
    it('should use updated callback references', () => {
      const onSessionsSync1 = mock(() => {});
      const onSessionsSync2 = mock(() => {});

      const { rerender } = renderHook(
        ({ onSessionsSync }) => useAppWsEvent({ onSessionsSync }),
        { initialProps: { onSessionsSync: onSessionsSync1 } }
      );

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
      });

      // Update callback
      rerender({ onSessionsSync: onSessionsSync2 });

      // Send message
      act(() => {
        ws?.simulateMessage(
          JSON.stringify({ type: 'sessions-sync', sessions: [], activityStates: [] })
        );
      });

      expect(onSessionsSync1).not.toHaveBeenCalled();
      expect(onSessionsSync2).toHaveBeenCalled();
    });
  });

  describe('error handling', () => {
    it('should handle WebSocket errors', () => {
      renderHook(() => useAppWsEvent());

      const ws = MockWebSocket.getLastInstance();
      act(() => {
        ws?.simulateOpen();
        ws?.simulateError();
      });

      expect(consoleErrorSpy).toHaveBeenCalled();
    });
  });

  // Note: Stale WebSocket handling tests were removed because the singleton
  // module now manages WebSocket lifecycle. The hook simply subscribes to
  // the singleton and doesn't need to track stale connections.
});

/**
 * Frame-driven handlers must declare their reconnect keys. Reach, measured
 * (each mutation applied alone to hooks/useAppWs.ts, `bunx tsc --noEmit`):
 *   - delete the `[K in FrameDrivenName]?: never` arm of `WithoutFrameDriven`
 *     -> 22 errors, none of them the `@ts-expect-error` line below becoming an
 *     "unused directive": without the arm the union collapses, the frame-driven
 *     names drop out of the options type, and tsc fails at the dispatcher in
 *     useAppWs.ts (8), in the wire-consumption fixture's callback-name rows (8)
 *     and in NotificationBell.test.tsx (6). The pin's reach holds (the mutation is
 *     caught); only a collapsed union, not an unused directive, is how it shows;
 *   - remove a name from `FRAME_DRIVEN_HANDLERS` -> NO type error: that direction
 *     is covered by the runtime registry-completeness test
 *     (reconnect-registry-completeness.test.tsx), not by the type.
 */
describe('useAppWsEvent invalidateOnReconnect', () => {
  let restoreWebSocket: () => void;

  beforeEach(() => {
    restoreWebSocket = installMockWebSocket();
    resetWebSocket();
    _resetReconnectInvalidation();
  });

  afterEach(() => {
    restoreWebSocket();
    _resetReconnectInvalidation();
  });

  it('registers the declared family root', () => {
    renderHook(() => useAppWsEvent({ onTodosUpdated: () => {}, invalidateOnReconnect: [todoKeys.root()] }));

    expect(listReconnectInvalidationKeys()).toEqual([todoKeys.root()]);
  });

  it('registers nothing for a consumer that only has payload handlers', () => {
    renderHook(() => useAppWsEvent({ onSessionsSync: () => {} }));

    expect(listReconnectInvalidationKeys()).toEqual([]);
  });

  it('keeps the registration after the consumer unmounts', () => {
    const { unmount } = renderHook(() => useAppWsEvent({ onTodosUpdated: () => {}, invalidateOnReconnect: [todoKeys.root()] }));

    unmount();

    expect(listReconnectInvalidationKeys()).toEqual([todoKeys.root()]);
  });

  it('a frame-driven handler without invalidateOnReconnect is a compile error; payload handlers alone and a bare call are not', () => {
    // @ts-expect-error a frame-driven handler needs `invalidateOnReconnect`
    renderHook(() => useAppWsEvent({ onTodosUpdated: () => {} }));
    renderHook(() => useAppWsEvent({ onSessionsSync: () => {} }));
    renderHook(() => useAppWsEvent());
    expect(true).toBe(true);
  });

  it('every FRAME_DRIVEN_HANDLERS member is a handler the hook delivers (a wired frame, not a typo)', () => {
    const delivered: string[] = [];
    const handlers = Object.fromEntries(FRAME_DRIVEN_HANDLERS.map((name) => [name, () => delivered.push(name)]));
    renderHook(() => useAppWsEvent({ ...handlers, invalidateOnReconnect: [['x']] }));
    const ws = MockWebSocket.getLastInstance();
    const frames = [
      { type: 'todos-updated', sessionId: null },
      { type: 'artifact-created', sessionId: 's', artifactId: 'a' },
      { type: 'artifact-updated', sessionId: 's', artifactId: 'a' },
      { type: 'artifact-deleted', sessionId: 's', artifactId: 'a' },
      { type: 'bookmark-created', sessionId: 's', bookmarkId: 'b' },
      { type: 'bookmark-deleted', sessionId: 's', bookmarkId: 'b' },
      { type: 'review-queue-updated' },
      { type: 'memo-updated', sessionId: 's', content: 'c' },
    ];
    act(() => {
      ws?.simulateOpen();
      for (const frame of frames) ws?.simulateMessage(JSON.stringify(frame));
    });

    expect(delivered.sort()).toEqual([...FRAME_DRIVEN_HANDLERS].sort());
  });
});
