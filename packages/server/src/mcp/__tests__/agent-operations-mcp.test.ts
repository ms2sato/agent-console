import { describe, it, expect } from 'bun:test';
import { AGENT_OPERATIONS } from '@agent-console/shared';
import { MCP_AGENT_OPERATIONS } from '../agent-operations-mcp.js';
import { getRegisteredMcpToolNames } from '../../__tests__/utils/mcp-tool-names-helper.js';

describe('MCP_AGENT_OPERATIONS', () => {
  it('covers exactly AGENT_OPERATIONS (no missing/extra keys)', () => {
    expect(Object.keys(MCP_AGENT_OPERATIONS).sort()).toEqual([...AGENT_OPERATIONS].sort());
  });

  it('every exposed `via` claim names a currently-registered MCP tool', async () => {
    const registeredNames = await getRegisteredMcpToolNames();

    for (const operation of AGENT_OPERATIONS) {
      const entry = MCP_AGENT_OPERATIONS[operation];
      if (!entry.exposed) continue;

      const tokens = entry.via.match(/[a-zA-Z_][a-zA-Z0-9_]*/g) ?? [];
      const matchesRegisteredTool = tokens.some((token) => registeredNames.has(token));

      if (!matchesRegisteredTool) {
        throw new Error(
          `expected via="${entry.via}" for "${operation}" to reference a registered MCP tool`,
        );
      }
      expect(matchesRegisteredTool).toBe(true);
    }
  });

  it('does not vacuously pass — a fabricated tool name is not in the registered set', async () => {
    const registeredNames = await getRegisteredMcpToolNames();

    expect(registeredNames.has('this_tool_does_not_exist')).toBe(false);
  });

  it("exposes 'restart' via restart_all_agents (Issue #1519)", () => {
    expect(MCP_AGENT_OPERATIONS.restart).toEqual({ exposed: true, via: 'restart_all_agents' });
  });

  it("exposes 'restartOne' via restart_agent, a registered tool", async () => {
    expect(MCP_AGENT_OPERATIONS.restartOne).toEqual({ exposed: true, via: 'restart_agent' });
    expect((await getRegisteredMcpToolNames()).has('restart_agent')).toBe(true);
  });

  it("exposes 'setWorkerParameters' via set_agent_parameters (agent-surface.md Phase 3)", () => {
    expect(MCP_AGENT_OPERATIONS.setWorkerParameters).toEqual({
      exposed: true,
      via: 'set_agent_parameters',
    });
  });

  it('registers set_agent_parameters as a real tool (the via claim above is not self-referential)', async () => {
    // The generic `via`-cross-check above would also pass if the table named
    // a tool registered under some OTHER operation's name, since it only asks
    // whether ANY token matches SOME registered tool. This asserts the
    // specific registration.
    const registeredNames = await getRegisteredMcpToolNames();
    expect(registeredNames.has('set_agent_parameters')).toBe(true);
  });

  it("exposes 'decideMcpServerPermissions' via set_mcp_server_permission (epic #1636 Phase 5 PR-3a)", () => {
    expect(MCP_AGENT_OPERATIONS.decideMcpServerPermissions).toEqual({
      exposed: true,
      via: 'set_mcp_server_permission',
    });
  });

  it('registers set_mcp_server_permission as a real tool', async () => {
    const registeredNames = await getRegisteredMcpToolNames();
    expect(registeredNames.has('set_mcp_server_permission')).toBe(true);
  });
});
