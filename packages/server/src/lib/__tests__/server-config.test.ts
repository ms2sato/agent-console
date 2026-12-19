import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import * as path from 'node:path';
import {
  resolveAuthCookieSecure,
  shouldWarnInsecureAuthCookie,
  shouldLogUnconfiguredPublicOrigin,
  shouldCheckEmbeddedAgentBunPath,
  resolveAsrtCliPath,
} from '../server-config.js';

describe('server-config', () => {
  const originalEnv = { ...process.env };
  let importCounter = 0;

  beforeEach(() => {
    // Reset process.env before each test
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    // Restore original process.env
    process.env = originalEnv;
  });

  // Helper to import the module with cache bypass
  async function importServerConfig() {
    // Use unique query string to bypass module cache
    const module = await import(`../server-config.js?v=${++importCounter}`);
    return module;
  }

  describe('serverConfig', () => {
    it('should use default values when environment variables are not set', async () => {
      delete process.env.NODE_ENV;
      delete process.env.PORT;
      delete process.env.HOST;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.NODE_ENV).toBeUndefined();
      expect(serverConfig.PORT).toBe('3457');
      // Defaults to 0.0.0.0 to avoid IPv4/IPv6 resolution issues with 'localhost' on macOS
      expect(serverConfig.HOST).toBe('0.0.0.0');
    });

    it('should use environment variable values when set', async () => {
      process.env.NODE_ENV = 'production';
      process.env.PORT = '8080';
      process.env.HOST = '0.0.0.0';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.NODE_ENV).toBe('production');
      expect(serverConfig.PORT).toBe('8080');
      expect(serverConfig.HOST).toBe('0.0.0.0');
    });

    it('should fallback to default when HOST is empty string', async () => {
      // Empty string is falsy, so it falls back to the default
      process.env.HOST = '';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.HOST).toBe('0.0.0.0');
    });

    it('should default EMBEDDED_AGENT_IDLE_EVICTION_MS to 30 minutes when not set', async () => {
      delete process.env.EMBEDDED_AGENT_IDLE_EVICTION_MS;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_IDLE_EVICTION_MS).toBe(30 * 60 * 1000);
    });

    it('should use an explicit EMBEDDED_AGENT_IDLE_EVICTION_MS value', async () => {
      process.env.EMBEDDED_AGENT_IDLE_EVICTION_MS = '60000';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_IDLE_EVICTION_MS).toBe(60000);
    });

    it('should keep EMBEDDED_AGENT_IDLE_EVICTION_MS=0 as the disabled value', async () => {
      process.env.EMBEDDED_AGENT_IDLE_EVICTION_MS = '0';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_IDLE_EVICTION_MS).toBe(0);
    });

    it('should fall back to the default for an unparseable EMBEDDED_AGENT_IDLE_EVICTION_MS', async () => {
      // A typo must not silently disable idle eviction: NaN would compare
      // false against every bound and behave exactly like 0.
      process.env.EMBEDDED_AGENT_IDLE_EVICTION_MS = 'thirty minutes';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_IDLE_EVICTION_MS).toBe(30 * 60 * 1000);
    });

    it('should default AGENT_CONSOLE_OS_SANDBOX to off when not set', async () => {
      delete process.env.AGENT_CONSOLE_OS_SANDBOX;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_OS_SANDBOX).toBe('off');
    });

    it('should accept AGENT_CONSOLE_OS_SANDBOX=on and keep it from child processes', async () => {
      process.env.AGENT_CONSOLE_OS_SANDBOX = 'on';

      const { serverConfig, SERVER_ONLY_ENV_VARS } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_OS_SANDBOX).toBe('on');
      expect(SERVER_ONLY_ENV_VARS).toContain('AGENT_CONSOLE_OS_SANDBOX');
    });

    it.each(['', 'ON', 'true'])('should throw for AGENT_CONSOLE_OS_SANDBOX=%p', async (value) => {
      process.env.AGENT_CONSOLE_OS_SANDBOX = value;

      await expect(importServerConfig()).rejects.toThrow(
        `Invalid AGENT_CONSOLE_OS_SANDBOX: '${value}'. Must be 'on' or 'off'.`
      );
    });

    it('should default AUTH_MODE to none when not set', async () => {
      delete process.env.AUTH_MODE;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AUTH_MODE).toBe('none');
    });

    it('should accept AUTH_MODE=multi-user', async () => {
      process.env.AUTH_MODE = 'multi-user';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AUTH_MODE).toBe('multi-user');
    });

    it('should throw for empty AUTH_MODE string', async () => {
      process.env.AUTH_MODE = '';

      await expect(importServerConfig()).rejects.toThrow(
        "Invalid AUTH_MODE: ''. Must be 'none' or 'multi-user'."
      );
    });

    it('should throw for invalid AUTH_MODE value', async () => {
      process.env.AUTH_MODE = 'invalid-mode';

      await expect(importServerConfig()).rejects.toThrow(
        "Invalid AUTH_MODE: 'invalid-mode'. Must be 'none' or 'multi-user'."
      );
    });

    it('should default AGENT_CONSOLE_SHARED_USERNAME to undefined when not set', async () => {
      delete process.env.AGENT_CONSOLE_SHARED_USERNAME;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_SHARED_USERNAME).toBeUndefined();
    });

    it('should treat empty AGENT_CONSOLE_SHARED_USERNAME as unset (operator-friendly)', async () => {
      process.env.AGENT_CONSOLE_SHARED_USERNAME = '';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_SHARED_USERNAME).toBeUndefined();
    });

    it('should expose AGENT_CONSOLE_SHARED_USERNAME when set to a non-empty string', async () => {
      process.env.AGENT_CONSOLE_SHARED_USERNAME = 'agent-console-shared';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_SHARED_USERNAME).toBe('agent-console-shared');
    });

    it("should default PTY_PROVIDER to 'bun-terminal' when not set", async () => {
      delete process.env.PTY_PROVIDER;
      const { serverConfig } = await importServerConfig();
      expect(serverConfig.PTY_PROVIDER).toBe('bun-terminal');
    });

    it("should accept PTY_PROVIDER='bun-terminal'", async () => {
      process.env.PTY_PROVIDER = 'bun-terminal';
      const { serverConfig } = await importServerConfig();
      expect(serverConfig.PTY_PROVIDER).toBe('bun-terminal');
    });

    it("should accept explicit PTY_PROVIDER='bun-pty' override (rollback escape hatch)", async () => {
      process.env.PTY_PROVIDER = 'bun-pty';
      const { serverConfig } = await importServerConfig();
      expect(serverConfig.PTY_PROVIDER).toBe('bun-pty');
    });

    it('should throw for invalid PTY_PROVIDER value', async () => {
      process.env.PTY_PROVIDER = 'wterm';
      await expect(importServerConfig()).rejects.toThrow(
        "Invalid PTY_PROVIDER: 'wterm'. Must be 'bun-pty' or 'bun-terminal'."
      );
    });

    it('should default AUTH_COOKIE_SECURE to undefined when not set', async () => {
      delete process.env.AUTH_COOKIE_SECURE;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AUTH_COOKIE_SECURE).toBeUndefined();
    });

    it('should treat empty AUTH_COOKIE_SECURE as unset', async () => {
      process.env.AUTH_COOKIE_SECURE = '';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AUTH_COOKIE_SECURE).toBeUndefined();
    });

    it('should expose AUTH_COOKIE_SECURE=true as boolean true', async () => {
      process.env.AUTH_COOKIE_SECURE = 'true';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AUTH_COOKIE_SECURE).toBe(true);
    });

    it('should expose AUTH_COOKIE_SECURE=false as boolean false', async () => {
      process.env.AUTH_COOKIE_SECURE = 'false';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AUTH_COOKIE_SECURE).toBe(false);
    });

    it('should throw for invalid AUTH_COOKIE_SECURE value', async () => {
      process.env.AUTH_COOKIE_SECURE = '1';

      await expect(importServerConfig()).rejects.toThrow(
        /Invalid AUTH_COOKIE_SECURE: Expected 'true', 'false', or unset, got: '1'/
      );
    });

    it('should default AGENT_CONSOLE_PUBLIC_ORIGIN to undefined when not set', async () => {
      delete process.env.AGENT_CONSOLE_PUBLIC_ORIGIN;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_PUBLIC_ORIGIN).toBeUndefined();
    });

    it('should treat empty AGENT_CONSOLE_PUBLIC_ORIGIN as unset (operator-friendly)', async () => {
      process.env.AGENT_CONSOLE_PUBLIC_ORIGIN = '';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_PUBLIC_ORIGIN).toBeUndefined();
    });

    it('should trim whitespace around a configured AGENT_CONSOLE_PUBLIC_ORIGIN', async () => {
      process.env.AGENT_CONSOLE_PUBLIC_ORIGIN = '  http://192.168.1.12:6340  ';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_PUBLIC_ORIGIN).toBe('http://192.168.1.12:6340');
    });

    it('should expose AGENT_CONSOLE_PUBLIC_ORIGIN when set to a non-empty string', async () => {
      process.env.AGENT_CONSOLE_PUBLIC_ORIGIN = 'http://localhost:3457';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_PUBLIC_ORIGIN).toBe('http://localhost:3457');
    });

    it('should strip a trailing slash from AGENT_CONSOLE_PUBLIC_ORIGIN (avoids a double slash when concatenated with a leading-slash path)', async () => {
      process.env.AGENT_CONSOLE_PUBLIC_ORIGIN = 'http://localhost:6340/';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_PUBLIC_ORIGIN).toBe('http://localhost:6340');
    });

    it('should strip multiple trailing slashes from AGENT_CONSOLE_PUBLIC_ORIGIN', async () => {
      process.env.AGENT_CONSOLE_PUBLIC_ORIGIN = 'http://localhost:6340///';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_PUBLIC_ORIGIN).toBe('http://localhost:6340');
    });

    it('should default AGENT_CONSOLE_INTERNET_ORIGIN to undefined when not set', async () => {
      delete process.env.AGENT_CONSOLE_INTERNET_ORIGIN;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_INTERNET_ORIGIN).toBeUndefined();
    });

    it('should treat empty and whitespace-only AGENT_CONSOLE_INTERNET_ORIGIN as unset', async () => {
      for (const value of ['', '   ']) {
        process.env.AGENT_CONSOLE_INTERNET_ORIGIN = value;

        const { serverConfig } = await importServerConfig();

        expect(serverConfig.AGENT_CONSOLE_INTERNET_ORIGIN).toBeUndefined();
      }
    });

    it('should trim and strip trailing slashes from AGENT_CONSOLE_INTERNET_ORIGIN', async () => {
      process.env.AGENT_CONSOLE_INTERNET_ORIGIN = '  https://hooks.example.com///  ';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_INTERNET_ORIGIN).toBe('https://hooks.example.com');
    });

    it('should not fall back to AGENT_CONSOLE_PUBLIC_ORIGIN or APP_URL for AGENT_CONSOLE_INTERNET_ORIGIN', async () => {
      delete process.env.AGENT_CONSOLE_INTERNET_ORIGIN;
      process.env.AGENT_CONSOLE_PUBLIC_ORIGIN = 'http://192.168.1.12:6340';
      process.env.APP_URL = 'http://app.internal:3457';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.AGENT_CONSOLE_INTERNET_ORIGIN).toBeUndefined();
    });

    it('should leave the bootstrap feature off when AGENT_CONSOLE_BOOTSTRAP_FILE is unset, empty or blank', async () => {
      delete process.env.AGENT_CONSOLE_BOOTSTRAP_FILE;
      expect((await importServerConfig()).serverConfig.AGENT_CONSOLE_BOOTSTRAP_FILE).toBeUndefined();
      for (const value of ['', '   ']) {
        process.env.AGENT_CONSOLE_BOOTSTRAP_FILE = value;
        expect((await importServerConfig()).serverConfig.AGENT_CONSOLE_BOOTSTRAP_FILE).toBeUndefined();
      }
    });

    it('should read AGENT_CONSOLE_BOOTSTRAP_FILE trimmed', async () => {
      process.env.AGENT_CONSOLE_BOOTSTRAP_FILE = '  /etc/agent-console/bootstrap.yaml ';
      expect((await importServerConfig()).serverConfig.AGENT_CONSOLE_BOOTSTRAP_FILE).toBe('/etc/agent-console/bootstrap.yaml');
    });

    it('should turn the bootstrap dry run on only for the exact value 1', async () => {
      delete process.env.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN;
      expect((await importServerConfig()).serverConfig.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN).toBe(false);
      for (const value of ['', '0', 'true', 'yes', ' 1']) {
        process.env.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN = value;
        expect((await importServerConfig()).serverConfig.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN).toBe(false);
      }
      process.env.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN = '1';
      expect((await importServerConfig()).serverConfig.AGENT_CONSOLE_BOOTSTRAP_DRY_RUN).toBe(true);
    });

    it('should default EMBEDDED_AGENT_BUN_PATH to process.execPath when not set (Issue #1291)', async () => {
      delete process.env.EMBEDDED_AGENT_BUN_PATH;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_BUN_PATH).toBe(process.execPath);
    });

    it('should default EMBEDDED_AGENT_BUN_PATH to process.execPath when set to an empty string', async () => {
      process.env.EMBEDDED_AGENT_BUN_PATH = '';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_BUN_PATH).toBe(process.execPath);
    });

    it('should use an explicit non-empty EMBEDDED_AGENT_BUN_PATH over the default', async () => {
      process.env.EMBEDDED_AGENT_BUN_PATH = '/usr/local/bin/bun';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_BUN_PATH).toBe('/usr/local/bin/bun');
    });
  });

  describe('ASRT_BUN_PATH (Issue #2353)', () => {
    it('should default ASRT_BUN_PATH to process.execPath when not set', async () => {
      delete process.env.ASRT_BUN_PATH;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.ASRT_BUN_PATH).toBe(process.execPath);
    });

    it('should use an explicit non-empty ASRT_BUN_PATH over the default', async () => {
      process.env.ASRT_BUN_PATH = '/usr/local/bin/bun';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.ASRT_BUN_PATH).toBe('/usr/local/bin/bun');
    });
  });

  describe('EMBEDDED_AGENT_ENTRY_PATH', () => {
    it('should default EMBEDDED_AGENT_ENTRY_PATH to undefined when not set', async () => {
      delete process.env.EMBEDDED_AGENT_ENTRY_PATH;

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_ENTRY_PATH).toBeUndefined();
    });

    it('should treat empty EMBEDDED_AGENT_ENTRY_PATH as unset (operator-friendly)', async () => {
      process.env.EMBEDDED_AGENT_ENTRY_PATH = '';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_ENTRY_PATH).toBeUndefined();
    });

    it('should trim whitespace around a configured EMBEDDED_AGENT_ENTRY_PATH', async () => {
      process.env.EMBEDDED_AGENT_ENTRY_PATH = '  /usr/local/lib/agent-console/embedded-agent.js  ';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_ENTRY_PATH).toBe('/usr/local/lib/agent-console/embedded-agent.js');
    });

    it('should expose EMBEDDED_AGENT_ENTRY_PATH when set to a non-empty string', async () => {
      process.env.EMBEDDED_AGENT_ENTRY_PATH = '/usr/local/lib/agent-console/embedded-agent.js';

      const { serverConfig } = await importServerConfig();

      expect(serverConfig.EMBEDDED_AGENT_ENTRY_PATH).toBe('/usr/local/lib/agent-console/embedded-agent.js');
    });
  });

  describe('OUTBOUND_TLS_CA_FILE', () => {
    it('is undefined when not set', async () => {
      delete process.env.OUTBOUND_TLS_CA_FILE;
      const { serverConfig } = await importServerConfig();
      expect(serverConfig.OUTBOUND_TLS_CA_FILE).toBeUndefined();
    });

    it('treats an empty or whitespace-only value as unset', async () => {
      process.env.OUTBOUND_TLS_CA_FILE = '   ';
      const { serverConfig } = await importServerConfig();
      expect(serverConfig.OUTBOUND_TLS_CA_FILE).toBeUndefined();
    });

    it('exposes a configured path (trimmed) and passes the literal bundled through unchanged', async () => {
      process.env.OUTBOUND_TLS_CA_FILE = '  /etc/pki/custom-ca.crt  ';
      expect((await importServerConfig()).serverConfig.OUTBOUND_TLS_CA_FILE).toBe('/etc/pki/custom-ca.crt');
      process.env.OUTBOUND_TLS_CA_FILE = 'bundled';
      expect((await importServerConfig()).serverConfig.OUTBOUND_TLS_CA_FILE).toBe('bundled');
    });

    it('is listed in SERVER_ONLY_ENV_VARS so child processes never inherit it', async () => {
      const { SERVER_ONLY_ENV_VARS } = await importServerConfig();
      expect(SERVER_ONLY_ENV_VARS).toContain('OUTBOUND_TLS_CA_FILE');
    });
  });

  describe('resolveAuthCookieSecure', () => {
    it('unset + production -> true (preserves current behavior)', () => {
      expect(
        resolveAuthCookieSecure({ AUTH_COOKIE_SECURE: undefined, NODE_ENV: 'production' })
      ).toBe(true);
    });

    it('unset + development -> false', () => {
      expect(
        resolveAuthCookieSecure({ AUTH_COOKIE_SECURE: undefined, NODE_ENV: 'development' })
      ).toBe(false);
    });

    it('unset + undefined NODE_ENV -> false', () => {
      expect(
        resolveAuthCookieSecure({ AUTH_COOKIE_SECURE: undefined, NODE_ENV: undefined })
      ).toBe(false);
    });

    it('false + production -> false', () => {
      expect(
        resolveAuthCookieSecure({ AUTH_COOKIE_SECURE: false, NODE_ENV: 'production' })
      ).toBe(false);
    });

    it('false + development -> false', () => {
      expect(
        resolveAuthCookieSecure({ AUTH_COOKIE_SECURE: false, NODE_ENV: 'development' })
      ).toBe(false);
    });

    it('true + development -> true', () => {
      expect(
        resolveAuthCookieSecure({ AUTH_COOKIE_SECURE: true, NODE_ENV: 'development' })
      ).toBe(true);
    });

    it('true + production -> true', () => {
      expect(
        resolveAuthCookieSecure({ AUTH_COOKIE_SECURE: true, NODE_ENV: 'production' })
      ).toBe(true);
    });
  });

  describe('shouldWarnInsecureAuthCookie', () => {
    it('false + production -> true (the only true case)', () => {
      expect(
        shouldWarnInsecureAuthCookie({ AUTH_COOKIE_SECURE: false, NODE_ENV: 'production' })
      ).toBe(true);
    });

    it('false + development -> false', () => {
      expect(
        shouldWarnInsecureAuthCookie({ AUTH_COOKIE_SECURE: false, NODE_ENV: 'development' })
      ).toBe(false);
    });

    it('undefined + production -> false', () => {
      expect(
        shouldWarnInsecureAuthCookie({ AUTH_COOKIE_SECURE: undefined, NODE_ENV: 'production' })
      ).toBe(false);
    });

    it('true + production -> false', () => {
      expect(
        shouldWarnInsecureAuthCookie({ AUTH_COOKIE_SECURE: true, NODE_ENV: 'production' })
      ).toBe(false);
    });

    it('undefined + development -> false', () => {
      expect(
        shouldWarnInsecureAuthCookie({ AUTH_COOKIE_SECURE: undefined, NODE_ENV: 'development' })
      ).toBe(false);
    });
  });

  describe('shouldLogUnconfiguredPublicOrigin', () => {
    it('unset -> true (deliberately mode-independent, no AUTH_MODE input)', () => {
      expect(shouldLogUnconfiguredPublicOrigin({ AGENT_CONSOLE_PUBLIC_ORIGIN: undefined })).toBe(true);
    });

    it('configured -> false', () => {
      expect(
        shouldLogUnconfiguredPublicOrigin({ AGENT_CONSOLE_PUBLIC_ORIGIN: 'http://localhost:3457' })
      ).toBe(false);
    });
  });

  describe('shouldCheckEmbeddedAgentBunPath', () => {
    it("AUTH_MODE='multi-user' -> true", () => {
      expect(shouldCheckEmbeddedAgentBunPath({ AUTH_MODE: 'multi-user' })).toBe(true);
    });

    it("AUTH_MODE='none' -> false", () => {
      expect(shouldCheckEmbeddedAgentBunPath({ AUTH_MODE: 'none' })).toBe(false);
    });
  });

  describe('resolveAsrtCliPath (Issue #2353)', () => {
    const originalAsrtCliPath = process.env.ASRT_CLI_PATH;

    afterEach(() => {
      if (originalAsrtCliPath === undefined) delete process.env.ASRT_CLI_PATH;
      else process.env.ASRT_CLI_PATH = originalAsrtCliPath;
    });

    it('uses ASRT_CLI_PATH verbatim when set (source: env)', () => {
      process.env.ASRT_CLI_PATH = '/opt/agent-console-asrt-vendor/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js';

      const result = resolveAsrtCliPath();

      expect(result).toEqual({
        path: '/opt/agent-console-asrt-vendor/node_modules/@anthropic-ai/sandbox-runtime/dist/cli.js',
        source: 'env',
      });
    });

    it('treats an empty/whitespace-only ASRT_CLI_PATH as unset and falls through to package resolution', () => {
      process.env.ASRT_CLI_PATH = '   ';

      const result = resolveAsrtCliPath();

      expect(result.source).toBe('package');
      expect(result.path.endsWith(path.join('dist', 'cli.js'))).toBe(true);
    });

    it('resolves via the installed @anthropic-ai/sandbox-runtime package when ASRT_CLI_PATH is unset (source: package)', () => {
      delete process.env.ASRT_CLI_PATH;

      const result = resolveAsrtCliPath();

      expect(result.source).toBe('package');
      expect(result.path.endsWith(path.join('sandbox-runtime', 'dist', 'cli.js'))).toBe(true);
    });

    it('trims surrounding whitespace off a configured ASRT_CLI_PATH', () => {
      process.env.ASRT_CLI_PATH = '  /opt/asrt/cli.js  ';

      const result = resolveAsrtCliPath();

      expect(result).toEqual({ path: '/opt/asrt/cli.js', source: 'env' });
    });
  });

  describe('SERVER_ONLY_ENV_VARS', () => {
    it('should contain all serverConfig keys', async () => {
      const { serverConfig, SERVER_ONLY_ENV_VARS } = await importServerConfig();

      const configKeys = Object.keys(serverConfig);
      expect(SERVER_ONLY_ENV_VARS).toEqual(configKeys);
    });

    it('should include NODE_ENV, PORT, and HOST', async () => {
      const { SERVER_ONLY_ENV_VARS } = await importServerConfig();

      expect(SERVER_ONLY_ENV_VARS).toContain('NODE_ENV');
      expect(SERVER_ONLY_ENV_VARS).toContain('PORT');
      expect(SERVER_ONLY_ENV_VARS).toContain('HOST');
    });

    it('should be readonly array', async () => {
      const { SERVER_ONLY_ENV_VARS } = await importServerConfig();

      // TypeScript enforces this at compile time, but we can verify the runtime behavior
      expect(Array.isArray(SERVER_ONLY_ENV_VARS)).toBe(true);
    });
  });

