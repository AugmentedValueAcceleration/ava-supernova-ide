/**
 * Sidecar Manager — Spawns and communicates with the @ava/core Node.js sidecar.
 *
 * Uses @tauri-apps/plugin-shell to run a Node.js process that hosts the full
 * agent engine (100+ tools, personas, memory) locally. Communication is NDJSON
 * over stdin (commands) / stdout (events).
 */

import { Command, type Child } from '@tauri-apps/plugin-shell';
import { resolveResource } from '@tauri-apps/api/path';
import { invoke } from '@tauri-apps/api/core';
import type { CoachRequest, GradeResult } from '@ava/core/learning';
import type { MediaKind, MediaMaker } from '@ava/core/creative';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface DesktopAutomationSettings {
  enabled: boolean;
  allowedApps: string[];
  permission: 'view_only' | 'navigate' | 'full' | 'restricted';
  confirmMode: 'every_action' | 'first_per_app' | 'session' | 'never';
  maxSteps: number;
  actionDelay: number;
  logActions: boolean;
  inactivityTimeout: number;
  blockDangerous: boolean;
}

export interface SidecarConfig {
  providers: Record<string, { apiKey: string; baseUrl?: string }>;
  desktopAutomationSettings?: DesktopAutomationSettings;
  activeModel: string;
  cwd: string;
  mode?: string;
  permissionMode?: 'strict' | 'balanced' | 'autonomous';
  categoryPermissions?: Record<string, string>;
  language?: string;
  autoMemory?: boolean;
  /**
   * Local / custom OpenAI-compatible provider — Ollama, LM Studio, vLLM,
   * or any other server that speaks the OpenAI Chat Completions API. The
   * IDE Settings UI writes baseUrl + modelName into localStorage and
   * forwards them here so the sidecar can register a 'generic' provider
   * with a model definition matching what the user has running locally.
   */
  local?: {
    baseUrl: string;
    modelName: string;
    apiKey?: string;
    modelLabel?: string;
  };
  /** Opt-in local semantic recall (mirror of the extension's
   *  preferences.useLocalEmbeddings). Off/undefined → keyword recall, no
   *  dependency. When true the sidecar embeds memories on `embeddingModel`
   *  via `embeddingBaseUrl` (Ollama's OpenAI-compatible endpoint). */
  useLocalEmbeddings?: boolean;
  embeddingModel?: string;
  embeddingBaseUrl?: string;
}

export interface SidecarToolCall {
  toolName: string;
  toolCallId: string;
  args: Record<string, unknown>;
}

export interface SidecarUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface SidecarEvent {
  event: string;
  /** Conversation lane this event belongs to — 'health' for the Ava Health
   *  & Fitness room, 'learning' for the Learning room (per-course thread),
   *  'main'/undefined for the main chat. The IDE's chat surfaces filter on
   *  this so they never cross-render. */
  lane?: 'main' | 'health' | 'learning' | 'design' | 'brainstorm';
  // stream events
  content?: string;
  // tool events
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: string;
  success?: boolean;
  /** Which plain message a failed Creative Studio step shows. */
  failure?: string;
  metadata?: Record<string, unknown>;
  data?: string;
  // confirmation
  id?: string;
  // usage
  usage?: SidecarUsage;
  cost?: number;
  // context
  used?: number;
  limit?: number;
  percent?: number;
  // errors
  message?: string;
  // init
  model?: string;
  provider?: string;
  pid?: number;
  // mode
  mode?: string;
  // orchestration
  originalTokens?: number;
  compressedTokens?: number;
  droppedCount?: number;
  // desktop automation IPC
  requestId?: string;
  action?: string;
  text?: string;
  key?: string;
  window?: string;
  name?: string;
  settings?: DesktopAutomationSettings;
  // browser automation — browser_send forwarding
  browserAction?: string;
  params?: Record<string, unknown>;
  // vision lane — coordinate click for visually-located elements
  x?: number;
  y?: number;
  // input primitives — scroll + drag
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  endX?: number;
  endY?: number;
  // visual preview (Phase 0D) — highlight box geometry + duration
  w?: number;
  h?: number;
  ms?: number;
  // floating approval card (Phase 0F-2)
  title?: string;
  // desktop safety gate — richer payload on confirm_required events
  toolCategory?: string;
  desktopClassification?: {
    riskClass: 'observational' | 'navigational' | 'mutative-reversible' | 'mutative-irreversible' | 'privileged';
    reasons: string[];
    requiresSecretHandle: boolean;
  };
  // secret_grant_request — companion to secret_request tool. Sidecar
  // emits this when Ava asks for a credential; frontend prompts the
  // user and sends a secret_grant_response back.
  grantId?: string;
  label?: string;
  reason?: string;
  // health_profile_ask — structured profile-field card (goal cards, chips,
  // number box). The room resolves the control from HEALTH_PROFILE_FIELDS.
  profileField?: { field: string; question: string; currentValue?: unknown };
  // health_plan_create — the whole plan, already checked (core PlanReview).
  planReview?: unknown;
  // general_profile_saved / health_profile_saved — Ava saved a profile field
  // via the fill card; the renderer can refresh the profile pages.
  profile?: Record<string, unknown>;
  // Local model servers (plan 2026-12-08-local-models, part 6): local_servers,
  // local_servers_found, local_models_detected, local_model_tested.
  servers?: Array<{ baseUrl: string; models: string[]; label?: string; hasApiKey: boolean; info: NonNullable<SidecarEvent['info']> }>;
  found?: Array<{ baseUrl: string; name: string; models: string[] }>;
  baseUrl?: string;
  modelId?: string;
  errorCode?: 'no_url' | 'unreachable' | 'lmstudio_off';
  /** local_servers_found: LM Studio is open but its server is off. */
  lmStudioOff?: boolean;
  test?: { ok: boolean; reply?: string; firstTokenSeconds?: number; tokensPerSecond?: number; seconds?: number; error?: string };
  // local_models_detected — response to detect_local_models (Custom Model card).
  models?: string[];
  /** local_models_detected / local_model_info: what a local server reported per model (core LocalModelInfo). */
  info?: Array<{ id: string; contextLength?: number; contextSource?: 'server' | 'user'; tools?: boolean; vision?: boolean; thinking?: boolean; chat?: boolean }>;
  // Design Studio bridge — the `design_tool` event carries the command Ava's
  // design_* tool wants the canvas to run; `asset_forge_result` carries the
  // matted PNG (dataUrl) + the raw generated URL (rawUrl) back from the pipeline.
  command?: string;
  dataUrl?: string;
  rawUrl?: string;
  // Design Studio video lane — `asset_forge_video_result` carries the finished
  // clip URL back from the sidecar's submit+poll pipeline, PLUS the prompt and
  // title it was made from. Those two ride along so the canvas can save to the
  // gallery from the event itself: a clip takes minutes, and the resolver ref
  // that used to hold them does not survive a remount — when it went, the clip
  // played on the stage and was never saved.
  url?: string;
  // `title` is already declared above for the approval card and is reused here.
  prompt?: string;
  // `generation_progress` — creative jobs in flight, plus anything finished in
  // the last 30s so the rail can show a result before clearing itself. Emitted
  // by the sidecar's GenerationManager, which holds them OUTSIDE the canvas so
  // they survive the operator navigating away mid-render.
  jobs?: Array<{
    id: string;
    type: string;
    status: 'queued' | 'generating' | 'downloading' | 'complete' | 'failed';
    prompt: string;
    startedAt: string;
    completedAt?: string;
    error?: string;
  }>;
  ok?: boolean;
  error?: string;
}

type EventListener = (event: SidecarEvent) => void;

// ─── Sidecar Manager ────────────────────────────────────────────────────────

