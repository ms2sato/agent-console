/**
 * How the Bun that runs the sandbox CLI is started. It starts in `/` with
 * {@link SESSION_BUN_FLAGS} and evaluates this shim from the command line, so no
 * file is loaded before the CLI. The shim enters the command's directory and only
 * then loads the CLI. The CLI works out its relative
 * entries and its write protection from `process.cwd()`, so the directory is
 * entered before it is imported.
 */
import { SESSION_BUN_FLAGS } from './session-bun-flags.js';

/** The working directory the wrapper's Bun is started in. */
export const SANDBOX_SHIM_CWD = '/';

/** Argument after which the shim's own arguments begin. */
export const SANDBOX_SHIM_START = 'sandbox-start';

/**
 * Source for `bun -e`. Arguments: {@link SANDBOX_SHIM_START}, the command's
 * directory, the CLI's path, then the CLI's own. Both paths must be absolute. A
 * failure prints one line, exits 125 and loads nothing.
 *
 * The CLI sees `process.argv` as `[executable, CLI path, ...its arguments]` and
 * an empty `process.execArgv`, as when it is started as a script.
 *
 * The process starts in {@link SANDBOX_SHIM_CWD}. From the shim's directory
 * change on, its working directory is the command's directory.
 *
 * It passes through shells on the way to Bun, so it is one line with no single
 * quote, dollar sign, backtick, backslash or exclamation mark.
 */
export const SANDBOX_SHIM_SOURCE = [
  `const at=process.argv.indexOf("${SANDBOX_SHIM_START}");`,
  'const [directory,cliPath,...rest]=at<0?[]:process.argv.slice(at+1);',
  'const stop=(reason)=>{console.error("sandbox start failed: "+reason);process.exit(125)};',
  'for(const path of [directory,cliPath])if(path?.startsWith("/")===true){}else stop("not an absolute path: "+JSON.stringify(path));',
  'try{process.chdir(directory)}catch(error){stop("cannot enter "+JSON.stringify(directory)+" ("+error.code+")")}',
  'process.argv=[process.execPath,cliPath,...rest];',
  'process.execArgv=[];',
  'try{await import((await import("node:url")).pathToFileURL(cliPath).href)}',
  'catch(error){stop("cannot load "+JSON.stringify(cliPath)+" ("+JSON.stringify(String(error?.message))+")")}',
].join('');

/** Bun's arguments up to where the CLI's own arguments begin. */
export function buildSandboxShimArgs(paths: { directory: string; cliPath: string }): string[] {
  return [...SESSION_BUN_FLAGS, '-e', SANDBOX_SHIM_SOURCE, SANDBOX_SHIM_START, paths.directory, paths.cliPath];
}
