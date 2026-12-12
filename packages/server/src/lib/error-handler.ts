import type { Context, MiddlewareHandler } from 'hono';
import { ApiError, ConversionNotCompletedError, SessionConversionConflictError } from './errors.js';
import { createLogger } from './logger.js';

const logger = createLogger('error-handler');

/**
 * Error response format
 */
interface ErrorResponse {
  error: string;
  code?: string;
  /** Only with the `conversion_not_completed` and `session_conversion_conflict` codes. */
  runningAsPreviousOwner?: boolean;
}

/**
 * Error handler middleware for Hono
 * Catches ApiError instances and formats them consistently
 */
export const errorHandler: MiddlewareHandler = async (c, next) => {
  try {
    await next();
  } catch (error) {
    return handleError(c, error);
  }
};

/**
 * Duck-typed check for an HTTPException-shaped error.
 *
 * Deliberately not `instanceof HTTPException`: `@hono/mcp` imports
 * `HTTPException` from `@jsr/hono__hono`, a second copy of hono, so
 * `instanceof hono/http-exception` is false for the exceptions it throws.
 * The shape (`status` number + `getResponse` function) is what both copies share.
 */
export function isHttpExceptionLike(err: unknown): err is Error & { status: number; getResponse: () => Response } {
  return (
    err instanceof Error &&
    typeof (err as { status?: unknown }).status === 'number' &&
    typeof (err as { getResponse?: unknown }).getResponse === 'function'
  );
}

/**
 * Format error response based on error type
 */
function handleError(c: Context, error: unknown): Response {
  // JSON parse errors from Hono's validator('json') when body is invalid/empty
  if (error instanceof SyntaxError || (error instanceof Error && error.message === 'Malformed JSON in request body')) {
    logger.warn(
      { method: c.req.method, path: c.req.path, status: 400, message: 'Invalid JSON body' },
      'API error'
    );
    return c.json({ error: 'Invalid JSON body' } as ErrorResponse, 400);
  }

  if (isHttpExceptionLike(error)) {
    const level = error.status >= 500 ? 'error' : 'warn';
    logger[level](
      { method: c.req.method, path: c.req.path, status: error.status, message: error.message },
      'HTTP exception'
    );
    return error.getResponse();
  }

  if (error instanceof ApiError) {
    // Log API errors at warn level (expected errors)
    logger.warn(
      { method: c.req.method, path: c.req.path, status: error.statusCode, message: error.message, code: error.code },
      'API error'
    );
    const body: ErrorResponse = {
      error: error.message,
    };
    if (error.code !== undefined) {
      body.code = error.code;
    }
    if (
      (error instanceof ConversionNotCompletedError || error instanceof SessionConversionConflictError) &&
      error.runningAsPreviousOwner !== undefined
    ) {
      body.runningAsPreviousOwner = error.runningAsPreviousOwner;
    }
    return c.json(body, error.statusCode as 400 | 404 | 409 | 500);
  }

  // Log unexpected errors at error level
  logger.error(
    { method: c.req.method, path: c.req.path, err: error },
    'Unexpected error'
  );

  // Return generic error for non-API errors
  const message = error instanceof Error ? error.message : 'Unknown error';
  return c.json({ error: message }, 500);
}

/**
 * Hono's onError handler (alternative approach)
 * Can be used with app.onError()
 */
export function onApiError(error: Error, c: Context): Response {
  return handleError(c, error);
}