describe('WORKER_OUTPUT_RESTORE_MAX_BYTES', () => {
  it('is generous by default, because it only bounds a history with no boundary at all', async () => {
    const { serverConfig } = await importServerConfig();
    // The walk-back stops at a boundary or the true start in the ordinary
    // case, so this ceiling is reached only by a pathological history. Set it
    // small and ordinary workers would restore partially for no reason.
    expect(serverConfig.WORKER_OUTPUT_RESTORE_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('falls back to the default on a malformed value, rather than becoming NaN', async () => {
    // The failure this prevents is silent: `parseInt` on garbage yields NaN,
    // and EVERY comparison with NaN is false -- so a ceiling used as
    // `total + next > cap` stops firing entirely. The bound does not fail
    // loudly, it stops existing.
    process.env.WORKER_OUTPUT_RESTORE_MAX_BYTES = 'not-a-number';
    const { serverConfig } = await importServerConfig();
    expect(Number.isFinite(serverConfig.WORKER_OUTPUT_RESTORE_MAX_BYTES)).toBe(true);
    expect(serverConfig.WORKER_OUTPUT_RESTORE_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('falls back on a non-positive value, which would disable the walk entirely', async () => {
    // Zero or negative is not NaN, so it survives a finiteness check and then
    // makes the very first segment exceed the cap -- every rotated worker
    // partially restores. Different input, same class of silent degradation.
    process.env.WORKER_OUTPUT_RESTORE_MAX_BYTES = '0';
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.WORKER_OUTPUT_RESTORE_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('is larger than the live-window size, so the walk can always reach past one rotation', async () => {
    const { serverConfig } = await importServerConfig();
    // A ceiling at or below `WORKER_OUTPUT_FILE_MAX_SIZE` would make the cap
    // fire on the first archived segment of every rotated worker -- turning
    // the ordinary case into the pathological one.
    expect(serverConfig.WORKER_OUTPUT_RESTORE_MAX_BYTES).toBeGreaterThan(
      serverConfig.WORKER_OUTPUT_FILE_MAX_SIZE,
    );
  });
});

describe('WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES', () => {
  it('is generous by default, matching WORKER_OUTPUT_RESTORE_MAX_BYTES\'s shape', async () => {
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('falls back to the default on a malformed value, rather than becoming NaN', async () => {
    process.env.WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES = 'not-a-number';
    const { serverConfig } = await importServerConfig();
    expect(Number.isFinite(serverConfig.WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES)).toBe(true);
    expect(serverConfig.WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('falls back on a non-positive value, which would disable the walk entirely', async () => {
    process.env.WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES = '0';
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES).toBe(16 * 1024 * 1024);
  });

  it('is larger than the live-window size, so the walk can always reach past one rotation', async () => {
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.WORKER_OUTPUT_DISPLAY_FILL_MAX_BYTES).toBeGreaterThan(
      serverConfig.WORKER_OUTPUT_FILE_MAX_SIZE,
    );
  });
});

describe('worker output env vars (positive-int contract)', () => {
  // Six sizes/counts/intervals/thresholds, each parsed with
  // `parsePositiveIntWithDefault` so that `0` and negative values fall back
  // to the default rather than silently disabling the bound they ceiling.
  //
  // `WORKER_OUTPUT_MAX_SEGMENTS` is deliberately EXCLUDED from this group and
  // covered by its own describe block below: production code
  // (`selectPrunableSegments` in worker-output-file.ts, `cap <= 0`) treats
  // `0` -- and any negative value -- as a documented "unlimited retention"
  // sentinel, the same shape as `EMBEDDED_AGENT_IDLE_EVICTION_MS`'s disabled
  // state. It was converted to `parseIntWithDefault` instead (NaN-guard
  // only), not `parsePositiveIntWithDefault`, so it does not belong in a
  // group whose shared test asserts non-positive values fall back to the
  // default.
  //
  // `EMBEDDED_AGENT_IDLE_EVICTION_MS` is excluded for the same reason -- see
  // its own test above, 'should keep EMBEDDED_AGENT_IDLE_EVICTION_MS=0 as the
  // disabled value'.
  const vars = [
    { name: 'WORKER_OUTPUT_BUFFER_SIZE', default: 100000 },
    { name: 'WORKER_OUTPUT_FILE_MAX_SIZE', default: 10 * 1024 * 1024 },
    { name: 'WORKER_OUTPUT_RANGE_MAX_BYTES', default: 256 * 1024 },
    { name: 'WORKER_WS_HISTORY_MAX_IN_FLIGHT', default: 4 },
    { name: 'WORKER_OUTPUT_FLUSH_INTERVAL', default: 100 },
    { name: 'WORKER_OUTPUT_FLUSH_THRESHOLD', default: 64 * 1024 },
    { name: 'WORKER_OUTPUT_INITIAL_HISTORY_LINES', default: 5000 },
    { name: 'WORKER_OUTPUT_INITIAL_HISTORY_MIN_BYTES', default: 512 * 1024 },
  ] as const;

  it('falls back to the default for each when unset', async () => {
    for (const { name } of vars) {
      delete process.env[name];
    }

    const { serverConfig } = await importServerConfig();

    for (const { name, default: def } of vars) {
      expect(serverConfig[name]).toBe(def);
    }
  });

  it('uses an explicit valid value for each', async () => {
    for (const { name } of vars) {
      process.env[name] = '12345';
    }

    const { serverConfig } = await importServerConfig();

    for (const { name } of vars) {
      expect(serverConfig[name]).toBe(12345);
    }
  });

  it('falls back to the default for each on an unparseable value, never NaN', async () => {
    for (const { name } of vars) {
      process.env[name] = 'abc';
    }

    const { serverConfig } = await importServerConfig();

    for (const { name, default: def } of vars) {
      expect(Number.isNaN(serverConfig[name])).toBe(false);
      expect(serverConfig[name]).toBe(def);
    }
  });

  it('falls back to the default for each on a non-positive value (0 and negative)', async () => {
    for (const raw of ['0', '-5']) {
      for (const { name } of vars) {
        process.env[name] = raw;
      }

      const { serverConfig } = await importServerConfig();

      for (const { name, default: def } of vars) {
        expect(serverConfig[name]).toBe(def);
      }
    }
  });
});

describe('FILE_VIEWER_MAX_BYTES (positive-int contract)', () => {
  it('defaults to 1 MiB when unset', async () => {
    delete process.env.FILE_VIEWER_MAX_BYTES;
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.FILE_VIEWER_MAX_BYTES).toBe(1048576);
  });

  it('uses an explicit valid value', async () => {
    process.env.FILE_VIEWER_MAX_BYTES = '2048';
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.FILE_VIEWER_MAX_BYTES).toBe(2048);
  });

  it('falls back to the default on an unparseable or non-positive value (0 would mean "return nothing")', async () => {
    for (const raw of ['abc', '0', '-5']) {
      process.env.FILE_VIEWER_MAX_BYTES = raw;
      const { serverConfig } = await importServerConfig();
      expect(serverConfig.FILE_VIEWER_MAX_BYTES).toBe(1048576);
    }
  });
});

describe('INBOUND_WEBHOOK_ATTACHMENT_* limits (positive-int contract)', () => {
  const limits = [
    { key: 'INBOUND_WEBHOOK_ATTACHMENT_TIMEOUT_MS', fallback: 10_000, explicit: '2500', explicitValue: 2500 },
    { key: 'INBOUND_WEBHOOK_ATTACHMENT_MAX_BYTES', fallback: 25 * 1024 * 1024, explicit: '4096', explicitValue: 4096 },
    { key: 'INBOUND_WEBHOOK_ATTACHMENT_MAX_COUNT', fallback: 10, explicit: '3', explicitValue: 3 },
    { key: 'INBOUND_WEBHOOK_REPLY_TIMEOUT_MS', fallback: 10_000, explicit: '2500', explicitValue: 2500 },
    { key: 'JOB_COMPLETED_RETENTION_DAYS', fallback: 30, explicit: '7', explicitValue: 7 },
  ] as const;

  for (const { key, fallback, explicit, explicitValue } of limits) {
    it(`${key}: defaults to ${fallback} when unset`, async () => {
      delete process.env[key];
      const { serverConfig } = await importServerConfig();
      expect(serverConfig[key]).toBe(fallback);
    });

    it(`${key}: uses an explicit valid value`, async () => {
      process.env[key] = explicit;
      const { serverConfig } = await importServerConfig();
      expect(serverConfig[key]).toBe(explicitValue);
    });

    it(`${key}: falls back to the default on an empty, non-numeric, zero or negative value`, async () => {
      for (const raw of ['', 'abc', '0', '-5']) {
        process.env[key] = raw;
        const { serverConfig } = await importServerConfig();
        expect(serverConfig[key]).toBe(fallback);
      }
    });
  }

  it('the three limits are independent: overriding one leaves the others at their defaults', async () => {
    process.env.INBOUND_WEBHOOK_ATTACHMENT_MAX_COUNT = '3';
    delete process.env.INBOUND_WEBHOOK_ATTACHMENT_TIMEOUT_MS;
    delete process.env.INBOUND_WEBHOOK_ATTACHMENT_MAX_BYTES;
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.INBOUND_WEBHOOK_ATTACHMENT_MAX_COUNT).toBe(3);
    expect(serverConfig.INBOUND_WEBHOOK_ATTACHMENT_TIMEOUT_MS).toBe(10_000);
    expect(serverConfig.INBOUND_WEBHOOK_ATTACHMENT_MAX_BYTES).toBe(25 * 1024 * 1024);
  });
});

describe('WORKER_OUTPUT_MAX_SEGMENTS (NaN-guard contract, not positive-only)', () => {
  it('falls back to the default when unset', async () => {
    delete process.env.WORKER_OUTPUT_MAX_SEGMENTS;

    const { serverConfig } = await importServerConfig();

    expect(serverConfig.WORKER_OUTPUT_MAX_SEGMENTS).toBe(100);
  });

  it('uses an explicit valid value', async () => {
    process.env.WORKER_OUTPUT_MAX_SEGMENTS = '12345';

    const { serverConfig } = await importServerConfig();

    expect(serverConfig.WORKER_OUTPUT_MAX_SEGMENTS).toBe(12345);
  });

  it('falls back to the default on an unparseable value, never NaN', async () => {
    process.env.WORKER_OUTPUT_MAX_SEGMENTS = 'abc';

    const { serverConfig } = await importServerConfig();

    expect(Number.isNaN(serverConfig.WORKER_OUTPUT_MAX_SEGMENTS)).toBe(false);
    expect(serverConfig.WORKER_OUTPUT_MAX_SEGMENTS).toBe(100);
  });

  it('preserves 0 as the documented "unlimited retention" sentinel, rather than falling back', async () => {
    process.env.WORKER_OUTPUT_MAX_SEGMENTS = '0';

    const { serverConfig } = await importServerConfig();

    expect(serverConfig.WORKER_OUTPUT_MAX_SEGMENTS).toBe(0);
  });

  it('preserves a negative value as-is (selectPrunableSegments treats cap <= 0 as unlimited too)', async () => {
    process.env.WORKER_OUTPUT_MAX_SEGMENTS = '-5';

    const { serverConfig } = await importServerConfig();

    expect(serverConfig.WORKER_OUTPUT_MAX_SEGMENTS).toBe(-5);
  });
});

describe('SESSION_HOOK_COMMAND_TIMEOUT_MS', () => {
  it('defaults to the 60 second time box for a pause or resume command', async () => {
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS).toBe(60_000);
  });

  it('falls back to the default on a malformed value, rather than becoming NaN', async () => {
    process.env.SESSION_HOOK_COMMAND_TIMEOUT_MS = 'not-a-number';
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS).toBe(60_000);
  });

  it('falls back on a non-positive value (0 is rejected, like the sibling WORKER_OUTPUT_RESTORE_MAX_BYTES)', async () => {
    process.env.SESSION_HOOK_COMMAND_TIMEOUT_MS = '0';
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS).toBe(60_000);
  });

  it('uses a valid override', async () => {
    process.env.SESSION_HOOK_COMMAND_TIMEOUT_MS = '1234';
    const { serverConfig } = await importServerConfig();
    expect(serverConfig.SESSION_HOOK_COMMAND_TIMEOUT_MS).toBe(1234);
  });
});
});