/** Why grading could not produce a verdict. `no_rubric` is a hole in the
 *  COURSE and must never be shown to the learner as a failed answer. */
export type GradeFailureReason = 'no_rubric' | 'empty_answer' | 'unreadable' | 'no_model';

export interface GradeOpenAnswerRequest {
  /** Which step this verdict belongs to — replies are matched on it. */
  stepId: string;
  kind: 'free_text' | 'code';
  /** What the step asked the learner to do. */
  prompt: string;
  /** The step's `interaction.evaluation`. Without it there is nothing to grade. */
  rubric: string;
  answer: string;
  starter?: string;
  lessonTitle?: string;
  locale?: string;
}

export type GradeOpenAnswerOutcome =
  | { ok: true; result: GradeResult }
  | { ok: false; error: string; reason?: GradeFailureReason };
export class SidecarManager {
  private child: Child | null = null;
  private listeners = new Map<string, Set<EventListener>>();
  private wildcardListeners = new Set<EventListener>();
  // Turn-in-flight tracker — true between a turn's start and its terminal
  // event, across any lane. Lets callers (e.g. the room handoff seed) wait for
  // the sidecar to be idle before sending, so a programmatic send isn't
  // swallowed as an interjection into a still-running turn.
  private busy = false;
  private ready = false;
  private sidecarPath: string = '';
  private isDev: boolean;
  // Resilience state — captures the last config passed to start() so
  // we can re-run init verbatim when the child dies unexpectedly.
  // intentionalStop flips true around stop() calls so the close handler
  // knows the user asked for it (don't respawn) vs a crash (respawn).
  private lastConfig: SidecarConfig | null = null;
  private intentionalStop = false;
  private respawnAttempts = 0;
  private static MAX_RESPAWN_ATTEMPTS = 3;
  private static RESPAWN_DELAY_MS = 600;

  constructor(sidecarPath?: string) {
    // Detect dev vs production: dev uses localhost URL, production uses tauri://
    this.isDev = window.location.hostname === 'localhost';
    if (sidecarPath) this.sidecarPath = sidecarPath;
  }

  private async resolveSidecarPath(): Promise<string> {
    if (this.sidecarPath) return this.sidecarPath;
    if (this.isDev) {
      // Dev: use local sidecar script relative to src-tauri/
      this.sidecarPath = '../sidecar/index.mjs';
    } else {
      // Production: use bundled resource
      this.sidecarPath = await resolveResource('resources/sidecar-bundle.mjs');
    }
    return this.sidecarPath;
  }

  get isRunning(): boolean {
    return this.child !== null;
  }

  get isReady(): boolean {
    return this.ready;
  }

