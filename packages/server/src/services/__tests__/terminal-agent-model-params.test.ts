import { describe, it, expect } from 'bun:test';
import { getAgentParameterCapabilities, type AgentDefinition } from '@agent-console/shared';
import {
  assertContinueTemplateCarriesParameters,
  normalizeTerminalAgentParameterPatch,
  toPublicTerminalAgentModelParams,
  validateTerminalAgentParameters,
  type TerminalAgentParameterPatch,
} from '../terminal-agent-model-params.js';
import { claudeCodeAgent } from '../agents/claude-code.js';
import { ValidationError } from '../../lib/errors.js';

function agent(overrides: Partial<AgentDefinition>): AgentDefinition {
  return { ...claudeCodeAgent, id: 'custom', name: 'Custom', isBuiltIn: false, ...overrides };
}

function validate(definition: AgentDefinition | undefined, params: TerminalAgentParameterPatch) {
  return validateTerminalAgentParameters(params, {
    agentId: definition?.id ?? 'missing',
    getAgent: () => definition,
    getCapabilities: getAgentParameterCapabilities,
  });
}

describe('validateTerminalAgentParameters', () => {
  const noModel = agent({ commandTemplate: 'x {{prompt}}', continueTemplate: undefined });

  it('refuses a model for a template without the model placeholder', () => {
    expect(() => validate(noModel, { model: 'm' })).toThrow('does not support the "model" parameter');
  });

  it('refuses reasoning effort for the builtin Claude Code agent', () => {
    expect(() => validate(claudeCodeAgent, { reasoningEffort: 'high' })).toThrow(
      'does not support the "reasoningEffort" parameter',
    );
  });

  it('refuses contextWindowTokens', () => {
    expect(() => validate(claudeCodeAgent, { contextWindowTokens: 1000 })).toThrow('contextWindowTokens');
  });

  it('accepts clearing on an incapable template without resolving the agent', () => {
    expect(validate(noModel, { model: null, reasoningEffort: null })).toBeUndefined();
    expect(validate(undefined, { model: null })).toBeUndefined();
  });

  it('refuses a value for an unknown agent', () => {
    expect(() => validate(undefined, { model: 'm' })).toThrow('Agent not found: missing');
  });
});

describe('assertContinueTemplateCarriesParameters', () => {
  it('refuses a model or effort the continueTemplate lacks, naming that template', () => {
    const definition = agent({ continueTemplate: 'x -c' });
    for (const params of [{ model: 'm' }, { reasoningEffort: 'high' }]) {
      expect(() => assertContinueTemplateCarriesParameters(definition, params)).toThrow(ValidationError);
      expect(() => assertContinueTemplateCarriesParameters(definition, params)).toThrow('continueTemplate');
    }
  });

  it('accepts an agent with no continueTemplate, and a clear on any template', () => {
    expect(() =>
      assertContinueTemplateCarriesParameters(agent({ continueTemplate: undefined }), { model: 'm' }),
    ).not.toThrow();
    expect(() =>
      assertContinueTemplateCarriesParameters(agent({ continueTemplate: 'x -c' }), { model: null }),
    ).not.toThrow();
  });

  it('accepts the builtin Claude Code agent for a model', () => {
    expect(() => assertContinueTemplateCarriesParameters(claudeCodeAgent, { model: 'm' })).not.toThrow();
  });
});

describe('normalizeTerminalAgentParameterPatch', () => {
  it('trims, turns blank into a clear, and keeps absent keys absent', () => {
    expect(normalizeTerminalAgentParameterPatch({ model: ' m ' })).toStrictEqual({ model: 'm' });
    expect(normalizeTerminalAgentParameterPatch({ model: '  ', reasoningEffort: '' })).toStrictEqual({
      model: null,
      reasoningEffort: null,
    });
    expect(normalizeTerminalAgentParameterPatch({})).toStrictEqual({});
  });
});

describe('toPublicTerminalAgentModelParams', () => {
  it('omits a field with no override', () => {
    expect(toPublicTerminalAgentModelParams({ model: null, reasoningEffort: null })).toStrictEqual({});
    expect(toPublicTerminalAgentModelParams({ model: 'm', reasoningEffort: 'high' })).toStrictEqual({
      model: 'm',
      reasoningEffort: 'high',
    });
  });
});
