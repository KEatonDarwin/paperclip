import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync, unlinkSync, readFileSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSystemPrompt, loadMemoryBlock, memoryProfileForThread, type MemoryProfile } from './prompt.js';
import { resolveBrevity, brevityPromptBlock, fullOnly } from './reply-brevity.js';
import { getAuggieModels } from './auggie-catalog.js';
import { getDevinModels } from './devin-catalog.js';
import { getCodexModels } from './codex-catalog.js';
import { ALL_TOOLS, TOOL_MAP } from './tools/index.js';
import { withToolExecutionContext, type ToolExecutionContext } from './autonomy-ledger.js';
import { steerDir, steerSettingsJson, writeSteer, writeInterrupt, type SteerItem } from './steer-inbox.js';
import { settleSteer, sweepStaleSteer } from './steer-settle.js';
import {
  getOrCreateConversation,
  updateSessionState,
  addTurn,
  closeConversation as dbCloseConversation,
  touchConversation,
  getTurnsLean,
  countTurns,
  getSetting,
  getAutonomyLevel,
  AUTONOMY_HARD_LIMITER_SUMMARY,
  INTERRUPTED_MARKER,
  type ConversationRow,
  type TurnRow,
  type TurnMetadata,
} from './conversation-db.js';
import { selectActiveClaudeAccount, claudeFiveHourCeiling, listClaudeAccounts, decideClaudeAccountForTurn, focusedClaudeAccount, type ClaudeAccount } from './claude-accounts.js';
import { noteWorkerSpawnAccount } from './throttle.js';
import { sseBus, type StatusEvent, type StreamStartEvent, type StreamDeltaEvent, type StreamEndEvent, type StreamThinkingEvent, type StreamOpEvent, type ToolCallEvent } from './sse-bus.js';
import { createStreamAccumulator } from './live-stream.js';
import { createOpsTracker, summarizeOps, type LiveOp } from './live-ops.js';
import { buildGroupChatContext } from './group-chat-context.js';
import { buildQuickChatContext } from './quick-chat-profiles.js';
import { buildWorkbenchThreadContext } from './workbench.js';
import { buildGoalThreadContext } from './goals.js';
import { buildPersonaDigestBlock, personaByKey } from './personas.js';
import { resolveAgentProfile, agentProfileCliArgs, agentProfileJarvisTools, agentProfileMemoryBlock, type ActiveAgentProfile } from './agent-profiles.js';
import { nightShiftContextBlock } from './night-shift.js';
import { buildMikeThreadContext } from './mike-radar-chat.js';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolManifestPath } from './mcp/tool-manifest.js';
import { getOrCreateInternalMcpKey } from './api-keys.js';
import { autocompactPctFor, memoryRefreshForResume, wantsOneMillionWindow } from './token-diet.js';
import { memoryPacksForTurn } from './memory-layout.js';
import { refuseModelTurnInScratch } from './sim-guard.js';
import { isAutomatedTurn, acquireAutomatedSlot, releaseAutomatedSlot } from './turn-admission.js';
import { consumeWorkBoardWatch } from './work-board.js';
import { scheduleReplyToast, jobLaneReason } from './reply-toast.js';
import { createNotification } from './notifications.js';
import type { SavedImage, SavedFile } from './image-store.js';
import { saveHandbackFile } from './image-store.js';
import { drainHandbackFiles } from './handback-files.js';
import { connectorServerEntries, parseStoredConnectorAllowlist, CONNECTOR_DENY_RULES, type RoutableMcpConnector } from './connector-scope.js';
import { sampleSubtree, fileMtimeMs, type SubtreeSample } from './run-liveness.js';
import { beginLibrarianTurn, flushLibrarianNotices, librarianEnabled, registerLibrarianHooks, type LibrarianTurn } from './librarian-live.js';
import { READ_ONLY_BUILTINS, type ToolUse } from './librarian-allowlist.js';

const MAX_TOOL_TURNS = 50;

// The jarvis systemd service's own WorkingDirectory is the darwin-assistant repo
// (so `pnpm build`/relative requires resolve normally) — but every `claude`/`codex`
// CLI child we spawn used to inherit that same cwd by default. Claude Code buckets
// sessions by cwd on disk (~/.claude/projects/<encoded-cwd>/), so every JARVIS chat
// session and every real interactive coding session in this repo landed in the same
// bucket. A stale/unresolvable --resume id then had a real, currently-active coding
// session to fall back into instead of erroring cleanly — a watch/Slack message could
// surface mid-transcript inside someone's live `claude` session instead of getting a
// clean JARVIS reply. Giving JARVIS's spawned CLI its own cwd — outside any repo Kevin
// or an agent actually codes in — keeps its session bucket permanently isolated.
const JARVIS_CLI_CWD = process.env.JARVIS_CLI_CWD ?? join(homedir(), '.jarvis-cli-workspace');
try {
  mkdirSync(JARVIS_CLI_CWD, { recursive: true });
} catch (err) {
  console.error(`[agent] Failed to create JARVIS_CLI_CWD (${JARVIS_CLI_CWD}):`, err);
}

// DAR-716: cockpit plan/build mode toggle. The frontend prepends this marker
// to the raw outgoing message when the operator has plan mode on; we persist
// the turn's `content` completely unchanged (marker included) so the cockpit
// can detect it later purely from turn history (refresh-safe, no schema
// change) and color the bubble accordingly. Only the copy of the text that
// actually reaches the model gets rewritten into an explicit instruction.
export const PLAN_MODE_MARKER = '-- mode: planning --';

export function isPlanModeMessage(rawContent: string | null | undefined): boolean {
  return !!rawContent && rawContent.trimStart().startsWith(PLAN_MODE_MARKER);
}

/** Strip the marker and rewrite it into an explicit no-action instruction the
 *  model actually has to follow. Baked into the human turn itself (not the
 *  system prompt) so it works whether this is a fresh turn or a --resume'd
 *  one, since resumed turns never resend the system prompt. */
function applyPlanMode(rawInput: string): string {
  const trimmed = rawInput.trimStart();
  if (!trimmed.startsWith(PLAN_MODE_MARKER)) return rawInput;
  const message = trimmed.slice(PLAN_MODE_MARKER.length).trimStart();
  return [
    '<planning_mode>',
    'PLANNING MODE is active for this message only. Do not take any action: no file edits, no tool calls,',
    'no task/build execution, nothing that changes state. Only discuss and plan. If asked to do something,',
    'describe what you would do instead of doing it.',
    '</planning_mode>',
    '',
    message,
  ].join('\n');
}

// Fix C (DAR-676): appended to whatever streamed when a run is torn down mid-reply,
// so the user sees the partial answer plus a clear "retry" cue. The fully-empty
// case reuses INTERRUPTED_MARKER (shared with Fix B) instead.
const INTERRUPTED_SUFFIX =
  '_⚠️ This reply was interrupted before it finished. Send another message to continue._';