  /**
   * Start the sidecar process and send init config.
   */
  async start(config: SidecarConfig): Promise<void> {
    if (this.child) {
      await this.stop();
    }

    // Cache the config for auto-respawn after an unexpected close. Stored
    // on every start() so a model swap or workspace change updates what
    // we'd re-init with.
    this.lastConfig = config;
    this.ready = false;

    // Resolve the sidecar script path
    const scriptPath = await this.resolveSidecarPath();

    // Spawn node with the sidecar script
    // Dev: system node via "run-node" command
    // Production: bundled node.exe via Tauri sidecar API
    const command = this.isDev
      ? Command.create('run-node', [scriptPath])
      : Command.sidecar('binaries/node', [scriptPath]);

    // Listen for stdout (NDJSON events)
    command.stdout.on('data', (line: string) => {
      if (!line.trim()) return;
      console.log('[sidecar →]', line);
      try {
        const event: SidecarEvent = JSON.parse(line);
        if (event.event === 'ready') {
          this.ready = true;
          // Reset the respawn budget — a successful re-init means
          // we got back to a healthy state, so the NEXT crash gets a
          // fresh 3-attempt allowance instead of starting partway used.
          this.respawnAttempts = 0;
        }
        // Handle desktop automation requests from sidecar — invoke Tauri commands
        if (event.event === 'desktop_request' && event.requestId && event.action) {
          this.handleDesktopRequest(event);
        }
        this.emitEvent(event.event, event);
      } catch {
        // Non-JSON output (e.g., Node.js warnings)
      }
    });

    // Listen for stderr (errors, warnings) — redact potential secrets
    command.stderr.on('data', (line: string) => {
      const redacted = line.replace(/sk-[a-zA-Z0-9_-]{10,}/g, 'sk-***').replace(/Bearer [^\s]+/g, 'Bearer ***');
      console.warn('[sidecar stderr]', redacted);
      this.emitEvent('stderr', { event: 'stderr', message: redacted });
    });

    // Listen for process close. Distinguishes intentional (user clicked
    // stop / called stop() / start() called us during a deliberate
    // restart) from unexpected death (crash, OOM, OS sleep/wake) and
    // auto-respawns the latter using the cached lastConfig. Without
    // this, a sidecar crash silently leaves the IDE talking to nothing
    // until the next "Not initialized" surfaces — which is exactly the
    // failure mode the user reported.
    command.on('close', (data) => {
      this.child = null;
      this.ready = false;
      const intentional = this.intentionalStop;
      this.emitEvent('close', { event: 'close', message: `Sidecar exited (code ${data.code ?? 'unknown'})` });
      if (intentional || !this.lastConfig) return;
      if (this.respawnAttempts >= SidecarManager.MAX_RESPAWN_ATTEMPTS) {
        this.emitEvent('error', { event: 'error', message: 'Sidecar crashed and exceeded auto-respawn budget. Reload the IDE to restart it.' });
        return;
      }
      this.respawnAttempts++;
      const delay = SidecarManager.RESPAWN_DELAY_MS * Math.pow(2, this.respawnAttempts - 1);
      this.emitEvent('info', { event: 'info', message: `Sidecar died unexpectedly — auto-respawning (attempt ${this.respawnAttempts}/${SidecarManager.MAX_RESPAWN_ATTEMPTS}, in ${delay}ms)…` });
      setTimeout(() => {
        const cfg = this.lastConfig;
        if (!cfg) return;
        this.start(cfg).catch((err) => {
          this.emitEvent('error', { event: 'error', message: `Auto-respawn failed: ${err instanceof Error ? err.message : String(err)}` });
        });
      }, delay);
    });

    command.on('error', (err: string) => {
      console.error('[sidecar error]', err);
      this.emitEvent('error', { event: 'error', message: err });
    });

    // Spawn the process
    this.child = await command.spawn();

    // Send init command
    await this.send({ cmd: 'init', config });

    // Wait for "ready" event
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Sidecar init timeout (15s)'));
      }, 15000);

      const handler = (event: SidecarEvent) => {
        if (event.event === 'ready') {
          clearTimeout(timeout);
          this.off('ready', handler);
          resolve();
        }
      };
      this.on('ready', handler);

      // Also handle early errors
      const errHandler = (event: SidecarEvent) => {
        if (event.event === 'error' && !this.ready) {
          clearTimeout(timeout);
          this.off('error', errHandler);
          reject(new Error(event.message || 'Sidecar init error'));
        }
      };
      this.on('error', errHandler);
    });
  }

  /**
   * Send a chat message to the agent.
   */
  async sendMessage(content: string, attachments?: { name: string; dataUri: string; mimeType: string }[], history?: { role: string; text: string; at?: number }[], surface?: 'main' | 'health' | 'learning' | 'design' | 'brainstorm', courseId?: string, designRoom?: 'icon' | 'video' | 'voice' | 'image' | 'logo' | 'model' | 'gimp' | 'brandkit', designPanel?: string, talk?: boolean, conversationId?: string | null): Promise<void> {
    // For large attachments (images), write to temp files to avoid stdin buffer limits
    let processedAttachments = attachments;
    if (attachments?.length) {
      processedAttachments = [];
      for (const att of attachments) {
        if (att.dataUri && att.dataUri.length > 100_000) {
          // Large attachment — write to temp file, pass path
          try {
            const tempPath = `${await import('@tauri-apps/api/path').then(p => p.tempDir())}ava-attach-${Date.now()}-${att.name}`;
            const base64Data = att.dataUri.replace(/^data:[^;]+;base64,/, '');
            const bytes = Uint8Array.from(atob(base64Data), c => c.charCodeAt(0));
            await import('@tauri-apps/plugin-fs').then(fs => fs.writeFile(tempPath, bytes));
            processedAttachments.push({ ...att, dataUri: `file://${tempPath}`, _tempFile: true } as any);
          } catch {
            // Fallback: send inline (may fail for very large images)
            processedAttachments.push(att);
          }
        } else {
          processedAttachments.push(att);
        }
      }
    }
    await this.send({ cmd: 'message', content, attachments: processedAttachments?.length ? processedAttachments : undefined, history: history?.length ? history : undefined, surface, courseId, designRoom, designPanel, ...(talk ? { talk: true } : {}), ...(conversationId ? { conversationId } : {}) });
  }

  // ── Conversation history (the shared ~/.ava/.../history/*.json files) ────────
  // The sidecar reads/writes the SAME transcripts the extension
  // + CLI use, so history carries across surfaces. Request/response over the
  // event stream; resolves a safe fallback on timeout so the UI never hangs.
  private requestHistory<T>(cmd: string, respEvent: string, extra: Record<string, unknown>, pick: (e: any) => T, fallback: T): Promise<T> {
    return new Promise<T>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const handler = (event: SidecarEvent) => {
        clearTimeout(timer);
        this.off(respEvent, handler);
        try { resolve(pick(event)); } catch { resolve(fallback); }
      };
      timer = setTimeout(() => { this.off(respEvent, handler); resolve(fallback); }, 6000);
      this.on(respEvent, handler);
      this.send({ cmd, ...extra }).catch(() => { clearTimeout(timer); this.off(respEvent, handler); resolve(fallback); });
    });
  }

  /**
   * What repository is open, and which branch it is on.
   *
   * Falls back to a null answer on timeout rather than hanging, because the
   * status bar must render something immediately; showing nothing beats
   * showing a stale guess. The previous implementation WAS a guess — the
   * literal string 'main', hardcoded, which read wrong on every other branch.
   */
  async getGitInfo(cwd?: string | null): Promise<{ repo: string | null; branch: string | null; isRepo: boolean; remote?: string | null; root?: string | null }> {
    return this.requestHistory(
      'git_info',
      'git_info',
      cwd ? { cwd } : {},
      (e) => ({ repo: e.repo ?? null, branch: e.branch ?? null, isRepo: !!e.isRepo, remote: e.remote ?? null, root: e.root ?? null }),
      { repo: null, branch: null, isRepo: false, remote: null, root: null },
    );
  }

  async listHistory(query?: string): Promise<Array<{ id: string; title: string; updatedAt: string; pinned?: boolean; projectPath?: string }>> {
    return this.requestHistory('list_history', 'history_list', query ? { query } : {}, (e) => e.conversations ?? [], []);
  }

  async loadHistory(id: string): Promise<{ id: string; title: string; messages: unknown[] } | null> {
    return this.requestHistory('load_history', 'history_loaded', { id }, (e) => e.record ?? null, null);
  }

  async deleteHistory(id: string): Promise<void> { await this.send({ cmd: 'delete_history', id }).catch(() => { /* best-effort */ }); }
  async renameHistory(id: string, title: string): Promise<void> { await this.send({ cmd: 'rename_history', id, title }).catch(() => { /* best-effort */ }); }
  async pinHistory(id: string, pinned: boolean): Promise<void> { await this.send({ cmd: 'pin_history', id, pinned }).catch(() => { /* best-effort */ }); }

  async setWorkingHours(start: number, end: number): Promise<void> {
    await this.send({ cmd: 'set_working_hours', start, end });
  }

  /**
   * Soft interrupt — pause generation and ask Ava to check in.
   */
  async interrupt(): Promise<void> {
    await this.send({ cmd: 'interrupt' });
  }

  /**
   * Hard cancel — kill the current agent run completely.
   */
  async cancel(): Promise<void> {
    await this.send({ cmd: 'cancel' });
  }

  /**
   * Respond to a tool confirmation request.
   */
  /**
   * Answer a pending tool confirmation.
   *
   * `planDecision` carries a present_plan answer — the approach the user chose
   * and anything they typed alongside it. It is a structured field rather than
   * a pre-built sentence so the wording lives in core's `formatPlanDecision`,
   * shared with the extension, instead of being written twice.
   */
  async confirm(
    id: string,
    approved: boolean,
    response?: string,
    alwaysAllowCategory?: boolean,
    planDecision?: { selection?: string; note?: string },
  ): Promise<void> {
    await this.send({ cmd: 'confirm', id, approved, response, alwaysAllowCategory, planDecision });
  }

  // ── Design Studio 3D (Blender) ── answers come back as events:
  // `models_list`, `model_action_result`, `blender_status`, `creative_changed`.
  async listModels(): Promise<void> { await this.send({ cmd: 'list_models' }); }
  /** Pick up changes made straight in Blender. Answers with `outside_check` events: running, then done. */
  async checkOutsideChanges(): Promise<void> { await this.send({ cmd: 'check_outside_changes' }); }
  /** His button on the brief card — the only way a brief becomes agreed. */
  async agreeModelBrief(slug: string): Promise<void> { await this.send({ cmd: 'agree_model_brief', slug }); }
  async saveModelBrief(slug: string, fields: Record<string, string>): Promise<void> { await this.send({ cmd: 'save_model_brief', slug, fields }); }
  async removeFoundPicture(slug: string, file: string, room: 'blender' | 'gimp' = 'blender'): Promise<void> { await this.send({ cmd: 'remove_found_picture', slug, file, room }); }
  async agreeClipBrief(slug: string, clip: string): Promise<void> { await this.send({ cmd: 'agree_clip_brief', slug, clip }); }
  async saveClipBrief(slug: string, clip: string, fields: Record<string, string>): Promise<void> { await this.send({ cmd: 'save_clip_brief', slug, clip, fields }); }
  async openModelInBlender(slug: string, tool: 'blender' | 'upload' = 'blender', anyway = false): Promise<void> {
    this.askAboutOlderBlender();
    await this.send({ cmd: 'open_model_in_blender', slug, tool, ...(anyway ? { anyway } : {}) });
  }
  private asksAboutOlderBlender = false;
  /** The model was saved in a newer Blender than any here: opening it anyway is their decision. */
  private askAboutOlderBlender(): void {
    if (this.asksAboutOlderBlender) return;
    this.asksAboutOlderBlender = true;
    this.onAny((e) => {
      if (e.event !== 'model_needs_newer_blender') return;
      const { slug, tool, message } = e as unknown as { slug: string; tool?: 'blender' | 'upload'; message: string };
      void import('@tauri-apps/plugin-dialog')
        .then(({ ask }) => ask(message, { title: 'Open in Blender', kind: 'warning', okLabel: 'Open anyway', cancelLabel: 'Cancel' }))
        .then((yes) => { if (yes) void this.openModelInBlender(slug, tool, true); })
        .catch(() => {});
    });
  }
  async deleteModel(slug: string, tool: 'blender' | 'gimp' | 'upload' = 'blender'): Promise<void> { await this.send({ cmd: 'delete_model', slug, tool }); }
  /** Check library items against their hard rules; answers with a 'health_safety_result' event. */
  async healthSafetyCheck(recipes: string[], exercises: string[]): Promise<void> { await this.send({ cmd: 'health_safety_check', recipes, exercises }); }
  /** The optional bold CJK font pack for PDFs; answers with 'pdf_fonts_state' (and 'pdf_fonts_progress' while downloading). */
  async pdfFonts(action: 'status' | 'download' | 'remove'): Promise<void> { await this.send({ cmd: `pdf_fonts_${action}` }); }
  /** The Memory page (memory v4): one op of core's memoryPage(); answers with a memory_v4_result event. */
  async memoryV4(requestId: string, op: string, args: Record<string, unknown>): Promise<void> { await this.send({ cmd: 'memory_v4', requestId, op, args }); }
  /** Save, rename or remove a Library entry through core's one safe writer. Answers with `library_index_result`. */
  async libraryIndex(requestId: string, op: string, args: Record<string, unknown>): Promise<void> { await this.send({ cmd: 'library_index', requestId, op, args }); }
  /** One task operation on the shared task files (core runTaskOp). Answers with `tasks_result`. */
  async tasks(requestId: string, op: string, args: Record<string, unknown>): Promise<void> { await this.send({ cmd: 'tasks', requestId, op, args }); }
  /** The Connections page (his MCP servers): one op of core's mcpPage(); answers with an mcp_page_result event. */
  async mcpPage(requestId: string, op: string, args: Record<string, unknown>): Promise<void> { await this.send({ cmd: 'mcp_page', requestId, op, args }); }
  /** The Brainstorm room: one op of core's brainstormPage(); answers with a brainstorm_page_result event. */
  async brainstormPage(requestId: string, op: string, args: Record<string, unknown>): Promise<void> { await this.send({ cmd: 'brainstorm_page', requestId, op, args }); }
  /** The Profile page: each area as Ava sees it, after flipping one switch if `set` is given; answers with a profile_overview_result event. */
  /** A thumbs up or down: kept on this computer and learned from; never sent. Answers with rate_message_result. */
  async rateMessage(requestId: string, entry: Record<string, unknown>): Promise<void> { await this.send({ cmd: 'rate_message', requestId, entry }); }
  async profileOverview(requestId: string, set?: { section: string; visibility: 'everywhere' | 'room' }): Promise<void> { await this.send({ cmd: 'profile_overview', requestId, set }); }
  /** Ask whether memory v4 is on; answers with a memory_v4_status event. */
  async memoryV4Status(): Promise<void> { await this.send({ cmd: 'memory_v4_status' }); }
  /** A spreadsheet for the document viewer; answers with a 'document_sheet_result' event carrying `id`. */
  async documentSheet(path: string, id: string): Promise<void> { await this.send({ cmd: 'document_sheet', path, id }); }
  /** Build "For you" (Health Part 4); answers with a 'health_for_you_result' event. */
  async healthForYou(profile: unknown, activePlans: unknown[], today: string): Promise<void> { await this.send({ cmd: 'health_for_you', profile, activePlans, today }); }
  async copyModelToProject(slug: string, projectRoot: string, tool: 'blender' | 'gimp' | 'upload' = 'blender'): Promise<void> { await this.send({ cmd: 'copy_model_to_project', slug, projectRoot, tool }); }
  async blenderStatus(): Promise<void> { await this.send({ cmd: 'blender_status' }); }
  /** Blender Live: ask for its status; the answer is a blender_live_status event. */
  async blenderLiveStatus(): Promise<void> { await this.send({ cmd: 'blender_live_status' }); }
  /** Answer the sidecar's keychain request for MCP server keys (entry mcp.secrets). */
  async mcpKeychainReply(id: string, value: string | null, error?: string): Promise<void> { await this.send({ cmd: 'mcp_keychain_reply', id, value, error }); }
  /** Blender Live: switch it on or off for the room (shared with the extension). */
  async setBlenderLive(on: boolean): Promise<void> { await this.send({ cmd: 'blender_live_set', on }); }
  async setBlenderPath(path: string | null): Promise<void> { await this.send({ cmd: 'set_blender_path', path }); }
  // ── Design Studio 2D (GIMP) ── `image_work_list`, `gimp_status`.
  async listImageWork(): Promise<void> { await this.send({ cmd: 'list_image_work' }); }
  async agreeImageBrief(slug: string): Promise<void> { await this.send({ cmd: 'agree_image_brief', slug }); }
  async saveImageBrief(slug: string, fields: Record<string, string>): Promise<void> { await this.send({ cmd: 'save_image_brief', slug, fields }); }
  // ── Model profiles ── answered with a `model_profiles` event (the same file as the extension).
  async listModelProfiles(): Promise<void> { await this.send({ cmd: 'model_profiles_list' }); }
  async saveModelProfile(profile: unknown): Promise<void> { await this.send({ cmd: 'model_profile_save', profile }); }
  async deleteModelProfile(id: string): Promise<void> { await this.send({ cmd: 'model_profile_delete', id }); }
  async activateModelProfile(id: string | null): Promise<void> { await this.send({ cmd: 'model_profile_activate', id }); }
  // ── Your own fleets ── answered with a `fleets_state` event (~/.ava/fleets.json, shared with the extension).
  async listFleets(): Promise<void> { await this.send({ cmd: 'fleets_list' }); }
  async createFleet(name: string, from: string): Promise<void> { await this.send({ cmd: 'fleet_create', name, from }); }
  async saveFleet(fleet: unknown): Promise<void> { await this.send({ cmd: 'fleet_save', fleet }); }
  async deleteFleet(id: string): Promise<void> { await this.send({ cmd: 'fleet_delete', id }); }
  /** Read a pasted fleet without saving it: answered with a `fleet_import_preview` event. */
  async previewFleetImport(text: string): Promise<void> { await this.send({ cmd: 'fleet_import_preview', text }); }
  async importFleet(fleet: unknown): Promise<void> { await this.send({ cmd: 'fleet_import', fleet }); }
  async connectBrandKits(kits: unknown, activeId: string | null): Promise<void> { await this.send({ cmd: 'brand_kits_connect', kits, activeId }); }
  async saveBrandKit(kit: unknown): Promise<void> { await this.send({ cmd: 'brand_kit_save', kit }); }
  async deleteBrandKit(id: string): Promise<void> { await this.send({ cmd: 'brand_kit_delete', id }); }
  async linkBrandKit(id: string, link: boolean, project?: string): Promise<void> { await this.send({ cmd: 'brand_kit_link', id, link, project }); }
  async agreeBrandKit(id: string): Promise<void> { await this.send({ cmd: 'brand_kit_agree', id }); }
  async setBrandPiece(id: string, piece: string, state: string): Promise<void> { await this.send({ cmd: 'brand_kit_piece', id, piece, state }); }
  async brandKitLibrary(requestId: string, everything: boolean): Promise<void> { await this.send({ cmd: 'brand_kit_library', requestId, everything }); }
  async brandLogoFromLibrary(kitId: string, path: string): Promise<void> { await this.send({ cmd: 'brand_kit_logo_from_library', kitId, path }); }
  async brandKitFonts(requestId: string): Promise<void> { await this.send({ cmd: 'brand_kit_fonts', requestId }); }
  async installBrandFont(requestId: string, family: string): Promise<void> { await this.send({ cmd: 'brand_kit_font_install', requestId, family }); }
  async brandPieceFromLibrary(kitId: string, piece: string, path: string): Promise<void> { await this.send({ cmd: 'brand_kit_piece_library', kitId, piece, path }); }
  async brandPieceUpload(kitId: string, piece: string, name: string, dataUrl: string): Promise<void> { await this.send({ cmd: 'brand_kit_piece_upload', kitId, piece, name, dataUrl }); }
  async brandPieceRemove(kitId: string, piece: string, file?: string): Promise<void> { await this.send({ cmd: 'brand_kit_piece_remove', kitId, piece, file }); }
  async setActiveBrandKit(id: string): Promise<void> { await this.send({ cmd: 'brand_kit_set_active', id }); }
  async removeImageFinal(slug: string, file: string | string[]): Promise<void> { await this.send({ cmd: 'remove_image_final', slug, file }); }
  // Library folders — names that point at work (core's library-folders). Every call answers with a library_folders event.
  async foldersLoad(): Promise<void> { await this.send({ cmd: 'folders_load' }); }
  async folderCreate(name: string, parentId: string | null, add?: Array<{ ref: string; pick?: string[] }>): Promise<void> { await this.send({ cmd: 'folder_create', name, parentId, add }); }
  async folderRename(id: string, name: string): Promise<void> { await this.send({ cmd: 'folder_rename', id, name }); }
  async folderMove(id: string, parentId: string | null): Promise<void> { await this.send({ cmd: 'folder_move', id, parentId }); }
  async folderDelete(id: string): Promise<void> { await this.send({ cmd: 'folder_delete', id }); }
  async folderAdd(id: string, items: Array<{ ref: string; pick?: string[] }>): Promise<void> { await this.send({ cmd: 'folder_add', id, items }); }
  async folderRemove(id: string, refs: string[]): Promise<void> { await this.send({ cmd: 'folder_remove', id, refs }); }
  async planAgree(id: string): Promise<void> { await this.send({ cmd: 'plan_agree', id }); }
  /** Change a piece (itemId + fields), add one (null + fields), or remove one (itemId + null). */
  async planItem(id: string, itemId: string | null, fields: { name?: string; what?: string; tool?: string; folder?: string } | null): Promise<void> { await this.send({ cmd: 'plan_item', id, itemId, fields }); }
  async planDelete(id: string): Promise<void> { await this.send({ cmd: 'plan_delete', id }); }
  async folderNote(id: string, note: string): Promise<void> { await this.send({ cmd: 'folder_note', id, note }); }
  async folderPick(id: string, ref: string, pick: string[]): Promise<void> { await this.send({ cmd: 'folder_pick', id, ref, pick }); }
  /** Their own files, copied into the Library (and into a folder, if one is open). */
  async libraryUpload(paths: string[], folderId?: string): Promise<void> { await this.send({ cmd: 'library_upload', paths, folderId }); }
  /** What a folder's download would hold. Answers with folder_export_preview. */
  async folderExportPreview(id: string): Promise<void> { await this.send({ cmd: 'folder_export_preview', id }); }
  /** Download a folder into `dest`. Answers with folder_export_progress events, then folder_export_result. */
  async folderExport(id: string, dest: string, zip: boolean, record = true, store?: string): Promise<void> { await this.send({ cmd: 'folder_export', id, dest, zip, record, store }); }
  async imageVersion(slug: string, name: string, action: 'main' | 'keep' | 'delete'): Promise<void> { await this.send({ cmd: 'image_version', slug, name, action }); }
  async restoreImageStep(slug: string, number: number): Promise<void> { await this.send({ cmd: 'restore_image_step', slug, number }); }
  /** A 3D model back to an earlier step, textures and all. */
  async restoreModelStep(slug: string, number: number): Promise<void> { await this.send({ cmd: 'restore_model_step', slug, number }); }
  async pickImageOption(slug: string, index: number): Promise<void> { await this.send({ cmd: 'pick_image_option', slug, index }); }
  /** One of the versions on the stage becomes the model. */
  async pickModelOption(slug: string, set: string, index: number): Promise<void> { await this.send({ cmd: 'pick_model_option', slug, set, index }); }
  async addModelArt(slug: string, path: string): Promise<void> { await this.send({ cmd: 'add_model_art', slug, path }); }
  async addImageArt(slug: string, path: string): Promise<void> { await this.send({ cmd: 'add_image_art', slug, path }); }
  async openWorkInGimp(slug: string): Promise<void> { await this.send({ cmd: 'open_work_in_gimp', slug }); }
  async gimpStatus(): Promise<void> { await this.send({ cmd: 'gimp_status' }); }
  async setGimpPath(path: string | null): Promise<void> { await this.send({ cmd: 'set_gimp_path', path }); }

  /**
   * List the project's decision records. Answers with a `decisions_list` event.
   *
   * On demand rather than pushed: the folder is the user's to edit by hand, so
   * a cached list would go stale the moment they did.
   */
  async listDecisions(): Promise<void> {
    await this.send({ cmd: 'list_decisions' });
  }

  /** Read one record in full. Answers with a `decision_body` event. */
  async readDecision(path: string): Promise<void> {
    await this.send({ cmd: 'read_decision', path });
  }

  /**
   * The user edited the open document by hand.
   *
   * Ava carries whatever she last read. Without this she keeps discussing a
   * version that no longer matches the screen, then overwrites a paragraph the
   * user just fixed — and the file is fine throughout, so she simply looks
   * unreliable. Sent AFTER the bytes are on disk so a re-read finds the change.
   */
  async documentEdited(path: string): Promise<void> {
    await this.send({ cmd: 'document_edited', path });
  }

  /**
   * Re-render a stored document into another format.
   *
   * The work is the sidecar's because it reads a file and writes a zip, and it
   * is the SAME exportDocument the VS Code host calls — the two surfaces mount
   * one implementation rather than two that drift.
   *
   * A generous timeout: a long document going to PDF is real work, and a
   * spurious "timed out" while the file is being written is worse than a wait.
   */
  async exportDocument(path: string, format: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const handler = (event: SidecarEvent) => {
        // Guard on the source: two exports in flight must not answer for
        // each other.
        if ((event as { sourcePath?: string }).sourcePath !== path) return;
        clearTimeout(timer);
        this.off('document_exported', handler);
        const e = event as { ok?: boolean; path?: string; error?: string };
        resolve({ ok: !!e.ok, path: e.path, error: e.error });
      };
      timer = setTimeout(() => {
        this.off('document_exported', handler);
        resolve({ ok: false, error: 'Export timed out.' });
      }, 60_000);
      this.on('document_exported', handler);
      this.send({ cmd: 'export_document', path, format }).catch((err) => {
        clearTimeout(timer);
        this.off('document_exported', handler);
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
      });
    });
  }

  /**
   * Ask the sidecar to list the models an OpenAI-compatible endpoint serves
   * (GET /models). The result comes back as a `local_models_detected` event
   * ({ models, error }) — subscribe via `on('local_models_detected', …)`.
   * Done sidecar-side so localhost is reachable without the webview's CSP.
   */
  async detectLocalModels(baseUrl: string, apiKey?: string): Promise<void> {
    await this.send({ cmd: 'detect_local_models', baseUrl, apiKey });
  }

  /** The saved local servers → 'local_servers' (also sent after every change). */
  async listLocalServers(): Promise<void> { await this.send({ cmd: 'list_local_servers' }); }
  /** Look for newly downloaded local models (the model list was opened). */
  async refreshLocalModels(): Promise<void> { await this.send({ cmd: 'refresh_local_models' }); }
  /** Look on the usual ports of this machine → 'local_servers_found'. */
  async findLocalServers(): Promise<void> { await this.send({ cmd: 'find_local_servers' }); }
  /** Add or change one server (previousBaseUrl when its address changed). */
  async saveLocalServer(server: { baseUrl: string; previousBaseUrl?: string; models: string[]; label?: string }): Promise<void> { await this.send({ cmd: 'save_local_server', ...server }); }
  async removeLocalServer(baseUrl: string): Promise<void> { await this.send({ cmd: 'remove_local_server', baseUrl }); }
  /** One real message, timed → 'local_model_tested'. */
  async testLocalModel(baseUrl: string, modelId: string): Promise<void> { await this.send({ cmd: 'test_local_model', baseUrl, modelId }); }
  /** Each server's API key, read from the shared keychain by the window. */
  async sendLocalServerKeys(keys: Record<string, string>): Promise<void> { await this.send({ cmd: 'local_server_keys', keys }); }

  /** The user's context length for a model whose server cannot report one (null clears it). */
  async setLocalModelContext(baseUrl: string, modelId: string, contextLength: number | null): Promise<void> {
    await this.send({ cmd: 'set_local_model_context', baseUrl, modelId, contextLength });
  }

  /** A hint before a second go, or the reason a pick was wrong. Null when there is nothing to show. */
  async coachStep(stepId: string, request: CoachRequest): Promise<string | null> {
    return new Promise((resolve) => {
      const finish = (text: string | null) => {
        window.clearTimeout(timer);
        this.off('step_coached', listener);
        resolve(text);
      };
      const listener = (ev: SidecarEvent) => {
        const e = ev as unknown as { stepId?: string; want?: string; text?: string | null };
        if (e.stepId === stepId && e.want === request.want) finish(e.text ?? null);
      };
      const timer = window.setTimeout(() => finish(null), request.want === 'ask' ? 60000 : 30000);
      this.on('step_coached', listener);
      void this.send({ cmd: 'coach_step', stepId, request }).catch(() => finish(null));
    });
  }

  /**
   * Grade ONE open lesson answer, on the model the user CHOSE.
   *
   * The sidecar holds the provider registry and the keys, so this is where
   * it has to run. It replaced a platform route that picked the model itself
   * and could proxy Qwen keys only — so the dropdown was ignored and a
   * learner on a DeepSeek or Mistral key could not be graded at all.
   *
   * Promise-shaped rather than fire-and-subscribe, because the player awaits
   * one verdict for one step and matching replies by hand at every call site
   * is how a late reply lands on the wrong step.
   */
  async gradeOpenAnswer(req: GradeOpenAnswerRequest): Promise<GradeOpenAnswerOutcome> {
    return new Promise<GradeOpenAnswerOutcome>((resolve) => {
      let settled = false;
      const finish = (outcome: GradeOpenAnswerOutcome) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        this.off('open_answer_graded', listener);
        resolve(outcome);
      };

      const listener = (ev: SidecarEvent) => {
        const e = ev as unknown as {
          stepId?: string;
          ok?: boolean;
          result?: GradeResult;
          error?: string;
          reason?: GradeFailureReason;
        };
        // Matched on stepId so a late reply from a step the learner has
        // already left cannot be read as the verdict on this one.
        if (e.stepId !== req.stepId) return;
        finish(e.ok && e.result
          ? { ok: true, result: e.result }
          : { ok: false, error: e.error || 'Grading failed.', reason: e.reason });
      };

      // A player waiting on a reply that never comes is worse than a bad
      // verdict: the learner cannot tell a hung request from a slow one, and
      // the step has already taken their answer.
      const timer = window.setTimeout(() => {
        finish({ ok: false, error: 'Grading timed out. Your answer is untouched — try again.' });
      }, 90000);

      this.on('open_answer_graded', listener);
      void this.send({ cmd: 'grade_open_answer', ...req }).catch((err) => {
        finish({ ok: false, error: err instanceof Error ? err.message : 'Grading could not be sent.' });
      });
    });
  }


  /**
   * Respond to a secret_request grant prompt. Either grants with the
   * provided value (session-lived, cleared on new chat) or denies.
   * The sidecar's secret working set is in-memory only; the raw value
   * leaves the IDE only at tool execute time, via the argsPreprocessor
   * substitution of `{{secret:<id>}}` handles.
   */
  async respondToSecretGrant(grantId: string, value: string | null): Promise<void> {
    if (value === null) {
      await this.send({ cmd: 'secret_grant_response', grantId, deny: true });
    } else {
      await this.send({ cmd: 'secret_grant_response', grantId, value });
    }
  }

  /**
   * Grant a vault entry into the sidecar's session working set under an id the
   * renderer chose. Used when the operator writes `@secret:<label>` in the
   * composer: the renderer substitutes the opaque `{{secret:<id>}}` handle into
   * the message and calls this so the handle can resolve at tool-execute time.
   *
   * The value goes over the LOCAL stdio pipe to our own sidecar and stops there
   * — it is never put in the message, so it never reaches the model, the
   * provider, or the saved transcript. Typing the reference is the consent, so
   * there's no grant prompt on this path.
   */
  async grantSecret(id: string, label: string, value: string): Promise<void> {
    await this.send({ cmd: 'grant_secret', id, label, value });
  }

  /**
   * Clear conversation (new chat). Pass surface:'health' to clear only the
   * Ava Health room thread, or surface:'learning' (+ courseId) to clear one
   * course's Learning thread — both leave the main chat untouched.
   */
  async clear(surface?: 'main' | 'health' | 'learning' | 'design' | 'brainstorm', courseId?: string): Promise<void> {
    await this.send({ cmd: 'clear', surface, courseId });
  }

  /**
   * Design Studio → platform: run the shape-as-dial generation pipeline
   * (Qwen image-edit + server matte) in the sidecar and get an
   * `asset_forge_result` event back ({ success, dataUrl, rawUrl, error }).
   * The renderer can't reach the platform (CSP/no key), so the sidecar owns it.
   */
  async assetForgeGenerate(body: { prompt: string; referenceImage?: string; size?: string; negativePrompt?: string; matte?: boolean }): Promise<void> {
    await this.send({ cmd: 'asset_forge_generate', body });
  }

  /**
   * Design Studio video lane → platform: submit a Wan 2.5 job and poll it in the
   * sidecar (which has no serverless timeout), getting an `asset_forge_video_result`
   * event back ({ success, url, error }) with the finished clip URL.
   */
  async assetForgeVideo(
    body: { prompt: string; duration?: number | string; resolution?: string; designRequestId?: string; title?: string },
  ): Promise<void> {
    // designRequestId + title travel WITH the job, not alongside it in the
    // canvas: the sidecar answers the waiting design tool itself when the clip
    // lands, and echoes the title back so the gallery save can happen from the
    // result event rather than from a ref parked minutes earlier.
    const { designRequestId, title, ...rest } = body;
    await this.send({ cmd: 'asset_forge_video', body: rest, designRequestId, title });
  }

  /**
   * Design Studio voice lane → platform: Qwen3-TTS synthesis in the sidecar
   * (which proxies the cross-origin audio to a data: URL), getting an
   * `asset_forge_voice_result` event back ({ success, url, error }).
   */
  async assetForgeVoice(
    body: { text: string; voice?: string; language_type?: string; speech_rate?: number; volume?: number; emotion?: string; designRequestId?: string; title?: string },
  ): Promise<void> {
    // designRequestId + title travel WITH the job: the sidecar answers the
    // waiting design tool itself and echoes the title back, so neither the reply
    // nor the Library save depends on the canvas still holding a resolver ref.
    const { designRequestId, title, ...rest } = body;
    await this.send({ cmd: 'asset_forge_voice', body: rest, designRequestId, title });
  }

  /** Who makes pictures, clips and voiceovers: read the saved choice, or save one. A `studio_makers` event answers. */
  async studioMakers(kind?: MediaKind, maker?: MediaMaker): Promise<void> {
    await this.send({ cmd: 'studio_makers', kind, maker });
  }

  /**
   * Reply to a `design_tool` event — the Design Studio canvas ran the command
   * Ava's design_* tool asked for and reports the outcome back so the parked
   * tool call resolves.
   */
  async designToolResult(requestId: string, ok: boolean, data?: unknown, error?: string): Promise<void> {
    await this.send({ cmd: 'design_tool_result', requestId, ok, data, error });
  }

  /**
   * Inject a message mid-run (user interjection).
   */
  async inject(content: string, talk?: boolean): Promise<void> {
    await this.send({ cmd: 'inject', content, ...(talk ? { talk: true } : {}) });
  }

  /**
   * Switch mode.
   */
  async setMode(mode: string): Promise<void> {
    await this.send({ cmd: 'set_mode', mode });
  }

  /** Switch Ava's reply language on the LIVE conversation (no restart). The
   *  sidecar rebuilds the system prompt's language line. */
  async setLanguage(language: string): Promise<void> {
    await this.send({ cmd: 'set_language', language });
  }

  /**
   * Creative Studio dataset capture (Phase 3). The renderer generates via the
   * platform API directly, so it reports the generation to the sidecar (which
   * owns the dataset consumer). `assetId` links a later user action back to it.
   * Shape-only — never the prompt is stored, only a word-count signature in core.
   */
  async trackCreativeGeneration(opts: {
    assetId: string;
    genType: 'image' | 'music' | 'voice' | 'video';
    model: string;
    prompt: string;
    paramsSummary: string;
    success: boolean;
  }): Promise<void> {
    await this.send({ cmd: 'creative_generation', ...opts });
  }

  /** Report what the user did with a generated asset (kept/retried/discarded). */
  async creativeUserAction(assetId: string, action: 'kept' | 'retried' | 'discarded' | 'edited'): Promise<void> {
    await this.send({ cmd: 'creative_user_action', assetId, action });
  }

  /**
   * Switch model (hot-swap without restart).
   *
   * Also folds the pick into the cached `lastConfig`: the crash-respawn path
   * restarts the sidecar from that snapshot, so without this a respawn after
   * a hot-swap silently reverted the user to the model from the last full
   * start() — the exact silent-model-revert bug class the persistence audit
   * flagged (2026-07-04).
   */
  async setModel(model: string): Promise<void> {
    if (this.lastConfig) this.lastConfig = { ...this.lastConfig, activeModel: model };
    await this.send({ cmd: 'set_model', model });
  }

  /**
   * Update the desktop permission level mid-session. Triggers a system
   * prompt rebuild on the sidecar so the level Ava reads matches the one
   * the operator set. 'watch' = approve the task once up front, then Ava
   * runs it; 'drive' = no up-front card; irreversibles always re-prompt
   * in both.
   */
  async setDesktopPermissionLevel(level: 'watch' | 'drive'): Promise<void> {
    await this.send({ cmd: 'set_desktop_permission_level', level });
  }

  /** Perception setting: off = never capture the screen; local = on-device
   *  vision, and the screenshot never leaves this machine. There is no third
   *  option — the cloud lane was removed on 2026-09-03, and this signature
   *  accepted 'cloud' for a while afterwards without any typecheck noticing,
   *  because the callers had already narrowed and a narrower type is
   *  assignable to a wider one. */
  async setDesktopVisionMode(mode: 'off' | 'local'): Promise<void> {
    await this.send({ cmd: 'set_desktop_vision_mode', mode });
  }

  /** One-time download of the on-device vision model (Private lane).
   *  Progress arrives as local_vision_download_progress/_done/_error events. */
  async downloadLocalVisionModel(): Promise<void> {
    await this.send({ cmd: 'download_local_vision_model' });
  }

  /**
   * Update the enabled knowledge pack list mid-session. Triggers a
   * system prompt rebuild on the sidecar so Ava picks up newly-enabled
   * packs (or drops disabled ones) without a restart. Mirrors the
   * set_mode / set_desktop_permission_level pattern.
   */
  async setKnowledgePacks(packIds: string[]): Promise<void> {
    await this.send({ cmd: 'set_knowledge_packs', packIds });
  }

  /**
   * Ask the sidecar to format the audit log as a Markdown or JSON
   * bundle. The bundle comes back as an `audit_export_ready` event
   * carrying `{ filename, content, format, mimeType }` so the caller
   * can open a save dialog.
   */
  async exportAuditLog(format: 'markdown' | 'json'): Promise<void> {
    await this.send({ cmd: 'export_audit_log', format });
  }

  /** Measure what a factory reset would remove, so the dialog can say what it
   *  costs BEFORE it costs it. The engine is core's — same one the extension
   *  runs, so the two surfaces cannot disagree about what a reset means. */
  async factoryResetScan(timeoutMs = 20000): Promise<{
    sizes: { id: string; bytes: number; approximate: boolean; empty: boolean }[];
    categories: { id: string; severity: 'ordinary' | 'permanent' | 'irreversible'; defaultSelected: boolean }[];
    error?: string;
  }> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: any) => { if (done) return; done = true; this.offAny(handler); clearTimeout(timer); resolve(v); };
      const handler = (event: SidecarEvent) => {
        if (event.event === 'factory_reset_scanned') finish(event as any);
      };
      // A generous timeout on purpose: the scan walks real trees and the one
      // it was written against was 19GB. Better a slow honest number than a
      // fast wrong one.
      const timer = setTimeout(() => finish({ sizes: [], categories: [], error: 'Scan timed out' }), timeoutMs);
      this.onAny(handler);
      this.send({ cmd: 'factory_reset_scan' }).catch(() => finish({ sizes: [], categories: [], error: 'Sidecar unavailable' }));
    });
  }

  /** Do it. `clearedStateKeys` comes back because a sidecar cannot reach the
   *  webview's localStorage — the UI finishes that half itself. */
  async factoryResetExecute(categories: string[], timeoutMs = 600000): Promise<{
    ok: boolean; removed?: number; bytesFreed?: number;
    failed?: { path: string; reason: string }[];
    clearedStateKeys?: string[]; error?: string;
  }> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: any) => { if (done) return; done = true; this.offAny(handler); clearTimeout(timer); resolve(v); };
      const handler = (event: SidecarEvent) => {
        if (event.event === 'factory_reset_done') finish(event as any);
      };
      const timer = setTimeout(() => finish({ ok: false, error: 'Reset timed out' }), timeoutMs);
      this.onAny(handler);
      this.send({ cmd: 'factory_reset_execute', categories }).catch(() => finish({ ok: false, error: 'Sidecar unavailable' }));
    });
  }

  /** Data sovereignty — seal everything under ~/.ava. Result arrives as a
   *  `backup_ready` event carrying the envelope, for the Tauri save dialog. */
  async exportBackup(passphrase: string): Promise<void> {
    await this.send({ cmd: 'export_backup', passphrase });
  }

  /** Plain-JSON snapshot of local data. Arrives as a `readable_ready` event. */
  async exportReadable(): Promise<void> {
    await this.send({ cmd: 'export_readable' });
  }

  /** Restore an encrypted .ava-backup. Result arrives as `backup_imported`. */
  async importBackup(content: string, passphrase: string, overwrite?: boolean): Promise<void> {
    await this.send({ cmd: 'import_backup', content, passphrase, overwrite: !!overwrite });
  }

  /** Export chosen data types. Files arrive as a `data_export_ready` event,
   *  each `{ name, content }`, for the Tauri save dialog. */
  async exportData(types: string[]): Promise<void> {
    await this.send({ cmd: 'export_data', types });
  }

  /** Restore one data type from a file. Result arrives as `data_imported`. */
  async importData(dataType: string, content: string): Promise<void> {
    await this.send({ cmd: 'import_data', dataType, content });
  }

  /**
   * Update the sidecar's working directory when user opens a new project folder.
   */
  async setWorkingDirectory(cwd: string): Promise<void> {
    await this.send({ cmd: 'set_cwd', cwd });
  }

  /** The mode, then each category the person set themselves. */
  async setPermission(mode: 'strict' | 'balanced' | 'autonomous', categories: Record<string, string> = {}): Promise<void> {
    await this.send({ cmd: 'set_permission', mode, categories });
  }

  async getAuditLog(): Promise<void> {
    await this.send({ cmd: 'get_audit_log' });
  }

  async getCategoryPermissions(): Promise<void> {
    await this.send({ cmd: 'get_category_permissions' });
  }

  /**
   * Update desktop automation settings on the live sidecar.
   */
  async updateDesktopAutomationSettings(settings: DesktopAutomationSettings): Promise<void> {
    await this.send({ cmd: 'update_desktop_automation_settings', settings });
  }

  /**
   * Handle desktop_request from sidecar — invoke Tauri Rust commands for
   * UIA-based automation (no pixel coords) and browser automation.
   */
  private async handleDesktopRequest(event: SidecarEvent): Promise<void> {
    const { requestId, action } = event;
    try {
      let result: unknown;
      switch (action) {
        case 'type_text':
          await invoke('type_text', { text: event.text });
          result = 'ok';
          break;
        case 'key_press':
          await invoke('key_press', { key: event.key });
          result = 'ok';
          break;
        case 'list_ui_elements':
          result = await invoke('list_ui_elements');
          break;
        case 'get_foreground_window_title':
          result = await invoke('get_foreground_window_title');
          break;
        case 'list_windows':
          result = await invoke('list_windows');
          break;
        case 'find_ui_element':
          result = await invoke('find_ui_element', { name: event.name ?? event.text });
          break;
        case 'click_element':
          result = await invoke('click_element', { name: event.name ?? event.text });
          break;
        case 'focus_window':
          result = await invoke('focus_window', { name: event.name ?? event.text });
          break;
        // ── Vision lane (Phase C3) — screenshot for visual grounding +
        // coordinate click for visually-located elements.
        case 'capture_screen':
          result = await invoke('capture_screen');
          break;
        // ── Screen keying (Phase 3) — 32×32 grayscale thumbnail for
        // fork-point matching; gated by the vision consent sidecar-side.
        case 'screen_thumb':
          result = await invoke('screen_thumb');
          break;
        case 'click':
          result = await invoke('click', { x: event.x, y: event.y });
          break;
        case 'double_click':
          await invoke('double_click', { x: event.x, y: event.y });
          result = 'ok';
          break;
        case 'right_click':
          await invoke('right_click', { x: event.x, y: event.y });
          result = 'ok';
          break;
        case 'scroll':
          await invoke('scroll', { direction: event.direction, amount: event.amount });
          result = 'ok';
          break;
        case 'drag':
          await invoke('drag', { x: event.x, y: event.y, endX: event.endX, endY: event.endY });
          result = 'ok';
          break;
        // ── Visual preview (Phase 0D) — flash a click-through highlight box on
        // the target before Ava acts in Drive. Blocks ~ms; the click follows.
        case 'highlight_rect':
          await invoke('highlight_rect', {
            x: event.x, y: event.y, w: event.w, h: event.h, ms: event.ms,
          });
          result = 'ok';
          break;
        // ── Reveal the desktop (Phase 0E) — minimize all windows so desktop
        // icons become visible + clickable.
        case 'minimize_all':
          await invoke('minimize_all');
          result = 'ok';
          break;
        // ── Floating approval card (Phase 0F-2) — native always-on-top
        // Yes/No for mid-run irreversible confirms; the IDE stays minimized.
        case 'native_confirm':
          result = { approved: await invoke<boolean>('native_confirm', {
            title: event.title ?? 'Ava — approval needed',
            message: event.message ?? '',
          }) };
          break;

        // ── Browser automation — Playwright-backed headed Chromium driven
        // through Rust. Lives alongside UIA so the desktop agent can drive
        // either the OS or a visible browser inside the same loop.
        case 'launch_app':
          result = await invoke('launch_app', { name: event.name ?? event.text });
          break;
        case 'browser_launch':
          result = await invoke('browser_launch');
          break;
        case 'browser_send':
          result = await invoke('browser_send', {
            action: event.browserAction,
            params: event.params,
          });
          break;
        case 'browser_close':
          result = await invoke('browser_close');
          break;

        default:
          throw new Error(`Unknown desktop action: ${action}`);
      }
      await this.send({ cmd: 'desktop_response', requestId, result });
    } catch (err) {
      await this.send({
        cmd: 'desktop_response',
        requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Stop the sidecar process.
   */
  async stop(): Promise<void> {
    if (this.child) {
      // Tell the close handler this was deliberate so it doesn't trigger
      // the auto-respawn loop. Cleared in the close handler after read.
      this.intentionalStop = true;
      try {
        await this.child.kill();
      } catch { /* already dead */ }
      this.child = null;
      this.ready = false;
      // Reset the flag in case the close event lagged or never fires.
      setTimeout(() => { this.intentionalStop = false; }, 100);
    }
  }

  // ─── Event System ───────────────────────────────────────────────────────

  /**
   * Listen for a specific event type.
   */
  on(event: string, listener: EventListener): void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, new Set());
    }
    this.listeners.get(event)!.add(listener);
  }

  /**
   * Listen for ALL events (wildcard).
   */
  onAny(listener: EventListener): void {
    this.wildcardListeners.add(listener);
  }

  /**
   * Remove a listener.
   */
  off(event: string, listener: EventListener): void {
    this.listeners.get(event)?.delete(listener);
  }

  /**
   * Remove a wildcard listener.
   */
  offAny(listener: EventListener): void {
    this.wildcardListeners.delete(listener);
  }

  /**
   * Remove all listeners.
   */
  removeAllListeners(): void {
    this.listeners.clear();
    this.wildcardListeners.clear();
  }

  // ─── Internal ─────────────────────────────────────────────────────────

  private async send(data: Record<string, unknown>): Promise<void> {
    if (!this.child) {
      throw new Error('Sidecar not running');
    }
    const payload = JSON.stringify(data) + '\n';
    await this.child.write(payload);
  }

  /** Resolves once no turn is in flight (immediately if already idle). Used by
   *  programmatic sends (the room handoff seed) so they run as their own turn
   *  instead of being injected into a still-streaming one. Times out as a
   *  safety net if a terminal event never arrives. */
  waitForIdle(timeoutMs = 20000): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => { if (done) return; done = true; this.wildcardListeners.delete(probe); clearTimeout(timer); resolve(); };
      const probe: EventListener = () => { if (!this.busy) finish(); };
      const timer = setTimeout(finish, timeoutMs);
      this.wildcardListeners.add(probe);
    });
  }

  private emitEvent(type: string, event: SidecarEvent): void {
    // Track turn lifecycle so waitForIdle() can tell when the sidecar is free.
    if (type === 'stream_start' || type === 'auto_agent_start' || type === 'orchestration_start') this.busy = true;
    else if (type === 'done' || type === 'stopped' || type === 'cancelled' || type === 'error') this.busy = false;
    // Typed listeners
    const listeners = this.listeners.get(type);
    if (listeners) {
      for (const fn of listeners) {
        try { fn(event); } catch (err) { console.error('[sidecar listener error]', err); }
      }
    }
    // Wildcard listeners
    for (const fn of this.wildcardListeners) {
      try { fn(event); } catch (err) { console.error('[sidecar listener error]', err); }
    }
  }
}

// ─── Singleton ──────────────────────────────────────────────────────────────

let instance: SidecarManager | null = null;

export function getSidecar(): SidecarManager {
  if (!instance) {
    instance = new SidecarManager();
  }
  return instance;
}
