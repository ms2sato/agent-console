import { describe, it, expect, beforeEach, mock, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type { AppBindings } from '../../app-context.js';
import { onApiError } from '../../lib/error-handler.js';
import { rootLogger } from '../../lib/logger.js';
import { asAppContext } from '../../__tests__/test-utils.js';
import { AnnotationService } from '../../services/annotation-service.js';
import { reviewQueue } from '../review-queue.js';
import { writePtyNotification, type WritePtyNotificationParams } from '../../lib/pty-notification.js';
import type { ReviewAnnotationInput, ReviewComment, ReviewQueueGroup } from '@agent-console/shared';

const mockBroadcastToApp = mock(() => {});

function validInput(): ReviewAnnotationInput {
  return {
    annotations: [
      {
        file: 'src/index.ts',
        startLine: 10,
        endLine: 20,
        reason: 'Complex logic needs review',
      },
    ],
    summary: {
      totalFiles: 5,
      reviewFiles: 2,
      mechanicalFiles: 3,
      confidence: 'high' as const,
    },
  };
}

function createMockSessionManager(sessions: Record<string, { title?: string; parentSessionId?: string; workers: { id: string; type: string }[] }> = {}) {
  const writeWorkerInput = mock((_sessionId: string, _workerId: string, _data: string) => true);
  return {
    getSession: (id: string) => sessions[id],
    writeWorkerInput,
    // The live-target path of the real delivery: typed into the PTY, or refused when it is not active.
    deliverWorkerNotification: async (sessionId: string, workerId: string, params: object) => {
      const { written } = writePtyNotification({
        ...params,
        writeInput: (data: string) => writeWorkerInput(sessionId, workerId, data),
      } as WritePtyNotificationParams);
      return written ? { ok: true } : { ok: false, error: 'inactive', reason: 'pty-inactive' };
    },
  };
}

describe('Review Queue API', () => {
  let app: Hono<AppBindings>;
  let mockSessionManager: ReturnType<typeof createMockSessionManager>;
  let annotationService: AnnotationService;

  beforeEach(() => {
    annotationService = new AnnotationService();

    mockBroadcastToApp.mockClear();

    mockSessionManager = createMockSessionManager({
      'sess-1': { title: 'Worker Session 1', workers: [{ id: 'worker-1', type: 'git-diff' }] },
      'sess-2': { title: 'Worker Session 2', workers: [{ id: 'worker-2', type: 'git-diff' }] },
      'orchestrator': {
        title: 'Orchestrator Session',
        workers: [{ id: 'agent-w', type: 'agent' }],
      },
    });

    app = new Hono<AppBindings>();
    app.use('*', async (c, next) => {
      c.set('appContext', asAppContext({ sessionManager: mockSessionManager as never, annotationService, broadcastToApp: mockBroadcastToApp }));
      await next();
    });
    app.onError(onApiError);
    app.route('/api/review-queue', reviewQueue);
  });

  // ===========================================================================
  // GET /api/review-queue
  // ===========================================================================

  describe('GET /api/review-queue', () => {
    it('should return empty array when no pending reviews', async () => {
      const res = await app.request('/api/review-queue');
      expect(res.status).toBe(200);
      const body = await res.json() as ReviewQueueGroup[];
      expect(body).toEqual([]);
    });

    it('should return pending reviews grouped by source session', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });
      annotationService.setAnnotations('worker-2', validInput(), {
        sessionId: 'sess-2',
        sourceSessionId: 'orchestrator',
      });

      const res = await app.request('/api/review-queue');
      expect(res.status).toBe(200);
      const body = await res.json() as ReviewQueueGroup[];
      expect(body).toHaveLength(1);
      expect(body[0].sourceSessionId).toBe('orchestrator');
      expect(body[0].sourceSessionTitle).toBe('Orchestrator Session');
      expect(body[0].items).toHaveLength(2);
    });

    it('should exclude completed reviews', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });
      annotationService.updateStatus('worker-1', 'completed');

      const res = await app.request('/api/review-queue');
      expect(res.status).toBe(200);
      const body = await res.json() as ReviewQueueGroup[];
      expect(body).toEqual([]);
    });

    it('should include parentSessionId and parentSessionTitle when session has a parent', async () => {
      // Override mock with sessions that have parentSessionId
      const sessionsWithParent = createMockSessionManager({
        'sess-1': {
          title: 'Worker Session 1',
          parentSessionId: 'orchestrator',
          workers: [{ id: 'worker-1', type: 'git-diff' }],
        },
        'orchestrator': {
          title: 'Orchestrator Session',
          workers: [{ id: 'agent-w', type: 'agent' }],
        },
      });

      const localApp = new Hono<AppBindings>();
      localApp.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          sessionManager: sessionsWithParent as never,
          annotationService,
          broadcastToApp: mockBroadcastToApp,
        }));
        await next();
      });
      localApp.onError(onApiError);
      localApp.route('/api/review-queue', reviewQueue);

      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await localApp.request('/api/review-queue');
      expect(res.status).toBe(200);
      const body = await res.json() as ReviewQueueGroup[];
      expect(body).toHaveLength(1);
      const item = body[0].items[0];
      expect(item.parentSessionId).toBe('orchestrator');
      expect(item.parentSessionTitle).toBe('Orchestrator Session');
    });

    it('should use parentSessionId as fallback title when parent session has no title', async () => {
      const sessionsWithUntitledParent = createMockSessionManager({
        'sess-1': {
          title: 'Worker Session 1',
          parentSessionId: 'parent-no-title',
          workers: [{ id: 'worker-1', type: 'git-diff' }],
        },
        'parent-no-title': {
          workers: [],
        },
        'orchestrator': {
          title: 'Orchestrator Session',
          workers: [{ id: 'agent-w', type: 'agent' }],
        },
      });

      const localApp = new Hono<AppBindings>();
      localApp.use('*', async (c, next) => {
        c.set('appContext', asAppContext({
          sessionManager: sessionsWithUntitledParent as never,
          annotationService,
          broadcastToApp: mockBroadcastToApp,
        }));
        await next();
      });
      localApp.onError(onApiError);
      localApp.route('/api/review-queue', reviewQueue);

      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await localApp.request('/api/review-queue');
      expect(res.status).toBe(200);
      const body = await res.json() as ReviewQueueGroup[];
      const item = body[0].items[0];
      expect(item.parentSessionId).toBe('parent-no-title');
      expect(item.parentSessionTitle).toBe('parent-no-title');
    });

    it('should not include parent fields when session has no parent', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await app.request('/api/review-queue');
      expect(res.status).toBe(200);
      const body = await res.json() as ReviewQueueGroup[];
      const item = body[0].items[0];
      expect(item.parentSessionId).toBeUndefined();
      expect(item.parentSessionTitle).toBeUndefined();
    });

    it('should not include annotations without sourceSessionId', async () => {
      annotationService.setAnnotations('worker-1', validInput(), { sessionId: 'sess-1' });

      const res = await app.request('/api/review-queue');
      expect(res.status).toBe(200);
      const body = await res.json() as ReviewQueueGroup[];
      expect(body).toEqual([]);
    });
  });

  // ===========================================================================
  // POST /api/review-queue/:workerId/comments
  // ===========================================================================

  describe('POST /api/review-queue/:workerId/comments', () => {
    it('should create comment and return 201', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await app.request('/api/review-queue/worker-1/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'src/index.ts', line: 15, body: 'Needs refactoring' }),
      });

      expect(res.status).toBe(201);
      const comment = await res.json() as ReviewComment;
      expect(comment.file).toBe('src/index.ts');
      expect(comment.line).toBe(15);
      expect(comment.body).toBe('Needs refactoring');
      expect(comment.id).toBeString();
      expect(comment.createdAt).toBeString();

      // Verify PTY notification was sent to source session's agent worker via writePtyNotification
      expect(mockSessionManager.writeWorkerInput).toHaveBeenCalledWith(
        'orchestrator', 'agent-w', expect.stringContaining('[internal:review-comment]'),
      );
      // Verify structured notification format includes key=value fields
      const notificationCall = (mockSessionManager.writeWorkerInput as ReturnType<typeof mock>).mock.calls[0];
      const notification = notificationCall[2] as string;
      expect(notification).toContain('session=');
      expect(notification).toContain('file=src/index.ts');
      expect(notification).toContain('line=15');
      expect(notification).toContain('intent=triage');

      // Verify broadcastToApp was called
      expect(mockBroadcastToApp).toHaveBeenCalledWith({ type: 'review-queue-updated' });
    });

    it('warns and still returns 201 when the PTY nudge is rejected (writeWorkerInput returns false, Issue #1654)', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });
      (mockSessionManager.writeWorkerInput as ReturnType<typeof mock>).mockImplementation(() => false);

      const warnSpy = spyOn(rootLogger, 'warn');
      try {
        const res = await app.request('/api/review-queue/worker-1/comments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ file: 'src/index.ts', line: 15, body: 'Needs refactoring' }),
        });

        // The comment annotation is still recorded; only the PTY nudge failed.
        expect(res.status).toBe(201);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][1]).toContain('PTY nudge');
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('should return 404 for unknown worker', async () => {
      const res = await app.request('/api/review-queue/nonexistent/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'a.ts', line: 1, body: 'test' }),
      });

      expect(res.status).toBe(404);
    });

    it('should return 400 for non-review-queue item', async () => {
      annotationService.setAnnotations('worker-1', validInput());

      const res = await app.request('/api/review-queue/worker-1/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'a.ts', line: 1, body: 'test' }),
      });

      expect(res.status).toBe(400);
    });

    it('should validate request body - missing file', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await app.request('/api/review-queue/worker-1/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ line: 1, body: 'test' }),
      });

      expect(res.status).toBe(400);
    });

    it('should validate request body - empty body', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await app.request('/api/review-queue/worker-1/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'a.ts', line: 1, body: '' }),
      });

      expect(res.status).toBe(400);
    });

    it('should validate request body - invalid line number', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await app.request('/api/review-queue/worker-1/comments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: 'a.ts', line: 0, body: 'test' }),
      });

      expect(res.status).toBe(400);
    });
  });

  // ===========================================================================
  // PATCH /api/review-queue/:workerId/status
  // ===========================================================================

  describe('PATCH /api/review-queue/:workerId/status', () => {
    it('should update status to completed', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await app.request('/api/review-queue/worker-1/status', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json() as { workerId: string; status: string };
      expect(body.workerId).toBe('worker-1');
      expect(body.status).toBe('completed');

      // Verify the status was actually updated
      const annotations = annotationService.getAnnotations('worker-1');
      expect(annotations!.status).toBe('completed');

      // Verify broadcastToApp was called
      expect(mockBroadcastToApp).toHaveBeenCalledWith({ type: 'review-queue-updated' });
    });

    it('warns and still returns 200 when the PTY nudge is rejected (writeWorkerInput returns false, Issue #1654)', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });
      (mockSessionManager.writeWorkerInput as ReturnType<typeof mock>).mockImplementation(() => false);

      const warnSpy = spyOn(rootLogger, 'warn');
      try {
        const res = await app.request('/api/review-queue/worker-1/status', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'completed' }),
        });

        // The status update is still applied; only the PTY nudge failed.
        expect(res.status).toBe(200);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy.mock.calls[0][1]).toContain('PTY nudge');
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('should return 404 for unknown worker', async () => {
      const res = await app.request('/api/review-queue/nonexistent/status', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      });

      expect(res.status).toBe(404);
    });

    it('should return 400 for non-review-queue item', async () => {
      annotationService.setAnnotations('worker-1', validInput());

      const res = await app.request('/api/review-queue/worker-1/status', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      });

      expect(res.status).toBe(400);
    });

    it('should reject invalid status value', async () => {
      annotationService.setAnnotations('worker-1', validInput(), {
        sessionId: 'sess-1',
        sourceSessionId: 'orchestrator',
      });

      const res = await app.request('/api/review-queue/worker-1/status', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'invalid' }),
      });

      expect(res.status).toBe(400);
    });
  });
});
