import {
  templateSupportsModel,
  templateSupportsReasoningEffort,
  type AgentDefinition,
  type AgentParameterCapabilities,
  type AgentWorker,
} from '@agent-console/shared';
import { ValidationError } from '../lib/errors.js';

/** A terminal agent worker parameter change. Absent = keep, `null` = clear. */
export interface TerminalAgentParameterPatch {
  model?: string | null;
  reasoningEffort?: string | null;
  /** Never accepted for a terminal agent; typed so that it is refused rather than ignored. */
  contextWindowTokens?: number | null;
}

/** Trim values and turn an empty or whitespace-only one into a clear (`null`). Key absence is preserved. */
export function normalizeTerminalAgentParameterPatch(
  patch: TerminalAgentParameterPatch,
): TerminalAgentParameterPatch {
  const normalized: TerminalAgentParameterPatch = { ...patch };
  if (typeof patch.model === 'string') normalized.model = patch.model.trim() || null;
  if (typeof patch.reasoningEffort === 'string') {
    normalized.reasoningEffort = patch.reasoningEffort.trim() || null;
  }
  return normalized;
}

/**
 * Parameter validation for a terminal agent worker, shared by worker creation
 * and the edit after creation (agent-surface.md Ruling 1/4).
 *
 * The agent is resolved only when a value is being set, so clearing (`null`) is
 * accepted whatever the template carries, and a creation with no parameter
 * keeps its fallback for an unknown agent id. Returns the resolved agent, or
 * `undefined` when none was needed.
 *
 * An empty string is deliberately not refused: the template's optional
 * placeholder expands it to nothing, as for an absent value.
 */
export function validateTerminalAgentParameters(
  params: TerminalAgentParameterPatch,
  deps: {
    agentId: string;
    getAgent: (agentId: string) => AgentDefinition | undefined;
    getCapabilities: (agent: AgentDefinition) => AgentParameterCapabilities;
  },
): AgentDefinition | undefined {
  let agent: AgentDefinition | undefined;
  if (params.model != null || params.reasoningEffort != null) {
    agent = deps.getAgent(deps.agentId);
    if (!agent) {
      throw new ValidationError(`Agent not found: ${deps.agentId}`);
    }
    const capabilities = deps.getCapabilities(agent);
    // The placeholder's literal spelling is deliberately not quoted here
    // -- the static sweep keeps that string in its single writer module
    // (agent-parameter-capabilities.ts); do not "helpfully" restore it.
    if (params.model != null && !capabilities.model) {
      throw new ValidationError(
        `Agent "${agent.name}" (${agent.id}) does not support the "model" parameter -- its command template has no model template placeholder (e.g. {{ model...}}).`,
      );
    }
    if (params.reasoningEffort != null && !capabilities.reasoningEffort) {
      throw new ValidationError(
        `Agent "${agent.name}" (${agent.id}) does not support the "reasoningEffort" parameter -- its command template has no effort template placeholder (e.g. {{ effort...}}).`,
      );
    }
  }

  // contextWindowTokens is an embedded-agent-only concept (agent-surface.md
  // Ruling 4): a kind-level rejection, not a per-agent capability row.
  if (params.contextWindowTokens !== undefined) {
    throw new ValidationError(
      'Agent workers do not support the "contextWindowTokens" parameter -- it is embedded-agent-only (agent-surface.md Ruling 4).',
    );
  }

  return agent;
}

/**
 * For an edit after creation only: a resume renders `continueTemplate`, so a
 * value it has no placeholder for would be dropped at that spawn.
 */
export function assertContinueTemplateCarriesParameters(
  agent: AgentDefinition,
  params: TerminalAgentParameterPatch,
): void {
  const { continueTemplate } = agent;
  if (!continueTemplate) return;
  if (params.model != null && !templateSupportsModel(continueTemplate)) {
    throw new ValidationError(
      `Agent "${agent.name}" (${agent.id}) cannot change the "model" parameter -- its continueTemplate has no model template placeholder, so a resume would drop the value.`,
    );
  }
  if (params.reasoningEffort != null && !templateSupportsReasoningEffort(continueTemplate)) {
    throw new ValidationError(
      `Agent "${agent.name}" (${agent.id}) cannot change the "reasoningEffort" parameter -- its continueTemplate has no effort template placeholder, so a resume would drop the value.`,
    );
  }
}

/** The override fields a terminal agent worker carries on the wire; a field with no override is absent. */
export function toPublicTerminalAgentModelParams(worker: {
  model: string | null;
  reasoningEffort: string | null;
}): Pick<AgentWorker, 'model' | 'reasoningEffort'> {
  return {
    ...(worker.model !== null ? { model: worker.model } : {}),
    ...(worker.reasoningEffort !== null ? { reasoningEffort: worker.reasoningEffort } : {}),
  };
}
