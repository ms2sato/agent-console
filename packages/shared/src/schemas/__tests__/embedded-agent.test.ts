import { describe, it, expect } from 'bun:test';
import * as v from 'valibot';
import {
  EmbeddedAgentDefinitionSchema,
  EmbeddedAgentsListResponseSchema,
  EmbeddedAgentResponseSchema,
  CreateEmbeddedAgentRequestSchema,
  UpdateEmbeddedAgentRequestSchema,
  EmbeddedAgentCompactionConfigSchema,
  EmbeddedAgentCommandSchema,
  EmbeddedAgentEventSchema,
  EmbeddedAgentServerEventSchema,
  EmbeddedAgentStreamEventSchema,
  EmbeddedAgentServerOnlyEventSchema,
  CREDENTIAL_SOURCE_FIELD_MAX_LENGTH,
  CREDENTIAL_SOURCE_ORGANIZATION_MAX_LENGTH,
  EmbeddedAgentProviderSchema,
  EMBEDDED_AGENT_TOOL_NAMES,
  DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS,
} from '../embedded-agent.js';
import { SDK_RESUME_FAILURE_REASONS } from '../../types/embedded-agent.js';
import type { EmbeddedAgentDefinition } from '../../types/embedded-agent.js';

const validDefinition = {
  id: 'def-1',
  name: 'Ollama qwen3:32b',
  description: 'Local model',
  engine: 'openai-api',
  provider: {
    baseUrl: 'http://localhost:11434/v1',
    model: 'qwen3:32b',
    apiKeyRef: 'my-key',
  },
  systemPrompt: 'You are helpful.',
  maxToolIterations: 25,
  isBuiltIn: false,
  createdBy: 'user-uuid',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const validSdkDefinition = {
  id: 'def-sdk-1',
  name: 'Claude',
  engine: 'claude-sdk',
  provider: {
    model: 'claude-sonnet-5',
  },
  isBuiltIn: true,
  createdBy: 'system',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

describe('EmbeddedAgentDefinitionSchema / windowObservations', () => {
  it('parses a definition without windowObservations as absent (no key, no default)', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, validDefinition);
    expect(result.success).toBe(true);
    if (result.success) expect('windowObservations' in result.output).toBe(false);
  });

  it('parses both kinds, each independently optional', () => {
    const both = {
      providerStated: { tokens: 131072, observedAt: '2026-10-14T00:00:00.000Z' },
      apparentClamp: { observedAt: '2026-10-14T00:00:01.000Z' },
    };
    for (const windowObservations of [both, { providerStated: both.providerStated }, { apparentClamp: both.apparentClamp }, {}]) {
      const result = v.safeParse(EmbeddedAgentDefinitionSchema, { ...validDefinition, windowObservations });
      expect(result.success).toBe(true);
    }
  });

  it('rejects worker or session identifiers and any unknown key (strict objects)', () => {
    const withExtra = (windowObservations: unknown) =>
      v.safeParse(EmbeddedAgentDefinitionSchema, { ...validDefinition, windowObservations }).success;
    expect(withExtra({ apparentClamp: { observedAt: 't', workerId: 'w-1' } })).toBe(false);
    expect(withExtra({ providerStated: { tokens: 1, observedAt: 't', sessionId: 's-1' } })).toBe(false);
    expect(withExtra({ merged: { tokens: 1 } })).toBe(false);
  });

  it('rejects a non-positive or non-integer provider-stated token count', () => {
    for (const tokens of [0, -5, 1.5]) {
      const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
        ...validDefinition,
        windowObservations: { providerStated: { tokens, observedAt: 't' } },
      });
      expect(result.success).toBe(false);
    }
  });

  it('parses on the claude-sdk arm too (the field lives in the shared base fields)', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      id: 'sdk-1',
      name: 'SDK',
      engine: 'claude-sdk',
      provider: { model: 'claude-sonnet-5' },
      isBuiltIn: false,
      createdBy: 'user-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      windowObservations: { apparentClamp: { observedAt: '2026-10-14T00:00:00.000Z' } },
    });
    expect(result.success).toBe(true);
  });
});

describe('EmbeddedAgentDefinitionSchema', () => {
  it('accepts a valid full definition', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, validDefinition);
    expect(result.success).toBe(true);
  });

  it('accepts a minimal definition without optional fields', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      id: 'def-2',
      name: 'Minimal',
      engine: 'openai-api',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      isBuiltIn: false,
      createdBy: 'user-uuid',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    });
    expect(result.success).toBe(true);
  });

  it('rejects a non-URL baseUrl', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      provider: { ...validDefinition.provider, baseUrl: 'not-a-url' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unknown top-level key (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      unexpectedField: 'leaked',
    });
    expect(result.success).toBe(false);
  });

  it('rejects an unknown key nested in provider (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      provider: { ...validDefinition.provider, unexpectedField: 'leaked' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects maxToolIterations of 0', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      maxToolIterations: 0,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a non-integer maxToolIterations', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      maxToolIterations: 2.5,
    });
    expect(result.success).toBe(false);
  });

  it('accepts a valid enabledTools array', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      enabledTools: ['Read', 'Glob'],
    });
    expect(result.success).toBe(true);
  });

  it('rejects an enabledTools array with a duplicate tool name', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      enabledTools: ['Read', 'Read'],
    });
    expect(result.success).toBe(false);
  });

  it('accepts an explicit empty enabledTools array (all builtin tools off)', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      enabledTools: [],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a definition with enabledTools absent (default applies downstream)', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, validDefinition);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.enabledTools).toBeUndefined();
    }
  });

  it('rejects an unknown tool name in enabledTools', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      enabledTools: ['NotARealTool'],
    });
    expect(result.success).toBe(false);
  });

  it('accepts TodoWrite in enabledTools (#1573)', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      enabledTools: ['Read', 'TodoWrite'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a valid instructions array', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      instructions: ['docs/local-note.md', 'CONTRIBUTING.md'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts an explicit empty instructions array', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      instructions: [],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a definition with instructions absent', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, validDefinition);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.instructions).toBeUndefined();
    }
  });

  it('rejects an empty-string entry in instructions', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      instructions: [''],
    });
    expect(result.success).toBe(false);
  });

  it('accepts duplicate paths in instructions (no dedup check, unlike enabledTools)', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      instructions: ['docs/note.md', 'docs/note.md'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a positive integer contextWindowTokens', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      contextWindowTokens: 128000,
    });
    expect(result.success).toBe(true);
  });

  it('accepts a definition with contextWindowTokens absent', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, validDefinition);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.contextWindowTokens).toBeUndefined();
    }
  });

  it('rejects a non-integer contextWindowTokens', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      contextWindowTokens: 128000.5,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a contextWindowTokens of 0', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      contextWindowTokens: 0,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a negative contextWindowTokens', () => {
    const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
      ...validDefinition,
      contextWindowTokens: -1,
    });
    expect(result.success).toBe(false);
  });

  describe('engine discriminant (SDK Engine Phase 1, docs/design/embedded-agent-sdk-engine.md §3.1)', () => {
    it('accepts a valid claude-sdk definition (no baseUrl/apiKeyRef on provider)', () => {
      const result = v.safeParse(EmbeddedAgentDefinitionSchema, validSdkDefinition);
      expect(result.success).toBe(true);
    });

    it('rejects an openai-api definition whose provider carries the claude-sdk shape (missing baseUrl)', () => {
      const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
        ...validDefinition,
        provider: { model: 'qwen3:32b' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a claude-sdk definition whose provider carries the openai-api shape (extra baseUrl)', () => {
      const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
        ...validSdkDefinition,
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'claude-sonnet-5' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a definition with an unknown engine literal', () => {
      const result = v.safeParse(EmbeddedAgentDefinitionSchema, {
        ...validDefinition,
        engine: 'raw-messages-api',
      });
      expect(result.success).toBe(false);
    });

    it('rejects a definition missing the engine discriminant', () => {
      const { engine: _engine, ...withoutEngine } = validDefinition;
      const result = v.safeParse(EmbeddedAgentDefinitionSchema, withoutEngine);
      expect(result.success).toBe(false);
    });

    it('requires isBuiltIn on both arms', () => {
      const { isBuiltIn: _isBuiltIn, ...withoutIsBuiltIn } = validDefinition;
      const result = v.safeParse(EmbeddedAgentDefinitionSchema, withoutIsBuiltIn);
      expect(result.success).toBe(false);
    });
  });

});

describe('EmbeddedAgentProviderSchema supportsImages (Issue #1571)', () => {
  const baseProvider = { baseUrl: 'http://localhost:11434/v1', model: 'llama3' };

  it('parses a provider with supportsImages: true', () => {
    const result = v.safeParse(EmbeddedAgentProviderSchema, { ...baseProvider, supportsImages: true });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.supportsImages).toBe(true);
    }
  });

  it('parses a provider WITHOUT supportsImages (absent, same as today)', () => {
    const result = v.safeParse(EmbeddedAgentProviderSchema, baseProvider);
    expect(result.success).toBe(true);
    if (result.success) {
      expect('supportsImages' in result.output).toBe(false);
    }
  });

  it('rejects a non-boolean supportsImages', () => {
    const result = v.safeParse(EmbeddedAgentProviderSchema, { ...baseProvider, supportsImages: 'yes' });
    expect(result.success).toBe(false);
  });
});

