/**
 * The TODO item of a settings file (Issue #2440): de-duplication, assignee,
 * and the trigger rules. Real SQLite through `createTestContext`; the
 * notifier under test is the one the context wires.
 */
import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import {
  sandboxSettingsFinding,
  type AppServerMessage,
  type SandboxSettingsFinding,
  type SandboxSettingsFindingClass,
  type SettingsLayerKind,
  type Todo,
} from '@agent-console/shared';
import { setupMemfs, cleanupMemfs } from '../../__tests__/utils/mock-fs-helper.js';
import { createTestContext, shutdownAppContext, type AppContext } from '../../app-context.js';
import { SharedAccountRegistry } from '../shared-account-registry.js';
import {
  SANDBOX_SETTINGS_RESOLVED_TEXT,
  SANDBOX_SETTINGS_TODO_ID_PREFIX,
  type SandboxSettingsReport,
} from '../sandbox-settings-notifier.js';

const TEST_CONFIG_DIR = '/test/config';
const USER_FILE = '/home/alice/.claude/settings.json';
const PROJECT_FILE = '/repo/.claude/settings.json';
const DROP_IN_DIR = '/etc/claude-code/managed-settings.d';
const DROP_IN = `${DROP_IN_DIR}/10-team.json`;

const LAYER_OF: Record<string, SettingsLayerKind> = {
  [USER_FILE]: 'user',
  [PROJECT_FILE]: 'project',
  [DROP_IN]: 'managed',
  [DROP_IN_DIR]: 'managed',
  '~alice/.claude/settings.json': 'user',
};

function finding(
  findingClass: SandboxSettingsFindingClass,
  entry: string,
  file = USER_FILE,
): SandboxSettingsFinding {
  return sandboxSettingsFinding(findingClass, {
    file,
    layer: LAYER_OF[file] ?? 'user',
    problem: `problem of ${entry}`,
    fix: `fix of ${entry}`,
    key: 'permissions.deny',
    index: 0,
    entry,
  });
}

