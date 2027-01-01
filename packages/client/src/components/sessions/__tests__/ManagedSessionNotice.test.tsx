import { describe, it, expect, afterEach } from 'bun:test';
import { render, screen, cleanup } from '@testing-library/react';
import { SessionDataContext } from '../../../contexts/root-contexts';
import { MANAGED_SESSION_DELETE_NOTICE, ManagedSessionNotice, useHasManagedSessionAt } from '../ManagedSessionNotice';
import type { Session } from '@agent-console/shared';

// NOTE: This test injects schema-derived fields directly via the mock
// factory and DOES NOT exercise the WebSocket/valibot parse path.
// Schema-level wire validation lives in packages/integration/src/.
// Adding a new derived field requires updating BOTH places.
function session(id: string, locationPath: string, managedByConfig?: true): Session {
  return {
    type: 'quick',
    id,
    locationPath,
    status: 'active',
    activationState: 'running',
    createdAt: '2026-01-01T00:00:00Z',
    workers: [],
    isShared: false,
    prepareForConversion: null,
    recoveryState: 'healthy',
    managedByConfig,
  };
}

function Probe({ path }: { path: string }) {
  return <p>{useHasManagedSessionAt(path) ? 'managed' : 'not managed'}</p>;
}

describe('ManagedSessionNotice', () => {
  afterEach(cleanup);

  it('says the agreed sentence for a managed session', () => {
    render(<ManagedSessionNotice managedByConfig />);

    expect(MANAGED_SESSION_DELETE_NOTICE).toBe(
      "This session is declared in the server's config file, so the server creates it again shortly after it is deleted, with a new conversation (at most twice in 24 hours). To stop it for now, pause it. To remove it for good, remove it from the config file, restart the server, then delete it.",
    );
    expect(screen.getByText(MANAGED_SESSION_DELETE_NOTICE)).toBeTruthy();
  });

  it('renders nothing for a session without the field', () => {
    const { container } = render(<ManagedSessionNotice managedByConfig={undefined} />);

    expect(container.textContent).toBe('');
  });

  it.each([
    ['any session at the path is managed', '/w/a', 'managed'],
    ['only a session elsewhere is managed', '/w/b', 'not managed'],
    ['no session is at the path', '/w/none', 'not managed'],
  ])('useHasManagedSessionAt: %s', (_label, path, expected) => {
    const sessions = [session('1', '/w/a'), session('2', '/w/a', true), session('3', '/w/b')];
    render(
      <SessionDataContext.Provider value={{ sessions, wsInitialized: true, workerActivityStates: {} }}>
        <Probe path={path} />
      </SessionDataContext.Provider>,
    );

    expect(screen.getByText(expected)).toBeTruthy();
  });
});