describe('CreateEmbeddedAgentRequestSchema', () => {
  it('accepts a valid create request', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
    });
    expect(result.success).toBe(true);
  });

  it('trims the name and rejects empty names', () => {
    const trimmed = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: '  Trimmed  ',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
    });
    expect(trimmed.success).toBe(true);
    if (trimmed.success) {
      expect(trimmed.output.name).toBe('Trimmed');
    }

    const empty = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: '   ',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
    });
    expect(empty.success).toBe(false);
  });

  it('rejects a createdBy field in the body (server-side only)', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      createdBy: 'attacker-uuid',
    });
    expect(result.success).toBe(false);
  });

  it('accepts a valid enabledTools array', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      enabledTools: ['Read', 'Glob', 'Grep'],
    });
    expect(result.success).toBe(true);
  });

  it('rejects an enabledTools array with a duplicate tool name', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      enabledTools: ['Read', 'Read'],
    });
    expect(result.success).toBe(false);
  });

  it('accepts a valid instructions array', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      instructions: ['docs/local-note.md'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a positive integer contextWindowTokens', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      contextWindowTokens: 32000,
    });
    expect(result.success).toBe(true);
  });

  it('accepts a create request with contextWindowTokens absent', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
    });
    expect(result.success).toBe(true);
    if (result.success && result.output.engine === 'openai-api') {
      expect(result.output.contextWindowTokens).toBeUndefined();
    }
  });

  it('rejects a non-integer contextWindowTokens', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      contextWindowTokens: 1.5,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a non-positive contextWindowTokens', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      contextWindowTokens: 0,
    });
    expect(result.success).toBe(false);
  });

  it('accepts a valid compaction config', () => {
    const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
      engine: 'openai-api',
      name: 'New Agent',
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      compaction: { threshold: 0.7 },
    });
    expect(result.success).toBe(true);
  });

  describe('engine discriminant (epic #1636 Phase 5 decision 3, Issue #1779)', () => {
    it('rejects a body with no engine at all', () => {
      const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
        name: 'New Agent',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      });
      expect(result.success).toBe(false);
    });

    it('accepts a minimal claude-sdk create request: engine, name, provider.model only', () => {
      const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
        engine: 'claude-sdk',
        name: 'Claude',
        provider: { model: 'claude-sonnet-5' },
      });
      expect(result.success).toBe(true);
      if (result.success && result.output.engine === 'claude-sdk') {
        expect(result.output.name).toBe('Claude');
        expect(result.output.provider).toEqual({ model: 'claude-sonnet-5' });
      }
    });

    it('rejects a claude-sdk create request carrying an openai-api-only field (systemPrompt)', () => {
      const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
        engine: 'claude-sdk',
        name: 'Claude',
        provider: { model: 'claude-sonnet-5' },
        systemPrompt: 'You are helpful.',
      });
      expect(result.success).toBe(false);
    });

    it('rejects a claude-sdk create request with an openai-api-shaped provider (baseUrl)', () => {
      const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
        engine: 'claude-sdk',
        name: 'Claude',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects an openai-api create request with a claude-sdk-shaped provider (no baseUrl)', () => {
      const result = v.safeParse(CreateEmbeddedAgentRequestSchema, {
        engine: 'openai-api',
        name: 'New Agent',
        provider: { model: 'llama3' },
      });
      expect(result.success).toBe(false);
    });
  });
});

describe('EmbeddedAgentCompactionConfigSchema', () => {
  it('accepts a populated config', () => {
    const result = v.safeParse(EmbeddedAgentCompactionConfigSchema, { threshold: 0.85 });
    expect(result.success).toBe(true);
  });

  it('accepts an empty object (threshold falls to the default downstream)', () => {
    const result = v.safeParse(EmbeddedAgentCompactionConfigSchema, {});
    expect(result.success).toBe(true);
  });

  it('accepts 1 (compact only when the window is completely full)', () => {
    expect(v.safeParse(EmbeddedAgentCompactionConfigSchema, { threshold: 1 }).success).toBe(true);
  });

  it('REJECTS 0, which would compact after every turn including the first', () => {
    // 0 is inside [0, 1] but means nothing an operator would intend by
    // "compact when the context fills up" -- excluded deliberately rather
    // than accepted as a degenerate case.
    expect(v.safeParse(EmbeddedAgentCompactionConfigSchema, { threshold: 0 }).success).toBe(false);
  });

  it('rejects a threshold below 0', () => {
    expect(v.safeParse(EmbeddedAgentCompactionConfigSchema, { threshold: -0.1 }).success).toBe(false);
  });

  it('rejects a threshold above 1', () => {
    expect(v.safeParse(EmbeddedAgentCompactionConfigSchema, { threshold: 1.1 }).success).toBe(false);
  });

  it('rejects a non-numeric threshold', () => {
    expect(v.safeParse(EmbeddedAgentCompactionConfigSchema, { threshold: '0.85' }).success).toBe(false);
  });

  it('rejects an unknown key (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentCompactionConfigSchema, {
      threshold: 0.5,
      unexpectedField: 'leaked',
    });
    expect(result.success).toBe(false);
  });

  it('rejects the retired handoff sub-fields, so a stale caller fails loudly', () => {
    // A client still sending the old shape must not be silently accepted with
    // its threshold ignored -- that is the shape of a bug that looks like
    // working software.
    expect(
      v.safeParse(EmbeddedAgentCompactionConfigSchema, { softRatio: 0.75, hardRatio: 0.9 }).success,
    ).toBe(false);
  });
});

describe('UpdateEmbeddedAgentRequestSchema', () => {
  it('accepts an empty patch (no change)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {});
    expect(result.success).toBe(true);
  });

  it('accepts null-clears for nullable fields', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      description: null,
      systemPrompt: null,
      maxToolIterations: null,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.description).toBeNull();
      expect(result.output.systemPrompt).toBeNull();
      expect(result.output.maxToolIterations).toBeNull();
    }
  });

  it('accepts a whole-object provider replacement', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      provider: { baseUrl: 'http://localhost:8080/v1', model: 'vllm-model' },
    });
    expect(result.success).toBe(true);
  });

  it('rejects a null provider (provider is not clearable)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      provider: null,
    });
    expect(result.success).toBe(false);
  });

  describe('provider union (CodeRabbit Major, schemas/embedded-agent.ts:255 -- a PATCH carries no engine, so provider must admit both engines\' shapes structurally)', () => {
    it('accepts a bare claude-sdk-shaped provider ({ model } only, no baseUrl)', () => {
      const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
        provider: { model: 'claude-sonnet-5' },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.output.provider).toEqual({ model: 'claude-sonnet-5' });
      }
    });

    it('accepts an openai-api-shaped provider (baseUrl + model), unchanged from before', () => {
      const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
        provider: { baseUrl: 'http://localhost:8080/v1', model: 'vllm-model', apiKeyRef: 'key-1' },
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.output.provider).toEqual({
          baseUrl: 'http://localhost:8080/v1',
          model: 'vllm-model',
          apiKeyRef: 'key-1',
        });
      }
    });

    it('rejects a provider mixing an SDK-only-looking field name with an invalid combination (neither union member matches)', () => {
      // `{ model, apiKeyRef }` with no `baseUrl` is not a valid EmbeddedAgentProviderSchema
      // (apiKeyRef alone doesn't imply baseUrl, but the openai-api member is a
      // strictObject requiring baseUrl -- so this payload matches neither
      // member: EmbeddedAgentSdkProviderSchema strictly disallows the extra
      // `apiKeyRef` key, and EmbeddedAgentProviderSchema is missing `baseUrl`.
      const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
        provider: { model: 'x', apiKeyRef: 'y' },
      });
      expect(result.success).toBe(false);
    });
  });

  it('accepts enabledTools: null (clear to default)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      enabledTools: null,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.enabledTools).toBeNull();
    }
  });

  it('accepts a valid enabledTools replacement array', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      enabledTools: ['Grep'],
    });
    expect(result.success).toBe(true);
  });

  it('rejects an enabledTools replacement array with a duplicate tool name', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      enabledTools: ['Grep', 'Grep'],
    });
    expect(result.success).toBe(false);
  });

  it('accepts instructions: null (clear)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      instructions: null,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.instructions).toBeNull();
    }
  });

  it('accepts a valid instructions replacement array', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      instructions: ['CONTRIBUTING.md'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts contextWindowTokens: null (clear to default)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      contextWindowTokens: null,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.contextWindowTokens).toBeNull();
    }
  });

  it('accepts contextWindowTokens absent (no change)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.contextWindowTokens).toBeUndefined();
    }
  });

  it('accepts a valid contextWindowTokens replacement', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      contextWindowTokens: 64000,
    });
    expect(result.success).toBe(true);
  });

  it('rejects a non-positive contextWindowTokens replacement', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      contextWindowTokens: 0,
    });
    expect(result.success).toBe(false);
  });

  it('accepts compaction: null (clear to default)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      compaction: null,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.compaction).toBeNull();
    }
  });

  it('accepts compaction absent (no change)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {});
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.compaction).toBeUndefined();
    }
  });

  it('accepts a whole-object compaction replacement', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      compaction: { threshold: 0.6 },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output.compaction).toEqual({ threshold: 0.6 });
    }
  });

  it('rejects a compaction replacement with an out-of-range threshold', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      compaction: { threshold: 1.5 },
    });
    expect(result.success).toBe(false);
  });

  it('rejects the retired handoff key outright (strictObject)', () => {
    const result = v.safeParse(UpdateEmbeddedAgentRequestSchema, {
      handoff: { softRatio: 0.6 },
    });
    expect(result.success).toBe(false);
  });

});

