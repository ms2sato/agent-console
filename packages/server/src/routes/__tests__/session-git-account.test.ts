import { describe, it, expect } from 'bun:test';
import type { AuthUser } from '@agent-console/shared';
import type { UserRepository } from '../../repositories/user-repository.js';
import { resolveSessionGitUsername } from '../session-git-account.js';

const ALICE: AuthUser = { id: 'alice-id', username: 'alice', homeDir: '/home/alice' };
const userRepository = {
  findById: async (id: string) => (id === ALICE.id ? ALICE : null),
} as UserRepository;

describe('resolveSessionGitUsername', () => {
  it("returns the session's account", async () => {
    const username = await resolveSessionGitUsername(
      { id: 's1', createdBy: ALICE.id }, userRepository, 'requester', 'test',
    );
    expect(username).toBe('alice');
  });

  it.each([
    ['has no createdBy', undefined],
    ['has a createdBy that matches no user', 'unknown-id'],
  ])('returns the requester when the session %s', async (_label, createdBy) => {
    const username = await resolveSessionGitUsername({ id: 's1', createdBy }, userRepository, 'requester', 'test');
    expect(username).toBe('requester');
  });
});