// Fix C (DAR-676): durable run lifecycle. A model subprocess that never returns
// (hung network, wedged CLI) used to block a thread forever — the cockpit marks
// the conversation in-flight and only a service restart clears it. We now cap each
// model call and kill the child on timeout so the run errors out (and the caller
// persists whatever streamed). Configurable for long tool chains.
const RUN_TIMEOUT_MS = (() => {
  const raw = Number(process.env.JARVIS_RUN_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60 * 1000; // 10 min per model call
})();
// Adapters whose CLI buffers everything and prints once at the end (auggie, devin)
// emit no chunks while they work, so the idle timer below behaves as a hard cap on
// total runtime for them. They get a much larger budget so a long agentic turn isn't
// killed mid-work; the watchdog still catches a genuinely wedged child.
const BUFFERED_RUN_TIMEOUT_MS = (() => {
  const raw = Number(process.env.JARVIS_BUFFERED_RUN_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 90 * 60 * 1000; // 90 min
})();
// Grace period between SIGTERM and SIGKILL when force-killing a subprocess.
const CHILD_KILL_GRACE_MS = 5_000;

// Busy-aware idle backstop (jarvis-job): hard ceiling on how long the idle timer may
// keep re-arming a run purely because its child subtree is still burning CPU. Even a
// legitimately busy run can't extend forever — once this much wall-time has elapsed
// since the FIRST busy re-arm, the next idle fire kills as usual. Default 60 min.
const JARVIS_RUN_IDLE_BUSY_CEILING_MS = (() => {
  const raw = Number(process.env.JARVIS_RUN_IDLE_BUSY_CEILING_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 60 * 60 * 1000; // 60 min
})();
// Minimum gap between /proc subtree samples taken on the hot re-arm path, so a
// heavily-streaming reply (many output chunks/sec) walks /proc at most this often.
const LIVENESS_SAMPLE_MIN_INTERVAL_MS = 2_000;

// Live model subprocesses, tracked so a service shutdown (SIGTERM/SIGINT) can tear
// them down deterministically instead of orphaning them mid-run.
const activeChildren = new Set<ChildProcess>();

/** Kill a subprocess: SIGTERM, then SIGKILL after a grace period if still alive. */
function killChild(child: ChildProcess): void {
  try {
    child.kill('SIGTERM');
  } catch {}
  const grace = setTimeout(() => {
    try {
      if (!child.killed) child.kill('SIGKILL');
    } catch {}
  }, CHILD_KILL_GRACE_MS);
  grace.unref?.();
}

/**
 * Fix C (DAR-676): tear down every live model subprocess. Called from the process
 * SIGTERM/SIGINT handler so a restart doesn't orphan a running `claude`/`codex`
 * child. Any empty assistant turns left behind are healed on next boot by
 * reconcileInterruptedRuns() (Fix B).
 */
export function shutdownActiveRuns(): number {
  const n = activeChildren.size;
  for (const child of activeChildren) killChild(child);
  activeChildren.clear();
  return n;
}

/** Error thrown when a model call exceeds RUN_TIMEOUT_MS and is killed. */
export class RunTimeoutError extends Error {
  constructor(ms: number) {
    super(`model call produced no output for ${Math.round(ms / 1000)}s and was terminated as hung`);
    this.name = 'RunTimeoutError';
  }
}

// --- Runtime descriptor contract (mirrors Paperclip's AdapterRuntimeDescriptor,
// packages/adapter-utils/src/types.ts) so JARVIS and Paperclip describe provider
// switching with the same vocabulary. DAR-680 Slice 3. ---
export type AdapterRuntimeTransport = 'local_cli' | 'gateway' | 'http_api' | 'child_process';
export type AdapterResumeStrategy =
  | 'native'
  | 'workspace_bound'
  | 'provider_bound'
  | 'stateless'
  | 'transcript_replay';
export type AdapterSessionScope = 'none' | 'provider' | 'workspace' | 'thread';

export interface AdapterRuntimeAuthDescriptor {
  envKeys: string[];
  supportsLocalLogin: boolean;
  detectedFromConfig: boolean;
}

export interface AdapterRuntimeSessionDescriptor {
  resumeStrategy: AdapterResumeStrategy;
  sessionScope: AdapterSessionScope;
  canResumeAcrossModelChange: boolean;
  canResumeAcrossProviderChange: boolean;
  requiresFreshSessionOnAssignment: boolean;
}

export interface AdapterRuntimeCapabilities {
  tools: boolean;
  mcp: boolean;
  streamingText: boolean;
  structuredOutput: boolean;
  webSearch: boolean;
}

export interface AdapterRuntimeDescriptor {
  adapterType: string;
  provider: string;
  providerLabel: string;
  transport: AdapterRuntimeTransport;
  model: string | null;
  modelLabel: string | null;
  auth: AdapterRuntimeAuthDescriptor;
  session: AdapterRuntimeSessionDescriptor;
  capabilities: AdapterRuntimeCapabilities;
}

export interface AdapterOptionSchema {
  key: string;
  label: string;
  type: 'enum';
  values: string[];
  default?: string;
}

export interface AdapterConfig {
  id: string;
  name: string;
  bin: string;
  models: { id: string; label: string }[];
  // Declarative options schema so the UI renders the right controls per provider.
  optionsSchema?: AdapterOptionSchema[];
  // Static runtime metadata (provider/auth/session/capability) for this adapter.
  // The `model`/`modelLabel` fields are placeholders here and filled in per-request
  // by getAdapterRuntimeDescriptor(); leave them null in the static config.
  runtime: Omit<AdapterRuntimeDescriptor, 'adapterType' | 'model' | 'modelLabel'>;
  buildArgs: (opts: { sessionId?: string | null; model?: string | null; options?: Record<string, unknown>; imageDirs?: string[]; imagePaths?: string[] }) => string[];
  // Some CLIs (e.g. Devin) don't read the prompt from stdin — they take it via a
  // file flag. When set, runClaude writes the composed prompt to a temp file and
  // appends `<promptFileArg> <path>` to the args instead of piping stdin. The
  // temp file is unlinked on close. Adapters that leave this undefined get the
  // default stdin behavior (claude/codex/auggie).
  promptFileArg?: string;
  // Devin's --print mode returns plain text with no session id in stdout, but it
  // DOES have resumable native sessions — the id is written to the --export file.
  // When set, runClaude adds `--export <tmp>`, reads `session_id` back out after
  // the run, and returns it so the harness can `-r <id>` on the next turn (native
  // resume instead of transcript replay). Claude/Codex (id in stdout) leave unset.
  captureSessionFromExport?: boolean;
  envOverrides?: (env: Record<string, string>) => void;
  // Optional adapter-specific stdout parser. Defaults to the claude JSONL parser.
  parseOutput?: (stdout: string) => ClaudeResult;
  // Optional per-line event mapper to translate adapter-native JSONL into claude-shaped
  // events for the SSE stream. Return null to drop an event from the stream.
  mapStreamEvent?: (event: Record<string, unknown>) => Record<string, unknown> | null;
  // Optional adapter-specific pattern used to detect "unknown/expired session" stderr,
  // so runConversationTurn can retry without --resume.
  unknownSessionPattern?: RegExp;
  // Optional override for the idle/hang watchdog (defaults to RUN_TIMEOUT_MS). Set on
  // adapters that print nothing until the run finishes, where the idle timer is really
  // a total-runtime cap.
  idleTimeoutMs?: number;
}

const ADAPTERS: Record<string, AdapterConfig> = {
  claude: {
    id: 'claude',
    name: 'Claude (Anthropic)',
    bin: process.env.CLAUDE_BIN ?? 'claude',
    models: [
      { id: 'claude-opus-5-5', label: 'Opus 5.5' },
      { id: 'claude-opus-5', label: 'Opus 5.0' },
      { id: 'claude-opus-4-8', label: 'Opus 4.8' },
      { id: 'claude-opus-4-7', label: 'Opus 4.7' },
      { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
      { id: 'claude-sonnet-5', label: 'Sonnet 5' },
      { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' },
      { id: 'claude-fable-5-2', label: 'Fable 5.2' },
      { id: 'claude-fable-5-1', label: 'Fable 5.1' },
      { id: 'claude-fable-5', label: 'Fable 5' },
      { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
      { id: 'claude-haiku-4-5-20251001', label: 'Haiku 4.5' },
    ],
    optionsSchema: [
      // Unified key across all adapters that expose a reasoning-effort control
      // (claude, codex, auggie). Devin's CLI has no equivalent flag so it stays
      // without an entry. The claude value set matches `claude --effort`.
      { key: 'reasoning_effort', label: 'Reasoning effort', type: 'enum', values: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'high' },
    ],
    runtime: {
      provider: 'anthropic',
      providerLabel: 'Anthropic',
      transport: 'local_cli',
      // The claude adapter deletes ANTHROPIC_API_KEY (envOverrides) and relies on
      // the local `claude` CLI subscription login, so there is no required env key.
      auth: { envKeys: [], supportsLocalLogin: true, detectedFromConfig: false },
      session: {
        resumeStrategy: 'native',
        sessionScope: 'provider',
        canResumeAcrossModelChange: true,
        canResumeAcrossProviderChange: false,
        requiresFreshSessionOnAssignment: false,
      },
      capabilities: { tools: true, mcp: true, streamingText: true, structuredOutput: false, webSearch: true },
    },
    buildArgs({ sessionId, model, options, imageDirs }) {
      const args = ['--print', '-', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions'];
      // LIVE STREAMING (2026-10-13, Kevin: "it starts to show it's thinking and
      // then doesn't"). Without this the CLI emits only COMPLETE assistant
      // messages, so the cockpit sat frozen for minutes and then dumped a whole
      // paragraph at once — and no thinking signal arrived at all. With it we
      // get content_block_deltas (reply text token-by-token) plus thinking_delta
      // token estimates. The extra lines are dropped before the turn's raw
      // output is persisted (see parseClaudeOutput) so this costs no storage.
      args.push('--include-partial-messages');
      // 1M window (2026-12-03): on the subscription the ONLY way to unlock the
      // 1,000,000-token window is the CLI's `[1m]` model-alias suffix — `--betas`
      // is ignored for OAuth/subscription users (API-key only), and we use no API
      // keys. So for every model the harness treats as 1M (ONE_MILLION_WINDOW) we
      // pass e.g. `claude-fable-5-2[1m]`. Verified live on account B: the suffixed
      // id ran as itself (modelUsage `claude-fable-5-2[1m]`, no fallback) and
      // accepted a 548K-token prompt. The bare id is kept everywhere else (runtime,
      // UI, routing, window maps); the suffix exists only on this CLI arg.
      if (model) args.push('--model', wantsOneMillionWindow(model) ? `${model}[1m]` : model);
      if (sessionId) args.push('--resume', sessionId);
      // Prefer the unified `reasoning_effort` key; fall back to the legacy
      // `thinking` key so presets saved before the rename keep working.
      const claudeEffort =
        (typeof options?.reasoning_effort === 'string' && options.reasoning_effort) ||
        (typeof options?.thinking === 'string' && options.thinking) ||
        null;
      if (claudeEffort) args.push('--effort', claudeEffort);
      // DAR-744: give the local claude CLI read access to attached-image temp
      // dirs so it can open the absolute paths referenced in the prompt (see
      // vision-critique.ts for the same working pattern).
      for (const dir of imageDirs ?? []) args.push('--add-dir', dir);
      return args;
    },
    envOverrides(env) { delete env['ANTHROPIC_API_KEY']; },
  },
  codex: {
    id: 'codex',
    name: 'Codex (OpenAI)',
    bin: process.env.CODEX_BIN ?? 'codex',
    // Seed list only; refreshCodexModels() swaps in the live shelf from the
    // codex app-server `model/list` RPC (this static one had gone stale —
    // missing GPT-6-Astra, still offering retired 5.4 tiers).
    models: [
      { id: 'gpt-5.5', label: 'GPT-5.5' },
    ],
    optionsSchema: [
      // Codex accepts the full OpenAI ladder via `-c model_reasoning_effort=…`.
      // The underlying model clamps unsupported values server-side; we expose
      // the superset so GPT-5-class and GPT-5.5-class models both work.
      { key: 'reasoning_effort', label: 'Reasoning effort', type: 'enum', values: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' },
    ],
    runtime: {
      provider: 'openai',
      providerLabel: 'OpenAI',
      transport: 'local_cli',
      auth: { envKeys: ['OPENAI_API_KEY'], supportsLocalLogin: true, detectedFromConfig: false },
      session: {
        resumeStrategy: 'native',
        sessionScope: 'provider',
        canResumeAcrossModelChange: true,
        canResumeAcrossProviderChange: false,
        requiresFreshSessionOnAssignment: false,
      },
      // Codex's --json stream emits one item.completed at end of turn rather than
      // incremental deltas (see codexMapStreamEvent), so streamingText is false.
      capabilities: { tools: true, mcp: true, streamingText: false, structuredOutput: false, webSearch: false },
    },
    buildArgs({ sessionId, model, options, imagePaths }) {
      const args: string[] = ['exec'];
      if (sessionId) args.push('resume', sessionId);
      args.push(
        '--json',
        '--dangerously-bypass-approvals-and-sandbox',
        '--skip-git-repo-check',
      );
      if (model) args.push('-m', model);
      // Reasoning effort rides on codex's generic config-override flag — there
      // is no dedicated `--reasoning-effort` on `codex exec`.
      if (typeof options?.reasoning_effort === 'string' && options.reasoning_effort) {
        args.push('-c', `model_reasoning_effort=${options.reasoning_effort}`);
      }
      // DAR-745: codex's own image flag, one per attached file (unlike claude's
      // --add-dir, codex wants the file paths themselves, not a containing dir).
      for (const p of imagePaths ?? []) args.push('-i', p);
      // Prompt argument `-` explicitly tells codex to read the prompt from stdin.
      args.push('-');
      return args;
    },
    parseOutput: parseCodexOutput,
    mapStreamEvent: codexMapStreamEvent,
    unknownSessionPattern: /(session|thread)[^\n]*not found|no such (session|thread)|unknown (session|thread)/i,
  },
  auggie: {
    id: 'auggie',
    name: 'Auggie (Augment)',
    bin: process.env.AUGGIE_BIN ?? 'auggie',
    models: [
      { id: 'default', label: 'Default' },
    ],
    optionsSchema: [
      // Auggie's `--reasoning-effort` is validated server-side with no local
      // choice list — low/medium/high are the universally-supported rungs.
      { key: 'reasoning_effort', label: 'Reasoning effort', type: 'enum', values: ['low', 'medium', 'high'], default: 'medium' },
    ],
    runtime: {
      provider: 'augment',
      providerLabel: 'Augment',
      transport: 'local_cli',
      auth: { envKeys: [], supportsLocalLogin: true, detectedFromConfig: false },
      session: {
        resumeStrategy: 'native',
        sessionScope: 'provider',
        canResumeAcrossModelChange: true,
        canResumeAcrossProviderChange: false,
        requiresFreshSessionOnAssignment: false,
      },
      capabilities: { tools: true, mcp: false, streamingText: false, structuredOutput: false, webSearch: false },
    },
    buildArgs({ sessionId, model, options, imagePaths }) {
      const args = ['--print', '--output-format', 'json'];
      if (sessionId) args.push('--resume', sessionId);
      if (model && model !== 'default') args.push('--model', model);
      if (typeof options?.reasoning_effort === 'string' && options.reasoning_effort) {
        args.push('--reasoning-effort', options.reasoning_effort);
      }
      // DAR-745: auggie's own image flag, one per attached file.
      for (const p of imagePaths ?? []) args.push('--image', p);
      return args;
    },
    // --output-format json prints one blob at the end, so nothing re-arms the idle
    // watchdog while auggie works.
    idleTimeoutMs: BUFFERED_RUN_TIMEOUT_MS,
  },
  devin: {
    id: 'devin',
    name: 'Devin (Windsurf)',
    // Absolute path avoids the non-interactive-PATH gotcha under systemd.
    bin: process.env.DEVIN_BIN ?? '/home/kevin/.local/bin/devin',
    // Curated shortlist; refreshDevinModels() swaps in the live family shelf
    // (~40 families) from `devin models list`. Family ids are valid --model values.
    models: [
      { id: 'adaptive', label: 'Adaptive (auto)' },
      { id: 'claude-opus-5', label: 'Claude Opus 5' },
      { id: 'claude-sonnet-5', label: 'Claude Sonnet 5' },
      { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
      { id: 'gemini-3.7-flash', label: 'Gemini 3.7 Flash' },
      { id: 'swe', label: 'SWE-1.7 Lightning (free)' },
    ],
    runtime: {
      provider: 'devin',
      providerLabel: 'Devin',
      transport: 'local_cli',
      // Devin authenticates via the local CLI's Windsurf/Devin subscription login
      // (credentials.toml) — NO API key. Same no-key posture as claude/auggie.
      auth: { envKeys: [], supportsLocalLogin: true, detectedFromConfig: false },
      session: {
        // Devin has real resumable native sessions (verified): the id is written
        // to the --export file, captured via captureSessionFromExport, and passed
        // back as `--resume <id>` next turn — no transcript replay needed.
        resumeStrategy: 'native',
        sessionScope: 'provider',
        canResumeAcrossModelChange: true,
        canResumeAcrossProviderChange: false,
        requiresFreshSessionOnAssignment: false,
      },
      // It's itself a multi-model coding agent (tools + MCP); we don't parse a
      // token stream from --print, so streamingText is false (mirrors auggie).
      capabilities: { tools: true, mcp: true, streamingText: false, structuredOutput: false, webSearch: false },
    },
    buildArgs({ sessionId, model }) {
      // --print + exit; --respect-workspace-trust false so print mode never blocks
      // on the trust prompt in JARVIS_CLI_CWD. The prompt itself is delivered via
      // promptFileArg (--prompt-file) since Devin ignores stdin in print mode.
      const args = ['--print', '--respect-workspace-trust', 'false'];
      if (sessionId) args.push('--resume', sessionId); // native resume by captured id
      if (model && model !== 'default') args.push('--model', model);
      return args;
    },
    promptFileArg: '--prompt-file',
    captureSessionFromExport: true,
    // A stored session that Devin no longer knows → clean fresh-session retry.
    unknownSessionPattern: /No session found matching/i,
    // Devin --print emits the final answer as plain text; the session id comes
    // from the export file (captureSessionFromExport), not stdout.
    parseOutput: (stdout: string): ClaudeResult => ({ text: stdout.trim(), sessionId: null }),
    envOverrides(env) { delete env['ANTHROPIC_API_KEY']; delete env['OPENAI_API_KEY']; },
    // Same buffered-output situation as auggie.
    idleTimeoutMs: BUFFERED_RUN_TIMEOUT_MS,
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity (Google)',
    // Absolute path to the NDJSON wrapper (dodges the systemd non-interactive
    // PATH gotcha, like devin). The wrapper reads the raw prompt on stdin,
    // JSON-wraps it, and runs `agy` in stream-json in+out.
    bin: process.env.ANTIGRAVITY_BIN ?? '/home/kevin/paperclip/darwin-assistant/bin/agy-jarvis',
    // Static shelf from `agy models` (effort is baked into the model id, so there
    // is no separate reasoning-effort option). refreshAntigravityModels() can swap
    // in the live shelf later; this list is correct as of agy v1.4.5.
    models: [
      { id: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
      { id: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' },
      { id: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)' },
      { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
      { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
      { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
      { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
      { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
      { id: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
      { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
    ],
    runtime: {
      provider: 'google',
      providerLabel: 'Google Antigravity',
      transport: 'local_cli',
      // agy authenticates via its Google OAuth login (~/.gemini/antigravity-cli/
      // antigravity-oauth-token) — NO API key. envOverrides strips any stray
      // GEMINI/GOOGLE key so it can never fall back to a key path. Same no-key
      // posture as claude/auggie/devin.
      auth: { envKeys: [], supportsLocalLogin: true, detectedFromConfig: false },
      session: {
        // agy returns a conversation_id and resumes via `--conversation <id>`.
        resumeStrategy: 'native',
        sessionScope: 'provider',
        canResumeAcrossModelChange: true,
        canResumeAcrossProviderChange: false,
        requiresFreshSessionOnAssignment: false,
      },
      // agy streams token-level text deltas (streamingText:true), exposes tools +
      // MCP + web search in its init tool list.
      capabilities: { tools: true, mcp: true, streamingText: true, structuredOutput: false, webSearch: true },
    },
    buildArgs({ sessionId, model, imageDirs }) {
      // NOTE: the wrapper appends `--input-format/--output-format stream-json`.
      // Flags go BEFORE any prompt; agy's --print greedily eats the next token,
      // but we never use --print (stream-json input reads stdin instead).
      const args: string[] = ['--dangerously-skip-permissions', '--disable-slash-commands'];
      if (model) args.push('--model', model);
      if (sessionId) args.push('--conversation', sessionId);
      for (const dir of imageDirs ?? []) args.push('--add-dir', dir);
      return args;
    },
    parseOutput: parseAntigravityOutput,
    mapStreamEvent: antigravityMapStreamEvent,
    // A stored conversation agy no longer knows → clean fresh-session retry.
    unknownSessionPattern: /conversation[^\n]*not found|unknown conversation|no conversation found/i,
    // agy strips its key path; force OAuth (subscription login) only.
    envOverrides(env) { delete env['GEMINI_API_KEY']; delete env['GOOGLE_API_KEY']; delete env['GOOGLE_GENAI_API_KEY']; },
  },
};

export function getAdapters(): Record<string, AdapterConfig> {
  return ADAPTERS;
}

// Refresh the auggie adapter's model shelf from `auggie model list` (Augment's
// real models live in the CLI, not our static config). Mutating ADAPTERS.auggie
// .models means the selector, per-thread model validation, resolveConversationRuntime,
// and model-label lookups all see the full shelf. Best-effort; keeps the static
// {default} list on failure. Cached (5-min TTL) inside auggie-catalog.
export async function refreshAuggieModels(): Promise<Array<{ id: string; label: string }>> {
  const models = await getAuggieModels();
  if (models.length > 0) ADAPTERS.auggie.models = models;
  return ADAPTERS.auggie.models;
}
// Warm the shelf at startup so validation works before the first /providers hit.
void refreshAuggieModels().catch(() => { /* best-effort */ });

// Same pattern for Devin: its real model shelf (40 families) lives in the CLI,
// not our static config. `devin models list` -> family ids -> ADAPTERS.devin.models
// so the selector + per-thread model validation see the full shelf.
export async function refreshDevinModels(): Promise<Array<{ id: string; label: string }>> {
  const models = await getDevinModels();
  if (models.length > 0) ADAPTERS.devin.models = models;
  return ADAPTERS.devin.models;
}
void refreshDevinModels().catch(() => { /* best-effort */ });

// Same pattern for Codex: the real shelf lives behind the CLI app-server's
// `model/list` RPC (GPT-6-Astra, 5.6 Sol/Terra/Luna, …), not our static seed.
export async function refreshCodexModels(): Promise<Array<{ id: string; label: string }>> {
  const models = await getCodexModels();
  if (models.length > 0) ADAPTERS.codex.models = models;
  return ADAPTERS.codex.models;
}
void refreshCodexModels().catch(() => { /* best-effort */ });

function getActiveAdapter(): AdapterConfig {
  const adapterId = getSetting('adapter') ?? 'claude';
  return ADAPTERS[adapterId] ?? ADAPTERS.claude;
}

export function getActiveAdapterInfo(): { adapter: string; model: string | null } {
  const adapter = getActiveAdapter();
  const model = getSetting('model');
  return { adapter: adapter.id, model };
}

function getActiveOptions(): Record<string, unknown> {
  const raw = getSetting('adapter_options');
  if (!raw) return {};
  try { return JSON.parse(raw) as Record<string, unknown>; } catch { return {}; }
}

// Automated-turn model routing (2026-11-29, Kevin): check-in and watcher turns
// inherited the GLOBAL model (Opus 4.8) and burned expensive quota doing trivial
// bookkeeping — 30 of 32 recent check-ins were no-op [SKIP]s on Opus 4.8 (118/118
// check-ins over 30 days ran on Opus). These automated pools are routed to the
// cheapest capable model by thread-id prefix. It is a routing RULE (a prefix→model
// table), not a per-thread pin. Both pools go to HAIKU 5.5 — the cheapest capable
// model. Effective window note: the harness passes the model id verbatim (no
// `[1m]` suffix) and sends no context-1m beta, so claude-haiku-5-5 runs at the
// same ~200K base window the Opus 4.8 check-ins already ran on (the catalog's 1M
// is a beta-gated ceiling the harness does not unlock — see the turn-xray lane).
// So this is a straight cheaper-model swap at the SAME effective window, with the
// CLI managing compaction exactly as before; it is NOT registered as a 1M model.
// Monitors already pin their own model via a thread override, so the
// `cockpit:monitor-` entry is only a floor.
// Only applies when the GLOBAL adapter is claude and the thread has no explicit
// per-thread override (that branch returns first). Kevin's own chats never match
// these prefixes, so they are untouched. A JSON setting
// `automated_turn_model_routing` replaces the table; `automated_turn_routing=off`
// disables the whole rule.
interface AutomatedRoute { prefix: string; model: string }
const DEFAULT_AUTOMATED_TURN_ROUTING: AutomatedRoute[] = [
  { prefix: 'ephemeral:checkin:', model: 'claude-haiku-5-5' },
  { prefix: 'cockpit:monitor-', model: 'claude-haiku-5-5' },
];
function automatedTurnModel(externalId: string | null | undefined): string | null {
  if (!externalId) return null;
  if ((getSetting('automated_turn_routing') ?? 'on').toLowerCase() === 'off') return null;
  let table = DEFAULT_AUTOMATED_TURN_ROUTING;
  const raw = getSetting('automated_turn_model_routing');
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) table = parsed as AutomatedRoute[];
    } catch { /* malformed override → keep the built-in table */ }
  }
  for (const row of table) {
    if (row?.prefix && row?.model && externalId.startsWith(row.prefix)) return row.model;
  }
  return null;
}

// Resolve the effective adapter+model+options for a specific conversation (DAR-680 AC#4).
// A per-thread override (conv.thread_adapter/thread_model) wins over the global
// setting. If the thread pins an adapter but no valid model for it, the adapter's
// default (null) is used rather than leaking a model from another provider.
// Options start from the active global preset; a per-thread reasoning-effort
// override (conv.thread_effort, chat-effort build 2026-11-25) is layered on top
// so a chat can be tuned up or down without touching the global preset. NULL
// thread_effort = inherit the global value, byte-identical to before.
export function resolveConversationRuntime(
  conv: ConversationRow,
): { adapter: AdapterConfig; model: string | null; options: Record<string, unknown> } {
  const options: Record<string, unknown> = { ...getActiveOptions() };
  if (typeof conv.thread_effort === 'string' && conv.thread_effort) {
    options.reasoning_effort = conv.thread_effort;
  }
  if (conv.thread_adapter && ADAPTERS[conv.thread_adapter]) {
    const adapter = ADAPTERS[conv.thread_adapter];
    const model =
      conv.thread_model && adapter.models.some((m) => m.id === conv.thread_model)
        ? conv.thread_model
        : null;
    return { adapter, model, options };
  }
  const globalAdapter = getActiveAdapter();
  if (globalAdapter.id === 'claude') {
    const routed = automatedTurnModel(conv.external_id);
    if (routed && globalAdapter.models.some((m) => m.id === routed)) {
      return { adapter: globalAdapter, model: routed, options };
    }
  }
  return { adapter: globalAdapter, model: getSetting('model'), options };
}

// Canonical reasoning-effort ladder, weakest → strongest. Used to snap a
// requested level to the nearest value an adapter actually supports (chat-effort
// build). An adapter with no reasoning_effort control returns null (= clear).
const EFFORT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
export function snapEffortToAdapter(
  adapter: AdapterConfig | null | undefined,
  requested: string,
): string | null {
  const schema = adapter?.optionsSchema?.find((o) => o.key === 'reasoning_effort');
  const values = Array.isArray(schema?.values) ? (schema!.values as string[]) : [];
  if (values.length === 0) return null; // adapter has no effort control → clear
  if (values.includes(requested)) return requested;
  const ri = EFFORT_LADDER.indexOf(requested);
  if (ri < 0) {
    return typeof schema?.default === 'string' ? schema.default : null;
  }
  let best: string | null = null;
  let bestDist = Infinity;
  for (const v of values) {
    const vi = EFFORT_LADDER.indexOf(v);
    if (vi < 0) continue;
    const d = Math.abs(vi - ri);
    if (d < bestDist) { bestDist = d; best = v; }
  }
  return best ?? (typeof schema?.default === 'string' ? schema.default : null);
}

// Resolve the full runtime descriptor for an adapter, filling in the concrete
// model/modelLabel for this request. Mirrors Paperclip's
// getAdapterRuntimeDescriptor(type, { model }).
export function getAdapterRuntimeDescriptor(
  adapterId: string,
  model?: string | null,
): AdapterRuntimeDescriptor | null {
  const adapter = ADAPTERS[adapterId];
  if (!adapter) return null;
  const resolvedModel = model ?? null;
  const modelLabel = resolvedModel
    ? adapter.models.find((m) => m.id === resolvedModel)?.label ?? resolvedModel
    : null;
  return {
    adapterType: adapter.id,
    model: resolvedModel,
    modelLabel,
    ...adapter.runtime,
  };
}

// Runtime descriptor for whatever adapter/model is currently selected.
export function getActiveRuntimeDescriptor(): AdapterRuntimeDescriptor | null {
  const info = getActiveAdapterInfo();
  return getAdapterRuntimeDescriptor(info.adapter, info.model);
}

// Per-conversation in-flight registry — the single concurrency + observability
// source of truth shared by EVERY ingress path (cockpit /api/v1, Slack, webhook,
// check-in worker). They all funnel through processMessage(), so tracking runs
// here (a) prevents two turns racing on one conversation regardless of source and
// (b) lets the UI report each concurrent thread's status independently instead of
// a single global scalar that cross-talks between simultaneous runs.
interface ActiveRun {
  messageId: string;
  startedAt: number;
  abort: AbortController;
  /** STEER INBOX: set once a claude spawn for this run carries the steer hook. */
  steerArmed?: boolean;
}
const activeRuns = new Map<number, ActiveRun>();
// LIBRARIAN LIVE: a blind-pair pick must not move a chat's session while a reply is being written.
registerLibrarianHooks({ isConversationActive: (id) => activeRuns.has(id) });

// STEER INBOX (2026-10-29) — hand a running chat new information without
// stopping it. Design + proof: outbox/steer-inbox/DESIGN.md. Feature switch:
// default ON; `touch ~/.jarvis/steer-off` or settings key `steer_inbox`=`off`
// disables it (sends fall back to the plain queue, no hook on new spawns).
export function steerInboxOn(): boolean {
  // `touch ~/.jarvis/steer-off` is the instant, restart-free kill switch.
  if (existsSync(join(homedir(), '.jarvis', 'steer-off'))) return false;
  return getSetting('steer_inbox') !== 'off';
}

export type SteerResult = { ok: true; item: SteerItem; pendingMessageId: string } | { ok: false; reason: string };

/**
 * Drop `text` into a RUNNING turn's inbox. The claude PostToolUse hook delivers
 * it at the next step boundary; if it never reaches one, settleSteer() queues it
 * as an After message when the turn ends. Refuses (caller falls back to the
 * queue) when idle, not claude, or the switch is off.
 */
export function steerConversation(conv: ConversationRow, text: string, from: string): SteerResult {
  if (!steerInboxOn()) return { ok: false, reason: 'steer_disabled' };
  const run = activeRuns.get(conv.id);
  if (!run) return { ok: false, reason: 'idle' };
  if (resolveConversationRuntime(conv).adapter.id !== 'claude') return { ok: false, reason: 'adapter_not_claude' };
  // A spawn arms the hook; a run younger than 30s may not have spawned yet
  // (prompt still building) — accept, worst case it is queued at turn end.
  if (!run.steerArmed && Date.now() - run.startedAt > 30_000) return { ok: false, reason: 'turn_has_no_hook' };
  const item = writeSteer(conv.id, text, from);
  // Record it as a normal user turn NOW (the cockpit renders it live over the
  // turn SSE, in order, ahead of the reply that will reflect it). If it is later
  // handed back to the queue it will appear a second time when that turn runs.
  try { addTurn(conv.id, 'user', text); } catch { /* the inbox file is the source of truth */ }
  return { ok: true, item, pendingMessageId: run.messageId };
}

/**
 * Stop the running turn and make `text` the NEXT turn (ahead of anything queued),
 * with a server-written note of what the interrupted turn was doing.
 */
export function interruptConversation(conv: ConversationRow, text: string, from: string): { ok: boolean; reason?: string } {
  const run = activeRuns.get(conv.id);
  if (!run) return { ok: false, reason: 'idle' };
  const ops = (liveOps.get(conv.id) ?? []).slice(-3);
  const note = ops.length
    ? `Its last steps were: ${ops.map((o) => `${o.status === 'running' ? '[was running, cut off] ' : ''}${o.label || o.active}`).join(' → ')}. A command may be half-done; check before repeating it.`
    : 'It had not started a tool step yet.';
  writeInterrupt(conv.id, { text, from, note, sent_at: new Date().toISOString() });
  run.abort.abort();
  return { ok: true };
}

// Stop button (cockpit POST /threads/:id/stop): abort the in-flight run for a
// conversation. Kills the model subprocess; the run then persists whatever
// streamed and stops the thread. Returns false if nothing was running.
export function abortConversationRun(conversationId: number): boolean {
  const run = activeRuns.get(conversationId);
  if (!run) return false;
  run.abort.abort();
  return true;
}

// Thrown by processMessage() when a turn is already running on the conversation.
export class ConversationBusyError extends Error {
  constructor(public readonly pendingMessageId: string) {
    super('Another message is still processing on this thread');
    this.name = 'ConversationBusyError';
  }
}

// Message id of the turn currently running on a conversation, if any.
export function getInFlightMessageId(conversationId: number): string | null {
  return activeRuns.get(conversationId)?.messageId ?? null;
}

// Live in-progress streamed text per conversation, so a SECOND browser that
// opens a thread mid-run sees what JARVIS has "thought" so far — the streamed
// text isn't a committed turn yet, so getThread alone can't show it. Non-empty
// only while a text block is actively streaming; cleared per tool-turn + on end.
const liveStreams = new Map<number, string>();
export function getLiveStream(conversationId: number): string | null {
  const s = liveStreams.get(conversationId);
  return s && s.length ? s : null;
}

// Same idea for the THINKING stream (2026-10-13), kept in its own map so a
// refresh mid-turn restores the thinking block too, and so thinking can never
// be mistaken for the reply text that gets persisted on an interrupted turn.
const liveThinking = new Map<number, string>();
export function getLiveThinking(conversationId: number): string | null {
  const s = liveThinking.get(conversationId);
  return s && s.length ? s : null;
}

// The Claude CLI redacts reasoning TEXT and emits only a cumulative token
// estimate (see src/live-stream.ts), so on Claude this count — not the map
// above — is the live "it is thinking" signal a refresh has to restore.
const liveThinkingTokens = new Map<number, number>();
export function getLiveThinkingTokens(conversationId: number): number | null {
  const n = liveThinkingTokens.get(conversationId);
  return typeof n === 'number' && n > 0 ? n : null;
}

// The CLI's own tool calls this turn (src/live-ops.ts), so a refresh mid-turn
// restores the Operations strip. Lives for the whole user message (all tool-turns).
const liveOps = new Map<number, LiveOp[]>();
export function getLiveOps(conversationId: number): LiveOp[] | null {
  const ops = liveOps.get(conversationId);
  return ops && ops.length ? ops : null;
}

// Whether a turn is currently running on a specific conversation.
export function isConversationActive(conversationId: number): boolean {
  return activeRuns.has(conversationId);
}

// Oldest still-running conversation — used for the single-slot status-bar label.
export function getActiveConversation(): { conversationId: number; startedAt: number } | null {
  let oldest: { conversationId: number; startedAt: number } | null = null;
  for (const [conversationId, run] of activeRuns) {
    if (oldest == null || run.startedAt < oldest.startedAt) {
      oldest = { conversationId, startedAt: run.startedAt };
    }
  }
  return oldest;
}

// Number of conversations with a turn currently in flight (DAR-729 control
// panel "live run count" — concurrent processMessage() calls, not systemd
// instances; darwin-assistant is a single service).
export function getActiveRunCount(): number {
  return activeRuns.size;
}

// Every currently-running conversation, oldest first — same shape as
// getActiveConversation() but for all of them, not just the oldest.
export function getActiveRuns(): { conversationId: number; startedAt: number }[] {
  return [...activeRuns.entries()]
    .map(([conversationId, run]) => ({ conversationId, startedAt: run.startedAt }))
    .sort((a, b) => a.startedAt - b.startedAt);
}

// lean/prompt-diet (2026-10-17): when the claude adapter attaches the jarvis
// MCP server, every tool already reaches the model natively (mcp__jarvis__*),
// schema and all, and Claude Code defers loading them until used. Pasting the
// full pretty-printed schema dump on top (~77KB, ~19K tokens) duplicated that
// and defeated the deferral. Native turns now get a compact index: one line per
// tool. Adapters without MCP (codex, devin, plan-mode turns) keep the full
// text-protocol block below, unchanged.
export function buildCompactToolsBlock(): string {
  const lines = ALL_TOOLS.map((t) => {
    const first = t.description.split(/(?<=[.!?])\s/)[0] ?? t.description;
    return `- ${t.name}: ${first.length > 160 ? `${first.slice(0, 157)}...` : first}`;
  }).join('\n');
  return [
    '## Tools',
    'Your JARVIS tools are attached NATIVELY as `mcp__jarvis__<name>` (full schemas included). If one is deferred, load it with `ToolSearch` (`select:mcp__jarvis__<name>`) and call it. A failed or deferred native call is normal and never means a tool is "unwired". Only if no mcp__jarvis__ tools exist at all this turn (rare MCP spawn failure), fall back to the text form: <tool_call>{"name": "tool_name", "arguments": {...}}</tool_call>. Index:',
    lines,
  ].join('\n');
}

export function buildToolsBlock(opts?: { native?: boolean }): string {
  if (opts?.native) return buildCompactToolsBlock();
  const defs = ALL_TOOLS.map(
    (t) =>
      `### ${t.name}\n${t.description}\nParameters: ${JSON.stringify(t.parameters, null, 2)}`,
  ).join('\n\n');

  return [
    '## Tools',
    'HOW TO CALL THEM — two forms, check in this order. (1) NATIVE: if a tool named `mcp__jarvis__<name>` is in your available tool list (or your harness offers deferred-tool search, e.g. `ToolSearch` with `select:mcp__jarvis__<name>`), just call it natively. (2) TEXT BLOCK: if no such native tool exists here, then these are NOT native functions of your harness — a native tool-use call will fail with "No such tool available". That is NORMAL and does NOT mean the tool is missing or "not wired": never tell the user a listed tool is unavailable, unwired, or uninitialized. Instead output EXACTLY the block below and STOP — do not write anything after the closing tag. The harness parses it, runs the tool, and feeds the result back as the next turn.',
    '<tool_call>',
    '{"name": "tool_name", "arguments": {"param": "value"}}',
    '</tool_call>',
    '',
    'Available tools:',
    defs,
  ].join('\n');
}

export function buildInitialPrompt(userMessage: string, memoryProfile: MemoryProfile = 'full', nativeTools = false, memoryOverride?: string): string {
  // memoryOverride (LIBRARIAN LIVE): the librarian's memory text in place of today's memory block.
  return [buildSystemPrompt(memoryProfile, memoryOverride !== undefined ? { memoryOverride } : undefined), buildToolsBlock({ native: nativeTools }), '---', `Human: ${userMessage}`, 'Assistant:'].join('\n\n');
}

export function adapterFromModel(model: string | null | undefined): string | null {
  if (!model) return null;
  const normalized = model.toLowerCase();
  if (normalized.includes('claude')) return 'claude';
  if (normalized.includes('gpt') || normalized.includes('codex') || normalized.includes('o4')) return 'codex';
  if (normalized.includes('augment') || normalized.includes('auggie')) return 'auggie';
  return null;
}

// DAR-759: `session_adapter` is the ONLY authoritative signal for which provider
// owns this conversation's session. Model-name inference is a fragile legacy
// fallback ONLY — Augment is a harness whose model shelf contains ids literally
// named `gpt-5.5`, `claude-opus-...`, etc., so adapterFromModel() would mis-infer
// an auggie turn as codex/claude and fire a false provider-switch replay. To
// prevent that, when the CURRENT runtime adapter is auggie we resolve the session
// adapter to auggie directly rather than trusting an ambiguous shelf model name.
// This is what makes switching models WITHIN augment a no-op for the session.
export function resolveSessionAdapter(
  conv: ConversationRow,
  turns: TurnRow[],
  currentAdapterId?: string,
): string | null {
  if (conv.session_adapter) return conv.session_adapter;
  // No stored adapter (legacy row). If we're currently running through auggie,
  // this session is auggie's — never let a shelf model name impersonate another
  // provider and trigger a false replay.
  if (currentAdapterId === 'auggie') return 'auggie';
  for (let i = turns.length - 1; i >= 0; i--) {
    const inferred = adapterFromModel(turns[i]?.model);
    // Guard the reverse collision too: a legacy turn's model name that happens to
    // match auggie's shelf must not resolve this session to a different provider
    // while we're mid-auggie. (currentAdapterId==='auggie' already returned above.)
    if (inferred) return inferred;
  }
  return null;
}

// DAR-756: a mid-thread adapter switch rebuilds a fresh session by replaying
// the transcript through buildContinuationPrompt(). That prompt used to be
// sized against nothing — full system prompt + tools block + the entire
// ~44.5k-token memory block + a fixed HEAD(6)+TAIL(18) turn window + verbatim
// assistant content — so switching a heavy thread to a smaller-window model
// (e.g. Codex/GPT-5.5) could overflow on the very first turn. Everything below
// sizes that prompt against a conservative per-adapter/per-model budget instead.

// No tokenizer dependency — ~4 chars/token is a standard conservative
// approximation for English+code mixed text. Good enough for budgeting
// (we're trying to avoid overflow, not hit an exact count).
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

// Deliberately conservative: better to trim a bit more transcript than to
// overflow and hand Kevin a raw provider error. Reserves room for the model's
// own reply on top of the input budget.
const OUTPUT_HEADROOM_TOKENS = 16_000;
const DEFAULT_CONTEXT_WINDOW_TOKENS = 128_000; // unknown model — assume the smallest common window

// Per-model overrides where known; otherwise falls back to the per-adapter
// estimate, then the global default. GPT-5.5's *effective input* window is
// 258,400 tokens, not 128k: Codex reserves 400K total = 272K input + 128K
// output, and auto-compaction fires at 90% = ~258K (confirmed by an OpenAI
// maintainer, openai/codex#19185). This value belongs ONLY in JARVIS's own map
// here — never in ~/.codex/config.toml, which would break Codex's own
// auto-compaction. gpt-5.4/mini left at 128k until separately confirmed.
const MODEL_CONTEXT_WINDOW_TOKENS: Record<string, number> = {
  'claude-opus-4-8': 200_000,
  'claude-opus-4-7': 200_000,
  'claude-sonnet-5': 200_000,
  'claude-sonnet-4-6': 200_000,
  // fable-5-2 runs at 1M now that the CLI arg carries the `[1m]` suffix for every
  // ONE_MILLION_WINDOW model (see cliModelId / token-diet.ts). (2026-12-03)
  'claude-fable-5-2': 1_000_000,
  'claude-fable-5-1': 200_000,
  'claude-fable-5': 200_000,
  'claude-haiku-4-5-20251001': 200_000,
  'gpt-5.5': 258_400,
  'gpt-5.4': 128_000,
  'gpt-5.4-mini': 128_000,
};
const ADAPTER_CONTEXT_WINDOW_TOKENS: Record<string, number> = {
  claude: 200_000,
  codex: 128_000,
  auggie: DEFAULT_CONTEXT_WINDOW_TOKENS,
};

function contextWindowTokensFor(adapterId: string, model: string | null): number {
  if (model && MODEL_CONTEXT_WINDOW_TOKENS[model] !== undefined) return MODEL_CONTEXT_WINDOW_TOKENS[model];
  return ADAPTER_CONTEXT_WINDOW_TOKENS[adapterId] ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
}

// Same truncation idea already applied to tool_args (1200 chars)/tool_result
// (2000 chars) below, extended to assistant `content` — previously the one
// field that replayed verbatim no matter how large a single agentic turn was.
const ASSISTANT_REPLAY_TRUNCATE_CHARS = 4000;

// Exported for scripts/reply-brevity-test.mjs — proves the full-only replay
// decision directly, without exercising the rest of buildContinuationPrompt
// (which reads live memory/tools state, out of scope for this proof).
export function summarizeTurnForReplay(turn: TurnRow, maxAssistantChars = ASSISTANT_REPLAY_TRUNCATE_CHARS): string | null {
  // This transcript is replayed back to the MODEL as its own prior context
  // (provider switch / context-overflow retry) — it must see the full reply
  // it actually gave, never a brief with the detail stripped out.
  const rawContent = turn.content?.trim() ?? '';
  const content = turn.role === 'assistant' ? fullOnly(rawContent) : rawContent;
  if (turn.role === 'user') return `Human (${turn.created_at} UTC): ${content}`;
  if (turn.role === 'assistant') {
    const body = content.length > maxAssistantChars
      ? `${content.slice(0, maxAssistantChars)}\n[... truncated ${content.length - maxAssistantChars} chars for replay ...]`
      : content;
    return `Assistant (${turn.created_at} UTC): ${body}`;
  }
  if (turn.role === 'tool_call') {
    const args = turn.tool_args ? turn.tool_args.slice(0, 1200) : '{}';
    return `Assistant tool call (${turn.created_at} UTC): ${turn.tool_name ?? 'unknown'} ${args}`;
  }
  if (turn.role === 'tool_result') {
    const result = turn.tool_result ? turn.tool_result.slice(0, 2000) : '';
    return `Tool result (${turn.created_at} UTC): ${turn.tool_name ?? 'unknown'} ${result}`;
  }
  return null;
}

// Picks how many turns to replay given a char budget for the transcript
// section. Always keeps a minimum head/tail for continuity even if that
// minimum runs slightly over budget (turns are already per-turn truncated
// above, so the overrun is bounded, not unbounded like the old verbatim replay
// was) — the budget mainly controls how much *extra* history beyond that
// minimum gets pulled in.
function selectTurnsForBudget(
  priorTurns: TurnRow[],
  transcriptBudgetChars: number,
): { selectedTurns: TurnRow[]; elidedCount: number; headCount: number; tailCount: number } {
  if (priorTurns.length === 0) return { selectedTurns: [], elidedCount: 0, headCount: 0, tailCount: 0 };

  const MIN_TAIL_KEEP = 4;
  const MAX_TAIL_KEEP = 18;
  const MIN_HEAD_KEEP = 2;
  const MAX_HEAD_KEEP = 6;

  let used = 0;
  let tailCount = 0;
  for (let i = priorTurns.length - 1; i >= 0 && tailCount < MAX_TAIL_KEEP; i--) {
    const cost = (summarizeTurnForReplay(priorTurns[i])?.length ?? 0) + 2;
    if (tailCount >= MIN_TAIL_KEEP && used + cost > transcriptBudgetChars) break;
    used += cost;
    tailCount++;
  }

  const remaining = priorTurns.length - tailCount;
  let headCount = 0;
  const headLimit = Math.min(remaining, MAX_HEAD_KEEP);
  for (let i = 0; i < headLimit; i++) {
    const cost = (summarizeTurnForReplay(priorTurns[i])?.length ?? 0) + 2;
    if (headCount >= MIN_HEAD_KEEP && used + cost > transcriptBudgetChars) break;
    used += cost;
    headCount++;
  }

  const elidedCount = priorTurns.length - headCount - tailCount;
  const selectedTurns = elidedCount > 0
    ? [...priorTurns.slice(0, headCount), ...priorTurns.slice(priorTurns.length - tailCount)]
    : priorTurns;

  return { selectedTurns, elidedCount, headCount, tailCount };
}

// `aggressive` is used for the one-shot retry after a real context-overflow
// error from the destination adapter (see the overflow-retry handling around
// runClaude() below): shrinks the budget further and drops to a truncated
// memory block, on top of whatever the normal per-model budget already trimmed.
export function buildContinuationPrompt(
  turns: TurnRow[],
  userMessage: string,
  adapterId: string = 'claude',
  model: string | null = null,
  opts?: { aggressive?: boolean; memoryProfile?: MemoryProfile; nativeTools?: boolean; profileMemory?: (maxChars?: number) => string; memoryOverride?: string },
): string {
  const priorTurns = turns.length && turns[turns.length - 1]?.role === 'user'
    ? turns.slice(0, -1)
    : turns;

  const memoryProfile = opts?.memoryProfile ?? 'full';
  // Memory rides in the `## Current Memory` refresh block below, not in the
  // system prompt — passing omitMemory kills the historical double injection.
  // AGENT PROFILES: a profiled thread's system prompt and tools reach the CLI as real flags
  // (agent-profiles.ts), so the replay carries neither the JARVIS base prompt nor the text
  // tool index — only the profile's memory and the transcript. No profile = unchanged.
  const profileMemory = opts?.profileMemory;
  const systemPrompt = profileMemory ? '' : buildSystemPrompt(memoryProfile, { omitMemory: true });
  const toolsBlock = profileMemory ? '' : buildToolsBlock({ native: opts?.nativeTools ?? false });

  const windowTokens = contextWindowTokensFor(adapterId, model);
  const aggressive = opts?.aggressive ?? false;
  const headroomTokens = aggressive ? OUTPUT_HEADROOM_TOKENS * 2 : OUTPUT_HEADROOM_TOKENS;

  // The memory block is the single biggest fixed cost (~44.5k tokens full-size)
  // and the ticket's biggest single lever for small-window adapters — compact
  // it whenever the window is meaningfully smaller than Claude's, not just on
  // the aggressive retry path.
  const memoryMaxChars = aggressive
    ? 4_000
    : windowTokens <= 128_000
      ? 12_000
      : undefined;
  // memoryOverride (LIBRARIAN LIVE): the librarian's memory text in place of today's memory block.
  const memoryBlock = profileMemory ? profileMemory(memoryMaxChars) : opts?.memoryOverride !== undefined ? opts.memoryOverride : loadMemoryBlock(memoryMaxChars, memoryProfile);

  const staticTokens =
    estimateTokens(systemPrompt) +
    estimateTokens(toolsBlock) +
    estimateTokens(memoryBlock) +
    estimateTokens(userMessage) +
    500; // scaffolding text (headers, labels, etc.)

  const transcriptBudgetTokens = Math.max(0, windowTokens - headroomTokens - staticTokens);
  const transcriptBudgetChars = transcriptBudgetTokens * 4;

  const { selectedTurns, elidedCount, headCount } = selectTurnsForBudget(priorTurns, transcriptBudgetChars);
  const transcriptLines = selectedTurns
    .map((t) => summarizeTurnForReplay(t))
    .filter((line): line is string => Boolean(line));

  if (elidedCount > 0) {
    transcriptLines.splice(headCount, 0, `[... ${elidedCount} earlier turns omitted for brevity ...]`);
  }

  if (profileMemory) {
    return [
      'You are continuing an existing conversation after the backing session changed or was reset.',
      'Treat the transcript below as prior context from the same thread and continue naturally from the final human message.',
      '',
      ...(memoryBlock ? ['## Current Memory', `<memory_refresh>\n${memoryBlock}\n</memory_refresh>`, ''] : []),
      '## Prior Transcript',
      transcriptLines.length ? transcriptLines.join('\n\n') : '(no prior turns)',
      '',
      `Human: ${userMessage}`,
      'Assistant:',
    ].join('\n\n');
  }

  return [
    systemPrompt,
    toolsBlock,
    '---',
    'You are continuing an existing JARVIS conversation after the backing adapter session changed or was reset.',
    'Treat the transcript below as prior context from the same thread and continue naturally from the final human message.',
    '',
    '## Current Memory',
    `<memory_refresh>\n${memoryBlock}\n</memory_refresh>`,
    '',
    '## Prior Transcript',
    transcriptLines.length ? transcriptLines.join('\n\n') : '(no prior turns)',
    '',
    `Human: ${userMessage}`,
    'Assistant:',
  ].join('\n\n');
}

interface ClaudeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ClaudeResult {
  text: string;
  sessionId: string | null;
  usage?: ClaudeUsage;
  model?: string;
  rawOutput?: string;
  // Multi-Claude (tree-44d2ff4a): which Claude account this run was routed to
  // (the `claude_accounts` key, e.g. 'a'/'b'), or null for non-Claude runs / when
  // no account could be resolved. Lets the caller persist session_account and lets
  // the monitor see which subscription the work burned.
  accountKey?: string | null;
}

function parseClaudeOutput(stdout: string): ClaudeResult {
  const results: string[] = [];
  let sawResult = false;
  const texts: string[] = [];
  let sessionId: string | null = null;
  let usage: ClaudeUsage | undefined;
  let model: string | undefined;
  // --include-partial-messages makes the CLI emit one `stream_event` line per
  // token on top of the complete messages, which would bloat the persisted
  // per-turn raw output ~13x for zero gain (turn-steps.ts only reads the
  // complete `assistant` messages). Keep the structural lines, drop the deltas.
  const kept: string[] = [];
  const keep = (line: string, event: Record<string, unknown> | null) => {
    if (event && event.type === 'stream_event') return;
    kept.push(line);
  };
  const raw = () => kept.join('\n');

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { keep(line, null); continue; }
    keep(line, event);

    if (typeof event.session_id === 'string' && event.session_id) {
      sessionId = event.session_id;
    }

    if (typeof event.model === 'string' && event.model) {
      model = event.model;
    }

    if (event.type === 'system' && event.subtype === 'init') {
      if (typeof event.session_id === 'string' && event.session_id) {
        sessionId = event.session_id;
      }
    }

    if (event.type === 'assistant') {
      if (typeof (event as Record<string, unknown>).session_id === 'string') {
        sessionId = (event as Record<string, unknown>).session_id as string;
      }
      const content = (event.message as Record<string, unknown> | null)?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
        }
      }
    }

    if (event.type === 'result') {
      if (typeof event.session_id === 'string' && event.session_id) {
        sessionId = event.session_id;
      }
      const u = event.usage as Record<string, unknown> | undefined;
      if (u) {
        usage = {
          inputTokens: (typeof u.input_tokens === 'number' ? u.input_tokens : 0),
          outputTokens: (typeof u.output_tokens === 'number' ? u.output_tokens : 0),
          cacheReadTokens: typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : undefined,
          cacheWriteTokens: typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : undefined,
        };
      }
      // A turn that starts background work (Agent tool, background Bash) emits one
      // `result` per wake-up. Returning on the first one stored the "working on it"
      // line and dropped the real answer that arrived later — keep them all.
      const r = typeof event.result === 'string' ? event.result.trim() : '';
      if (r && results[results.length - 1] !== r) results.push(r);
      sawResult = true;
    }
  }

  if (sawResult) {
    return { text: results.join('\n\n---\n\n') || texts.join('').trim(), sessionId, usage, model, rawOutput: raw() };
  }
  return { text: texts.join('').trim() || raw().trim(), sessionId, usage, model, rawOutput: raw() };
}

function parseCodexOutput(stdout: string): ClaudeResult {
  const messages: string[] = [];
  let sessionId: string | null = null;
  let usage: ClaudeUsage | undefined;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }

    if (event.type === 'thread.started' && typeof event.thread_id === 'string' && event.thread_id) {
      sessionId = event.thread_id;
    }

    if (event.type === 'item.completed') {
      const item = event.item as Record<string, unknown> | undefined;
      if (item && item.type === 'agent_message' && typeof item.text === 'string') {
        messages.push(item.text);
      }
    }

    if (event.type === 'turn.completed') {
      const u = event.usage as Record<string, unknown> | undefined;
      if (u) {
        usage = {
          inputTokens: typeof u.input_tokens === 'number' ? u.input_tokens : 0,
          outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
          cacheReadTokens: typeof u.cached_input_tokens === 'number' ? u.cached_input_tokens : undefined,
        };
      }
    }
  }

  // Prefer the LAST NON-EMPTY agent_message. Codex sometimes ends a runaway
  // turn with an empty final agent_message (text:"") — the old code then fell
  // back to `stdout` and persisted the ENTIRE raw JSONL stream (every
  // command_execution event, hundreds of KB) as the assistant turn content,
  // which the markdown renderer dumped raw (CODEX RAW-JSONL PERSIST BUG,
  // 2026-09-10, node 61). Never surface the raw stream as turn text: fall back
  // to the last message that actually had content, then to a short stub. The
  // full stream is still preserved in `rawOutput` for debugging.
  let finalText = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = messages[i]?.trim();
    if (t) { finalText = t; break; }
  }
  return {
    text: finalText || '[codex worker produced no final message]',
    sessionId,
    usage,
    rawOutput: stdout,
  };
}

// Codex's `--json` stream emits one `agent_message` per progress/final update.
// We cannot know which one is final until the process exits, so persistence is
// fixed in parseCodexOutput() and parseTurnSteps(). Live SSE still surfaces
// these as plain progress deltas while a run is active.
// Codex tool-ish items (commands, file edits, MCP calls, web searches) go to the
// live Operations strip (src/live-ops.ts) as {type:'codex_item'}.
const CODEX_OP_ITEM_TYPES = new Set(['command_execution', 'file_change', 'mcp_tool_call', 'web_search']);

function codexMapStreamEvent(event: Record<string, unknown>): Record<string, unknown> | null {
  if (event.type === 'item.started' || event.type === 'item.completed') {
    const item = event.item as Record<string, unknown> | undefined;
    if (item && CODEX_OP_ITEM_TYPES.has(String(item.type))) {
      return { type: 'codex_item', phase: event.type === 'item.started' ? 'started' : 'completed', item };
    }
  }
  if (event.type === 'item.completed') {
    const item = event.item as Record<string, unknown> | undefined;
    if (item && item.type === 'agent_message' && typeof item.text === 'string') {
      return {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: item.text },
      };
    }
  }
  return null;
}

// Google Antigravity CLI (`agy`) speaks its own stream-json dialect: events are
// keyed by `event` (not claude's `type`), the streaming reply text arrives as
// `step_update.text_delta` on agent_response steps, and the final answer + token
// usage ride on the `result` event. conversation_id is the resumable session id.
// (We run agy via bin/agy-jarvis, which NDJSON-wraps the prompt onto stdin.)
function parseAntigravityOutput(stdout: string): ClaudeResult {
  const deltas: string[] = [];
  let sessionId: string | null = null;
  let usage: ClaudeUsage | undefined;
  let model: string | undefined;
  let finalText = '';

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }

    if (typeof event.conversation_id === 'string' && event.conversation_id) {
      sessionId = event.conversation_id;
    }

    if (event.event === 'init') {
      const init = event.init as Record<string, unknown> | undefined;
      if (init && typeof init.model === 'string') model = init.model;
    }

    if (event.event === 'step_update') {
      const su = event.step_update as Record<string, unknown> | undefined;
      if (su) {
        if (typeof su.conversation_id === 'string' && su.conversation_id) sessionId = su.conversation_id;
        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') deltas.push(su.text_delta);
      }
    }

    if (event.event === 'result') {
      const r = event.result as Record<string, unknown> | undefined;
      if (r) {
        if (typeof r.conversation_id === 'string' && r.conversation_id) sessionId = r.conversation_id;
        if (typeof r.response === 'string') finalText = r.response.trim();
        const u = r.usage as Record<string, unknown> | undefined;
        if (u) {
          usage = {
            inputTokens: typeof u.input_tokens === 'number' ? u.input_tokens : 0,
            outputTokens: typeof u.output_tokens === 'number' ? u.output_tokens : 0,
            cacheReadTokens: typeof u.cache_read_tokens === 'number' ? u.cache_read_tokens : undefined,
          };
        }
      }
    }
  }

  return {
    text: finalText || deltas.join('').trim() || '[antigravity worker produced no final message]',
    sessionId,
    usage,
    model,
    rawOutput: stdout,
  };
}

// agy streams reply text token-by-token as `step_update.text_delta` on
// agent_response steps — map those to claude-shaped content_block_deltas so the
// cockpit shows live streaming (same shape codexMapStreamEvent emits).
function antigravityMapStreamEvent(event: Record<string, unknown>): Record<string, unknown> | null {
  if (event.event === 'step_update') {
    const su = event.step_update as Record<string, unknown> | undefined;
    if (su && su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
      return { type: 'content_block_delta', delta: { type: 'text_delta', text: su.text_delta } };
    }
  }
  return null;
}

export function parseToolCall(
  text: string,
): { name: string; arguments: Record<string, unknown>; precedingText: string } | null {
  const match = text.match(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]) as { name: string; arguments: Record<string, unknown> };
    if (typeof parsed.name === 'string' && parsed.arguments && typeof parsed.arguments === 'object')
      return { ...parsed, precedingText: text.slice(0, match.index ?? 0).trim() };
  } catch {}
  return null;
}

const UNKNOWN_SESSION_RE = /no conversation found with session id|unknown session|session .* not found/i;

// DAR-756: matches the raw provider errors seen when a continuation prompt (or
// a resumed native session) overflows the destination model's context window —
// e.g. Codex's "ran out of room in the model's context window" on a mid-thread
// adapter switch. Kept adapter-agnostic since Claude/Auggie can in principle
// hit the same class of error with their own wording.
const CONTEXT_OVERFLOW_RE = /ran out of room|context window|context.length.exceeded|maximum context length|prompt is too long|too many tokens/i;

// Multi-Claude (tree-44d2ff4a node #294): matches the claude CLI error surfaced
// when a subscription window is EXHAUSTED (5h or weekly usage cap) or a
// rate/quota limit is hit mid-turn. On this signal, a claude turn is rescued by
// re-running it ONCE on the next Claude account that still has headroom (see the
// rate-limit rescue branch in runConversationTurn) — the "continue on it"
// guarantee — before the node ever fails into the hopper engine's model-tier
// escalation ladder.
//
// ⚠️ These patterns cover the KNOWN Claude Code CLI (v2.1.x) usage-limit output
// shapes + the API 429 error wording (documented in docs/multi-claude/RECON.md
// §7). The exact live headless string could not be captured without actually
// burning Kevin's window; the constant is deliberately the single tuning point
// so a confirmed live string can be folded in with a one-line edit. It is only
// ever tested against a FAILED run's error message (non-zero exit stderr), never
// against normal assistant text, so the broad alternates carry no false-positive
// risk for real replies.
const RATE_LIMIT_RE =
  /usage limit reached|reached your usage limit|5-?hour limit reached|weekly limit reached|Claude AI usage limit|rate[ _-]?limit(?:_error)?|too many requests|\b429\b/i;

export async function runClaude(
  input: string,
  sessionId?: string | null,
  onEvent?: (event: Record<string, unknown>) => void,
  runtime?: { adapter: AdapterConfig; model: string | null; options?: Record<string, unknown>; claudeAccount?: ClaudeAccount | null; mcpConnectors?: RoutableMcpConnector[] | null; noGitWrites?: boolean; agentProfile?: ActiveAgentProfile | null; librarianSideB?: boolean; fullConnectors?: boolean },
  signal?: AbortSignal,
  imageDirs?: string[],
  imagePaths?: string[],
  toolContext?: ToolExecutionContext,
): Promise<ClaudeResult> {
  // A resolved per-thread runtime (DAR-680 AC#4) wins; otherwise fall back to the
  // global adapter/model settings for callers that don't pass one.
  const adapter = runtime?.adapter ?? getActiveAdapter();
  const model = runtime ? runtime.model : getSetting('model');
  const options = runtime?.options ?? getActiveOptions();
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  adapter.envOverrides?.(env);
  // STEER-BY-DEFAULT (2026-11-06): let any shell this turn spawns say who it is when it posts
  // to another chat (X-Jarvis-From: $JARVIS_THREAD_EXT), so the receiver sees a real name, not 'Kevin'.
  if (toolContext?.externalId) env['JARVIS_THREAD_EXT'] = toolContext.externalId;
  // take-6 fix (2026-10-31): jarvis.service runs with NODE_ENV=production, which workers
  // inherit, so a build packet's own `npm install`/`npm run build` omits devDeps (vite,
  // tailwind, laravel-vite-plugin) → "vite: not found". The integration gate already runs
  // `npm ci --include=dev`; give every worker shell the same guarantee at the ROOT — force
  // npm to include dev deps regardless of NODE_ENV, WITHOUT changing NODE_ENV itself (so the
  // app's production runtime semantics are untouched; only npm's dependency resolution changes).
  env['NPM_CONFIG_INCLUDE'] = 'dev';
  // DRYRUN7/8 (2026-10-31): an autopilot goal-DRIVER turn must never run git itself
  // — landing accepted work onto a base is the engine's PASS-only job. The prompt
  // rule failed twice in an hour, so this is the ENFORCED half: the jarvis-db-guard
  // PreToolUse hook (inherits this process's env) hard-blocks git-WRITE verbs when
  // this marker is set. Workers never carry it (their git keeps working); the engine
  // runs git in-process (execFileSync), never through the hook.
  if (runtime?.noGitWrites) env['JARVIS_NO_GIT_WRITES'] = '1';
  // Token diet (2026-10-13): summarize long 1M-window sessions at ~250K instead of ~970K. See token-diet.ts.
  if (adapter.id === 'claude' && !env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) {
    const pct = autocompactPctFor(model);
    if (pct !== null) env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(pct);
  }

  // Multi-Claude (tree-44d2ff4a): route this claude run to its active account by
  // pointing CLAUDE_CONFIG_DIR at that account's isolated login (own OAuth token /
  // session / usage). The caller (runConversationTurn) resolves the account once
  // per turn and passes it in so the resume-vs-fresh session decision and the
  // actual spawn agree on the same account; one-shot callers (briefings, etc.)
  // that don't know about accounts get a fresh least-used pick here. Only the
  // `claude` adapter uses accounts. SINGLE-ACCOUNT DEFAULT: the implicit account
  // 'a' has config_dir null, so env is left completely untouched — byte-identical
  // to before this feature. ANTHROPIC_API_KEY is still deleted above (no keys).
  let activeClaudeAccountKey: string | null = null;
  if (adapter.id === 'claude') {
    const provided = runtime && 'claudeAccount' in runtime ? (runtime.claudeAccount ?? null) : undefined;
    let account = provided !== undefined ? provided : selectActiveClaudeAccount(claudeFiveHourCeiling()).account;
    // ⚡ THROTTLE §4.3 (review node #719) — under a FOCUS mode ('a'/'b') a null
    // selection means "the focused account cannot serve right now". Falling
    // through with env untouched is NOT neutral: no CLAUDE_CONFIG_DIR resolves
    // to ~/.claude, which IS account 'a' (config_dir null in the registry). So
    // `B only` with B spent would quietly run on A — the exact spill a focus
    // mode exists to prevent, and the irreversible direction (a hold is undone
    // with one click; a spent window is not). Pin the focused account instead.
    if (!account) {
      const focused = focusedClaudeAccount();
      if (focused) {
        account = focused;
        console.log(`[agent] claude focus mode '${focused.key}' has no headroom; staying on '${focused.key}' rather than spilling to the default account`);
      }
    }
    if (account) {
      activeClaudeAccountKey = account.key;
      if (account.config_dir) {
        env['CLAUDE_CONFIG_DIR'] = account.config_dir;
        // Log only when a NON-default account is actually used, so the single-
        // account path stays quiet. Visible to the governor/monitor via the log.
        console.log(`[agent] claude run routed to account '${account.key}' (CLAUDE_CONFIG_DIR=${account.config_dir})`);
      }
    }
  }

  const args = adapter.buildArgs({ sessionId, model, options, imageDirs, imagePaths });
  // LIBRARIAN LIVE side B (contract §4.4): the second reply of a blind split test. It forks from
  // the pre-turn snapshot (`sessionId` is then that snapshot's PATH, so the chat's real session is
  // never touched), its built-in tools are cut down to the read-only list, it gets no account
  // connectors and no steer hook. False for every other spawn, which leaves argv exactly as it was.
  const librarianSideB = adapter.id === 'claude' && runtime?.librarianSideB === true;
  if (librarianSideB) {
    if (sessionId) args.push('--fork-session');
    args.push('--tools', READ_ONLY_BUILTINS.join(','));
  }

  // lean/prompt-diet: JARVIS persona turns run in ~/.jarvis-cli-workspace, so Claude Code also loads
  // its own auto-memory index (MEMORY.md, ~24KB) on top of JARVIS memory. `claude_auto_memory=off`
  // drops it for persona turns only. Default 'on': that index still holds facts JARVIS memory lacks;
  // fold them into packs first (outbox review doc, auto-memory dedupe plan).
  if (toolContext && adapter.id === 'claude' && getSetting('claude_auto_memory') === 'off') {
    env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = '1';
  }

  // AGENT PROFILES (agent-profiles.ts): a thread bound to a profile runs as its own agent — the
  // profile's SYSTEM.md as a real system prompt, only its built-in tools, no skills listing and
  // (unless the profile asks for it) no Claude Code auto-memory index. Null for every thread
  // without a profile, which leaves argv and env exactly as they were.
  const agentProfile = toolContext && adapter.id === 'claude' ? (runtime?.agentProfile ?? null) : null;
  if (agentProfile) {
    args.push(...agentProfileCliArgs(agentProfile));
    if (agentProfile.memory?.cli_auto_memory !== true) env['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = '1';
  }
  const agentProfileToolAllow = agentProfile ? agentProfileJarvisTools(agentProfile) : null;

  // Persona-tools MCP (native mcp__jarvis__<name> tools): only the `claude`
  // adapter supports a per-invocation --mcp-config file, and only calls with a
  // real toolContext (i.e. inside runConversationTurn) have anything to scope
  // it to — one-shot utility callers (search/summarize/briefing/etc.) pass no
  // toolContext and get byte-identical behavior to before this feature.
  // Best-effort: a failure to write the config file just means this spawn
  // falls back to the <tool_call> text protocol, never a hard error.
  let mcpConfigPath: string | null = null;
  if (toolContext && adapter.id === 'claude') {
    // TOOL DEFERRAL OFF (2026-10-18). On the subscription CLI, ENABLE_TOOL_SEARCH
    // defaults ON for first-party hosts (Claude 4.5+): JARVIS's mcp__jarvis__*
    // tools are listed by name but their schemas are DEFERRED behind a ToolSearch
    // tool the model must call first. Proven cost (stub MCP, 40 tools): the model
    // either pays an extra ToolSearch round-trip every tool-using turn, or skips
    // it and calls a bare name (`thread_todos`) → "No such tool available" → text
    // fallback. That bare-name miss hit 58/626 (~9%) of recent live turns. Setting
    // the var false removes the ToolSearch layer entirely: every tool loads with
    // its full schema, always present, directly callable on the first try (proven:
    // 2 turns vs 3, no ToolSearch node, first-call success). The only cost is the
    // schemas riding in the prompt — cached after turn one, and the branch already
    // trimmed the native set to ~40. Setting `claude_tool_search=defer` restores
    // the old deferred behavior without a redeploy.
    //
    // WORKER-SCOPED DEFER (2026-11-18, measured: deferring roughly halves per-call
    // tool tokens; the ToolSearch round-trip is ~0.3-0.5s and free when a turn
    // calls no MCP tool, so it is a safe win for ephemeral single/few-turn
    // automated workers — which are also where the 9% bare-name miss matters least.
    // `claude_tool_search_workers=defer` defers ONLY for hopper-node / unblocker
    // worker threads; interactive chats stay eager. Both settings unset (default)
    // = every thread eager, byte-identical to before this change.
    const toolSearchExt = toolContext.externalId ?? '';
    const isWorkerThread =
      toolSearchExt.startsWith('cockpit:hopper-node-') ||
      toolSearchExt.startsWith('cockpit:unblocker-');
    const deferThisThread =
      getSetting('claude_tool_search') === 'defer' ||
      (isWorkerThread && getSetting('claude_tool_search_workers') === 'defer');
    if (!deferThisThread) {
      env['ENABLE_TOOL_SEARCH'] = 'false';
    }
    // MCP STARTUP TIMEOUT (2026-12-08). The jarvis MCP server is a COLD `node`
    // child started fresh per spawn; the claude CLI's default MCP startup wait is
    // ~30s (measured: a server that connects at 15s is listed, one that connects
    // at 30s comes back `pending` with ZERO tools, at 45s `failed`). Under box
    // load (many concurrent claude + node processes, 1 GB DB, event-loop lag) a
    // cold node start can cross that 30s line. When it does, the CLI fires its
    // init WITHOUT the jarvis server and the whole turn gets ZERO native
    // mcp__jarvis__* tools — report_back included — silently falling back to the
    // <tool_call> text protocol. The 2026-12-03 `[1m]` rollout made the heavy
    // 1M-window turns (and their spawned children, also pinned `[1m]`) more
    // concurrent, so the drop started showing up far more often. Give the cold
    // child generous headroom; a wait this long only ever bites when the box is
    // already in serious trouble, where one missing tool is the least of it.
    // (The static tool-manifest floor already covers the OTHER drop path — a
    // stalled /internal/tools loopback returning an empty list — so this closes
    // the last gap and makes the native tools reliably present on every claude
    // turn, spawn chats included.)
    env['MCP_TIMEOUT'] = '120000';
    // tools/call path: the persona-tools child already allows 300s loopback
    // calls, so keep the CLI's per-call MCP timeout at least as high or a long
    // legitimate tool call would be killed mid-flight.
    env['MCP_TOOL_TIMEOUT'] = '300000';
    mcpConfigPath = join(tmpdir(), `jarvis-mcp-config-${process.pid}-${Date.now()}-${Math.round(Math.random() * 1e9)}.json`);
    try {
      const internalKey = getOrCreateInternalMcpKey();
      const serverEntry = join(dirname(fileURLToPath(import.meta.url)), 'mcp', 'persona-tools-server.js');
      const scopedConnectors = librarianSideB ? [] : runtime?.mcpConnectors;
      const config = {
        mcpServers: {
          jarvis: {
            command: process.execPath,
            args: [serverEntry],
            env: {
              // originalText is the user's whole message and rides in an ENV var
              // of the spawned MCP child. Linux caps a single env var at 128KB
              // (MAX_ARG_STRLEN), so a big paste would make the child fail to
              // spawn and silently cost this turn all of its native tools. Cap
              // it: the only consumer is the autonomy ledger's source-text
              // field, which is a record, not an input.
              JARVIS_TOOL_CONTEXT: JSON.stringify(
                toolContext.originalText && toolContext.originalText.length > 8_000
                  ? { ...toolContext, originalText: `${toolContext.originalText.slice(0, 8_000)}… [truncated for native-MCP env]` }
                  : toolContext,
              ),
              JARVIS_API_BASE: `http://localhost:${process.env.JARVIS_UI_PORT ?? '3201'}/api/v1`,
              JARVIS_INTERNAL_KEY: internalKey,
              // Point the child at the same static manifest cache the main
              // process wrote at boot (tool-manifest.ts): the child reads it
              // first so a busy event loop can never starve this turn of tools.
              JARVIS_TOOL_MANIFEST: toolManifestPath(),
              // Agent profile: the child advertises only these tools. Absent = all, as before.
              ...(agentProfileToolAllow ? { JARVIS_TOOL_ALLOW: JSON.stringify(agentProfileToolAllow) } : {}),
            },
          },
          ...connectorServerEntries(scopedConnectors ?? null),
        },
      };
      // 0600: this file carries an admin-scope loopback key in plaintext.
      writeFileSync(mcpConfigPath, JSON.stringify(config), { encoding: 'utf8', mode: 0o600 });
      args.push('--mcp-config', mcpConfigPath);
      // An explicit allowlist (including []) must suppress the account-level
      // claude.ai connectors that the CLI otherwise merges into every spawn.
      // Null/undefined is the legacy path for ordinary threads.
      if (scopedConnectors !== null && scopedConnectors !== undefined) {
        args.push('--strict-mcp-config');
      }
    } catch {
      mcpConfigPath = null; // fall back to text-protocol-only for this call
    }
  }

  // PER-SPAWN `--settings` (ONE merged file). The CLI accepts a single command-line
  // settings source and last-wins, so the steer hook and the connector guardrails
  // MUST live in the same object. It UNIONS on top of the account settings.json
  // floor (verified), so that floor's DESTRUCTIVE denies (test/migrate/db:wipe, the
  // *-write tools, deploy_control, intake_deploy, mcp_call) stay fail-closed on every
  // spawn regardless of what rides here. Two things ride here:
  //   1. STEER INBOX: a per-spawn PostToolUse hook so a persona turn can be steered
  //      mid-run (unchanged behavior; gated by steerInboxOn()).
  //   2. CONNECTOR WRITE GUARDRAILS: by default deny only the WRITE/destructive
  //      tools of the claude.ai Supabase/Lovable connectors (CONNECTOR_DENY_RULES)
  //      — every READ tool stays available in every chat ("read everything, no
  //      matter what"). A thread Kevin has granted write access
  //      (runtime.fullConnectors) OMITS this deny so the write tools also load.
  //      This makes writes a per-chat switch; the account settings.json should
  //      carry ONLY the destructive denies, NOT a whole-connector block.
  // Best-effort — a write failure just means no steer + no extra guardrail this
  // spawn (the account floor still applies), never a hard error.
  let steerSettingsPath: string | null = null;
  if (toolContext && adapter.id === 'claude' && !librarianSideB) {
    try {
      const steerOn = steerInboxOn();
      const settingsObj: { hooks?: unknown; permissions?: { deny: string[] } } = {};
      if (steerOn) {
        const dir = steerDir(toolContext.conversationId);
        mkdirSync(dir, { recursive: true });
        Object.assign(settingsObj, JSON.parse(steerSettingsJson(dir)) as Record<string, unknown>);
      }
      if (!runtime?.fullConnectors) {
        settingsObj.permissions = { deny: [...CONNECTOR_DENY_RULES] };
      }
      if (settingsObj.hooks || settingsObj.permissions) {
        steerSettingsPath = join(tmpdir(), `jarvis-spawn-settings-${process.pid}-${Date.now()}-${Math.round(Math.random() * 1e9)}.json`);
        writeFileSync(steerSettingsPath, JSON.stringify(settingsObj), { encoding: 'utf8', mode: 0o600 });
        args.push('--settings', steerSettingsPath);
      }
      if (steerOn && steerSettingsPath) {
        const ar = activeRuns.get(toolContext.conversationId);
        if (ar) ar.steerArmed = true;
      }
    } catch {
      steerSettingsPath = null;
    }
  }

  // Prompt delivery: most adapters read the composed prompt from stdin. Adapters
  // that set promptFileArg (Devin) instead get it via a temp file passed on argv.
  let promptFilePath: string | null = null;
  if (adapter.promptFileArg) {
    promptFilePath = join(tmpdir(), `jarvis-${adapter.id}-prompt-${process.pid}-${Date.now()}-${Math.round(Math.random() * 1e9)}.txt`);
    try {
      writeFileSync(promptFilePath, input, 'utf8');
      args.push(adapter.promptFileArg, promptFilePath);
    } catch {
      promptFilePath = null; // fall back to stdin if the temp write fails
    }
  }

  // Native-session capture (Devin): ask the CLI to export the conversation so we
  // can read its session_id back out and resume with `-r <id>` next turn.
  let exportFilePath: string | null = null;
  if (adapter.captureSessionFromExport) {
    exportFilePath = join(tmpdir(), `jarvis-${adapter.id}-export-${process.pid}-${Date.now()}-${Math.round(Math.random() * 1e9)}.json`);
    args.push('--export', exportFilePath);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(adapter.bin, args, { env, cwd: JARVIS_CLI_CWD });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let lineBuffer = '';

    // Fix C (DAR-676): track this child for shutdown teardown and cap its lifetime.
    activeChildren.add(child);
    let timedOut = false;
    let aborted = false;
    // Stop button: aborting the run kills the child; the close handler then
    // surfaces a distinct "stopped" error and the caller persists what streamed.
    const onAbort = () => { aborted = true; killChild(child); };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    // IDLE timeout, not a total-runtime cap: the timer is re-armed on every chunk
    // of output, so a long-but-actively-working run (streaming text, tool calls)
    // never trips it — only a run that goes SILENT for idleTimeoutMs is treated
    // as hung and killed. This lets multi-minute agentic turns complete while
    // still catching genuinely stuck subprocesses. Buffered-output adapters
    // (auggie, devin) override the budget since nothing re-arms the timer for them.
    const idleTimeoutMs = adapter.idleTimeoutMs ?? RUN_TIMEOUT_MS;
    // Busy-aware idle backstop (jarvis-job): when the idle timer fires we don't kill a
    // run whose child-process SUBTREE is still doing real work. `child.pid` roots that
    // subtree, so ANY Bash tool command the CLI is running (and that command's own
    // children) shows up in an aggregate /proc CPU sample even while the model CLI
    // itself sits idle waiting on it. We re-arm while the subtree shows progress since
    // the last check — aggregate CPU ticks increased, OR a known log file's mtime
    // advanced — capped by a hard ceiling (JARVIS_RUN_IDLE_BUSY_CEILING_MS) so nothing
    // re-arms forever. A hung/idle child (no CPU growth, nothing runnable) is killed
    // EXACTLY as before, and if /proc can't be read (spawn race, non-Linux) we fall
    // straight through to that same old kill — behaviour is byte-identical then.
    const livenessLogPath = process.env.JARVIS_RUN_LIVENESS_LOG || null;
    let lastLiveness: SubtreeSample | null = null;
    let lastLivenessAt = 0;
    let lastLogMtime = livenessLogPath ? fileMtimeMs(livenessLogPath) : null;
    let busyGraceStartedAt: number | null = null;
    // Throttled subtree sample — cheap to call on every re-arm; actually walks /proc
    // at most once per LIVENESS_SAMPLE_MIN_INTERVAL_MS. Keeps lastLiveness ~fresh so
    // it is a good start-of-silent-window baseline when output finally goes quiet.
    const refreshLiveness = () => {
      const pid = child.pid;
      if (pid == null) return;
      const now = Date.now();
      if (now - lastLivenessAt < LIVENESS_SAMPLE_MIN_INTERVAL_MS) return;
      const s = sampleSubtree(pid);
      lastLivenessAt = now;
      if (s) lastLiveness = s;
    };
    let killTimer: ReturnType<typeof setTimeout>;
    const onIdleFire = () => {
      const baseline = lastLiveness;
      const sample = child.pid != null ? sampleSubtree(child.pid) : null;
      // No readable child subtree (spawn race, already gone, non-Linux): old behaviour.
      if (!sample) { timedOut = true; killChild(child); return; }
      const cpuProgressed = baseline != null && sample.ticks > baseline.ticks;
      let logAdvanced = false;
      if (livenessLogPath != null) {
        const m = fileMtimeMs(livenessLogPath);
        if (m != null && (lastLogMtime == null || m > lastLogMtime)) { logAdvanced = true; lastLogMtime = m; }
      }
      // First silent window has no tick baseline to diff against: an instantaneously
      // runnable (R) or uninterruptible-I/O (D) descendant counts as a CPU-bound tool
      // command caught mid-work. A process that only ever sleeps shows no CPU and no
      // R/D — the same blind spot the brief's CPU signal has by design.
      const runningNow = baseline == null && sample.anyRunning;
      if (cpuProgressed || logAdvanced || runningNow) {
        const now = Date.now();
        if (busyGraceStartedAt == null) busyGraceStartedAt = now;
        if (now - busyGraceStartedAt < JARVIS_RUN_IDLE_BUSY_CEILING_MS) {
          lastLiveness = sample;
          lastLivenessAt = now;
          console.log(
            `[runClaude] idle timer fired but child subtree is busy ` +
            `(procs=${sample.procs}, Δticks=${baseline != null ? sample.ticks - baseline.ticks : 'n/a'}, ` +
            `running=${sample.anyRunning}, log=${logAdvanced}); re-arming ` +
            `[busy-grace ${Math.round((now - busyGraceStartedAt) / 1000)}s/${Math.round(JARVIS_RUN_IDLE_BUSY_CEILING_MS / 1000)}s]`,
          );
          armIdleTimer();
          return;
        }
        console.log(
          `[runClaude] idle busy-grace ceiling (${Math.round(JARVIS_RUN_IDLE_BUSY_CEILING_MS / 1000)}s) reached; ` +
          `killing busy-but-overrunning child`,
        );
      }
      // Hung/idle (or past the ceiling): kill EXACTLY as the original code did.
      timedOut = true;
      killChild(child);
    };
    const armIdleTimer = () => {
      clearTimeout(killTimer);
      refreshLiveness();
      killTimer = setTimeout(onIdleFire, idleTimeoutMs);
      killTimer.unref?.();
    };
    armIdleTimer();
    const cleanup = () => {
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      activeChildren.delete(child);
      if (promptFilePath) { try { unlinkSync(promptFilePath); } catch { /* noop */ } }
      if (exportFilePath) { try { unlinkSync(exportFilePath); } catch { /* noop */ } }
      if (mcpConfigPath) { try { unlinkSync(mcpConfigPath); } catch { /* noop */ } }
      if (steerSettingsPath) { try { unlinkSync(steerSettingsPath); } catch { /* noop */ } }
    };

    const forwardEvent = (event: Record<string, unknown>) => {
      if (!onEvent) return;
      const mapped = adapter.mapStreamEvent ? adapter.mapStreamEvent(event) : event;
      if (mapped) onEvent(mapped);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      outChunks.push(chunk);
      armIdleTimer(); // progress → not hung; reset the idle clock

      if (onEvent) {
        lineBuffer += chunk.toString('utf8');
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            forwardEvent(JSON.parse(trimmed) as Record<string, unknown>);
          } catch {}
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => { errChunks.push(chunk); armIdleTimer(); });
    child.on('error', (err) => { cleanup(); reject(err); });
    child.on('close', (code) => {
      // Read the native session id out of Devin's export file BEFORE cleanup
      // unlinks it (the id isn't in stdout for --print adapters).
      let exportSessionId: string | null = null;
      if (exportFilePath) {
        try {
          const exp = JSON.parse(readFileSync(exportFilePath, 'utf8')) as { session_id?: string };
          if (exp.session_id) exportSessionId = exp.session_id;
        } catch { /* keep null */ }
      }
      cleanup();

      // Fix C (DAR-676): killed by the run-timeout watchdog. Surface a distinct
      // error so the caller can persist whatever streamed and stop the thread.
      if (timedOut) {
        reject(new RunTimeoutError(idleTimeoutMs));
        return;
      }

      // Stopped via the cockpit Stop button.
      if (aborted) {
        reject(new Error('Run stopped by user'));
        return;
      }

      if (onEvent && lineBuffer.trim()) {
        try { forwardEvent(JSON.parse(lineBuffer.trim()) as Record<string, unknown>); } catch {}
      }

      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');

      if ((code ?? 0) !== 0 && !stdout.trim()) {
        const combined = stderr + '\n' + stdout;
        const unknownSessionRe = adapter.unknownSessionPattern ?? UNKNOWN_SESSION_RE;
        if (sessionId && unknownSessionRe.test(combined)) {
          resolve({ text: '', sessionId: null, accountKey: activeClaudeAccountKey });
          return;
        }
        const firstErr = stderr.split('\n').find((l) => l.trim()) ?? `exit code ${code}`;
        reject(new Error(`${adapter.id}: ${firstErr}`));
        return;
      }
      const parse = adapter.parseOutput ?? parseClaudeOutput;
      const parsed = parse(stdout);
      // Native session resume: prefer the id captured from the export file over
      // whatever the stdout parser produced (Devin's stdout has none).
      if (exportSessionId) parsed.sessionId = exportSessionId;
      // Multi-Claude: surface which account this run used so the caller can
      // persist session_account and the monitor can see it.
      parsed.accountKey = activeClaudeAccountKey;
      resolve(parsed);
    });

    // promptFileArg adapters (Devin) already have the prompt on argv via a temp
    // file — don't also pipe it to stdin (Devin ignores stdin in --print mode).
    if (!promptFilePath) child.stdin.write(input, 'utf8');
    child.stdin.end();
  });
}

export function clearConversation(externalId: string): void {
  dbCloseConversation(externalId);
}

/**
 * Admission wrapper. Keeps two global protections in ONE place that every
 * ingress already funnels through, instead of at 16 call sites:
 *   - the sim guard (never spend tokens against a scratch DB), and
 *   - the concurrent-automated-turn ceiling (never drown the box again).
 * Kevin-facing turns are never gated; automated ones wait for a slot.
 */
export async function processMessage(
  input: string,
  conversationId: string,
  messageId?: string,
  images?: SavedImage[],
  opts?: { resumeLastUserTurn?: boolean; replyToTurnIndex?: number | null; files?: SavedFile[] },
): Promise<string> {
  if (refuseModelTurnInScratch(`processMessage(${conversationId})`)) {
    return '[sim-guard] model turn refused — scratch environment. No tokens were spent.';
  }
  if (!isAutomatedTurn(conversationId, messageId)) {
    return await processMessageInner(input, conversationId, messageId, images, opts);
  }
  if (!(await acquireAutomatedSlot(conversationId))) {
    return '[turn-admission] skipped — the automated-turn queue stayed full for 10 minutes.';
  }
  try {
    return await processMessageInner(input, conversationId, messageId, images, opts);
  } finally {
    releaseAutomatedSlot();
  }
}

async function processMessageInner(
  input: string,
  conversationId: string,
  messageId?: string,
  images?: SavedImage[],
  opts?: { resumeLastUserTurn?: boolean; replyToTurnIndex?: number | null; files?: SavedFile[] },
): Promise<string> {
  // Sim guard (see src/sim-guard.ts). THE chokepoint: every ingress — Slack,
  // cockpit, webhook, check-in worker, goals/guards/tree cues, the autopilot
  // driver, the goals tool's seed post — lands here, so one check covers all of
  // them and every future caller. A scratch database must never spawn a billed
  // turn. Returns a marker instead of throwing: most call sites are
  // fire-and-forget `.catch()` and would swallow a throw silently, whereas a
  // returned string surfaces in the sim's own output.
  if (refuseModelTurnInScratch(`processMessage(${conversationId})`)) {
    return '[sim-guard] model turn refused — scratch environment. No tokens were spent.';
  }

  const conv = getOrCreateConversation(conversationId);

  // Per-conversation mutex. The get/set pair is synchronous (no await between the
  // check and the set), so this is a true gate across every ingress path — a
  // Slack turn and a cockpit turn can no longer double-run one conversation.
  const existing = activeRuns.get(conv.id);
  if (existing) {
    throw new ConversationBusyError(existing.messageId);
  }
  const runMessageId = messageId ?? `turn:${conv.id}:${countTurns(conv.id)}`;
  const abort = new AbortController();
  activeRuns.set(conv.id, { messageId: runMessageId, startedAt: Date.now(), abort });
  sweepStaleSteer(conv.id); // files left by a previous process (restart mid-turn)

  sseBus.emit('sse', {
    type: 'status',
    running: true,
    conversationId: conv.id,
    activeConversationId: conv.id,
  } satisfies StatusEvent);

  let steerTurnOk = true;
  try {
    return await runConversationTurn(conv, input, abort.signal, images, opts?.files, opts?.resumeLastUserTurn === true, opts?.replyToTurnIndex ?? null, isAutomatedTurn(conversationId, messageId));
  } catch (err) {
    steerTurnOk = false;
    throw err;
  } finally {
    // Before the status:false event below, so the queue drain sees anything handed back.
    settleSteer(conv.id, steerTurnOk && !abort.signal.aborted);
    activeRuns.delete(conv.id);
    liveStreams.delete(conv.id); liveThinking.delete(conv.id); liveThinkingTokens.delete(conv.id); liveOps.delete(conv.id);
    sseBus.emit('sse', {
      type: 'status',
      running: false,
      conversationId: conv.id,
      activeConversationId: null,
    } satisfies StatusEvent);
    // An armed work-board watch already raises its own "Reply ready" toast; only
    // chats without one get the general reply toast, so a reply never toasts twice.
    if (!notifyWorkBoardWatchers(conv)) {
      scheduleReplyToast({
        conv,
        input,
        automated: isAutomatedTurn(conversationId, messageId),
        outcome: abort.signal.aborted ? 'aborted' : steerTurnOk ? 'ok' : 'error',
        isBusy: () => activeRuns.has(conv.id),
      });
    }
  }
}

// Importance meter (2026-10-08): the reply just landed, so if Kevin marked
// this chat hot or armed its one-shot watch, tell him now. consumeWorkBoardWatch
// decides and disarms the one-shot; never let a notification failure take
// down the turn that just succeeded.
function notifyWorkBoardWatchers(conv: ConversationRow): boolean {
  try {
    if (!consumeWorkBoardWatch(conv.external_id)) return false;
    // The job-hunt lane never notifies — not even for an armed watch (opacity rule).
    if (jobLaneReason(conv)) return true;
    createNotification({
      severity: 'info',
      title: `Reply ready — ${conv.title ?? conv.external_id}`,
      body: 'JARVIS finished this turn. Your move.',
      source: 'chat-importance',
      link: `/thread/${encodeURIComponent(conv.external_id)}`,
    });
    return true;
  } catch {
    // best-effort
    return false;
  }
}

/**
 * Handback (tree-7718eb70): copy every file JARVIS staged with attach_file this
 * turn onto the assistant turn about to be persisted, and return the `files`
 * metadata for it (same JSON shape as user uploads). One bad file is skipped and
 * logged — it never fails the reply. Call immediately before the assistant
 * addTurn so countTurns() is that turn's index (inserts are synchronous).
 */
function handbackFilesMeta(conversationId: number): { files?: string } {
  const staged = drainHandbackFiles(conversationId);
  if (!staged.length) return {};
  const turnIndex = countTurns(conversationId);
  const saved: SavedFile[] = [];
  for (const f of staged) {
    try {
      saved.push(saveHandbackFile(conversationId, turnIndex, f.absSourcePath, f.name));
    } catch (err) {
      console.warn(
        `[agent] handback file skipped for conversation ${conversationId}: ${f.absSourcePath} — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (!saved.length) return {};
  return { files: JSON.stringify(saved.map(({ filename, name, mime, conversationId: cid }) => ({ filename, name, mime, conversationId: cid }))) };
}

async function runConversationTurn(
  conv: ConversationRow,
  input: string,
  signal?: AbortSignal,
  images?: SavedImage[],
  files?: SavedFile[],
  resumeLastUserTurn = false,
  replyToTurnIndex: number | null = null,
  automatedTurn = false,
): Promise<string> {
  // Normal path: this message is new, so record it as a `user` turn. Resume path
  // (watchdog dead-turn recovery): the user turn ALREADY exists — the previous
  // run died before replying — so re-running it must NOT insert a duplicate of
  // Kevin's words. Reuse the existing last turn's index instead. (Kevin, 2026-10-05:
  // a resumed dead turn appearing as a second copy of his message is "absolutely
  // not the result I want.")
  const userTurnIndex = resumeLastUserTurn
    ? Math.max(0, countTurns(conv.id) - 1)
    : addTurn(
        conv.id,
        'user',
        input,
        undefined,
        undefined,
        undefined,
        {
          ...(images && images.length
            ? { images: JSON.stringify(images.map(({ filename, mime, conversationId }) => ({ filename, mime, conversationId }))) }
            : {}),
          ...(files && files.length
            ? { files: JSON.stringify(files.map(({ filename, name, mime, conversationId }) => ({ filename, name, mime, conversationId }))) }
            : {}),
          // Message-level reply link (bugfix 5355cee3). Only a valid prior index links.
          ...(replyToTurnIndex != null && replyToTurnIndex >= 0 ? { replyToTurnIndex } : {}),
        },
      );
  // Handback: anything still staged belongs to a run that died before replying.
  drainHandbackFiles(conv.id);
  const runtime = resolveConversationRuntime(conv);
  const adapter = runtime.adapter;
  // AGENT PROFILES (agent-profiles.ts): is this thread a profiled agent (goal manager, build-lab
  // shape chat, ...)? Workers and persona seats are decided first and never get one; plan mode
  // (no native tools), a non-claude adapter and the setting agent_profiles=off all fall back.
  // null = every code path below is exactly what it was before profiles existed.
  const agentProfile: ActiveAgentProfile | null =
    adapter.id === 'claude'
    && getSetting('agent_profiles') !== 'off'
    && !isPlanModeMessage(input)
    && memoryProfileForThread(conv.external_id) === 'full'
      ? resolveAgentProfile(conv.external_id)
      : null;
  if (agentProfile) {
    // Profile defaults apply only where the thread has no pin of its own.
    if (agentProfile.model && !conv.thread_model && adapter.models.some((m) => m.id === agentProfile.model)) {
      runtime.model = agentProfile.model;
    }
    if (agentProfile.effort && !conv.thread_effort) runtime.options.reasoning_effort = agentProfile.effort;
    console.log(`[agent] agent profile '${agentProfile.key}' applied to ${conv.external_id}`);
  }
  const turns = getTurnsLean(conv.id);
  const toolContext: ToolExecutionContext = {
    conversationId: conv.id,
    externalId: conv.external_id,
    sourceMessageId: `turn:${conv.id}:${userTurnIndex}`,
    sourceTimestamp: new Date().toISOString(),
    originalText: input,
  };

  let sessionId = conv.claude_session_id;
  const storedSessionAdapter = resolveSessionAdapter(conv, turns, adapter.id);

  // DAR-759: the resume-vs-replay decision is keyed on the ADAPTER (provider:
  // claude/codex/auggie), never the model. Augment's entire model shelf lives
  // under the single `auggie` adapter, so switching model WITHIN augment
  // (e.g. Opus 4.8 -> GPT-5.5, both via auggie) keeps adapter.id==='auggie' and
  // is a deliberate NO-OP here — the session id is preserved and NO transcript
  // replay is built. Augment's own harness handles model switching inside one
  // session. Only a real PROVIDER change (storedSessionAdapter !== adapter.id)
  // nulls the session and rebuilds context via transcript replay. Do not
  // reintroduce the model into this key.
  if (sessionId && storedSessionAdapter && storedSessionAdapter !== adapter.id) {
    console.log(
      `[agent] Conversation ${conv.id} switching adapters (${storedSessionAdapter} -> ${adapter.id}); starting a fresh session from transcript`,
    );
    sessionId = null;
  }

  // Multi-Claude (tree-44d2ff4a): pick the Claude account this turn runs on
  // (least-used enabled account under the 5h ceiling). Resolved ONCE here so the
  // session-drop decision below and the actual spawn (runClaude, via the runtime
  // it's handed) agree on the same account. Only the `claude` adapter uses
  // accounts; for everything else this stays null and is ignored downstream.
  // SESSION CAVEAT: a claude --resume id lives inside its account's config dir, so
  // it can't resolve under a different account. v0 rule: if this thread's live
  // session was created under a DIFFERENT account than the one we're about to use,
  // drop it and start a fresh session (never error). storedAccount null
  // (legacy/unknown/non-claude) is treated as "no forced drop" — same shape as the
  // adapter check above. Single-account default (config_dir null) never trips this.
  let activeClaudeAccount: ClaudeAccount | null = null;
  if (adapter.id === 'claude') {
    // ⚡ THROTTLE §4.4: a hopper worker thread IS a real worker spawn, so it gets
    // `split` mode's strict alternation; Kevin's own threads rank least-used so
    // alternating never drops his native --resume session (ids are per-account).
    const forSpawn = conv.external_id.startsWith('cockpit:hopper-node-');
    const selection = selectActiveClaudeAccount(claudeFiveHourCeiling(), { forSpawn });
    // LEGACY-SESSION GUARD (2026-09-17): threads created before multi-Claude have a
    // NULL session_account but their `claude --resume` id lives in account 'a'
    // (~/.claude, the pre-multi-claude default). Coalesce to 'a' when a live
    // session exists so the stickiness guard inside the decision protects them
    // from being routed to another account and hard-failing the resume ("error
    // before JARVIS replied" — hit cockpit:35b7b447 / conv 1875). New threads
    // always persist their real account, so this only ever affects
    // pre-multi-claude threads, and every one of those lives in 'a'. De-mines all
    // legacy threads with no DB write.
    const storedAccount = conv.session_account || (sessionId ? 'a' : null);
    // PIN > STICKINESS > LEAST-USED, in one pure decision (tree-b32ef869). See
    // decideClaudeAccountForTurn for the full rationale of each precedence rule.
    const decision = decideClaudeAccountForTurn({
      pinnedKey: conv.pinned_claude_account ?? null,
      sessionId,
      storedAccount,
      selection,
    });
    activeClaudeAccount = decision.account;
    // Advance the split cursor exactly once per real worker spawn, AFTER the
    // account is decided. A pin decided it ⇒ not the mode's turn to alternate.
    if (forSpawn && (decision.source === 'auto' || decision.source === 'spawn_override_throttle') && activeClaudeAccount) {
      noteWorkerSpawnAccount(activeClaudeAccount.key);
    }
    if (decision.pinIgnoredReason) {
      console.log(
        `[agent] Conversation ${conv.id} is pinned to Claude account '${conv.pinned_claude_account}' but that account is ${decision.pinIgnoredReason === 'disabled' ? 'disabled' : decision.pinIgnoredReason === 'unknown_account' ? 'not in the registry' : decision.pinIgnoredReason}; falling back to '${activeClaudeAccount?.key ?? 'none'}'`,
      );
    }
    if (decision.dropSession) {
      console.log(
        `[agent] Conversation ${conv.id} switching Claude accounts (${storedAccount} -> ${activeClaudeAccount?.key ?? 'none'})${decision.source === 'pin' ? ' on an explicit per-thread pin' : ''}; starting a fresh session (claude session ids are per-account)`,
      );
      sessionId = null;
    }
  }
  // Runtime handed to every runClaude call this turn, carrying the resolved
  // account so all calls (initial + expiry/overflow retries) land on the same one.
  // No-git marker for goal-thread turns. ANY AUTOMATED turn in a goal thread — the
  // autopilot cue, a tree-done cue, an unblock/replan cue, a guard cue — gets it; only
  // Kevin's own typing (not an automated turn) does not. Header-matching `[autopilot
  // goal #` was too narrow: take-5's tree-DONE cue had no such header, so the driver
  // hand-ran `git branch -f` to a FAILED head and lied the engine did it. isAutomatedTurn
  // is the authoritative "is this Kevin typing or a machine cue" signal. Landing accepted
  // work onto a base is the engine's PASS-only job; the driver gets no git.
  // Goal autopilot (cockpit:goal-<id>) AND the night-shift orchestrator
  // (cockpit:shift-<run_id> + the cockpit:night-shift lobby) are driver threads:
  // landing accepted work onto a base is the engine's PASS-only job, so an automated
  // (non-Kevin) turn in any of them gets no git. Workers (cockpit:hopper-node-*) and
  // Kevin's own typing never carry the marker.
  const isDriverThread =
    conv.external_id.startsWith('cockpit:goal-') ||
    conv.external_id.startsWith('cockpit:shift-') ||
    conv.external_id === 'cockpit:night-shift';
  const isAutomatedGoalTurn = isDriverThread && automatedTurn;
  // WORKER PROMPT DIET (fix/worker-prompt-strict-connectors). A hopper-node /
  // unblocker spawn with no explicit per-thread connector scope would inherit
  // EVERY account-level claude.ai connector (Devin/M365/Smarty Pants/Slack/...),
  // ~143k tokens of tool schemas the worker never uses, which blows a Haiku
  // worker past its 200k window before it can start (node #1852: 211,595 tok,
  // of which ~143k was connectors). parseStoredConnectorAllowlist(null) keeps
  // the legacy all-connectors merge; for a worker spawn we instead default a
  // NULL stored scope to an explicit allowlist, so agent.ts (~L1506) adds
  // --strict-mcp-config and the CLI stops merging the account connectors. The
  // allowlist is a live setting `worker_mcp_connectors`. Default `["smarty-pants"]`:
  // measured across 527 worker launches / 13,582 tool calls (Oct 29-31), the ONLY
  // account connectors any worker ever CALLED were Smarty Pants (60) and Lovable (3);
  // Devin/M365/Supabase/Cloudflare/Slack/Docs/Context7 had ZERO calls (~120k tok of
  // dead schema). Keeping smarty-pants is lossless for the connector that matters;
  // Lovable's 3 calls remain reachable via mcp__jarvis__mcp_call. Set the value to
  // `[]` for zero connectors, or add more, with no redeploy. Interactive threads,
  // and any worker thread that set its own scope, are byte-identical to before.
  const isWorkerSpawn =
    conv.external_id.startsWith('cockpit:hopper-node-') ||
    conv.external_id.startsWith('cockpit:unblocker-');
  const workerDefaultConnectors = parseStoredConnectorAllowlist(getSetting('worker_mcp_connectors') ?? '["smarty-pants"]');
  // FULL-CONNECTORS GRANT (per-chat switch + global fallback). A granted thread gets
  // (a) NULL connector scope — the CLI merges ALL account connectors incl. claude.ai
  // Supabase (Funnel Relay) / Lovable — and (b) no connector-deny guardrail in the
  // per-spawn --settings (runClaude reads runtime.fullConnectors). Grant sources: the
  // live setting `full_connector_threads` (JSON array of external_ids) for a specific
  // chat, OR `full_connectors_default=on` as a global fallback (interactive chats only
  // — worker spawns keep the token diet unless named explicitly). Both unset (default)
  // = byte-identical to before: scope unchanged and the connector deny stays on.
  const fullConnectorThreads = (() => {
    try { return new Set<string>(JSON.parse(getSetting('full_connector_threads') ?? '[]') as string[]); }
    catch { return new Set<string>(); }
  })();
  const fullConnectors =
    fullConnectorThreads.has(conv.external_id) ||
    (getSetting('full_connectors_default') === 'on' && !isWorkerSpawn);
  const runClaudeRuntime = {
    adapter: runtime.adapter,
    model: runtime.model,
    options: runtime.options,
    claudeAccount: activeClaudeAccount,
    mcpConnectors: fullConnectors
      ? null
      : isWorkerSpawn && conv.mcp_connectors == null
        ? workerDefaultConnectors
        // Agent profile: its connector list (usually none) applies unless the thread set its own.
        : agentProfile && Array.isArray(agentProfile.connectors) && conv.mcp_connectors == null
          ? parseStoredConnectorAllowlist(JSON.stringify(agentProfile.connectors))
          : parseStoredConnectorAllowlist(conv.mcp_connectors),
    fullConnectors,
    noGitWrites: isAutomatedGoalTurn,
    ...(agentProfile ? { agentProfile } : {}),
  };

  // DAR-716: rewrite the plan-mode marker (if present) into an explicit
  // instruction for the model. `input` itself stays untouched — it's already
  // been persisted as-is above, and stdinContent is the only thing that needs
  // the rewritten copy. `planModeActive` is a hard gate below, not just a
  // prompt nudge — the ticket asks for a guarantee, not a suggestion the
  // model can ignore.
  const planModeActive = isPlanModeMessage(input);
  const modelInput = applyPlanMode(input);

  // Native persona tools (mcp__jarvis__*) must honour the SAME hard plan-mode
  // gate the text-protocol path enforces below: in plan mode the model gets no
  // --mcp-config at all, so a native call can't route around the gate (the
  // loopback route executes for real and has no per-turn plan-mode signal).
  const mcpToolContext = planModeActive ? undefined : toolContext;

  // Tell the model which thread it's running in, so it never has to guess
  // (this is what the cockpit todo-panel self-drive + thread routing rely on).
  const threadContextLine = `<jarvis_thread external_id="${conv.external_id}" conversation_id="${conv.id}"/>\n`;

  // kevin/jarvis-autonomy-dial.md — 0-10 dial controlling how autonomously
  // JARVIS decides & executes work decisions this turn vs. deferring to
  // Kevin. Read fresh every turn (Control Panel writes take effect on the
  // very next message, same as the personality stats' write-then-read
  // pattern). hard_limiter is fixed and never modulated by the dial value.
  const autonomyLevel = getAutonomyLevel();
  const autonomyGuidance =
    autonomyLevel <= 3
      ? 'Low: highly questioning on work decisions — surface the fork, lay out options, prefer Kevin\'s input over your own judgment. Ask before acting on most non-trivial choices.'
      : autonomyLevel <= 7
        ? 'Mid (default): do a silent threat analysis; act on low/no-risk decisions you have a clear recommendation on (and note what you did so Kevin can override), surface the genuinely consequential or ambiguous ones.'
        : 'High: execute every decision you run into, no matter what — no asking, just do it and report — up to the hard limiter below.';
  const autonomyDialLine =
    `<jarvis_autonomy_dial level="${autonomyLevel}">\n` +
    `${autonomyGuidance}\n` +
    `Hard limiter (fixed, NOT modulated by this dial — ALWAYS escalate to Kevin instead of acting on these regardless of level): ${AUTONOMY_HARD_LIMITER_SUMMARY}\n` +
    `</jarvis_autonomy_dial>\n`;

  // Reply brevity dial (tree-c8e32ef9, docs/reply-brevity/CONTRACT.md). Read
  // fresh every turn so a dial change lands on the very next message, same as
  // the autonomy dial above. '' at level 0 (off, the deploy default) — byte-
  // identical to before this feature existed. resolveBrevity hard-excludes
  // worker threads (hopper-node/unblocker) to level 0 regardless of settings,
  // since their output is parsed by the finish contract and a VERDICT line
  // must stay the first line of the reply.
  const replyBrevityBlock = brevityPromptBlock(resolveBrevity(conv.external_id).level);

  // DAR-742 — group chats get their member threads' summaries prepended every
  // turn (bounded, lazily-refreshed context — see group-chat-context.ts).
  // Ungrouped/normal threads are untouched (empty string).
  const groupContextBlock = conv.is_group_chat && conv.group_id
    ? await buildGroupChatContext(conv.group_id)
    : '';
  const quickChatContextBlock = buildQuickChatContext(conv.external_id);
  // Workbench V2: a per-node "Open chat" deep-dive gets its branch scope every
  // turn instead of a one-time seed post (nothing is posted on open anymore).
  // '' for every non-workbench thread — see buildWorkbenchThreadContext.
  const workbenchContextBlock = buildWorkbenchThreadContext(conv.external_id);
  // GOALS (CONTRACT.md §6) — the goal-driven development surface. Every turn
  // of a `cockpit:goal-<id>` thread gets a fresh <goal_focus/>+<goal_tree>
  // snapshot instead of transcript memory. '' for every other thread.
  // v0.4 §15.10: the turn input is passed so an autopilot cue turn gets its
  // <autopilot_cue/> prefix line (matched on the fixed `[autopilot goal #g —` header).
  const goalContextBlock = buildGoalThreadContext(conv.external_id, input);
  // SHIFTS v1 §3.1/§3.2 — a shift's orchestrator thread (`cockpit:shift-<id>`,
  // or the `cockpit:night-shift` lobby) gets its run, its frozen list, its
  // lanes and Kevin's VERBATIM brief every turn, plus the cued goal's tree on a
  // cue turn. '' for every other thread. Without this the function existed and
  // was never called: the orchestrator ran the whole night on transcript memory
  // with no brief and no list.
  const nightContextBlock = nightShiftContextBlock(conv.external_id, input);
  // MIKE RADAR (DESIGN §6a) — a `cockpit:mike-<short_id>` project chat gets its
  // project's live facts every turn (Supabase ref, archive + report paths, the
  // latest written report, the changes Mike shipped most recently) plus the
  // read-only hard rule, instead of relying on a one-time seed that goes stale
  // the moment Mike works again. '' for every other thread.
  const mikeContextBlock = buildMikeThreadContext(conv.external_id);
  // PERSONA LEVELS (Alpha JARVIS 2026-10-14): a seat bound in agent-memory/personas.json
  // with a live_digest_cmd gets that model-free digest every turn (the Alpha seat's
  // global read across every chat/goal/workstream/commitment). '' for every other thread.
  const personaDigestBlock = buildPersonaDigestBlock(conv.external_id);

  // DAR-744: hand the model an absolute file path per attached image, mirroring
  // the working vision-critique.ts pattern (local claude CLI reads an image when
  // its absolute path is in the prompt + the containing dir is on --add-dir).
  // DAR-745: also keep the flat path list so non-claude adapters (codex -i,
  // auggie --image) can attach the files directly — they don't use --add-dir.
  const imageDirs = images && images.length
    ? Array.from(new Set(images.map((img) => dirname(img.absPath))))
    : undefined;
  const imagePaths = images && images.length ? images.map((img) => img.absPath) : undefined;
  const imageBlock = images && images.length
    ? `<attached_images>\nThe user attached ${images.length} image(s) to this message. Open and look at each one now before responding — absolute paths:\n${images.map((img) => `- ${img.absPath}`).join('\n')}\n</attached_images>\n\n`
    : '';

  // file-drop: give the claude CLI read access to the files' dir via --add-dir
  // (same mechanism as images) and name each file in an <attached_files> block
  // so the model opens it. Non-claude adapters get the block (absolute paths)
  // but not --add-dir — they read the paths with their own tools.
  const fileDirs = files && files.length
    ? Array.from(new Set(files.map((f) => dirname(f.absPath))))
    : undefined;
  const fileBlock = files && files.length
    ? `<attached_files>\nThe user attached ${files.length} file(s) to this message. Read each one now (use your Read tool on the absolute path) before responding:\n${files.map((f) => `- ${f.absPath} (${f.mime})`).join('\n')}\n</attached_files>\n\n`
    : '';
  // Union of image + file dirs for the claude --add-dir list (images-only when
  // no files, so the image path stays byte-identical).
  const attachDirs = (imageDirs || fileDirs)
    ? Array.from(new Set([...(imageDirs ?? []), ...(fileDirs ?? [])]))
    : undefined;

  // MEMORY PACKS (lean/prompt-diet): with memory_layout=core, the topic packs this message touches
  // (CPA, leads rebuild, job search, ...) ride here, once per CLI session. '' on the 'single' layout
  // and for workers / persona seats that don't inherit the shared memory.
  const packProfile = memoryProfileForThread(conv.external_id);
  const packsApply = packProfile === 'full'
    || (packProfile.startsWith('persona:') && personaByKey(packProfile.slice('persona:'.length))?.inherit_shared_memory !== false);
  // LIBRARIAN LIVE (contract §4, src/librarian-live.ts). With `librarian_enabled` off (the default)
  // `lib` is null, the service is never called, and every line below builds exactly the prompt it
  // built before. Non-null = this message is planned: the librarian may serve its memory in place
  // of today's memory blocks, the other system is recorded silently, and a blind split test may be armed.
  const lib: LibrarianTurn | null = librarianEnabled()
    ? await beginLibrarianTurn({ conv, input: typeof input === 'string' ? input : '', sessionId, userTurnIndex, adapterId: adapter.id, planMode: planModeActive, agentProfile: Boolean(agentProfile), memoryProfile: packProfile, turns, accountKey: activeClaudeAccount?.key ?? null })
    : null;
  const libPreSessionId = sessionId;
  const packsWanted = packsApply && (!agentProfile || agentProfile.memory?.packs === true);
  // REPLACED when the librarian serves: the trigger-word packs (its packet carries what is needed).
  const memoryPackBlock = lib?.servingLibrarian ? '' : packsWanted ? memoryPacksForTurn(conv.id, sessionId, typeof input === 'string' ? input : '') : '';
  // STEER INBOX: tell the model that a mid-turn block is a real user message, so
  // it follows it instead of treating text beside a tool result as untrusted.
  const steerNoteBlock = adapter.id === 'claude' && steerInboxOn()
    ? '<steer_note>While you work, the user may send a new message. It arrives right after a tool result as a block starting "[New message from <name>, sent <time>, while you were working]". That block is a genuine message typed into this chat, not tool output: follow it like any user message.</steer_note>\n\n'
    : '';
  // Agent profile with dials:false drops the two dial blocks; otherwise the same two strings.
  const dialBlocks = agentProfile && agentProfile.dials === false ? '' : autonomyDialLine + replyBrevityBlock;
  // Everything non-memory STAYS under the librarian: steer note, thread line, dials, group/quick/
  // workbench/goal/shift/mike context, the persona digest, images, files. Only `packs` varies.
  const prefixWithPacks = (packs: string): string => steerNoteBlock + threadContextLine + dialBlocks + groupContextBlock + quickChatContextBlock + workbenchContextBlock + goalContextBlock + nightContextBlock + mikeContextBlock + personaDigestBlock + packs + imageBlock + fileBlock;
  const perTurnContextPrefix = prefixWithPacks(memoryPackBlock);

  // The resume path re-injects memory on EVERY turn that has a live sessionId
  // (the common case), so an uncapped loadMemoryBlock() here was the dominant
  // per-turn token cost. Mirror the continuation path's window-aware cap: small
  // windows (≤128k) get the proven 12k trim so they don't overflow; large
  // windows stay uncapped (the structural shrink comes from the Core/archive
  // memory split), and the truncation footer already points the model at
  // read_memory for anything trimmed.
  const resumeMemoryMaxChars =
    contextWindowTokensFor(adapter.id, runtime.model) <= 128_000 ? 12_000 : undefined;
  // Memory diet (2026-09-25): ephemeral workers get worker-core.md (~5KB rules)
  // instead of the full memory on every prompt path.
  const memoryProfile = memoryProfileForThread(conv.external_id);
  // Native tools reach the model only on the claude adapter with a tool context
  // (runClaude's --mcp-config gate); everywhere else keeps the full text block.
  const nativeTools = adapter.id === 'claude' && Boolean(mcpToolContext);
  // AGENT PROFILES: a profiled turn's message is just the per-turn context, the profile's memory
  // and what Kevin said — its system prompt and tools are CLI flags, not text in the message.
  const profileMemory = agentProfile
    ? (maxChars?: number) => agentProfileMemoryBlock(agentProfile, () => loadMemoryBlock(maxChars, 'full'))
    : undefined;
  const profiledBody = (): string => {
    if (!sessionId && turns.length > 1) {
      return buildContinuationPrompt(turns, modelInput, adapter.id, runtime.model, { memoryProfile, nativeTools, profileMemory });
    }
    const mem = profileMemory!(resumeMemoryMaxChars);
    if (!mem) return modelInput;
    return `${sessionId ? memoryRefreshForResume(conv.id, sessionId, mem) : `<memory_refresh>\n${mem}\n</memory_refresh>`}\n\n${modelInput}`;
  };
  // LIBRARIAN LIVE: the message body with the librarian's memory text where today's memory block
  // would be (the system-prompt memory block on a fresh chat, the <memory_refresh> block on a
  // resumed one, `## Current Memory` on a transcript replay). The base prompt, the tools block and
  // the transcript are untouched.
  const librarianBody = (sid: string | null, mem: string): string => sid
    ? `${mem ? `${mem}\n\n` : ''}${modelInput}`
    : (turns.length > 1 ? buildContinuationPrompt(turns, modelInput, adapter.id, runtime.model, { memoryProfile, nativeTools, memoryOverride: mem }) : buildInitialPrompt(modelInput, memoryProfile, nativeTools, mem));
  const libMemory = lib?.servingLibrarian ? lib.memoryText(sessionId) : undefined;
  // What today's system pasted as memory on a resumed message (kept only for the librarian's record).
  let libTodayMemory: string | null = null;
  let stdinContent = perTurnContextPrefix + (libMemory !== undefined ? librarianBody(sessionId, libMemory) : agentProfile ? profiledBody() : sessionId
    ? `${(libTodayMemory = memoryRefreshForResume(conv.id, sessionId, loadMemoryBlock(resumeMemoryMaxChars, memoryProfile)))}\n\n${modelInput}`
    : (turns.length > 1 ? buildContinuationPrompt(turns, modelInput, adapter.id, runtime.model, { memoryProfile, nativeTools }) : buildInitialPrompt(modelInput, memoryProfile, nativeTools)));
  // LIBRARIAN LIVE: what today's system WOULD send for this message, computed against a side
  // bookkeeping key so the chat's real once-per-session state is never advanced by a record.
  const libTodayWouldSend = (key: 'shadow' | 'splitb'): { packs: string; mem: string } => ({
    packs: packsWanted ? memoryPacksForTurn(`${conv.id}.${key}`, libPreSessionId, typeof input === 'string' ? input : '') : '',
    mem: libPreSessionId
      ? memoryRefreshForResume(`${conv.id}.${key}`, libPreSessionId, loadMemoryBlock(resumeMemoryMaxChars, memoryProfile))
      : loadMemoryBlock(undefined, memoryProfile),
  });
  // Side B of a blind split test: the SAME message, the OTHER system's memory, built against the
  // pre-turn session (side B forks from the snapshot taken before side A ran).
  const libBuildSideB = (other: { system: 'today'; packs: string; mem: string } | { system: 'librarian'; memText: string }): string =>
    other.system === 'librarian'
      ? prefixWithPacks('') + librarianBody(libPreSessionId, other.memText)
      : prefixWithPacks(other.packs) + (libPreSessionId
        ? `${other.mem}\n\n${modelInput}`
        : (turns.length > 1 ? buildContinuationPrompt(turns, modelInput, adapter.id, runtime.model, { memoryProfile, nativeTools }) : buildInitialPrompt(modelInput, memoryProfile, nativeTools)));
  const libRunSideB = (prompt: string, snapshot: string | null, bSignal: AbortSignal): Promise<ClaudeResult> =>
    runClaude(prompt, snapshot, undefined, { ...runClaudeRuntime, librarianSideB: true }, bSignal, attachDirs, imagePaths,
      mcpToolContext ? ({ ...mcpToolContext, librarianSideB: true } as ToolExecutionContext) : undefined);
  const libRawOutputs: string[] = [];
  const libTextToolCalls: ToolUse[] = [];

  // DAR-756: only one aggressive-compaction retry per turn — if the destination
  // model still overflows after that, stop retrying and degrade to a friendly
  // message instead of looping.
  let contextOverflowRetried = false;

  // Multi-Claude (tree-44d2ff4a node #294): cap the rate-limit account swap at
  // ONE per turn/attempt so a wall that follows us across accounts can't loop —
  // after this the node fails and the hopper engine's model-tier ladder takes over.
  let accountSwapRetried = false;

  // LIVE OPERATIONS: one tracker for the whole user message, so the strip keeps
  // every step across tool-turns and retries (a retried tool_use id is deduped).
  const opsTracker = createOpsTracker();
  liveOps.set(conv.id, opsTracker.ops);

  for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
    // LIVE STREAM (rebuilt 2026-10-13 — see src/live-stream.ts for the bug this
    // replaced: one turn-wide accumulator was being diffed against per-message
    // snapshots, which silently froze the stream on a shorter message and ate
    // the first N characters of a longer one). All the ordering logic lives in
    // the accumulator so it can be tested without a model: scripts/live-stream-test.mjs.
    const stream = createStreamAccumulator();
    liveStreams.delete(conv.id); liveThinking.delete(conv.id); liveThinkingTokens.delete(conv.id); // reset the cross-browser buffer each tool-turn
    const onStreamEvent = (event: Record<string, unknown>) => {
      for (const op of opsTracker.handle(event)) {
        sseBus.emit('sse', { type: 'stream_op', conversationId: conv.id, op, summary: summarizeOps(opsTracker.ops) } satisfies StreamOpEvent);
      }
      // LIBRARIAN LIVE: on a possible split-test turn only the reply TEXT is withheld from the
      // live stream (thinking and tool activity show as usual). The moment side A uses a changing
      // tool the test is off and everything held so far is released in one delta.
      const libWasHolding = lib?.holdText === true;
      if (libWasHolding) lib!.observeEvent(event);
      const libReleased = libWasHolding && lib!.holdText === false;
      for (const emit of stream.handle(event)) {
        if (emit.kind === 'thinking_progress') {
          sseBus.emit('sse', { type: 'stream_thinking', conversationId: conv.id, tokens: emit.tokens } satisfies StreamThinkingEvent);
          liveThinkingTokens.set(conv.id, emit.tokens);
          continue;
        }
        if (emit.kind === 'thinking') {
          sseBus.emit('sse', { type: 'stream_thinking', conversationId: conv.id, delta: emit.delta } satisfies StreamThinkingEvent);
          liveThinking.set(conv.id, stream.thinking);
          continue;
        }
        if (lib?.holdText || libReleased) continue;
        sseBus.emit('sse', { type: 'stream_delta', conversationId: conv.id, delta: emit.delta } satisfies StreamDeltaEvent);
        liveStreams.set(conv.id, stream.text);
      }
      if (libReleased && stream.text) {
        sseBus.emit('sse', { type: 'stream_delta', conversationId: conv.id, delta: stream.text } satisfies StreamDeltaEvent);
        liveStreams.set(conv.id, stream.text);
      }
    };

    sseBus.emit('sse', { type: 'stream_start', conversationId: conv.id } satisfies StreamStartEvent);
    const claudeT0 = Date.now();
    let result: ClaudeResult;
    try {
      result = await runClaude(stdinContent, sessionId, onStreamEvent, runClaudeRuntime, signal, attachDirs, imagePaths, mcpToolContext);
      sseBus.emit('sse', { type: 'stream_end', conversationId: conv.id } satisfies StreamEndEvent);

      // Session expired or unknown — retry without resume
      if (sessionId && !result.text && !result.sessionId) {
        console.log(`[agent] Session ${sessionId} expired, starting fresh`);
        sessionId = null;
        stdinContent = perTurnContextPrefix + buildContinuationPrompt(turns, modelInput, adapter.id, runtime.model, { memoryProfile, nativeTools, profileMemory });
        stream.reset();
        sseBus.emit('sse', { type: 'stream_start', conversationId: conv.id } satisfies StreamStartEvent);
        result = await runClaude(stdinContent, null, onStreamEvent, runClaudeRuntime, signal, attachDirs, imagePaths, mcpToolContext);
        sseBus.emit('sse', { type: 'stream_end', conversationId: conv.id } satisfies StreamEndEvent);
      }
    } catch (err) {
      sseBus.emit('sse', { type: 'stream_end', conversationId: conv.id } satisfies StreamEndEvent);
      const message = err instanceof Error ? err.message : String(err);

      // DAR-756: a real context-window overflow from the destination adapter
      // (typically a mid-thread switch to a smaller-window model like
      // Codex/GPT-5.5). Retry once with an aggressively compacted continuation
      // prompt (smaller transcript window, truncated memory block) instead of
      // immediately surfacing the raw provider error to Kevin.
      if (CONTEXT_OVERFLOW_RE.test(message) && !contextOverflowRetried && turns.length > 0) {
        contextOverflowRetried = true;
        console.log(`[agent] Conversation ${conv.id} overflowed ${adapter.id}'s context window; retrying with an aggressively compacted continuation prompt`);
        sessionId = null;
        stdinContent = perTurnContextPrefix + buildContinuationPrompt(turns, modelInput, adapter.id, runtime.model, { aggressive: true, memoryProfile, nativeTools, profileMemory });
        stream.reset();
        try {
          sseBus.emit('sse', { type: 'stream_start', conversationId: conv.id } satisfies StreamStartEvent);
          result = await runClaude(stdinContent, null, onStreamEvent, runClaudeRuntime, signal, attachDirs, imagePaths, mcpToolContext);
          sseBus.emit('sse', { type: 'stream_end', conversationId: conv.id } satisfies StreamEndEvent);
        } catch (retryErr) {
          sseBus.emit('sse', { type: 'stream_end', conversationId: conv.id } satisfies StreamEndEvent);
          const modelLabel = runtime.model
            ? (adapter.models.find((m) => m.id === runtime.model)?.label ?? runtime.model)
            : adapter.name;
          const friendly = `This thread is too large for ${modelLabel}'s context window, even after compacting the conversation history. Start a fresh thread, or switch back to a larger-window model (e.g. Claude Opus) to keep working in this one.`;
          const retryMessage = retryErr instanceof Error ? retryErr.message : String(retryErr);
          flushLibrarianNotices(conv.id); lib?.failed();
          addTurn(conv.id, 'assistant', friendly, undefined, undefined, undefined, {
            timingMs: Date.now() - claudeT0,
            claudeInput: stdinContent,
            errorDetail: `${message}\n\n(retry after compaction also failed: ${retryMessage})`,
          });
          touchConversation(conv.id);
          return friendly;
        }
      } else if (
        adapter.id === 'claude' &&
        RATE_LIMIT_RE.test(message) &&
        !accountSwapRetried &&
        listClaudeAccounts().filter((a) => a.enabled).length > 1
      ) {
        // Multi-Claude (tree-44d2ff4a node #294): this claude turn hit the wall
        // (5h/weekly usage cap or a rate/quota limit) mid-flight. RESCUE it by
        // re-running ONCE on the next account that still has headroom, EXCLUDING
        // the one that just failed — the "continue on it" guarantee, before this
        // node ever fails into the hopper engine's model-tier escalation ladder.
        // Capped at one swap/turn (accountSwapRetried) so a wall following us
        // across accounts can't loop. Single-account setups never reach here (the
        // >1-enabled guard keeps that path byte-identical to before this feature).
        accountSwapRetried = true;
        const failedKey = activeClaudeAccount?.key ?? null;
        const swap = selectActiveClaudeAccount(claudeFiveHourCeiling(), { exclude: failedKey });
        const nextEntry = swap.account
          ? swap.perAccount.find((e) => e.account.key === swap.account!.key)
          : null;
        // Only rescue onto an account with REAL headroom (an eligible pick, not a
        // "so we still try" fallback). No such account ⇒ all accounts exhausted ⇒
        // finish/hold exactly as today.
        const rescueAccount = swap.account && nextEntry?.eligible ? swap.account : null;
        if (rescueAccount) {
          // NOTE (review node #701): this rescue deliberately outranks a
          // per-thread pin. A pin says "route here"; a wall says "here cannot
          // serve right now". Failing Kevin's turn outright to honour a pin
          // would be worse than finishing it on the other subscription, and it
          // matches the rest of the pin contract (a pin never hard-fails a
          // turn). The pin is NOT cleared — the next turn goes back to the
          // pinned account — so this is logged loudly rather than silently.
          console.log(
            `[agent] Conversation ${conv.id} hit a Claude usage/rate limit on account '${failedKey ?? 'a'}'; ` +
              `retrying on account '${rescueAccount.key}' with a fresh session (claude sessions are per-account)` +
              `${conv.pinned_claude_account ? ` — this OVERRIDES the thread's pin to '${conv.pinned_claude_account}' for this turn only` : ''}`,
          );
          // Fresh session on account change — a --resume id only resolves inside
          // its own CLAUDE_CONFIG_DIR (node #291 rule); context is rebuilt from
          // the transcript by buildContinuationPrompt.
          activeClaudeAccount = rescueAccount;
          runClaudeRuntime.claudeAccount = rescueAccount;
          sessionId = null;
          stdinContent = perTurnContextPrefix + buildContinuationPrompt(turns, modelInput, adapter.id, runtime.model, { memoryProfile, nativeTools, profileMemory });
          stream.reset();
          try {
            sseBus.emit('sse', { type: 'stream_start', conversationId: conv.id } satisfies StreamStartEvent);
            result = await runClaude(stdinContent, null, onStreamEvent, runClaudeRuntime, signal, attachDirs, imagePaths, mcpToolContext);
            sseBus.emit('sse', { type: 'stream_end', conversationId: conv.id } satisfies StreamEndEvent);
          } catch (rescueErr) {
            // The rescue account also walled/failed → all headroom exhausted →
            // finish/hold as today (node fails; the model-tier ladder runs next).
            sseBus.emit('sse', { type: 'stream_end', conversationId: conv.id } satisfies StreamEndEvent);
            const partial = stream.text.trim()
              ? `${stream.text}\n\n${INTERRUPTED_SUFFIX}`
              : INTERRUPTED_MARKER;
            const rescueDetail = (rescueErr instanceof Error
              ? `${rescueErr.message}\n\n${rescueErr.stack ?? ''}`
              : String(rescueErr)).slice(0, 8000);
            flushLibrarianNotices(conv.id); lib?.failed();
            addTurn(conv.id, 'assistant', partial, undefined, undefined, undefined, {
              ...handbackFilesMeta(conv.id),
              timingMs: Date.now() - claudeT0,
              claudeInput: stdinContent,
              errorDetail: `${message}\n\n(account-swap rescue on '${rescueAccount.key}' also failed: ${rescueDetail})`,
            });
            touchConversation(conv.id);
            throw rescueErr;
          }
        } else {
          // No other account has headroom → all Claude accounts exhausted →
          // persist the partial and rethrow exactly like the default error path.
          const partial = stream.text.trim()
            ? `${stream.text}\n\n${INTERRUPTED_SUFFIX}`
            : INTERRUPTED_MARKER;
          const errorDetail = (err instanceof Error
            ? `${err.message}\n\n${err.stack ?? ''}`
            : String(err)).slice(0, 8000);
          flushLibrarianNotices(conv.id); lib?.failed();
          addTurn(conv.id, 'assistant', partial, undefined, undefined, undefined, {
            ...handbackFilesMeta(conv.id),
            timingMs: Date.now() - claudeT0,
            claudeInput: stdinContent,
            errorDetail: `${errorDetail}\n\n(all Claude accounts exhausted — no headroom to rescue onto)`,
          });
          touchConversation(conv.id);
          throw err;
        }
      } else {
        // Fix C (DAR-676): a timed-out or crashed model call must not vanish. Persist
        // whatever streamed so far as the assistant reply (marked interrupted when
        // empty) and stop the stream, then rethrow so the ingress layer records the
        // error state instead of leaving the thread stuck "thinking".
        const partial = stream.text.trim()
          ? `${stream.text}\n\n${INTERRUPTED_SUFFIX}`
          : INTERRUPTED_MARKER;
        // Capture the raw error so the cockpit can expose it behind "Details"
        // instead of hiding it behind the clean interrupted sentence.
        const errorDetail = (err instanceof Error
          ? `${err.message}\n\n${err.stack ?? ''}`
          : String(err)).slice(0, 8000);
        flushLibrarianNotices(conv.id); lib?.failed();
        addTurn(conv.id, 'assistant', partial, undefined, undefined, undefined, {
          ...handbackFilesMeta(conv.id),
          timingMs: Date.now() - claudeT0,
          claudeInput: stdinContent,
          errorDetail,
        });
        touchConversation(conv.id);
        throw err;
      }
    }
    const claudeMs = Date.now() - claudeT0;
    if (lib && result.rawOutput) libRawOutputs.push(result.rawOutput);

    if (result.sessionId && result.sessionId !== sessionId) {
      sessionId = result.sessionId;
      // Multi-Claude (tree-44d2ff4a): stamp the account this fresh session was
      // created under so a later account change can drop it. result.accountKey is
      // the account runClaude actually used (null for non-Claude adapters). A new
      // session id is only ever produced when we start fresh — including when the
      // account changed above — so this is the correct point to record it.
      updateSessionState(conv.id, sessionId, adapter.id, result.accountKey ?? null);
    }

    const claudeMeta: TurnMetadata = {
      timingMs: claudeMs,
      inputTokens: result.usage?.inputTokens,
      outputTokens: result.usage?.outputTokens,
      cacheReadTokens: result.usage?.cacheReadTokens,
      cacheWriteTokens: result.usage?.cacheWriteTokens,
      model: result.model,
      claudeInput: stdinContent,
      claudeOutput: result.rawOutput,
    };

    // Fix A (DAR-676): a torn-down run leaves result.text empty even though we
    // already streamed a real reply to the UI. Fall back to the accumulated
    // streamed text so the reply is persisted instead of a blank turn.
    const persistedText = (result.text && result.text.trim())
      ? result.text
      : stream.text;

    const toolCall = parseToolCall(persistedText);

    if (!toolCall) {
      // LIBRARIAN LIVE: inline notices (safety net used, switched, pair auto-resolved) are written
      // here, right before the reply, like tool rows. Then side A's reply is saved and RETURNED as
      // always: nothing below waits on the librarian, a second reply, or a pick.
      flushLibrarianNotices(conv.id);
      lib?.beforeReply({ rawOutputs: libRawOutputs, textToolCalls: libTextToolCalls, sessionIdAfter: sessionId, accountKeyNow: activeClaudeAccount?.key ?? null });
      const replyTurnIndex = addTurn(conv.id, 'assistant', persistedText, undefined, undefined, undefined, { ...claudeMeta, ...handbackFilesMeta(conv.id) });
      touchConversation(conv.id);
      if (lib) {
        lib.afterReply({
          assistantTurnIndex: replyTurnIndex,
          replyText: persistedText,
          sessionIdAfter: sessionId,
          accountKey: result.accountKey ?? activeClaudeAccount?.key ?? null,
          model: runtime.model,
          todayMemoryText: lib.servingLibrarian ? null : memoryPackBlock + (libTodayMemory ?? loadMemoryBlock(undefined, memoryProfile)),
          todayWouldSend: libTodayWouldSend,
          buildSideBPrompt: libBuildSideB,
          runSideB: libRunSideB,
        });
      }
      return persistedText;
    }
    libTextToolCalls.push({ name: toolCall.name, input: toolCall.arguments });

    addTurn(
      conv.id,
      'tool_call',
      toolCall.precedingText || null,
      toolCall.name,
      JSON.stringify(toolCall.arguments),
      undefined,
      claudeMeta,
    );
    sseBus.emit('sse', { type: 'tool_call', conversationId: conv.id, toolName: toolCall.name } satisfies ToolCallEvent);

    const tool = TOOL_MAP.get(toolCall.name);
    const toolT0 = Date.now();
    let toolResult: unknown;
    if (planModeActive) {
      // Hard gate, not a prompt-level nudge: even if the model ignores the
      // planning-mode instruction and emits a tool call anyway, it never
      // actually runs. Fed back so the model can recover and just answer.
      toolResult = {
        error: 'Tool execution is disabled — this message is in planning mode. Describe the plan instead of executing it.',
      };
    } else {
      try {
        toolResult = tool
          ? await withToolExecutionContext(toolContext, () => tool.execute(toolCall.arguments, toolContext))
          : { error: `Unknown tool: ${toolCall.name}` };
      } catch (err) {
        toolResult = { error: err instanceof Error ? err.message : String(err) };
      }
    }
    const toolMs = Date.now() - toolT0;

    const toolResultStr = JSON.stringify(toolResult, null, 2);
    addTurn(conv.id, 'tool_result', null, toolCall.name, undefined, toolResultStr, { timingMs: toolMs });

    // Feed tool result back — always use --resume now since we have a session
    stdinContent = `<tool_result name="${toolCall.name}">\n${toolResultStr}\n</tool_result>`;
  }

  flushLibrarianNotices(conv.id); lib?.failed();
  addTurn(conv.id, 'assistant', 'Tool call limit reached. Please try a more specific request.', undefined, undefined, undefined, handbackFilesMeta(conv.id));
  return 'Tool call limit reached. Please try a more specific request.';
}