describe('EmbeddedAgentCommandSchema', () => {
  it('parses each command variant', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    expect(v.safeParse(EmbeddedAgentCommandSchema, init).success).toBe(true);
    expect(
      v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'user-message', id: 'm1', text: 'hi' }).success
    ).toBe(true);
    expect(v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'cancel' }).success).toBe(true);
    expect(
      v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'set-auto-compaction', enabled: false })
        .success
    ).toBe(true);
    expect(v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'shutdown' }).success).toBe(true);
    // Slash commands, console-handled arm (#1572).
    expect(v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'compact' }).success).toBe(true);
  });

  it('rejects a compact command carrying an unknown field (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'compact', source: 'manual' });
    expect(result.success).toBe(false);
  });

  it('parses a user-message command with attachments (Issue #1571)', () => {
    const result = v.safeParse(EmbeddedAgentCommandSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'see attached',
      attachments: [{ path: '/tmp/upload/img.png', mimeType: 'image/png' }],
    });
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'user-message') {
      expect(result.output.attachments).toEqual([{ path: '/tmp/upload/img.png', mimeType: 'image/png' }]);
    }
  });

  it('parses a user-message command WITHOUT attachments (absent, same as today)', () => {
    const result = v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'user-message', id: 'm1', text: 'hi' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect('attachments' in result.output).toBe(false);
    }
  });

  it('rejects a user-message command with an attachment carrying an unknown field (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentCommandSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'see attached',
      attachments: [{ path: '/tmp/upload/img.png', mimeType: 'image/png', size: 123 }],
    });
    expect(result.success).toBe(false);
  });

  it('REJECTS the retired handoff command (#1401)', () => {
    // Commands are not persisted, so nothing replays one -- but a server on
    // an older build could still write it, and it must fail the schema
    // rather than being quietly accepted and dropped somewhere downstream.
    expect(v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'handoff' }).success).toBe(false);
  });

  it('rejects a set-auto-compaction command with an unknown field (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentCommandSchema, {
      v: 1,
      type: 'set-auto-compaction',
      enabled: true,
      reason: 'manual',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a set-auto-compaction command missing enabled', () => {
    const result = v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'set-auto-compaction' });
    expect(result.success).toBe(false);
  });

  it('rejects a set-auto-compaction command missing v', () => {
    const result = v.safeParse(EmbeddedAgentCommandSchema, {
      type: 'set-auto-compaction',
      enabled: true,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a version other than 1', () => {
    const result = v.safeParse(EmbeddedAgentCommandSchema, { v: 2, type: 'cancel' });
    expect(result.success).toBe(false);
  });

  describe('set-model-params (agent-surface.md Phase 3)', () => {
    const full = {
      v: 1,
      type: 'set-model-params',
      model: 'gpt-5',
      reasoningEffort: 'high',
      contextWindowTokens: 200_000,
    };

    it('round-trips the full effective triple', () => {
      const result = v.safeParse(EmbeddedAgentCommandSchema, full);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'set-model-params') {
        expect(result.output.model).toBe('gpt-5');
        expect(result.output.reasoningEffort).toBe('high');
        expect(result.output.contextWindowTokens).toBe(200_000);
      }
    });

    it('round-trips nulls, which mean "no override in effect"', () => {
      const result = v.safeParse(EmbeddedAgentCommandSchema, {
        ...full,
        reasoningEffort: null,
        contextWindowTokens: null,
      });
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'set-model-params') {
        expect(result.output.reasoningEffort).toBeNull();
        expect(result.output.contextWindowTokens).toBeNull();
      }
    });

    it('REJECTS an absent reasoningEffort / contextWindowTokens (full state, not a delta)', () => {
      // Nullable but REQUIRED is what makes this command full-state: an
      // absent key would be indistinguishable from "leave it alone", which
      // is exactly the delta semantics the command exists to avoid.
      const { reasoningEffort: _effort, ...withoutEffort } = full;
      const { contextWindowTokens: _window, ...withoutWindow } = full;
      expect(v.safeParse(EmbeddedAgentCommandSchema, withoutEffort).success).toBe(false);
      expect(v.safeParse(EmbeddedAgentCommandSchema, withoutWindow).success).toBe(false);
    });

    it('rejects an absent or empty model', () => {
      const { model: _model, ...withoutModel } = full;
      expect(v.safeParse(EmbeddedAgentCommandSchema, withoutModel).success).toBe(false);
      expect(v.safeParse(EmbeddedAgentCommandSchema, { ...full, model: '' }).success).toBe(false);
    });

    it('rejects a non-positive or non-integer contextWindowTokens', () => {
      expect(v.safeParse(EmbeddedAgentCommandSchema, { ...full, contextWindowTokens: 0 }).success).toBe(false);
      expect(v.safeParse(EmbeddedAgentCommandSchema, { ...full, contextWindowTokens: 1.5 }).success).toBe(false);
    });

    it('accepts an arbitrary reasoningEffort string -- the closed domain is enforced upstream', () => {
      // One command shape serves both engines, so claude-sdk's EFFORT_LEVELS
      // picklist deliberately does NOT appear here; the shared parameter
      // validator rejects an out-of-domain value before this point.
      expect(
        v.safeParse(EmbeddedAgentCommandSchema, { ...full, reasoningEffort: 'ultra' }).success,
      ).toBe(true);
    });

    it('rejects an unknown field (strictObject)', () => {
      expect(
        v.safeParse(EmbeddedAgentCommandSchema, { ...full, temperature: 0.7 }).success,
      ).toBe(false);
    });

    it('rejects a version other than 1', () => {
      expect(v.safeParse(EmbeddedAgentCommandSchema, { ...full, v: 2 }).success).toBe(false);
    });
  });

  describe('set-mcp-servers (epic #1636 Phase 5 PR-2, §4.5, Architect ruling B)', () => {
    it('round-trips a non-empty allowedProjectMcpServers pair list', () => {
      const command = {
        v: 1,
        type: 'set-mcp-servers',
        allowedProjectMcpServers: [
          { name: 'chrome-devtools', hash: 'abc123' },
          { name: 'other-server', hash: 'def456' },
        ],
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, command);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'set-mcp-servers') {
        expect(result.output.allowedProjectMcpServers).toEqual([
          { name: 'chrome-devtools', hash: 'abc123' },
          { name: 'other-server', hash: 'def456' },
        ]);
      }
    });

    it('accepts an empty allowedProjectMcpServers array (revoking everything)', () => {
      expect(
        v.safeParse(EmbeddedAgentCommandSchema, {
          v: 1,
          type: 'set-mcp-servers',
          allowedProjectMcpServers: [],
        }).success,
      ).toBe(true);
    });

    it('rejects a pair entry missing hash', () => {
      const command = {
        v: 1,
        type: 'set-mcp-servers',
        allowedProjectMcpServers: [{ name: 'x' }],
      };
      expect(v.safeParse(EmbeddedAgentCommandSchema, command).success).toBe(false);
    });

    it('rejects a pair entry with an unknown field (strictObject)', () => {
      const command = {
        v: 1,
        type: 'set-mcp-servers',
        allowedProjectMcpServers: [{ name: 'x', hash: 'h', extra: 1 }],
      };
      expect(v.safeParse(EmbeddedAgentCommandSchema, command).success).toBe(false);
    });

    it('rejects a missing allowedProjectMcpServers field', () => {
      expect(v.safeParse(EmbeddedAgentCommandSchema, { v: 1, type: 'set-mcp-servers' }).success).toBe(false);
    });

    it('rejects the stale full-config payload shape (Q10 dropped-frame failure mode)', () => {
      const command = {
        v: 1,
        type: 'set-mcp-servers',
        servers: { x: { type: 'stdio', command: 'run' } },
      };
      expect(v.safeParse(EmbeddedAgentCommandSchema, command).success).toBe(false);
    });
  });

  it('parses an init command carrying enabledTools', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      enabledTools: ['Read'],
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init') {
      expect(result.output.enabledTools).toEqual(['Read']);
    }
  });

  it.each([
    ['openai-api', { provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' } }],
    [
      'claude-sdk',
      {
        provider: { model: 'claude-sonnet-5' },
        allowedProjectMcpServers: [],
        disableClaudeAiConnectors: false,
      },
    ],
  ])('keeps the optional sandboxRefusalText of a %s init command and rejects an empty one', (engine, arm) => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine,
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      sandboxConfig: null,
      ...arm,
    };
    const parsed = v.safeParse(EmbeddedAgentCommandSchema, { ...init, sandboxRefusalText: 'Refused: x.' });
    expect(parsed.success).toBe(true);
    expect(parsed.output).toMatchObject({ sandboxRefusalText: 'Refused: x.' });
    expect(v.safeParse(EmbeddedAgentCommandSchema, init).success).toBe(true);
    expect(v.safeParse(EmbeddedAgentCommandSchema, { ...init, sandboxRefusalText: '' }).success).toBe(false);
  });

  it('parses an openai-api init command with provider.supportsImages: true (Issue #1571)', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3', supportsImages: true },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init' && result.output.engine === 'openai-api') {
      expect(result.output.provider.supportsImages).toBe(true);
    }
  });

  it('parses an openai-api init command WITHOUT provider.supportsImages (absent, same as today)', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init' && result.output.engine === 'openai-api') {
      expect('supportsImages' in result.output.provider).toBe(false);
    }
  });

  it('rejects an init command with a duplicate tool name in enabledTools', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      enabledTools: ['Read', 'Read'],
      maxToolIterations: 25,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(false);
  });

  it('parses an init command carrying instructions', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      instructions: ['docs/local-note.md'],
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init') {
      expect(result.output.instructions).toEqual(['docs/local-note.md']);
    }
  });

  it('rejects an init command with an empty-string entry in instructions', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      instructions: [''],
      maxToolIterations: 25,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(false);
  });

  it('parses an init command without instructions (absent, not required)', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init') {
      expect(result.output.instructions).toBeUndefined();
    }
  });

  it('parses an init command carrying context.attachmentRoots (Issue #1570)', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work', attachmentRoots: ['/tmp/agent-console-uploads-1000'] },
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init') {
      expect(result.output.context.attachmentRoots).toEqual(['/tmp/agent-console-uploads-1000']);
    }
  });

  it('parses an init command without context.attachmentRoots (absent, not required -- backward compat)', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init') {
      expect(result.output.context.attachmentRoots).toBeUndefined();
    }
  });

  it('rejects an init command whose context.attachmentRoots is not an array of strings (strictObject pins the shape, Gap-Scan Q10)', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      // Wrong type entirely (string instead of string[]).
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work', attachmentRoots: '/tmp/agent-console-uploads-1000' },
      maxToolIterations: 25,
    };
    expect(v.safeParse(EmbeddedAgentCommandSchema, init).success).toBe(false);

    // Right container, wrong element type.
    const initWrongElement = {
      ...init,
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work', attachmentRoots: [123] },
    };
    expect(v.safeParse(EmbeddedAgentCommandSchema, initWrongElement).success).toBe(false);
  });

  // Memory layer (epic #1636 Phase 2): `context.memoryDir` on the wire.
  // Reach: removing the `memoryDir` line from the strictObject fails the
  // first pin (strictObject REJECTS the whole frame, not strips the field --
  // pre-pr-completeness Q10's #1554 blast radius) -- measured.
  it('parses an init command carrying context.memoryDir (memory layer, epic #1636 Phase 2)', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work', memoryDir: '/data/repositories/org/repo/memory/def-1' },
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init') {
      expect(result.output.context.memoryDir).toBe('/data/repositories/org/repo/memory/def-1');
    }
  });

  it('parses an init command without context.memoryDir (optional on the wire only for fixtures and the polarity seam; production always sends it)', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      sandboxConfig: null,
    };
    const result = v.safeParse(EmbeddedAgentCommandSchema, init);
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'init') {
      expect(result.output.context.memoryDir).toBeUndefined();
    }
  });

  it('rejects an init command whose context.memoryDir is not a string', () => {
    const init = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work', memoryDir: ['/data/memory'] },
      maxToolIterations: 25,
    };
    expect(v.safeParse(EmbeddedAgentCommandSchema, init).success).toBe(false);
  });

  describe('engine discriminant (SDK Engine Phase 1, docs/design/embedded-agent-sdk-engine.md §3.1)', () => {
    const baseFields = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
    };

    it('parses a claude-sdk init command whose provider carries only model (no apiKey)', () => {
      const init = {
        ...baseFields,
        engine: 'claude-sdk',
        provider: { model: 'claude-sonnet-5' },
        allowedProjectMcpServers: [],
        disableClaudeAiConnectors: false,
        sandboxConfig: null,
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'claude-sdk') {
        expect(result.output.provider).toEqual({ model: 'claude-sonnet-5' });
      }
    });

    it('rejects a claude-sdk init command whose provider carries baseUrl (openai-api shape)', () => {
      const init = {
        ...baseFields,
        engine: 'claude-sdk',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'claude-sonnet-5' },
        allowedProjectMcpServers: [],
        disableClaudeAiConnectors: false,
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });

    it('rejects an openai-api init command whose provider is missing baseUrl (claude-sdk shape)', () => {
      const init = { ...baseFields, engine: 'openai-api', provider: { model: 'llama3' } };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });

    it('rejects an init command with an unknown engine literal', () => {
      const init = {
        ...baseFields,
        engine: 'raw-messages-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });

    it('rejects an init command missing the engine discriminant', () => {
      const init = { ...baseFields, provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' } };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });

    it('rejects a claude-sdk init command whose provider carries an empty-string model', () => {
      const init = {
        ...baseFields,
        engine: 'claude-sdk',
        provider: { model: '' },
        allowedProjectMcpServers: [],
        disableClaudeAiConnectors: false,
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });

  });

  describe('allowedProjectMcpServers (epic #1636 Phase 5 PR-2, §4.5 D-B)', () => {
    const baseFields = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'claude-sdk',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { model: 'claude-sonnet-5' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      disableClaudeAiConnectors: false,
      sandboxConfig: null,
    };

    it('rejects a claude-sdk init command with allowedProjectMcpServers entirely absent', () => {
      const result = v.safeParse(EmbeddedAgentCommandSchema, baseFields);
      expect(result.success).toBe(false);
    });

    it('parses an empty allowedProjectMcpServers array (no allowed servers yet)', () => {
      const init = { ...baseFields, allowedProjectMcpServers: [] };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'claude-sdk') {
        expect(result.output.allowedProjectMcpServers).toEqual([]);
      }
    });

    it('round-trips a non-empty allowedProjectMcpServers array', () => {
      const init = {
        ...baseFields,
        allowedProjectMcpServers: [{ name: 'chrome-devtools', hash: 'abc123' }],
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'claude-sdk') {
        expect(result.output.allowedProjectMcpServers).toEqual([{ name: 'chrome-devtools', hash: 'abc123' }]);
      }
    });

    it('rejects an entry missing "hash" (strictObject on each element)', () => {
      const init = { ...baseFields, allowedProjectMcpServers: [{ name: 'x' }] };
      expect(v.safeParse(EmbeddedAgentCommandSchema, init).success).toBe(false);
    });

    it('rejects an entry with an extra unknown field (strictObject)', () => {
      const init = { ...baseFields, allowedProjectMcpServers: [{ name: 'x', hash: 'h', extra: 1 }] };
      expect(v.safeParse(EmbeddedAgentCommandSchema, init).success).toBe(false);
    });
  });

  describe('disableClaudeAiConnectors (the per-user claude.ai connectors toggle)', () => {
    const baseFields = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'claude-sdk',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { model: 'claude-sonnet-5' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      allowedProjectMcpServers: [],
      sandboxConfig: null,
    };

    it('rejects a claude-sdk init command with disableClaudeAiConnectors entirely absent', () => {
      const result = v.safeParse(EmbeddedAgentCommandSchema, baseFields);
      expect(result.success).toBe(false);
    });

    it('parses disableClaudeAiConnectors: true', () => {
      const init = { ...baseFields, disableClaudeAiConnectors: true };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'claude-sdk') {
        expect(result.output.disableClaudeAiConnectors).toBe(true);
      }
    });

    it('parses disableClaudeAiConnectors: false', () => {
      const init = { ...baseFields, disableClaudeAiConnectors: false };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'claude-sdk') {
        expect(result.output.disableClaudeAiConnectors).toBe(false);
      }
    });

    it('rejects a non-boolean disableClaudeAiConnectors value', () => {
      const init = { ...baseFields, disableClaudeAiConnectors: 'true' };
      expect(v.safeParse(EmbeddedAgentCommandSchema, init).success).toBe(false);
    });

    it('rejects an openai-api init command carrying disableClaudeAiConnectors (no representable analogue on that arm)', () => {
      const init = {
        v: 1,
        type: 'init',
        compaction: { auto: true },
        engine: 'openai-api',
        mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
        context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
        maxToolIterations: 25,
        disableClaudeAiConnectors: false,
      };
      expect(v.safeParse(EmbeddedAgentCommandSchema, init).success).toBe(false);
    });
  });

  describe('per-worker model-effort overrides (agent-surface.md Ruling 3, #1554)', () => {
    const baseFields = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
    };

    it('parses an openai-api init command carrying reasoningEffort and round-trips the value', () => {
      const init = {
        ...baseFields,
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3', reasoningEffort: 'high' },
        sandboxConfig: null,
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'openai-api') {
        expect(result.output.provider.reasoningEffort).toBe('high');
      }
    });

    it('parses an openai-api init command without reasoningEffort (absent, not required)', () => {
      const init = {
        ...baseFields,
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
        sandboxConfig: null,
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'openai-api') {
        expect(result.output.provider.reasoningEffort).toBeUndefined();
      }
    });

    it('parses a claude-sdk init command carrying a valid effort value', () => {
      const init = {
        ...baseFields,
        engine: 'claude-sdk',
        provider: { model: 'claude-sonnet-5', effort: 'medium' },
        allowedProjectMcpServers: [],
        disableClaudeAiConnectors: false,
        sandboxConfig: null,
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'claude-sdk') {
        expect(result.output.provider.effort).toBe('medium');
      }
    });

    it('parses a claude-sdk init command without effort (absent, not required)', () => {
      const init = {
        ...baseFields,
        engine: 'claude-sdk',
        provider: { model: 'claude-sonnet-5' },
        allowedProjectMcpServers: [],
        disableClaudeAiConnectors: false,
        sandboxConfig: null,
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'claude-sdk') {
        expect(result.output.provider.effort).toBeUndefined();
      }
    });

    it('rejects a claude-sdk init command whose effort value is outside EFFORT_LEVELS (wire-boundary defense in depth)', () => {
      const init = {
        ...baseFields,
        engine: 'claude-sdk',
        provider: { model: 'claude-sonnet-5', effort: 'ultra' },
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });
  });

  describe('restoredConversation (Transcript Restore #1123)', () => {
    const baseInit = {
      v: 1,
      type: 'init',
      compaction: { auto: true },
      engine: 'openai-api',
      mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
      provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
      context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
      maxToolIterations: 25,
      sandboxConfig: null,
    };

    it('parses an init command without restoredConversation (absent, not required)', () => {
      const result = v.safeParse(EmbeddedAgentCommandSchema, baseInit);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init') {
        expect(result.output.restoredConversation).toBeUndefined();
      }
    });

    it('parses a restoredConversation covering all four message roles', () => {
      const init = {
        ...baseInit,
        restoredConversation: [
          { role: 'system', content: 'You are helpful.' },
          { role: 'user', content: 'hi' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call-1', type: 'function', function: { name: 'run', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'call-1', content: 'result' },
        ],
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init') {
        expect(result.output.restoredConversation).toHaveLength(4);
      }
    });

    it('parses an assistant message without tool_calls (optional)', () => {
      const init = {
        ...baseInit,
        restoredConversation: [{ role: 'assistant', content: 'hello' }],
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
    });

    it('rejects a restoredConversation entry with an unknown role', () => {
      const init = {
        ...baseInit,
        restoredConversation: [{ role: 'developer', content: 'x' }],
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });

    it('rejects a tool message missing tool_call_id', () => {
      const init = {
        ...baseInit,
        restoredConversation: [{ role: 'tool', content: 'result' }],
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });

    it('rejects a tool_calls entry with an unknown field (strictObject)', () => {
      const init = {
        ...baseInit,
        restoredConversation: [
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'call-1', type: 'function', function: { name: 'run', arguments: '{}' }, extra: 'leak' },
            ],
          },
        ],
      };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(false);
    });

    it('accepts an empty restoredConversation array', () => {
      const init = { ...baseInit, restoredConversation: [] };
      const result = v.safeParse(EmbeddedAgentCommandSchema, init);
      expect(result.success).toBe(true);
    });
  });
});

describe('EmbeddedAgentEventSchema', () => {
  it('parses each loop-authored event variant', () => {
    const events = [
      { v: 1, type: 'ready' },
      { v: 1, type: 'state', state: 'active' },
      { v: 1, type: 'state', state: 'idle' },
      { v: 1, type: 'assistant-delta', turnId: 't1', text: 'partial' },
      { v: 1, type: 'assistant-thinking-delta', turnId: 't1', text: 'thinking...' },
      { v: 1, type: 'assistant-message', turnId: 't1', text: 'full' },
      { v: 1, type: 'tool-call', turnId: 't1', callId: 'c1', name: 'run', args: { a: 1 } },
      { v: 1, type: 'tool-result', turnId: 't1', callId: 'c1', ok: true, result: 'done' },
      { v: 1, type: 'turn-error', turnId: 't1', message: 'boom' },
      { v: 1, type: 'fatal', message: 'dead' },
      { v: 1, type: 'context-usage', promptTokens: 1234, estimated: false },
      { v: 1, type: 'context-handoff', distillation: 'summary text' },
      { v: 1, type: 'sdk-session-id', sdkSessionId: 'sdk-sess-1' },
    ];
    for (const event of events) {
      expect(v.safeParse(EmbeddedAgentEventSchema, event).success).toBe(true);
    }
  });

  /**
   * Phase B (#1343 R4): `tool-result`'s structural `activatedRules` field --
   * the wire-boundary pin CodeRabbit's Major finding asked for (the
   * regex-scan predecessor is what this field replaces; see main.ts's
   * restore-seeding comment). This member's own `strictObject` rejection
   * case (unlike the sibling members already pinned above/below at lines
   * ~1267/1315/1369) did not exist before this field was added.
   */
  describe('tool-result activatedRules (#1343 R4)', () => {
    const base = { v: 1, type: 'tool-result', turnId: 't1', callId: 'c1', ok: true, result: 'done' };

    it('parses with activatedRules present (array of strings)', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, { ...base, activatedRules: ['scoped.md', 'other.md'] });
      expect(result.success).toBe(true);
    });

    it('parses with activatedRules absent', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, base);
      expect(result.success).toBe(true);
    });

    it('rejects a non-array activatedRules value', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, { ...base, activatedRules: 'scoped.md' });
      expect(result.success).toBe(false);
    });

    it('rejects an unknown sibling key on the same tool-result event (strictObject)', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, { ...base, activatedRules: ['scoped.md'], extra: 'leak' });
      expect(result.success).toBe(false);
    });
  });

  describe('window-declaration drift fields', () => {
    /*
     * The two fields are deliberately different SHAPES, because they carry
     * different kinds of fact: `appearsClamped` is our inference from a
     * signature (so no number -- the inferred cap is `promptTokens`, already
     * on the event), and `providerStatedWindowTokens` is the provider's own
     * number. These cases pin that difference at the wire, where flattening
     * them into one field would otherwise be invisible until a consumer read
     * the wrong thing.
     */
    it('accepts a context-usage carrying the clamp inference, and one without it', () => {
      const base = { v: 1, type: 'context-usage', promptTokens: 196_608, estimated: false };
      expect(v.safeParse(EmbeddedAgentEventSchema, { ...base, appearsClamped: true }).success).toBe(true);
      // Absence is the ordinary case and must stay parseable: a row written
      // before this field existed replays through the same union.
      expect(v.safeParse(EmbeddedAgentEventSchema, base).success).toBe(true);
    });

    it('accepts a context-usage carrying the SDK-reported model, and rejects an empty one', () => {
      const base = { v: 1, type: 'context-usage', promptTokens: 10, estimated: false };
      expect(v.safeParse(EmbeddedAgentEventSchema, { ...base, model: 'claude-x' }).success).toBe(true);
      expect(v.safeParse(EmbeddedAgentEventSchema, base).success).toBe(true);
      // An empty string is "not reported" and must be omitted, never sent.
      expect(v.safeParse(EmbeddedAgentEventSchema, { ...base, model: '' }).success).toBe(false);
      // The member stays strict: an unknown sibling is still rejected.
      expect(v.safeParse(EmbeddedAgentEventSchema, { ...base, model: 'claude-x', provider: 'x' }).success).toBe(false);
    });

    it('rejects an explicit `false` on the clamp inference', () => {
      // Three-valued by absence. Admitting `false` would add a fourth state
      // ("checked and found honest") that no consumer needs and that would
      // make absence ambiguous between "not inferred" and "not yet a field".
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'context-usage',
        promptTokens: 196_608,
        estimated: false,
        appearsClamped: false,
      });
      expect(result.success).toBe(false);
    });

    it('accepts a context-compacted carrying the provider-stated limit', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'context-compacted',
        source: 'auto',
        preTokens: 102_150,
        postTokens: 2_710,
        providerStatedWindowTokens: 983_616,
      });
      expect(result.success).toBe(true);
    });

    it('does not accept either field on the other event', () => {
      // The shapes are not interchangeable, and the union is strict enough to
      // say so. A future reader tempted to unify them meets this first.
      expect(
        v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'context-usage',
          promptTokens: 196_608,
          estimated: false,
          providerStatedWindowTokens: 983_616,
        }).success,
      ).toBe(false);
      expect(
        v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'context-compacted',
          source: 'auto',
          appearsClamped: true,
        }).success,
      ).toBe(false);
    });
  });

  describe('context-compacted coverage field', () => {
    it("accepts coverage: 'full' and coverage: 'partial'", () => {
      const base = { v: 1, type: 'context-compacted', source: 'auto' as const };
      expect(v.safeParse(EmbeddedAgentEventSchema, { ...base, coverage: 'full' }).success).toBe(true);
      expect(v.safeParse(EmbeddedAgentEventSchema, { ...base, coverage: 'partial' }).success).toBe(true);
    });

    it('rejects a coverage value outside the two-member picklist', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'context-compacted',
        source: 'auto',
        coverage: 'unknown',
      });
      expect(result.success).toBe(false);
    });

    // The wire-compat requirement this field exists under: a legacy row
    // persisted before `coverage` was added must still parse successfully --
    // a strict schema must not reject an old row just because a new OPTIONAL
    // field now exists. Absence, not rejection, is how a legacy row is
    // distinguished on this field.
    it('accepts a legacy row with the coverage field entirely absent', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'context-compacted',
        source: 'auto',
        summary: 'a legacy summary',
        preTokens: 1000,
        postTokens: 100,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect('coverage' in result.output).toBe(false);
      }
    });
  });

  it('accepts a standalone context-usage event', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'context-usage',
      promptTokens: 1234,
      estimated: false,
    });
    expect(result.success).toBe(true);
  });

  it('rejects a context-usage event missing estimated', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'context-usage',
      promptTokens: 1234,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a context-usage event with an unknown field (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'context-usage',
      promptTokens: 1234,
      estimated: false,
      unexpectedField: 'leaked',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a context-usage event with a negative promptTokens', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'context-usage',
      promptTokens: -1,
      estimated: false,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a context-usage event with a fractional promptTokens', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'context-usage',
      promptTokens: 12.5,
      estimated: false,
    });
    expect(result.success).toBe(false);
  });

  it('accepts a standalone context-handoff event', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'context-handoff',
      distillation: 'summary text',
    });
    expect(result.success).toBe(true);
  });

  it('rejects a context-handoff event missing distillation', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'context-handoff',
    });
    expect(result.success).toBe(false);
  });

  it('rejects a context-handoff event with an unknown field (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'context-handoff',
      distillation: 'summary text',
      unexpectedField: 'leaked',
    });
    expect(result.success).toBe(false);
  });

  it('accepts a standalone assistant-thinking-delta event', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'assistant-thinking-delta',
      turnId: 't1',
      text: 'reasoning...',
    });
    expect(result.success).toBe(true);
  });

  it('rejects an assistant-thinking-delta event missing text', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, {
      v: 1,
      type: 'assistant-thinking-delta',
      turnId: 't1',
    });
    expect(result.success).toBe(false);
  });

  it('rejects an invalid state value', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, { v: 1, type: 'state', state: 'asking' });
    expect(result.success).toBe(false);
  });

  it('rejects a server-authored exited event (narrow union)', () => {
    const result = v.safeParse(EmbeddedAgentEventSchema, { v: 1, type: 'exited', code: 0 });
    expect(result.success).toBe(false);
  });

  describe('sdk-session-id (SDK Engine Phase 1)', () => {
    it('accepts a standalone sdk-session-id event', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'sdk-session-id',
        sdkSessionId: 'sdk-sess-abc',
      });
      expect(result.success).toBe(true);
    });

    it('rejects a sdk-session-id event missing sdkSessionId', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, { v: 1, type: 'sdk-session-id' });
      expect(result.success).toBe(false);
    });

    it('rejects a sdk-session-id event with an unknown field (strictObject)', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'sdk-session-id',
        sdkSessionId: 'sdk-sess-abc',
        unexpectedField: 'leaked',
      });
      expect(result.success).toBe(false);
    });
  });

  describe('model-params-applied (agent-surface.md Phase 3)', () => {
    it('round-trips an applied report', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'model-params-applied',
        applied: true,
      });
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'model-params-applied') {
        expect(result.output.applied).toBe(true);
      }
    });

    it('round-trips an UNapplied report -- a plain boolean, no reason to classify', () => {
      // `applied: false` reports a genuine engine-side refusal. Both
      // parameters apply live on both engines, so there is no named cause
      // (and deliberately no uninhabited picklist / free-form string) here.
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'model-params-applied',
        applied: false,
      });
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'model-params-applied') {
        expect(result.output.applied).toBe(false);
      }
    });

    it('rejects a reason field (strictObject) -- the classification does not exist', () => {
      // Reach: this is what keeps a reason from creeping back in as an
      // untyped passenger. Adding `reason: v.optional(v.string())` to the
      // schema makes this assertion flip.
      expect(
        v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'model-params-applied',
          applied: false,
          reason: 'effort-requires-restart',
        }).success,
      ).toBe(false);
    });

    it('rejects a missing applied flag', () => {
      expect(
        v.safeParse(EmbeddedAgentEventSchema, { v: 1, type: 'model-params-applied' }).success,
      ).toBe(false);
    });

    it('rejects an unknown field (strictObject)', () => {
      expect(
        v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'model-params-applied',
          applied: true,
          model: 'gpt-5',
        }).success,
      ).toBe(false);
    });
  });

  describe('mcp-servers-discovered (epic #1636 Phase 5 PR-2, §4.5)', () => {
    it('round-trips a discovery reading with every optional field present', () => {
      const event = {
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [
          { name: 'agent-console', scope: 'reserved', decision: 'allowed', status: 'connected' },
          { name: 'chrome-devtools', scope: 'project', hash: 'abc', decision: 'pending', status: 'connected' },
          { name: 'claude.ai Google Drive', scope: 'connector' },
        ],
      };
      const result = v.safeParse(EmbeddedAgentEventSchema, event);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'mcp-servers-discovered') {
        expect(result.output.servers).toHaveLength(3);
      }
    });

    it('accepts userLocalNamesUnavailable and mcpJsonError declarations', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [],
        userLocalNamesUnavailable: true,
        mcpJsonError: 'ENOENT',
      });
      expect(result.success).toBe(true);
    });

    it('rejects a "denied" decision (server-computed only, never emitted by the subprocess)', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'x', scope: 'project', decision: 'denied' }],
      });
      expect(result.success).toBe(false);
    });

    it('rejects userLocalNamesUnavailable: false (literal true only)', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [],
        userLocalNamesUnavailable: false,
      });
      expect(result.success).toBe(false);
    });

    it('rejects an unknown field on a server entry (strictObject)', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'x', scope: 'project', leaked: 'x' }],
      });
      expect(result.success).toBe(false);
    });

    it('rejects a scope value outside the closed picklist', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'mcp-servers-discovered',
        servers: [{ name: 'x', scope: 'nonsense' }],
      });
      expect(result.success).toBe(false);
    });
  });

  describe('mcp-servers-applied (epic #1636 Phase 5 PR-2, §4.5)', () => {
    it('round-trips an applied report', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'mcp-servers-applied',
        applied: true,
      });
      expect(result.success).toBe(true);
    });

    it('round-trips a restart-required refusal with per-server errors', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'mcp-servers-applied',
        applied: false,
        reason: 'restart-required',
        errors: { x: 'connection refused' },
      });
      expect(result.success).toBe(true);
    });

    it('rejects a missing applied flag', () => {
      expect(
        v.safeParse(EmbeddedAgentEventSchema, { v: 1, type: 'mcp-servers-applied' }).success,
      ).toBe(false);
    });

    it('rejects an unknown field (strictObject)', () => {
      expect(
        v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'mcp-servers-applied',
          applied: true,
          leaked: 'x',
        }).success,
      ).toBe(false);
    });
  });
});

