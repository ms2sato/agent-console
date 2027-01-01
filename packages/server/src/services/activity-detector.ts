/**
 * ActivityDetector - Agent activity state machine
 *
 * Monitors terminal output to detect agent states (unknown/active/idle/asking)
 * using output rate monitoring and pattern matching.
 *
 * @see docs/activity-detector.md for state diagram and design details
 */

import type { AgentActivityState, AgentActivityPatterns } from '@agent-console/shared';
import { createLogger } from '../lib/logger.js';
import { TerminalScreen, type TerminalSize } from './terminal-screen.js';

const logger = createLogger('activity-detector');

// ANSI escape sequence removal regex
// Simplified pattern with length limits to prevent ReDoS attacks
// Matches: ESC followed by single char (@-Z, \, -, _) OR [ followed by params and terminator
const ANSI_REGEX = /\x1B(?:[@-Z\\-_]|\[[0-?]{0,16}[ -/]{0,4}[@-~])/g;


export interface ActivityDetectorOptions {
  terminalSize: TerminalSize; // The size of the terminal whose output is processed
  debounceMs?: number;        // Debounce time (default: 300ms)
  onStateChange?: (state: AgentActivityState) => void;
  activityPatterns?: AgentActivityPatterns; // Optional patterns from agent definition
  startupQuestionPatterns?: string[]; // Those of the asking patterns that mean the start-up question
  // Configurable timeouts for testing
  rateWindowMs?: number;      // Time window for rate calculation (default: 2000ms)
  activeCountThreshold?: number; // Threshold outputs to consider "active" (default: 20)
  noOutputIdleMs?: number;    // Time with no output to transition to idle (default: 2000ms)
  userTypingTimeoutMs?: number; // User typing timeout (default: 5000ms)
}

interface CompiledPatterns {
  plain: RegExp[];
  // TUI renders text via ANSI cursor positioning, so after ANSI stripping the spaces between words are
  // lost (e.g., "Do you want" -> "Doyouwant"); these have their literal spaces removed to match it.
  spaceless: RegExp[];
}

function compilePatterns(patterns: string[]): CompiledPatterns {
  return {
    plain: patterns.map(pattern => new RegExp(pattern, 'i')),
    spaceless: patterns.map(pattern => new RegExp(pattern.replace(/ /g, ''), 'i')),
  };
}

function matchesAny({ plain, spaceless }: CompiledPatterns, text: string): boolean {
  if (plain.some(pattern => pattern.test(text))) return true;
  const spacelessText = text.replace(/ /g, '');
  return spaceless.some(pattern => pattern.test(spacelessText));
}

export class ActivityDetector {
  private readonly terminalSize: TerminalSize;
  // Held only when there are asking patterns to match against it.
  private screen: TerminalScreen | null = null;
  private disposed: boolean = false;
  private debounceMs: number;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private idleCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private currentState: AgentActivityState = 'idle';
  private onStateChange?: (state: AgentActivityState) => void;
  private lastOutputTime: number = 0;

  // User typing detection
  private userTyping: boolean = false;
  private userTypingTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly userTypingTimeoutMs: number;

  // Rate-based detection: track output over sliding time windows
  private outputHistory: { time: number }[] = [];
  // Time window for rate calculation (ms)
  private readonly rateWindowMs: number;
  // Threshold: number of outputs in window to consider "active"
  private readonly activeCountThreshold: number;
  // How long with no output to transition to idle (ms)
  private readonly noOutputIdleMs: number;

  // Flag to suppress rate-based detection after entering asking state
  // (TUI redraws should not trigger active while waiting for user input)
  private suppressRateDetection: boolean = false;

  // Pattern-based detection: compiled regex patterns from agent definition
  private askingPatterns: RegExp[] = [];
  // Spaceless variants for TUI cursor-positioned text (ANSI stripping loses spaces)
  private spacelessAskingPatterns: RegExp[] = [];

  private readonly startupQuestion: CompiledPatterns;
  /** Whether the latest asking analysis matched a start-up question pattern (read through {@link isStartupQuestion}). */
  private matchedStartupQuestion: boolean = false;

  constructor(options: ActivityDetectorOptions) {
    this.terminalSize = { ...options.terminalSize };
    this.debounceMs = options.debounceMs ?? 300;
    this.onStateChange = options.onStateChange;
    this.rateWindowMs = options.rateWindowMs ?? 2000;
    this.activeCountThreshold = options.activeCountThreshold ?? 20;
    this.noOutputIdleMs = options.noOutputIdleMs ?? 2000;
    this.userTypingTimeoutMs = options.userTypingTimeoutMs ?? 5000;

    const asking = compilePatterns(options.activityPatterns?.askingPatterns ?? []);
    this.askingPatterns = asking.plain;
    this.spacelessAskingPatterns = asking.spaceless;
    this.startupQuestion = compilePatterns(options.startupQuestionPatterns ?? []);
    this.screen = this.createScreen();
  }

  private createScreen(): TerminalScreen | null {
    return this.askingPatterns.length > 0 ? new TerminalScreen(this.terminalSize) : null;
  }

  /**
   * Process incoming terminal output
   */
  processOutput(data: string): void {
    if (this.disposed) return;

    this.screen?.write(data);

    const now = Date.now();
    this.lastOutputTime = now;

    // Strip ANSI escape sequences for clean character count
    const cleanData = data.replace(ANSI_REGEX, '');

    // Debug: Log all incoming output
    if (cleanData.length > 0) {
      logger.trace({ charCount: cleanData.length, data: cleanData }, 'Received output');
    }

    // Count-based detection: track output count over time
    this.outputHistory.push({ time: now });

    // Clean old entries from history
    this.outputHistory = this.outputHistory.filter(
      entry => now - entry.time < this.rateWindowMs
    );

    // Count outputs in window
    const outputCount = this.outputHistory.length;

    logger.trace({ outputCount, rateWindowMs: this.rateWindowMs }, 'Output count in window');

    // Count-based state transitions (skip if user is typing or rate detection is suppressed)
    if (outputCount >= this.activeCountThreshold && !this.userTyping && !this.suppressRateDetection) {
      // High output count → active (but not from asking state when suppressed)
      if (this.currentState !== 'active') {
        this.setState('active');
      }
    }

    // Debounce: analyze the screen for patterns after output stops
    // Only reset debounce timer if there's actual text content (not just ANSI sequences)
    // This prevents TUI updates (cursor blink, etc.) from blocking pattern detection
    if (cleanData.length > 0) {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
      }
      this.debounceTimer = setTimeout(() => {
        this.screen?.readTail((text) => this.analyzeScreen(text));
      }, this.debounceMs);
    }

    // Schedule idle check when in active state
    this.scheduleIdleCheck();
  }


  /**
   * Schedule a check for idle transition (5 seconds after last output)
   */
  private scheduleIdleCheck(): void {
    // Clear existing timer
    if (this.idleCheckTimer) {
      clearTimeout(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }

    // Only schedule if currently active
    if (this.currentState === 'active') {
      this.idleCheckTimer = setTimeout(() => {
        this.idleCheckTimer = null;
        const timeSinceLastOutput = Date.now() - this.lastOutputTime;
        logger.trace({ timeSinceLastOutput }, 'Idle check');

        if (timeSinceLastOutput >= this.noOutputIdleMs && this.currentState === 'active') {
          this.setState('idle');
        }
      }, this.noOutputIdleMs + 100); // Check slightly after the threshold
    }
  }

  /**
   * Check if any asking pattern matches the text
   * Returns false if no patterns are configured (rate-based detection only)
   *
   * Tests both original patterns and spaceless variants because TUI applications
   * render text via ANSI cursor positioning. After ANSI stripping, spaces between
   * words are lost (e.g., "Do you want to" → "Doyouwantto"), so patterns must
   * also be tested without spaces.
   */
  private hasAskingPattern(text: string): boolean {
    return matchesAny({ plain: this.askingPatterns, spaceless: this.spacelessAskingPatterns }, text);
  }


  /**
   * Analyze the last rows of the screen to detect state (called after output stops)
   * Rate-based detection handles active state; this handles asking patterns
   */
  private analyzeScreen(text: string): void {
    // Check for asking patterns (permission prompts)
    if (this.hasAskingPattern(text)) {
      // Before setState: the state change callbacks read it.
      this.matchedStartupQuestion = matchesAny(this.startupQuestion, text);
      this.setState('asking');
      return;
    }

    // If currently in asking state but no asking pattern found,
    // transition to idle (e.g., after ESC dismissed the prompt)
    if (this.currentState === 'asking') {
      logger.debug('No asking pattern found, transitioning from asking to idle');
      this.setState('idle');
      return;
    }

    // Idle detection is handled by scheduleIdleCheck() (5 seconds no output)
  }

  /**
   * Set state and notify if changed
   */
  private setState(newState: AgentActivityState): void {
    if (this.currentState !== newState) {
      logger.debug({ prevState: this.currentState, newState }, 'State change');
      this.currentState = newState;

      // When entering asking state, suppress rate-based detection
      // (TUI redraws during asking should not trigger active)
      if (newState === 'asking') {
        this.outputHistory = [];
        this.suppressRateDetection = true;
        logger.debug('Rate detection suppressed (entering asking state)');
      }

      this.onStateChange?.(newState);
    }
  }

  /** Whether a keystroke arrived inside the typing window (see {@link setUserTyping}). */
  isUserTyping(): boolean {
    return this.userTyping;
  }

  /**
   * Get current detected state
   */
  getState(): AgentActivityState {
    return this.currentState;
  }

  /** Whether the agent is `asking` its start-up question. */
  isStartupQuestion(): boolean {
    return this.currentState === 'asking' && this.matchedStartupQuestion;
  }

  /**
   * Called when user input is received (not Enter)
   * Sets userTyping flag and resets timeout
   */
  setUserTyping(): void {
    const wasTyping = this.userTyping;
    this.userTyping = true;

    // Clear output history when typing starts (not on every keystroke)
    if (!wasTyping) {
      this.outputHistory = [];
      logger.trace('User typing: ON (history cleared)');
    } else {
      logger.trace('User typing: ON');
    }

    // Clear existing timer
    if (this.userTypingTimer) {
      clearTimeout(this.userTypingTimer);
    }

    // Set timeout to clear typing flag
    this.userTypingTimer = setTimeout(() => {
      this.userTyping = false;
      this.userTypingTimer = null;
      logger.trace('User typing: OFF (timeout)');
      // When user stops typing, check output rate and transition accordingly
      if (this.currentState !== 'asking') {
        const outputCount = this.outputHistory.length;
        if (outputCount >= this.activeCountThreshold) {
          this.setState('active');
        } else {
          this.setState('idle');
        }
      }
    }, this.userTypingTimeoutMs);
  }

  /**
   * Called when user presses Enter (submit) or ESC (cancel)
   * Clears userTyping flag immediately and moves to idle.
   *
   * What is on the screen is not forgotten: a question still shown at the next
   * analysis reads as 'asking' again.
   * @param fromEsc - true if triggered by ESC key (cancel), false for Enter (submit)
   */
  clearUserTyping(fromEsc: boolean = false): void {
    this.userTyping = false;
    logger.trace({ action: fromEsc ? 'cancel' : 'submit' }, 'User typing: OFF');

    // Clear existing timer
    if (this.userTypingTimer) {
      clearTimeout(this.userTypingTimer);
      this.userTypingTimer = null;
    }

    // Re-enable rate detection since user has responded
    if (this.currentState === 'asking') {
      logger.debug('Re-enabling rate detection (answered or dismissed)');
      this.suppressRateDetection = false;
    }

    // For Enter (submit), transition to idle first, let processOutput() handle active transition
    if (this.currentState !== 'idle') {
      this.setState('idle');
    }
  }

  /**
   * Get time since last output (for external monitoring)
   */
  getTimeSinceLastOutput(): number {
    return Date.now() - this.lastOutputTime;
  }

  /**
   * Reset the detector
   */
  reset(): void {
    if (this.screen) {
      this.screen.dispose();
      this.screen = this.createScreen();
    }
    this.currentState = 'idle';
    this.matchedStartupQuestion = false;
    this.lastOutputTime = 0;
    this.outputHistory = [];
    this.userTyping = false;
    this.suppressRateDetection = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.idleCheckTimer) {
      clearTimeout(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    if (this.userTypingTimer) {
      clearTimeout(this.userTypingTimer);
      this.userTypingTimer = null;
    }
  }

  /** Follow the terminal's size. */
  resize(cols: number, rows: number): void {
    this.screen?.resize(cols, rows);
  }

  /**
   * The terminal's process has ended: nothing left on its screen is a question
   * to answer. Disposes the detector.
   */
  processEnded(): void {
    this.dispose();
    if (this.currentState === 'asking') {
      this.setState('idle');
    }
  }

  /**
   * Cleanup. Nothing is detected after this.
   */
  dispose(): void {
    this.disposed = true;
    this.screen?.dispose();
    this.screen = null;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.idleCheckTimer) {
      clearTimeout(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    if (this.userTypingTimer) {
      clearTimeout(this.userTypingTimer);
      this.userTypingTimer = null;
    }
  }
}
