import { describe, it, expect } from 'bun:test';
import * as shared from '../index.js';
import { allowsForceDelete } from '../utils/session-validation.js';

describe('package root', () => {
  it('exports the force-delete rule the server and the client share', () => {
    expect(shared.allowsForceDelete).toBe(allowsForceDelete);
  });
});