describe('EmbeddedAgentServerEventSchema', () => {
  it('parses the user-message and exited events', () => {
    expect(
      v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'user-message', id: 'm1', text: 'hi' }).success
    ).toBe(true);
    expect(v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'exited', code: 0 }).success).toBe(true);
  });

  it('parses an exited event with null code', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'exited', code: null });
    expect(result.success).toBe(true);
  });

  describe("the exited event's `reason` (idle eviction)", () => {
    it('parses a historical exited row that carries no reason at all', () => {
      // A transcript written by a server older than idle eviction. It must
      // keep parsing, which is why `reason` is optional rather than defaulted
      // -- an absent reason is a distinct state from any of the three values.
      const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'exited', code: 0 });
      expect(result.success).toBe(true);
      expect((result.output as { reason?: string }).reason).toBeUndefined();
    });

    it('parses each of the three reasons a live server stamps', () => {
      for (const reason of ['managed', 'unexpected', 'evicted'] as const) {
        const result = v.safeParse(EmbeddedAgentServerEventSchema, {
          v: 1,
          type: 'exited',
          code: 0,
          reason,
        });
        expect(result.success).toBe(true);
        expect((result.output as { reason?: string }).reason).toBe(reason);
      }
    });

    it('rejects a reason outside the ExitReason union', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, {
        v: 1,
        type: 'exited',
        code: 0,
        reason: 'hibernated',
      });
      expect(result.success).toBe(false);
    });
  });

  describe("the exited event's `stderrTail` (Issue #1454)", () => {
    it('parses an exited row that carries a stderrTail string', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, {
        v: 1,
        type: 'exited',
        code: 1,
        reason: 'unexpected',
        stderrTail: 'Error: boom\n    at somewhere.ts:1:1',
      });
      expect(result.success).toBe(true);
      expect((result.output as { stderrTail?: string }).stderrTail).toBe('Error: boom\n    at somewhere.ts:1:1');
    });

    it('parses an exited row with no stderrTail at all (absent, not empty)', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'exited', code: 0, reason: 'managed' });
      expect(result.success).toBe(true);
      expect((result.output as { stderrTail?: string }).stderrTail).toBeUndefined();
    });

    it('rejects a non-string stderrTail', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, {
        v: 1,
        type: 'exited',
        code: 1,
        reason: 'unexpected',
        stderrTail: 12345,
      });
      expect(result.success).toBe(false);
    });
  });

  it('parses a user-message event with the optional clientMessageId field', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'hi',
      clientMessageId: 'client-generated-uuid',
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toEqual({
        v: 1,
        type: 'user-message',
        id: 'm1',
        text: 'hi',
        clientMessageId: 'client-generated-uuid',
      });
    }
  });

  it('parses a user-message event WITHOUT clientMessageId (replay of files persisted before this field existed)', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'user-message', id: 'm1', text: 'hi' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect('clientMessageId' in result.output).toBe(false);
    }
  });

  it('rejects a non-string clientMessageId', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'hi',
      clientMessageId: 42,
    });
    expect(result.success).toBe(false);
  });

  it('parses a user-message event with attachments (Issue #1571)', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'see attached',
      attachments: [{ path: '/tmp/upload/img.png', mimeType: 'image/png' }],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toEqual({
        v: 1,
        type: 'user-message',
        id: 'm1',
        text: 'see attached',
        attachments: [{ path: '/tmp/upload/img.png', mimeType: 'image/png' }],
      });
    }
  });

  it('parses a user-message event WITHOUT attachments (absent, same as today)', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'user-message', id: 'm1', text: 'hi' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect('attachments' in result.output).toBe(false);
    }
  });

  it('rejects a user-message event with a malformed attachment (missing mimeType)', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'see attached',
      attachments: [{ path: '/tmp/upload/img.png' }],
    });
    expect(result.success).toBe(false);
  });

  it('parses a user-message event with a notification field carrying kind and summary (Issue #1351)', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: '\n[internal:message] source=session',
      notification: { kind: 'internal-message', summary: 'Message from session foo' },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.output).toEqual({
        v: 1,
        type: 'user-message',
        id: 'm1',
        text: '\n[internal:message] source=session',
        notification: { kind: 'internal-message', summary: 'Message from session foo' },
      });
    }
  });

  it('parses a user-message event WITHOUT notification (legacy replay -- old rows keep rendering as user bubbles)', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'user-message', id: 'm1', text: 'hi' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect('notification' in result.output).toBe(false);
    }
  });

  it('parses a notification with kind only (no summary)', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: '\n[internal:timer] timerId=t1',
      notification: { kind: 'internal-timer' },
    });
    expect(result.success).toBe(true);
    if (result.success && result.output.type === 'user-message') {
      expect(result.output.notification).toEqual({ kind: 'internal-timer' });
      expect('summary' in (result.output.notification ?? {})).toBe(false);
    }
  });

  it('rejects an unknown notification kind', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'hi',
      notification: { kind: 'not-a-real-kind' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects a non-string notification summary', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'hi',
      notification: { kind: 'internal-message', summary: 42 },
    });
    expect(result.success).toBe(false);
  });

  it('rejects a notification with an unknown extra field (strictObject)', () => {
    const result = v.safeParse(EmbeddedAgentServerEventSchema, {
      v: 1,
      type: 'user-message',
      id: 'm1',
      text: 'hi',
      notification: { kind: 'internal-message', summary: 'hi', unexpectedField: 'leaked' },
    });
    expect(result.success).toBe(false);
  });
});

