/**
 * Contract of the embedded-agent entry's session-probe mode, shared by the
 * server (which runs `bun <entry> --probe-session <id> <cwd>` as another OS
 * user) and the entry itself.
 */

/**
 * `not-found` is a verdict about the session; `error` is a verdict about
 * nothing at all (the lookup did not run).
 */
export type SdkSessionProbe = 'found' | 'not-found' | 'error';

export const SDK_SESSION_PROBE_ARG = '--probe-session';

const SDK_SESSION_PROBE_MARKER = 'AC_SDK_SESSION_PROBE:';

export function formatSdkSessionProbeLine(probe: SdkSessionProbe): string {
  return `${SDK_SESSION_PROBE_MARKER}${probe}`;
}

/** `error` for output carrying no recognised verdict line. */
export function parseSdkSessionProbeOutput(output: string): SdkSessionProbe {
  const verdicts: readonly SdkSessionProbe[] = ['found', 'not-found', 'error'];
  const lines = output.split('\n');
  return verdicts.find((verdict) => lines.includes(formatSdkSessionProbeLine(verdict))) ?? 'error';
}
