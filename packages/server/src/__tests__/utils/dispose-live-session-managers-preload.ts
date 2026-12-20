/**
 * Test preload: dispose every SessionManager a test created once that test is over, so the timers a manager
 * keeps (outbox retries, readiness caps) cannot fire during a later test file.
 *
 * Imports only the registry, never the session manager: test files install their mocks and fake file system
 * before importing it, and loading it here would bind its dependencies first.
 */
import { afterEach } from 'bun:test';
import { disposeAllLiveSessionManagers } from '../../services/live-session-managers.js';

afterEach(() => {
  for (const error of disposeAllLiveSessionManagers()) {
    console.warn('A SessionManager failed to dispose after the test; its timers may still be running:', error);
  }
});
