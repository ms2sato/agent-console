import { describe, it, expect } from 'bun:test';
import {
  ApiError,
  ValidationError,
  NotFoundError,
  ConflictError,
  InternalError,
  SessionDeletingError,
  SessionLifecycleBusyError,
  SessionResumeInProgressError,
  SessionPausingError,
  ServerStoppingError,
  SessionAlreadySharedError,
  SessionConversionConflictError,
  ConversionNotCompletedError,
  ConversionPrepareFailedError,
} from '../errors.js';
import * as errors from '../errors.js';
import { Hono } from 'hono';
import { onApiError } from '../error-handler.js';

describe('Error Classes', () => {
  describe('ApiError', () => {
    it('should create error with message and status code', () => {
      const error = new ApiError('Something went wrong', 400);

      expect(error.message).toBe('Something went wrong');
      expect(error.statusCode).toBe(400);
      expect(error.name).toBe('ApiError');
      expect(error).toBeInstanceOf(Error);
    });

    it('should be catchable as Error', () => {
      const error = new ApiError('Test', 500);

      expect(() => {
        throw error;
      }).toThrow(Error);
    });
  });

  describe('ValidationError', () => {
    it('should create error with 400 status code', () => {
      const error = new ValidationError('Invalid input');

      expect(error.message).toBe('Invalid input');
      expect(error.statusCode).toBe(400);
      expect(error.name).toBe('ValidationError');
      expect(error).toBeInstanceOf(ApiError);
    });
  });

  describe('NotFoundError', () => {
    it('should create error with 404 status code and formatted message', () => {
      const error = new NotFoundError('Session');

      expect(error.message).toBe('Session not found');
      expect(error.statusCode).toBe(404);
      expect(error.name).toBe('NotFoundError');
      expect(error).toBeInstanceOf(ApiError);
    });

    it('should handle different resource names', () => {
      const repoError = new NotFoundError('Repository');
      expect(repoError.message).toBe('Repository not found');

      const agentError = new NotFoundError('Agent');
      expect(agentError.message).toBe('Agent not found');
    });
  });

  describe('ConflictError', () => {
    it('should create error with 409 status code', () => {
      const error = new ConflictError('Resource already exists');

      expect(error.message).toBe('Resource already exists');
      expect(error.statusCode).toBe(409);
      expect(error.name).toBe('ConflictError');
      expect(error).toBeInstanceOf(ApiError);
    });
  });

  describe('InternalError', () => {
    it('should create error with 500 status code and default message', () => {
      const error = new InternalError();

      expect(error.message).toBe('Internal server error');
      expect(error.statusCode).toBe(500);
      expect(error.name).toBe('InternalError');
      expect(error).toBeInstanceOf(ApiError);
    });

    it('should accept custom message', () => {
      const error = new InternalError('Database connection failed');

      expect(error.message).toBe('Database connection failed');
      expect(error.statusCode).toBe(500);
    });
  });

  describe('Error inheritance', () => {
    it('all error types should be instanceof ApiError', () => {
      expect(new ValidationError('test')).toBeInstanceOf(ApiError);
      expect(new NotFoundError('test')).toBeInstanceOf(ApiError);
      expect(new ConflictError('test')).toBeInstanceOf(ApiError);
      expect(new InternalError()).toBeInstanceOf(ApiError);
    });

    it('all error types should be instanceof Error', () => {
      expect(new ValidationError('test')).toBeInstanceOf(Error);
      expect(new NotFoundError('test')).toBeInstanceOf(Error);
      expect(new ConflictError('test')).toBeInstanceOf(Error);
      expect(new InternalError()).toBeInstanceOf(Error);
    });
  });

  describe('ServerStoppingError', () => {
    it('is a 503 ApiError with the server_stopping code', () => {
      const error = new ServerStoppingError();

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(503);
      expect(error.code).toBe('server_stopping');
      expect(error.name).toBe('ServerStoppingError');
      expect(error.message).toBe('The server is shutting down');
    });
  });

  describe('SessionPausingError', () => {
    it('is a 409 ApiError with the session_pausing code naming the session', () => {
      const error = new SessionPausingError('s-1');

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('session_pausing');
      expect(error.name).toBe('SessionPausingError');
      expect(error.message).toBe('Session s-1 is pausing');
    });
  });

  describe('SessionDeletingError', () => {
    it('is a 409 ApiError with the session_deleting code naming the session', () => {
      const error = new SessionDeletingError('s-1');

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('session_deleting');
      expect(error.name).toBe('SessionDeletingError');
      expect(error.message).toBe('Session s-1 is being deleted');
    });
  });

  describe('SessionAlreadySharedError', () => {
    it('is a 409 ApiError with the session_already_shared code naming the session', () => {
      const error = new SessionAlreadySharedError('s-1');

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('session_already_shared');
      expect(error.name).toBe('SessionAlreadySharedError');
      expect(error.message).toBe('Session s-1 is already a shared session');
    });
  });

  describe('SessionConversionConflictError', () => {
    it('is a 409 ApiError with the session_conversion_conflict code', () => {
      const error = new SessionConversionConflictError('s-1');

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('session_conversion_conflict');
      expect(error.name).toBe('SessionConversionConflictError');
      expect(error.message).toBe('Session s-1 is busy with another request');
    });

    it('appends the detail when one is given', () => {
      const error = new SessionConversionConflictError('s-1', 'owner changed');

      expect(error.message).toBe(
        'Session s-1 is busy with another request: owner changed',
      );
    });

    it('uses a different code from SessionAlreadySharedError so a client can tell them apart', () => {
      expect(new SessionConversionConflictError('s-1').code).not.toBe(
        new SessionAlreadySharedError('s-1').code,
      );
    });
  });

  describe('SessionLifecycleBusyError', () => {
    it('is a 409 with its own code and tells the caller to retry', () => {
      const error = new SessionLifecycleBusyError('s-1');

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('session_lifecycle_busy');
      expect(error.name).toBe('SessionLifecycleBusyError');
      expect(error.message).toBe(
        'Session s-1 is being resumed or converted; retry the deletion once that finishes',
      );
    });
  });

  describe('SessionResumeInProgressError', () => {
    it('is a 409 that names the resume and asks to try again', () => {
      const error = new SessionResumeInProgressError('s-1');

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('session_lifecycle_busy');
      expect(error.name).toBe('SessionResumeInProgressError');
      expect(error.message).toBe(
        'Session s-1 is busy with another request: a resume is in progress. Try again once it finishes.',
      );
    });
  });

  describe('ConversionNotCompletedError', () => {
    it('is a 409 ApiError with the conversion_not_completed code that says why and keeps the cause', () => {
      const cause = new Error('disk full');
      const error = new ConversionNotCompletedError('The conversation could not be copied', { cause });

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('conversion_not_completed');
      expect(error.name).toBe('ConversionNotCompletedError');
      expect(error.message).toBe('The conversation could not be copied');
      expect(error.cause).toBe(cause);
    });
  });

  describe('ConversionPrepareFailedError', () => {
    it('is a 409 with its own code, says why and keeps the cause', () => {
      const cause = new Error('pty');
      const error = new ConversionPrepareFailedError('PTY write rejected', { cause });

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('conversion_prepare_failed');
      expect(error.message).toBe('PTY write rejected');
      expect(error.cause).toBe(cause);
    });
  });

  describe('SessionFolderUnavailableError', () => {
    it('is a 409 that says the folder was not found', () => {
      const error = new errors.SessionFolderUnavailableError('missing', 'ENOENT');

      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ statusCode: 409, code: 'session_folder_missing', outcome: 'missing', fsCode: 'ENOENT' });
      expect(error.message).toBe("This session's folder was not found. Put it back, then resume again.");
    });

    it('is a 409 that names the errno code when the folder could not be read', () => {
      const error = new errors.SessionFolderUnavailableError('unknown', 'EACCES');

      expect(error).toMatchObject({ statusCode: 409, code: 'session_folder_unreadable', outcome: 'unknown' });
      expect(error.message).toBe("This session's folder could not be read (EACCES). Fix the access, then resume again.");
    });
  });

  // The classes are read off the namespace, so a missing export fails these tests alone.
  for (const [name, statusCode, code, message] of [
    ['SessionStartFailedError', 500, 'session_start_failed', 'The session could not be started. See the server log.'],
    ['SessionBusyError', 409, 'session_busy', 'Another operation on this session is in progress. Try again shortly.'],
  ] as const) {
    describe(name, () => {
      it(`is a ${statusCode} ApiError with its own code and a fixed message`, () => {
        const error = new errors[name]();

        expect(error).toBeInstanceOf(ApiError);
        expect(error).toMatchObject({ name, statusCode, code });
        expect(error.message).toBe(message);
      });

      it('is answered by the error handler as { error, code }', async () => {
        const app = new Hono();
        app.onError(onApiError);
        app.get('/test', () => {
          throw new errors[name]();
        });

        const res = await app.request('/test');

        expect(res.status).toBe(statusCode);
        expect(await res.json()).toEqual({ error: message, code });
      });
    });
  }

  // Failed with the production files as they were before the gate: the class did not exist.
  describe('WorkerRestartInProgressError', () => {
    it('is a 409 with its own code and the message shown to the user', () => {
      // Read off the namespace, so a missing export fails this test alone.
      const error = new errors.WorkerRestartInProgressError();

      expect(error).toBeInstanceOf(ApiError);
      expect(error.statusCode).toBe(409);
      expect(error.code).toBe('worker_restart_in_progress');
      expect(error.name).toBe('WorkerRestartInProgressError');
      expect(error.message).toBe('This agent is already restarting. Try again in a moment.');
    });
  });
});