describe('EmbeddedAgentStreamEventSchema', () => {
  it('parses both loop events and server events', () => {
    expect(v.safeParse(EmbeddedAgentStreamEventSchema, { v: 1, type: 'ready' }).success).toBe(true);
    expect(
      v.safeParse(EmbeddedAgentStreamEventSchema, { v: 1, type: 'assistant-message', turnId: 't1', text: 'full' }).success
    ).toBe(true);
    expect(
      v.safeParse(EmbeddedAgentStreamEventSchema, { v: 1, type: 'user-message', id: 'm1', text: 'hi' }).success
    ).toBe(true);
    expect(v.safeParse(EmbeddedAgentStreamEventSchema, { v: 1, type: 'exited', code: null }).success).toBe(true);
  });

  it('parses a user-message event with a notification field (Issue #1351)', () => {
    expect(
      v.safeParse(EmbeddedAgentStreamEventSchema, {
        v: 1,
        type: 'user-message',
        id: 'm1',
        text: 'hi',
        notification: { kind: 'internal-message', summary: 'Message from session foo' },
      }).success
    ).toBe(true);
  });

  it('parses context-usage and context-handoff events', () => {
    expect(
      v.safeParse(EmbeddedAgentStreamEventSchema, {
        v: 1,
        type: 'context-usage',
        promptTokens: 1234,
        estimated: true,
      }).success
    ).toBe(true);
    expect(
      v.safeParse(EmbeddedAgentStreamEventSchema, { v: 1, type: 'context-handoff', distillation: 'summary text' })
        .success
    ).toBe(true);
  });

  it('rejects an unknown event type', () => {
    const result = v.safeParse(EmbeddedAgentStreamEventSchema, { v: 1, type: 'nope' });
    expect(result.success).toBe(false);
  });
});

