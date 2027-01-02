/**
 * Pins for how `probe-claude-folder-trust.ts` reads the CLI's start-up screen.
 * The probe itself needs the real `claude` CLI, so it is not run here; importing
 * it runs nothing.
 *
 * The two dialog screens are the PTY output Claude Code 2.1.358 printed, from
 * the typed command on, with folder paths and ids replaced.
 */
import { describe, expect, it } from 'bun:test';
import { STARTUP_QUESTION_PATTERNS } from '../../../packages/server/src/services/agents/claude-code.js';
import { firstScreenLine, lastTrustDialog, squash, startupScreen } from '../probe-claude-folder-trust.js';

const RULE = '\u2500'.repeat(120);

const FOLDER_DIALOG =
  "claude --resume '00000000-0000-4000-8000-000000000000'; exit\r\n\u001b[?2004l\rClaude Code's fullscreen renderer didn't finish starting last time on this machine, so this launch is using the classic renderer. It will try fullscreen again next launch; /tui classic keeps the classic renderer.\r\n\u001b7\u001b[r\u001b8\u001b[?25h\u001b[?25l\u001b[?2004h\u001b[?2031h\u001b[?1004h\r\r\n\u001b[38;2;255;193;7m" +
  RULE +
  "\u001b[39m\r\r\n\u001b[2G\u001b[38;2;255;193;7m\u001b[1mTrust\u001b[8Gthis\u001b[13Gfolder?\u001b[22m\u001b[39m\r\r\n\r\r\n\u001b[2G\u001b[1m/tmp/example/resume\u001b[22m\r\r\n\r\r\n\u001b[2GFiles\u001b[8Ghere\u001b[13Gcan\u001b[17Grun\u001b[21Gcode\u001b[26Gwithout\u001b[34Gasking.\u001b[42G\u001b]8;id=link;https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust\u0007\u001b[38;2;168;168;168mLearn more: https://code.claude.com/docs/en/permissions\u001b[39m\u001b]8;;\u0007\r\r\n\r\r\n\u001b[2G\u001b[38;2;177;185;249m\u276f\u001b[4GNo,\u001b[8Gexit\u001b[39m\r\r\n\u001b[4GYes,\u001b[9GI\u001b[11Gtrust\u001b[17Gthis\u001b[22Gfolder\r\r\n\r\r\n\u001b[2G\u001b[38;2;168;168;168menter\u001b[8Gto\u001b[11Gconfirm\u001b[19G\u00b7\u001b[21Gesc\u001b[25Gto\u001b[28Gcancel\u001b[39m\r\r\n\u001b[1C\u001b[4A\u001b[>0q\u001b[?u\u001b]7501;?\u0007\u001b[c";

const REPOSITORY_DIALOG =
  "claude --session-id '00000000-0000-4000-8000-000000000000' ''; exit\r\n\u001b[?2004l\r\u001b7\u001b[r\u001b8\u001b[?25h\u001b[?25l\u001b[?2004h\u001b[?2031h\u001b[?1004h\r\r\n\u001b[38;2;255;193;7m" +
  RULE +
  "\u001b[39m\r\r\n\u001b[2G\u001b[38;2;255;193;7m\u001b[1mTrust\u001b[8Gthis\u001b[13Grepository?\u001b[22m\u001b[39m\r\r\n\r\r\n\u001b[2G\u001b[1m/tmp/example/m3-worktree-parent/repo/main-repo\u001b[22m\r\r\n\u001b[2G\u001b[38;2;168;168;168mOpened\u001b[9Gfrom\u001b[14G/tmp/example/m3-worktree-parent/gp/p/child\u001b[39m\r\r\n\r\r\n\u001b[2GFiles\u001b[8Ghere\u001b[13Gcan\u001b[17Grun\u001b[21Gcode\u001b[26Gwithout\u001b[34Gasking.\u001b[42G\u001b]8;id=link;https://code.claude.com/docs/en/permissions#project-allow-rules-and-workspace-trust\u0007\u001b[38;2;168;168;168mLearn more: https://code.claude.com/docs/en/permissions\u001b[39m\u001b]8;;\u0007\r\r\n\r\r\n\u001b[2G\u001b[38;2;177;185;249m\u276f\u001b[4GNo,\u001b[8Gexit\u001b[39m\r\r\n\u001b[4GYes,\u001b[9GI\u001b[11Gtrust\u001b[17Gthis\u001b[22Grepository\r\r\n\r\r\n\u001b[2G\u001b[38;2;168;168;168menter\u001b[8Gto\u001b[11Gconfirm\u001b[19G\u00b7\u001b[21Gesc\u001b[25Gto\u001b[28Gcancel\u001b[39m\r\r\n\u001b[1C\u001b[4A\u001b[>0q\u001b[?u\u001b]7501;?\u0007\u001b[c";