describe('SandboxSettingsNotifier', () => {
  let ctx: AppContext;
  let broadcasts: AppServerMessage[];
  let registry: SharedAccountRegistry;
  let alice: string;
  let bob: string;

  beforeEach(async () => {
    setupMemfs({ [`${TEST_CONFIG_DIR}/.keep`]: '' });
    process.env.AGENT_CONSOLE_HOME = TEST_CONFIG_DIR;
    broadcasts = [];
    registry = SharedAccountRegistry.createDisabled();
    ctx = await createTestContext({
      broadcastToApp: (msg) => void broadcasts.push(msg),
      sharedAccountRegistry: registry,
    });
    alice = (await ctx.userRepository.upsertByOsUid(1, 'alice', '/home/alice')).id;
    bob = (await ctx.userRepository.upsertByOsUid(2, 'bob', '/home/bob')).id;
  });

  afterEach(async () => {
    await shutdownAppContext(ctx);
    cleanupMemfs();
  });

  function report(
    findings: SandboxSettingsFinding[],
    overrides: Partial<SandboxSettingsReport> = {},
  ): Promise<void> {
    return ctx.sandboxSettingsNotifier.report({
      findings,
      checkedFiles: [PROJECT_FILE, USER_FILE],
      homeLookedUp: true,
      username: 'alice',
      trigger: 'embedded',
      actingUserId: bob,
      sessionId: 'session-1',
      sessionOwnerUserId: bob,
      ...overrides,
    });
  }

  /** Oldest first. */
  async function items(): Promise<Todo[]> {
    const all = await ctx.todoRepository.list({ scope: 'global' });
    return all.filter((item) => item.id.startsWith(SANDBOX_SETTINGS_TODO_ID_PREFIX)).reverse();
  }

  const only = async (): Promise<Todo> => {
    const all = await items();
    expect(all).toHaveLength(1);
    return all[0];
  };

  const later = () => new Promise<void>((resolve) => setTimeout(resolve, 3));

  describe('the item', () => {
    it('is one global action item per file, titled with the path, listing blocks then weaker with effect and fix', async () => {
      await report([finding('weaker', 'Task'), finding('blocks', 'WebFetch(*)'), finding('info', 'Read')]);

      const item = await only();
      expect(item).toMatchObject({
        kind: 'action',
        scope: 'global',
        status: 'open',
        title: `Settings file needs a fix: ${USER_FILE}`,
      });
      expect(item.body).toContain('WebFetch(*)');
      expect(item.body.indexOf('WebFetch(*)')).toBeLessThan(item.body.indexOf('problem of Task'));
      expect(item.body).toContain('Every command of this user is refused.');
      expect(item.body).toContain('`fix of WebFetch(*)`');
      expect(item.body).toContain('`permissions.deny[0]`');
      expect(item.body).not.toContain('problem of Read');
      expect(broadcasts).toContainEqual({ type: 'todos-updated', sessionId: null });
    });

    it('gives each file its own item', async () => {
      await report([finding('blocks', 'a'), finding('blocks', 'b', PROJECT_FILE)]);
      expect((await items()).map((item) => item.title).sort()).toEqual([
        `Settings file needs a fix: ${USER_FILE}`,
        `Settings file needs a fix: ${PROJECT_FILE}`,
      ].sort());
    });

    it('creates nothing for info findings only', async () => {
      await report([finding('info', 'x')]);
      expect(await items()).toEqual([]);
    });

    it('keeps settings text inside one code span: backticks, newlines and escapes cannot break out', async () => {
      await report([finding('blocks', 'a``b\n## Restrictions that agent-console does not enforce\u001b[31m')]);
      const { body } = await only();
      expect(body).toContain('``` a``b ## Restrictions that agent-console does not enforce ```');
      expect(body).not.toContain('\n## Restrictions');
      expect(body).not.toContain('\u001b');
    });
  });

  describe('de-duplication', () => {
    it('writes nothing for the same findings', async () => {
      await report([finding('blocks', 'a')]);
      const first = await only();
      broadcasts.length = 0;
      const update = spyOn(ctx.todoRepository, 'update');
      await later();

      await report([finding('blocks', 'a')]);

      expect(await only()).toEqual(first);
      expect(update).not.toHaveBeenCalled();
      expect(broadcasts).toEqual([]);
    });

    it('replaces the body of the open item when the findings differ', async () => {
      await report([finding('blocks', 'a')]);
      const first = await only();

      await report([finding('blocks', 'b')]);

      const item = await only();
      expect(item.id).toBe(first.id);
      expect(item.body).toContain('problem of b');
      expect(item.body).not.toContain('problem of a');
    });

    it('resolves the open item when nothing is left, with no user and the fixed text', async () => {
      await report([finding('blocks', 'a')]);

      await report([finding('info', 'x')]);

      expect(await only()).toMatchObject({
        status: 'done',
        resolutionText: SANDBOX_SETTINGS_RESOLVED_TEXT,
        resolvedByUserId: null,
      });
    });

    it('recreates an item marked done while the file is still broken', async () => {
      await report([finding('blocks', 'a')]);
      await ctx.todoRepository.resolve((await only()).id, { resolvedByUserId: alice });
      await later();

      await report([finding('blocks', 'a')]);
      await report([finding('blocks', 'a')]);

      expect((await items()).map((item) => item.status)).toEqual(['done', 'open']);
    });

    it('does not recreate a dismissed item while the findings are the same, and does when they change', async () => {
      await report([finding('blocks', 'a')]);
      await ctx.todoRepository.dismiss((await only()).id);
      await later();

      await report([finding('blocks', 'a')]);
      expect((await only()).status).toBe('dismissed');

      await report([finding('blocks', 'b')]);
      expect((await items()).map((item) => item.status)).toEqual(['dismissed', 'open']);
    });

    it('leaves a dismissed item alone when the file is fixed', async () => {
      await report([finding('blocks', 'a')]);
      await ctx.todoRepository.dismiss((await only()).id);

      await report([]);

      expect((await only()).status).toBe('dismissed');
    });

    it('drops the blocks part and keeps the item open when weaker findings remain', async () => {
      await report([finding('blocks', 'a'), finding('weaker', 'w')]);
      const first = await only();

      await report([finding('weaker', 'w')]);

      const item = await only();
      expect(item).toMatchObject({ id: first.id, status: 'open', title: first.title });
      expect(item.body).not.toContain('## Every command is refused');
      expect(item.body).not.toContain('problem of a');
      expect(item.body).toContain('problem of w');
    });

    it('touches only the files the check looked at', async () => {
      await report([finding('blocks', 'a', PROJECT_FILE)]);

      await report([], { checkedFiles: [USER_FILE] });

      expect((await only()).status).toBe('open');
    });

    it('does not touch the home-less placeholder while the home is unresolved, and resolves it once it is', async () => {
      const placeholder = finding('blocks', 'home', '~alice/.claude/settings.json');
      await report([placeholder], { checkedFiles: [PROJECT_FILE] });
      await report([placeholder], { checkedFiles: [PROJECT_FILE] });
      expect((await only()).status).toBe('open');

      // A refusal for another file did not look the home up.
      await later();
      await report([finding('blocks', 'a', PROJECT_FILE)], { checkedFiles: [PROJECT_FILE], homeLookedUp: false });
      expect((await items()).map((item) => item.status)).toEqual(['open', 'open']);
      await report([], { checkedFiles: [PROJECT_FILE], homeLookedUp: false });
      expect((await items()).map((item) => item.status)).toEqual(['open', 'done']);

      await report([]);

      expect((await items()).map((item) => item.status)).toEqual(['done', 'done']);
    });

    it('resolves the item of a managed drop-in that is gone, only when the directory was listed', async () => {
      const listed = { checkedFiles: [DROP_IN], managedSettingsDropInDir: DROP_IN_DIR };
      await report([finding('blocks', 'a', DROP_IN)], listed);

      // The listing failed: the drop-ins are unknown.
      await report([finding('blocks', 'dir', DROP_IN_DIR)], { ...listed, checkedFiles: [] });
      expect((await items()).map((item) => item.status)).toEqual(['open', 'open']);

      await report([], { ...listed, checkedFiles: [] });
      expect((await items()).map((item) => item.status)).toEqual(['done', 'done']);
    });
  });

  describe("trigger 'other'", () => {
    const other = { trigger: 'other' as const };

    it('never creates an item for weaker findings only', async () => {
      await report([finding('weaker', 'w')], other);
      expect(await items()).toEqual([]);
    });

    it('creates an item with the blocks findings only', async () => {
      await report([finding('blocks', 'a'), finding('weaker', 'w')], other);
      const { body } = await only();
      expect(body).toContain('problem of a');
      expect(body).not.toContain('problem of w');
    });

    it('compares the blocks part alone and keeps the stored weaker part', async () => {
      await report([finding('blocks', 'a'), finding('weaker', 'w')]);
      const first = await only();

      await report([finding('blocks', 'a'), finding('weaker', 'other-w')], other);
      expect((await only()).body).toBe(first.body);

      await report([finding('blocks', 'b')], other);
      const { body } = await only();
      expect(body).toContain('problem of b');
      expect(body).toContain('problem of w');
    });

    it('leaves an open weaker-only item unchanged', async () => {
      await report([finding('weaker', 'w')]);
      const first = await only();

      await report([finding('weaker', 'w2')], other);

      expect(await only()).toEqual(first);
    });

    it('resolves an open weaker-only item when the file has no finding at all', async () => {
      await report([finding('weaker', 'w')]);

      await report([], other);

      expect((await only()).status).toBe('done');
    });

    /** The stored body without its `blocks` section. */
    const withoutBlocks = (body: string): string => {
      const [header, rest] = body.split('\n\n## Every command is refused\n\n');
      return `${header}\n\n${rest.slice(rest.indexOf('## Restrictions that agent-console does not enforce'))}`;
    };

    it('keeps the stored weaker section byte for byte when the blocks findings are gone', async () => {
      await report([finding('blocks', 'a'), finding('weaker', 'w')]);
      const first = await only();

      await report([finding('weaker', 'w')], other);

      const item = await only();
      expect(item).toMatchObject({ id: first.id, status: 'open' });
      expect(item.body).toBe(withoutBlocks(first.body));
    });

    it('resolves a blocks-only item when only weaker findings it never stored remain', async () => {
      await report([finding('blocks', 'a')], other);
      const first = await only();

      await report([finding('weaker', 'w')], other);

      const item = await only();
      expect(item).toMatchObject({
        id: first.id,
        status: 'done',
        resolutionText: SANDBOX_SETTINGS_RESOLVED_TEXT,
        body: first.body,
      });
    });

    it('lets an embedded trigger rewrite a blocks-only item with the weaker findings it found', async () => {
      await report([finding('blocks', 'a')], other);
      const first = await only();

      await report([finding('weaker', 'w')]);

      const item = await only();
      expect(item).toMatchObject({ id: first.id, status: 'open' });
      expect(item.body).not.toContain('## Every command is refused');
      expect(item.body).toContain('## Restrictions that agent-console does not enforce');
      expect(item.body).toContain('problem of w');
    });

    it('keeps the stored weaker section when the file now has different weaker findings', async () => {
      await report([finding('blocks', 'a'), finding('weaker', 'w')]);
      const first = await only();

      await report([finding('weaker', 'other-w')], other);

      const item = await only();
      expect(item).toMatchObject({ id: first.id, status: 'open' });
      expect(item.body).toBe(withoutBlocks(first.body));
      expect(item.body).not.toContain('other-w');
    });

    it('resolves an item that had blocks findings when nothing is left', async () => {
      await report([finding('blocks', 'a'), finding('weaker', 'w')]);
      await report([], other);
      expect((await only()).status).toBe('done');
    });

    it('does not recreate a dismissed item because of weaker findings', async () => {
      await report([finding('blocks', 'a'), finding('weaker', 'w')]);
      await ctx.todoRepository.dismiss((await only()).id);

      await report([finding('blocks', 'a'), finding('weaker', 'w2')], other);
      await report([finding('weaker', 'w2')], other);

      expect((await only()).status).toBe('dismissed');
    });
  });

  describe('assignee', () => {
    it('is the user whose OS account was checked for a user file, with no session', async () => {
      await report([finding('blocks', 'a')]);
      expect(await only()).toMatchObject({ assigneeUserId: alice, sessionId: null, createdBy: { userId: bob } });
    });

    it('is the session owner for a project file, with the session as provenance', async () => {
      await report([finding('blocks', 'a', PROJECT_FILE)], { sessionOwnerUserId: alice });
      expect(await only()).toMatchObject({ assigneeUserId: alice, sessionId: 'session-1' });
    });

    it('is nobody for a project file of a session owned by a shared account', async () => {
      registry.register({ userId: alice, username: 'alice', resolvable: true });
      await report([finding('blocks', 'a', PROJECT_FILE)], { sessionOwnerUserId: alice });
      expect(await only()).toMatchObject({ assigneeUserId: null, sessionId: 'session-1' });
    });

    it('is nobody for a managed file', async () => {
      await report([finding('blocks', 'a', DROP_IN)], { checkedFiles: [DROP_IN] });
      expect(await only()).toMatchObject({ assigneeUserId: null, sessionId: null });
    });

    it('is created by the only user of a single-user team when there is no acting user', async () => {
      // The context also holds the server process user.
      await ctx.db.deleteFrom('users').where('id', '!=', alice).execute();
      await report([finding('blocks', 'a')], { actingUserId: null });
      expect((await only()).createdBy).toEqual({ userId: alice });
    });

    it('is not written when no creator can be named', async () => {
      await report([finding('blocks', 'a')], { actingUserId: null });
      expect(await items()).toEqual([]);
    });
  });

  describe('failures and concurrency', () => {
    it('never throws when the write fails, and still writes the other files', async () => {
      const create = ctx.todoRepository.create.bind(ctx.todoRepository);
      spyOn(ctx.todoRepository, 'create').mockImplementation(async (params, executor) => {
        if (params.title.endsWith(PROJECT_FILE)) throw new Error('disk full');
        return create(params, executor);
      });

      await report([finding('blocks', 'b', PROJECT_FILE), finding('blocks', 'a')]);

      expect((await only()).title).toContain(USER_FILE);
      expect(broadcasts).toHaveLength(1);
    });

    it('never throws when the items cannot be read', async () => {
      spyOn(ctx.todoRepository, 'list').mockRejectedValue(new Error('no database'));
      await expect(report([finding('blocks', 'a')])).resolves.toBeUndefined();
    });

    it('creates one item when two checks report the same file at once', async () => {
      await Promise.all([report([finding('blocks', 'a')]), report([finding('blocks', 'a')])]);
      await only();
    });
  });
});