describe('Transcript Restore R1 wire additions (#1410)', () => {
  const sdkInit = {
    v: 1,
    type: 'init',
    compaction: { auto: false },
    engine: 'claude-sdk',
    mcp: { baseUrl: 'http://localhost:3457/mcp', token: 'tok' },
    provider: { model: 'claude-sonnet-5' },
    context: { sessionId: 's1', workerId: 'w1', cwd: '/work' },
    maxToolIterations: 25,
    allowedProjectMcpServers: [],
    disableClaudeAiConnectors: false,
    sandboxConfig: null,
  };

  describe('init.resume', () => {
    it('carries the session id through the parse on the claude-sdk arm', () => {
      const result = v.safeParse(EmbeddedAgentCommandSchema, { ...sdkInit, resume: { sdkSessionId: 'sess-abc' } });
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init' && result.output.engine === 'claude-sdk') {
        // Not "the command was accepted" -- a schema missing this member
        // accepts it just as happily and drops the id, and every
        // re-activation would silently start fresh.
        expect(result.output.resume).toEqual({ sdkSessionId: 'sess-abc' });
      }
    });

    it('is optional (a first-ever activation carries none)', () => {
      const result = v.safeParse(EmbeddedAgentCommandSchema, sdkInit);
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'init') {
        expect('resume' in result.output).toBe(false);
      }
    });

    it('is REJECTED on the openai-api arm', () => {
      // Structural containment rather than convention: the other engine has
      // no concept of a resume, so an init carrying one is not representable.
      const result = v.safeParse(EmbeddedAgentCommandSchema, {
        ...sdkInit,
        engine: 'openai-api',
        provider: { baseUrl: 'http://localhost:11434/v1', model: 'llama3' },
        resume: { sdkSessionId: 'sess-abc' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects an empty session id', () => {
      expect(v.safeParse(EmbeddedAgentCommandSchema, { ...sdkInit, resume: { sdkSessionId: '' } }).success).toBe(false);
    });

    it('rejects unknown keys inside resume', () => {
      expect(
        v.safeParse(EmbeddedAgentCommandSchema, {
          ...sdkInit,
          resume: { sdkSessionId: 'sess-abc', forkSession: true },
        }).success,
      ).toBe(false);
    });
  });

  describe('sdk-resume-failed', () => {
    it('carries requestedSdkSessionId and reason through the parse', () => {
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'sdk-resume-failed',
        requestedSdkSessionId: 'sess-gone',
        reason: 'not-found',
      });
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'sdk-resume-failed') {
        // The server branches on `reason`, so a stripped one would turn every
        // refusal into the do-nothing branch and leave the worker wedged.
        expect(result.output.reason).toBe('not-found');
        expect(result.output.requestedSdkSessionId).toBe('sess-gone');
      }
    });

    it('accepts `refused` as well', () => {
      expect(
        v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'sdk-resume-failed',
          requestedSdkSessionId: 'sess-gone',
          reason: 'refused',
        }).success,
      ).toBe(true);
    });

    it('accepts `lookup-failed` and hands it back unchanged', () => {
      // The reason whose entire job is to be DIFFERENT from `not-found` at
      // the server. A picklist that omitted it would reject the payload
      // outright -- the subprocess would emit an event the server drops as
      // malformed, and the id-keeping branch would be unreachable code that
      // still typechecks.
      //
      // Polarity measured by mutation: removing `'lookup-failed'` from
      // SDK_RESUME_FAILURE_REASONS fails this test (and the typecheck of the
      // production branch). Asserting only `.success` would be the weaker
      // pin, so the reason is read back out.
      const result = v.safeParse(EmbeddedAgentEventSchema, {
        v: 1,
        type: 'sdk-resume-failed',
        requestedSdkSessionId: 'sess-unreadable',
        reason: 'lookup-failed',
      });
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'sdk-resume-failed') {
        expect(result.output.reason).toBe('lookup-failed');
      }
    });

    it('has a picklist that matches the shared reason constant exactly', () => {
      // The constant is the single writer; this pins that the schema is
      // actually reading it rather than restating the literals next to it.
      // Every reason the type admits must survive a parse, and the count
      // must match -- so a reason added to the constant but silently dropped
      // from the picklist fails here rather than at the wire.
      for (const reason of SDK_RESUME_FAILURE_REASONS) {
        const result = v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'sdk-resume-failed',
          requestedSdkSessionId: 'sess-x',
          reason,
        });
        expect(result.success).toBe(true);
      }
      expect(SDK_RESUME_FAILURE_REASONS).toEqual(['not-found', 'lookup-failed', 'refused']);
    });

    it('rejects an unknown reason', () => {
      expect(
        v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'sdk-resume-failed',
          requestedSdkSessionId: 'sess-gone',
          reason: 'gave-up',
        }).success,
      ).toBe(false);
    });

    it('rejects a missing reason', () => {
      expect(
        v.safeParse(EmbeddedAgentEventSchema, {
          v: 1,
          type: 'sdk-resume-failed',
          requestedSdkSessionId: 'sess-gone',
        }).success,
      ).toBe(false);
    });
  });

  describe('turn-interrupted', () => {
    it('parses as a SERVER event and carries its turnId', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'turn-interrupted', turnId: 'u9' });
      expect(result.success).toBe(true);
      if (result.success && result.output.type === 'turn-interrupted') {
        expect(result.output.turnId).toBe('u9');
      }
    });

    it('is NOT a loop event -- the subprocess never emits it', () => {
      // Server-authored by design (Appendix A.3): the server does not forge
      // engine-authored events, and the loop has no business claiming a turn
      // was interrupted. Keeping it out of the loop union is what makes that
      // structural rather than a convention.
      expect(v.safeParse(EmbeddedAgentEventSchema, { v: 1, type: 'turn-interrupted', turnId: 'u9' }).success).toBe(
        false,
      );
    });

    it('rejects an empty turnId', () => {
      expect(v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'turn-interrupted', turnId: '' }).success).toBe(
        false,
      );
    });
  });

  describe('restore-failure-boundary and restore-failure-declaration (R2/R6, #1447 stage 4)', () => {
    it('parses restore-failure-boundary as a SERVER event', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'restore-failure-boundary' });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.output).toEqual({ v: 1, type: 'restore-failure-boundary' });
      }
    });

    it('parses restore-failure-declaration as a SERVER event', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, { v: 1, type: 'restore-failure-declaration' });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.output).toEqual({ v: 1, type: 'restore-failure-declaration' });
      }
    });

    it('are NOT loop events -- the subprocess never emits either', () => {
      // Server-authored by design, same as turn-interrupted above: the loop
      // has no business declaring a restore boundary or a persisted-memory
      // divergence over its own stdout.
      expect(
        v.safeParse(EmbeddedAgentEventSchema, { v: 1, type: 'restore-failure-boundary' }).success,
      ).toBe(false);
      expect(
        v.safeParse(EmbeddedAgentEventSchema, { v: 1, type: 'restore-failure-declaration' }).success,
      ).toBe(false);
    });

    it('rejects a restore-failure-boundary event carrying a summary field (strictObject)', () => {
      // The whole point of R2's addendum: this marker has NO summary
      // concept -- memory starts from nothing, unlike context-compacted.
      // A `summary` field here must be rejected at the wire boundary, not
      // merely omitted by convention -- this is the runtime-schema half of
      // the type-level enforcement `conversation-seed.ts`'s
      // `buildRestoreFailureSeedMessages` relies on.
      const result = v.safeParse(EmbeddedAgentServerEventSchema, {
        v: 1,
        type: 'restore-failure-boundary',
        summary: 'should not exist on this marker',
      });
      expect(result.success).toBe(false);
    });

    it('rejects a restore-failure-declaration event carrying an unknown field (strictObject)', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, {
        v: 1,
        type: 'restore-failure-declaration',
        unexpectedField: 'leaked',
      });
      expect(result.success).toBe(false);
    });

    it('rejects a restore-failure-boundary event with an unrelated unknown field (strictObject)', () => {
      const result = v.safeParse(EmbeddedAgentServerEventSchema, {
        v: 1,
        type: 'restore-failure-boundary',
        unexpectedField: 'leaked',
      });
      expect(result.success).toBe(false);
    });

    it('the two are distinct literals -- neither parses as the other under a strict union', () => {
      // Each member is its own `v.strictObject`, so a request that mixes
      // the "wrong" type literal with the "right" shape for the other
      // still only matches (at most) one union arm's discriminant.
      const boundaryEvents = v.safeParse(EmbeddedAgentServerEventSchema, {
        v: 1,
        type: 'restore-failure-boundary',
      });
      const declarationEvent = v.safeParse(EmbeddedAgentServerEventSchema, {
        v: 1,
        type: 'restore-failure-declaration',
      });
      expect(boundaryEvents.success && boundaryEvents.output.type).toBe('restore-failure-boundary');
      expect(declarationEvent.success && declarationEvent.output.type).toBe('restore-failure-declaration');
    });
  });
});

