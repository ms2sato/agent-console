import { describe, it, expect } from 'bun:test';
import { claudeCodeAgent, STARTUP_QUESTION_PATTERNS } from '../claude-code.js';
import { startupQuestionPatternsFor } from '../startup-question-patterns.js';

describe('startupQuestionPatternsFor', () => {
  it("gives the built-in agent's two option texts, which are asking patterns too", () => {
    const patterns = startupQuestionPatternsFor(claudeCodeAgent);

    expect(patterns).toEqual(['Yes, I trust this folder', 'Yes, I trust this repository']);
    for (const pattern of STARTUP_QUESTION_PATTERNS) {
      expect(claudeCodeAgent.activityPatterns?.askingPatterns).toContain(pattern);
    }
  });

  it('gives nothing for any other agent', () => {
    expect(startupQuestionPatternsFor({ id: 'some-custom-agent' })).toEqual([]);
  });
});
