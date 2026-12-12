import { useState } from 'react';
import { useConvertToShared } from './useConvertToShared';

/**
 * The conversion started from the prepare banner. It is owned above the page
 * body, because the body is replaced while a conversion pauses and resumes the
 * session, and because the server removes the prepare entry once a conversion
 * got past the pause while its outcome still has to be shown.
 */
export function useBannerConversion(sessionId: string) {
  const { isSubmitting, result, convert, reset } = useConvertToShared(sessionId);
  // Captured when Convert is clicked: the account is no longer readable once
  // the session is shared, and `preparedAt` tells which prepare this answers.
  const [submitted, setSubmitted] = useState<{ account: string | null; preparedAt: string } | null>(null);

  return {
    isSubmitting,
    result,
    account: submitted?.account ?? null,
    preparedAt: submitted?.preparedAt ?? null,
    convert: (account: string | null, preparedAt: string) => {
      setSubmitted({ account, preparedAt });
      return convert();
    },
    dismiss: reset,
  };
}

export type BannerConversion = ReturnType<typeof useBannerConversion>;