/**
 * Issue #1419's wire addition. The behavioural cases (survives the parse,
 * arm containment, malformed rejection) live in
 * `packages/integration/src/embedded-agent-restored-usage-boundary.test.ts`
 * as a Q10 boundary test; what is pinned HERE is the one thing that test
 * cannot reach -- that the field survives the actual TRANSPORT, which for the
 * stdio protocol is a serialized single-line JSON string rather than an
 * object literal handed straight to valibot.
 *
 * MEASURED REACH (mutation, run -- not predicted):
 *
 *   m14  remove `restoredUsage` from the openai-api arm of the schema
 *        -> 1 fails (this test). It measures the same defect as the
 *           integration test's m9 but through a serialized line, so a
 *           serialization-only regression -- a field that survives valibot
 *           but not `JSON.stringify` -- would surface here and nowhere else.
 */
describe('init.restoredUsage survives the serialized stdio line (#1419)', () => {
  it('round-trips through JSON.stringify + JSON.parse + schema parse', () => {
    const line = JSON.stringify({
      v: 1,
      type: 'init',
      engine: 'openai-api',
      compaction: { auto: true, contextWindowTokens: 20_000 },
      mcp: { baseUrl: 'http://mcp.local', token: 'tok' },
      provider: { baseUrl: 'http://p/v1', model: 'm' },
      context: { sessionId: 's', workerId: 'w', cwd: '/tmp/work' },
      maxToolIterations: 25,
      restoredUsage: { promptTokens: 6722, estimated: false },
      sandboxConfig: null,
    });

    const parsed = v.parse(EmbeddedAgentCommandSchema, JSON.parse(line));

    if (parsed.type !== 'init' || parsed.engine !== 'openai-api') throw new Error('unexpected parse output');
    expect(parsed.restoredUsage).toEqual({ promptTokens: 6722, estimated: false });
  });
});