/** Made up: the repository screen reworded into a dialog the probe does not know. */
const UNKNOWN_DIALOG = REPOSITORY_DIALOG.replaceAll('repository', 'workspace');

describe('startupScreen', () => {
  it('tells the folder dialog from the repository dialog', () => {
    expect(startupScreen(FOLDER_DIALOG)).toBe('folder-dialog');
    expect(startupScreen(REPOSITORY_DIALOG)).toBe('repository-dialog');
  });

  it('reads the screen of the last typed command only', () => {
    expect(startupScreen(FOLDER_DIALOG + REPOSITORY_DIALOG)).toBe('repository-dialog');
    expect(startupScreen(`${FOLDER_DIALOG}claude --resume 'id'\r\n`)).toBe('neither');
  });

  it('is ready once the CLI banner is drawn', () => {
    expect(startupScreen(`${FOLDER_DIALOG}\x1b[2GClaude\x1b[9GCode\x1b[14Gv2.1.358\r\n`)).toBe('ready');
  });

  it('reports a dialog it does not know as unknown', () => {
    expect(startupScreen(UNKNOWN_DIALOG)).toBe('unknown-dialog');
  });

  it('waits while a dialog is not fully drawn', () => {
    expect(startupScreen(UNKNOWN_DIALOG.slice(0, UNKNOWN_DIALOG.indexOf('enter')))).toBe('neither');
  });

  it('is neither before a command is typed', () => {
    expect(startupScreen('')).toBe('neither');
    expect(startupScreen('$ ')).toBe('neither');
  });
});

describe('firstScreenLine', () => {
  it('names the title of the dialog', () => {
    expect(firstScreenLine(REPOSITORY_DIALOG)).toBe('Trust this repository?');
    expect(firstScreenLine(UNKNOWN_DIALOG)).toBe('Trust this workspace?');
  });

  it('skips a notice printed above the dialog', () => {
    expect(FOLDER_DIALOG).toContain('fullscreen renderer');
    expect(firstScreenLine(FOLDER_DIALOG)).toBe('Trust this folder?');
  });

  it('names the first printed line when no rule is drawn', () => {
    expect(firstScreenLine("claude --session-id 'id'\r\n\x1b7\x1b8\r\nsomething else\r\nmore\r\n")).toBe('something else');
  });

  it('is empty when nothing was printed', () => {
    expect(firstScreenLine('')).toBe('');
  });
});

describe('lastTrustDialog', () => {
  it("knows one dialog per option in the product's list", () => {
    expect(STARTUP_QUESTION_PATTERNS.map((option) => lastTrustDialog(squash(option))?.dialog)).toEqual(['folder', 'repository']);
  });

  it('takes the dialog drawn last', () => {
    expect(lastTrustDialog(squash(REPOSITORY_DIALOG + FOLDER_DIALOG))?.dialog).toBe('folder');
  });

  it('finds none in other output', () => {
    expect(lastTrustDialog(squash(UNKNOWN_DIALOG))).toBeNull();
  });
});
