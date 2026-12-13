import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  ApiError,
  ConversionFailedError,
  ConvertOutcomeUnknownError,
  convertSessionToShared,
  getSession,
  type ConvertToSharedResponse,
} from '../../../lib/api';
import { artifactKeys, bookmarkKeys } from '../../../lib/query-keys';
import type { ConversionResult } from '../ConversionResultNotice';

/**
 * Sends the convert request and keeps what it answered. Shared by the dialog
 * (a session with no agent worker) and the prepare banner.
 */
export function useConvertToShared(sessionId: string) {
  const queryClient = useQueryClient();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [result, setResult] = useState<ConversionResult | null>(null);
  // The state flag disables the button on the next render; the ref closes the
  // window before that render, so a fast double click cannot send twice.
  const inFlightRef = useRef(false);
  // Identifies the submission that owns the current result. A reset, a new
  // submission and unmount bump the counter, so a read started by an earlier
  // submission finds a different value when it finishes and must not touch the
  // result or the caches.
  const submissionRef = useRef(0);
  useEffect(
    () => () => {
      submissionRef.current += 1;
    },
    [],
  );

  const reset = () => {
    if (inFlightRef.current) return;
    submissionRef.current += 1;
    setResult(null);
  };

  const refreshOwnership = async (submission: number) => {
    let ownership: 'shared' | 'not-shared' | 'unverified';
    try {
      const session = await getSession(sessionId);
      ownership = session === null ? 'unverified' : session.isShared ? 'shared' : 'not-shared';
    } catch {
      ownership = 'unverified';
    }
    // Ignore the answer when the result was reset or its owner unmounted, or a
    // later submission owns the result now.
    if (submissionRef.current !== submission) return;
    setResult((prev) => (prev?.kind === 'unknown' ? { ...prev, ownership } : prev));
    if (ownership === 'shared') {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: artifactKeys.list() }),
        queryClient.invalidateQueries({ queryKey: bookmarkKeys.list() }),
      ]);
    }
  };

  const convert = async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setIsSubmitting(true);
    setResult(null);
    const submission = ++submissionRef.current;
    // Released as soon as the POST has an outcome, so the result can be
    // dismissed while the follow-up refreshes below are still running.
    const release = () => {
      inFlightRef.current = false;
      setIsSubmitting(false);
    };

    let response: ConvertToSharedResponse;
    try {
      response = await convertSessionToShared(sessionId);
    } catch (err) {
      if (err instanceof ConversionFailedError && err.code === 'conversion_not_completed') {
        setResult({ kind: 'not-completed', reason: err.message, runningAsPreviousOwner: err.runningAsPreviousOwner });
        release();
      } else if (err instanceof ApiError && err.status === 409) {
        const runningAsPreviousOwner = err instanceof ConversionFailedError ? err.runningAsPreviousOwner : undefined;
        setResult({ kind: 'conflict', code: err.code, message: err.message, runningAsPreviousOwner });
        release();
      } else if (err instanceof ApiError) {
        setResult({ kind: 'rejected', message: err.message });
        release();
      } else {
        // No usable answer (no HTTP response, or a 2xx/5xx that does not say what
        // happened): the server may or may not have converted the session.
        const cause = err instanceof ConvertOutcomeUnknownError ? 'response' : 'connection';
        setResult({ kind: 'unknown', cause, ownership: 'checking' });
        release();
        await refreshOwnership(submission);
      }
      return;
    }

    setResult({ kind: 'outcome', response });
    release();
    // The WebSocket announcement refreshes these too; this covers the REST
    // response arriving first.
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: artifactKeys.list() }),
      queryClient.invalidateQueries({ queryKey: bookmarkKeys.list() }),
    ]);
  };

  return { isSubmitting, result, convert, reset, isInFlight: () => inFlightRef.current };
}