/**
 * Phase B (#1343 R4)'s wire addition, same rationale as `restoredUsage`'s
 * sibling pin immediately above: what a schema-only object-literal test
 * cannot reach is whether the field survives the actual stdio TRANSPORT
 * (`JSON.stringify` + `JSON.parse`), not just a `v.parse` call.
 */
describe('init.activatedRuleNames survives the serialized stdio line (#1343 R4)', () => {
  it('round-trips through JSON.stringify + JSON.parse + schema parse', () => {
    const line = JSON.stringify({
      v: 1,
      type: 'init',
      engine: 'openai-api',
      compaction: { auto: true, contextWindowTokens: 20_000 },
      mcp: { baseUrl: 'http://mcp.local', token: 'tok' },
      provider: { baseUrl: 'http://p/v1', model: 'm' },
      context: { sessionId: 's', workerId: 'w', cwd: '/tmp/work' },
      maxToolIterations: 25,
      activatedRuleNames: ['scoped.md'],
      sandboxConfig: null,
    });

    const parsed = v.parse(EmbeddedAgentCommandSchema, JSON.parse(line));

    if (parsed.type !== 'init' || parsed.engine !== 'openai-api') throw new Error('unexpected parse output');
    expect(parsed.activatedRuleNames).toEqual(['scoped.md']);
  });
});

describe('EMBEDDED_AGENT_TOOL_NAMES / DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS (#1573)', () => {
  it('DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS is a subset of EMBEDDED_AGENT_TOOL_NAMES', () => {
    for (const name of DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS) {
      expect(EMBEDDED_AGENT_TOOL_NAMES).toContain(name);
    }
  });

  it('EMBEDDED_AGENT_TOOL_NAMES includes TodoWrite and DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS includes it too', () => {
    expect(EMBEDDED_AGENT_TOOL_NAMES).toContain('TodoWrite');
    expect(DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS).toContain('TodoWrite');
  });

  it('EMBEDDED_AGENT_TOOL_NAMES includes Task (epic #1636 Phase 5 decision 3), off by default', () => {
    expect(EMBEDDED_AGENT_TOOL_NAMES).toContain('Task');
    expect(DEFAULT_EMBEDDED_AGENT_ENABLED_TOOLS).not.toContain('Task');
  });
});

describe('EmbeddedAgentsListResponseSchema / EmbeddedAgentResponseSchema', () => {
  type Assert<T extends true> = T;
  type ResponseWire = v.InferOutput<typeof EmbeddedAgentResponseSchema>['embeddedAgent'];
  type ListWire = v.InferOutput<typeof EmbeddedAgentsListResponseSchema>['embeddedAgents'][number];

  // Both directions: the served definition type and the wire definition are the same shape.
  it('keeps the definition type and the response schema in lockstep (type pins)', () => {
    type _ToWire = Assert<EmbeddedAgentDefinition extends ResponseWire ? true : false>;
    type _FromWire = Assert<ResponseWire extends EmbeddedAgentDefinition ? true : false>;
    type _ListToWire = Assert<EmbeddedAgentDefinition extends ListWire ? true : false>;
    type _ListFromWire = Assert<ListWire extends EmbeddedAgentDefinition ? true : false>;
    const pins: [_ToWire, _FromWire, _ListToWire, _ListFromWire] = [true, true, true, true];
    expect(pins).toHaveLength(4);
  });

  it('parses a list holding an openai-api and a claude-sdk definition', () => {
    const result = v.safeParse(EmbeddedAgentsListResponseSchema, {
      embeddedAgents: [validDefinition, validSdkDefinition],
    });
    expect(result.success).toBe(true);
  });

  it('parses an empty list', () => {
    expect(v.safeParse(EmbeddedAgentsListResponseSchema, { embeddedAgents: [] }).success).toBe(true);
  });

  it('parses a single-definition response for each engine arm', () => {
    expect(v.safeParse(EmbeddedAgentResponseSchema, { embeddedAgent: validDefinition }).success).toBe(true);
    expect(v.safeParse(EmbeddedAgentResponseSchema, { embeddedAgent: validSdkDefinition }).success).toBe(true);
  });

  it('rejects { embeddedAgent: {} }', () => {
    expect(v.safeParse(EmbeddedAgentResponseSchema, { embeddedAgent: {} }).success).toBe(false);
  });

  it('rejects a list whose element is malformed', () => {
    expect(v.safeParse(EmbeddedAgentsListResponseSchema, { embeddedAgents: [{}] }).success).toBe(false);
  });

  it('rejects an extra envelope key on both schemas', () => {
    expect(
      v.safeParse(EmbeddedAgentsListResponseSchema, { embeddedAgents: [], extra: 1 }).success,
    ).toBe(false);
    expect(
      v.safeParse(EmbeddedAgentResponseSchema, { embeddedAgent: validDefinition, extra: 1 }).success,
    ).toBe(false);
  });
});

describe('EmbeddedAgentServerOnlyEventSchema (credential-source)', () => {
  const minimal = {
    v: 1,
    type: 'credential-source',
    apiKeySource: 'ANTHROPIC_API_KEY',
    claudeCodeVersion: '2.1.238',
    accountInfo: 'unavailable',
  };
  const full = {
    ...minimal,
    accountInfo: 'ok',
    apiProvider: 'firstParty',
    organization: 'Example Org',
    subscriptionType: 'team',
    tokenSource: 'none',
  };

  it('parses with and without the optional account fields', () => {
    expect(v.safeParse(EmbeddedAgentServerOnlyEventSchema, minimal).success).toBe(true);
    expect(v.safeParse(EmbeddedAgentServerOnlyEventSchema, full).success).toBe(true);
  });

  // Mutation measured: making the object non-strict fails 'rejects an extra
  // field such as email' here and, in the server's worker-service test,
  // 'counts a report that fails the strict schema as a malformed line ...'.
  it('rejects an extra field such as email', () => {
    expect(v.safeParse(EmbeddedAgentServerOnlyEventSchema, { ...full, email: 'marker' }).success).toBe(false);
  });

  it('rejects a value over its maximum length', () => {
    const over = 'x'.repeat(CREDENTIAL_SOURCE_FIELD_MAX_LENGTH + 1);
    expect(v.safeParse(EmbeddedAgentServerOnlyEventSchema, { ...minimal, apiKeySource: over }).success).toBe(false);
    expect(
      v.safeParse(EmbeddedAgentServerOnlyEventSchema, {
        ...full,
        organization: 'x'.repeat(CREDENTIAL_SOURCE_ORGANIZATION_MAX_LENGTH),
      }).success,
    ).toBe(true);
    expect(
      v.safeParse(EmbeddedAgentServerOnlyEventSchema, {
        ...full,
        organization: 'x'.repeat(CREDENTIAL_SOURCE_ORGANIZATION_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it('is not a member of the client-facing or persisted unions', () => {
    expect(v.safeParse(EmbeddedAgentEventSchema, full).success).toBe(false);
    expect(v.safeParse(EmbeddedAgentStreamEventSchema, full).success).toBe(false);
  });
});
