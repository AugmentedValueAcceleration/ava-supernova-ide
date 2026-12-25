#!/usr/bin/env node

/**
 * Ava Supernova IDE — Node.js Sidecar
 *
 * Runs @ava/core locally, communicating with the Tauri frontend
 * via NDJSON over stdin (commands) / stdout (events).
 *
 * Protocol:
 *   IDE → Sidecar:  { "cmd": "init"|"message"|"cancel"|"confirm"|"set_model"|"set_mode"|"clear"|"inject", ... }
 *   Sidecar → IDE:  { "event": "ready"|"stream_delta"|"tool_call_start"|..., ... }
 */

import { createInterface } from 'node:readline';
import { platform, homedir } from 'node:os';
import { join, dirname, basename, resolve as resolvePath } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, watch as fsWatch, statSync, renameSync, appendFileSync } from 'node:fs';
import { appendFile, readFile, writeFile, rm, cp } from 'node:fs/promises';

// ─── Resolve @ava/core ──────────────────────────────────────────────────────
// In monorepo: workspace link. Standalone: relative path fallback.
const __dirname = dirname(fileURLToPath(import.meta.url));

// The fonts PDFs are written with, shipped beside the bundled sidecar
// (resources/fonts). Unbundled (dev), core finds its own build cache.
if (!process.env.AVA_FONTS_DIR && existsSync(join(__dirname, 'fonts', 'NotoSans-Regular.ttf'))) process.env.AVA_FONTS_DIR = join(__dirname, 'fonts');

// Load .env from sidecar directory (dev) or next to the bundle (prod)
try {
  const envPath = join(__dirname, '.env');
  const envContent = readFileSync(envPath, 'utf-8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.replace(/\r/g, '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (!process.env[key]) process.env[key] = val;
    }
  }
} catch { /* no .env file — that's fine */ }

let core;
try {
  core = await import('@ava/core');
} catch {
  // Fallback: resolve from monorepo structure (packages/ide/sidecar → packages/core/dist)
  const corePath = join(__dirname, '..', '..', 'core', 'dist', 'index.js');
  core = await import(`file://${corePath.replace(/\\/g, '/')}`);
}

// The usage ledger (~/.ava/usage): every paid call this sidecar makes, one
// line each, shared with the extension — the Usage timeline (21 Nov 2026).
// Guarded: an older core without it must not stop the IDE starting.
try { core.configureUsageLedger?.({ surface: 'ide' }); } catch { /* counted by the old tally only */ }

/**
 * Creative generations in flight, for the rail in the sidebar.
 *
 * Jobs live HERE rather than in the canvas, which is the whole point: a clip
 * takes minutes, the operator navigates away, and the component that asked for
 * it unmounts. core's GenerationManager also persists them to
 * ~/.ava/generation-jobs.json, so one still rendering when the app closes can
 * be picked up next launch.
 *
 * Lazy, and null-tolerant: an older core without GenerationManager must not
 * take the sidecar down at startup over a progress indicator.
 */
let _generationManager = null;
function generationJobs() {
  if (_generationManager) return _generationManager;
  if (!core?.GenerationManager) return null;
  try {
    _generationManager = new core.GenerationManager();
    _generationManager.load().catch(() => {});
    _generationManager.onUpdate((jobs) => {
      // Running jobs PLUS anything finished in the last 30 seconds. Sending only
      // the running ones means a finished job vanishes from the list, so the
      // rail could show "working" but never "done" — and "done" is the whole
      // reason someone who walked away is watching it.
      const cutoff = Date.now() - 30_000;
      const visible = jobs.filter((j) =>
        (j.status !== 'complete' && j.status !== 'failed')
        || (j.completedAt ? Date.parse(j.completedAt) > cutoff : false));
      emit({ event: 'generation_progress', jobs: visible });
    });
  } catch {
    _generationManager = null;   // never worth failing a generation over
  }
  return _generationManager;
}

// Health subpath — gives the sidecar a Node-fs HealthPlanStore for the
// agent's health_plan_* tools. Same files the renderer reads/writes via
// the Tauri-fs store, so Ava-driven and UI-driven plans share storage.
let healthCore;
try {
  healthCore = await import('@ava/core/health');
} catch {
  const healthPath = join(__dirname, '..', '..', 'core', 'dist', 'health', 'index.js');
  healthCore = await import(`file://${healthPath.replace(/\\/g, '/')}`);
}

// For you (Health Part 4): the command centre's picks, built here where the
// person's profile is, against core's safety rules. Only slugs leave the machine.
let forYouCore;
try {
  forYouCore = await import('@ava/core/health/for-you');
} catch {
  const fyPath = join(__dirname, '..', '..', 'core', 'dist', 'health', 'for-you.js');
  forYouCore = await import(`file://${fyPath.replace(/\\/g, '/')}`);
}

// The optional bold Chinese/Japanese/Korean font pack for PDFs.
let pdfFontsCore;
try {
  pdfFontsCore = await import('@ava/core/authoring/pdf-fonts');
} catch {
  const pfPath = join(__dirname, '..', '..', 'core', 'dist', 'tools', 'authoring', 'pdf-fonts.js');
  pdfFontsCore = await import(`file://${pfPath.replace(/\\/g, '/')}`);
}

// The document viewer's spreadsheet reader (Documents 1.0 Part 4).
let sheetViewCore;
try {
  sheetViewCore = await import('@ava/core/authoring/sheet-view');
} catch {
  const svPath = join(__dirname, '..', '..', 'core', 'dist', 'tools', 'authoring', 'sheet-view.js');
  sheetViewCore = await import(`file://${svPath.replace(/\\/g, '/')}`);
}

// Desktop subpath — the five-persona conductor (runDesktopTrajectory) lives
// here. Drives Desktop Automation Mode turns instead of the regular agent loop.
let desktopCore;
try {
  desktopCore = await import('@ava/core/desktop');
} catch {
  const desktopPath = join(__dirname, '..', '..', 'core', 'dist', 'desktop', 'index.js');
  desktopCore = await import(`file://${desktopPath.replace(/\\/g, '/')}`);
}
const { NodeHealthPlanStore } = healthCore;

// Desktop TOOLS subpath — deliberately separate from registerBuiltins so the
// VS Code extension never links these classes into its bundle (Microsoft
// required their removal to reinstate it). The IDE ships outside the
// marketplace, so it opts in here. See core/src/tools/desktop-tools.ts.
let desktopToolsCore;
try {
  desktopToolsCore = await import('@ava/core/desktop-tools');
} catch {
  const desktopToolsPath = join(__dirname, '..', '..', 'core', 'dist', 'tools', 'desktop-tools.js');
  desktopToolsCore = await import(`file://${desktopToolsPath.replace(/\\/g, '/')}`);
}
const { registerDesktopTools } = desktopToolsCore;

// Learning subpath — pure progression derivation + the system-prompt context
// formatter, shared with the extension so both build identical Teach context.
let learningCore;
try {
  learningCore = await import('@ava/core/learning');
} catch {
  const learningPath = join(__dirname, '..', '..', 'core', 'dist', 'learning', 'index.js');
  learningCore = await import(`file://${learningPath.replace(/\\/g, '/')}`);
}
const { deriveProgression, formatLearnerContext } = learningCore;
// Projects-home subpath — a dependency-free leaf, so the sidecar, the renderer
// and the extension host all resolve "where do projects go" identically.
let projectsHomeCore;
try {
  projectsHomeCore = await import('@ava/core/projects/home');
} catch {
  const p = join(__dirname, '..', '..', 'core', 'dist', 'projects', 'projects-home.js');
  projectsHomeCore = await import(`file://${p.replace(/\\/g, '/')}`);
}
const { projectsHomeFrom } = projectsHomeCore;


// Authoring subpath — the Library's export button. The renderer cannot do
// this itself: rendering reads the file and writes a zip, which is Node work,
// and the extension host calls the very same exportDocument so the two
// surfaces cannot drift into producing different files.
let authoringCore;
try {
  authoringCore = await import('@ava/core/authoring');
} catch {
  const authoringPath = join(__dirname, '..', '..', 'core', 'dist', 'tools', 'authoring', 'index.js');
  authoringCore = await import(`file://${authoringPath.replace(/\\/g, '/')}`);
}
const { exportDocument } = authoringCore;

const {
  Agent,
  Conversation,
  ToolRegistry,
  ProviderRegistry,
  probeLocalServer, saveLocalServerInfo, readLocalServerInfo, setLocalModelContext,
  readLocalServers, saveLocalServers, localServersFile, normaliseBaseUrl, findLocalServers, refreshLocalServers, testLocalModel, LocalServersProvider, lmStudioServerOff, lmStudioOffAt,
  TaskManager,
  migrateGlobalTasksToSubfolder,
  runTaskOp,
  libraryIndexOp,
  taskManagerFor,
  setLogSink,
  describeCompressionReport,
  JournalManager,
  CheckpointManager,
  HistoryManager,
  buildSystemPrompt,
  buildPersonalityPrefix,
  loadPersonality,
  getHealthRoomPrefix,
  summariseTrainingLog,
  todayLocal,
  isRoutingMode,
  resolveMaestroCoordinator,
  resolveAuroraCoordinator,
  getDesignStudioPrefix,
  loadFreshDesignContext,
  coerceLoad,
  getTeachModePrefix,
  loadDecisionsState,
  getPlanModePrefix,
  getChatModePrefix,
  getBrainstormModePrefix,
  getWriteModePrefix,
  getWorkModePrefix,
  getWorkTalkPrefix,
  getSecurityModePrefix,
  HEALTH_PROFILE_FIELDS,
  humaniseSlug,
  summariseCookingTime,
  AVA_HOME,
  // Factory reset — the same engine the extension runs, so the two
  // surfaces cannot disagree about what a reset means.
  scanCategories,
  executeReset,
  resetCategories,
  ProviderHealthTracker,
  ResilientProvider,
  Conductor,
  resolveVisionDescriber,
  AutoCoordinator,
  IntentClassifier,
  MemorySession,
  AvaMemory,
  memoryPage,
  removeOldMemoryFiles,
  ensureOldMemoryImported,
  consolidateSession,
  resolveMemoryModel,
  memoryV4Root,
  ProjectIndexer,
  BriefingEngine,
  detectProjectRoot,
  loadProjectInstructions,
  setLocale,
  resolveLocale,
  installDatasetConsumer,
  trackUiGeneration,
  emitGenerationUserAction,
  BudgetTracker,
  exportEncryptedBackup,
  importEncryptedBackup,
  gatherBundle,
  // Per-type export/import — the SAME core implementation the extension uses,
  // so the two surfaces cannot drift apart.
  exportDataType,
  importDataType,
  isCoreDataType,
  NotImportableError,
  CORE_DATA_TYPES,
  haltIntent,
  createEmbeddingServiceFromConfig,
  loadMachineRules,
  appendMachineRule,
  // No accounts (1 Nov 2026): Design Studio runs on the user's own key, straight
  // to Qwen or MiniMax, whichever they chose; the matte runs on this machine.
  makeImage,
  makeVoice,
  startClip,
  finishClip,
  resolveMaker,
  readMakerChoices,
  saveMakerChoice,
  NO_MAKER_KEY,
  removeWhiteBackground,
  testProviderKey,
  mergeAccountFolders,
} = core;

// ── One-shot jobs ────────────────────────────────────────────────────────────
// `node sidecar --oneshot` reads ONE JSON command on stdin, writes ONE JSON line
// to stdout and exits. The IDE needs two things before a chat sidecar can exist
// — someone with no key yet never starts one:
//   - merge_account_folders: bring account-era ~/.ava/users/<id>/ data up into
//     ~/.ava, once, before any screen reads it (core mergeAccountFolders — the
//     same helper the extension runs).
//   - test_provider_key: test a pasted key before it is saved. The key comes in
//     on stdin, never argv, so it is not visible in the process list.
// AVA_ONESHOT is how the IDE asks now (node may only be given the script);
// --oneshot still works when run by hand.
if (process.env.AVA_ONESHOT === '1' || process.argv.includes('--oneshot')) {
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  try {
    const line = await new Promise((resolve) => {
      const r = createInterface({ input: process.stdin, terminal: false });
      r.once('line', (l) => { resolve(l); r.close(); });
      r.once('close', () => resolve(''));
    });
    const job = JSON.parse(line || '{}');
    if (job.cmd === 'merge_account_folders') {
      const report = await mergeAccountFolders(AVA_HOME, { preferredAccount: job.preferredAccount || undefined });
      out({ ok: true, report });
    } else if (job.cmd === 'tasks') {
      // A task screen's write with no chat sidecar running (no key yet): the
      // same core operation the sidecar runs, so tasks never need a key.
      const args = job.args || {};
      out({ ok: true, result: await runTaskOp(taskManagerFor(AVA_HOME, args.projectRoot), String(job.op || ''), args) });
    } else if (job.cmd === 'library_index') {
      // A Library save, rename or delete with no chat sidecar running.
      out({ ok: true, result: await libraryIndexOp(String(job.op || ''), job.args || {}) });
    } else if (job.cmd === 'test_provider_key') {
      const result = await testProviderKey(String(job.provider || ''), String(job.apiKey || ''));
      out({ ok: true, result });
    } else {
      out({ ok: false, error: `Unknown one-shot command: ${job.cmd}` });
    }
  } catch (err) {
    out({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
  process.exit(0);
}

// Install the dataset capture consumer once at sidecar boot. No-op for
// any user who hasn't opted in via ~/.ava/datasets/config.json — defaults
// are all-off, so this just opens the subscription. When the user toggles
// capture on from the IDE Settings page, events start landing without a
// sidecar restart (consumer reads config every 30s).
if (typeof installDatasetConsumer === 'function') {
  try { installDatasetConsumer(); } catch { /* ignore */ }
}

// ── Creative Studio dataset capture (Phase 3) ────────────────────────────────
// The IDE renderer generates via the platform API directly (outside any agent
// trajectory), and the dataset consumer lives here in the sidecar — so the
// renderer can't emit. It sends us two commands: 'creative_generation' (after a
// generation finishes) and 'creative_user_action' (kept/retried/discarded). We
// emit the shape-only events through core, keeping an assetId → completeEventId
// map so a later action links back to the generation. Best-effort; capture must
// never break generation.
const creativeGenLinks = new Map();
async function handleCreativeGeneration(data) {
  if (typeof trackUiGeneration !== 'function') return;
  try {
    const { completeEventId } = await trackUiGeneration(
      {
        type: data.genType,
        model: data.model || 'unknown',
        prompt: data.prompt || '',
        paramsSummary: data.paramsSummary || '',
        surface: 'ide',
      },
      async (tracker) => {
        if (data.success === false) tracker.fail(data.error || 'generation failed');
        else tracker.complete();
      },
    );
    if (data.assetId && completeEventId) creativeGenLinks.set(data.assetId, completeEventId);
  } catch { /* dataset capture must never break the sidecar */ }
}
function handleCreativeUserAction(data) {
  if (typeof emitGenerationUserAction !== 'function') return;
  try {
    const cid = creativeGenLinks.get(data.assetId);
    if (cid) emitGenerationUserAction({ completeEventId: cid, action: data.action, surface: 'ide' });
  } catch { /* non-fatal */ }
}

// ── Design Studio — shape-as-dial generation (mirror of the extension's
// DashboardPanel.handleAssetForgeGenerate) ──────────────────────────────────
// The canvas hands us the armature + art-director prompt and we run the two-hop
// pipeline on the user's OWN key: the image (an edit when there is a
// reference image) → matte ON THIS MACHINE (white → transparent). The matte is
// non-fatal — on failure we return the raw generated URL so the result is still
// usable. Result comes back as an `asset_forge_result` event.
/** Who makes this kind of piece, Qwen or MiniMax, on the user's own key. Null with neither key. */
function makerFor(kind) {
  const state = globalThis._sharedState || {};
  return resolveMaker(kind, { qwen: state.qwenApiKey, minimax: state.minimaxApiKey });
}

/** Bytes of an image: a data: URL or a remote one. */
async function imageBytes(url) {
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    return new Uint8Array(Buffer.from(url.slice(comma + 1), 'base64'));
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download the image (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

async function handleAssetForgeGenerate(body) {
  const maker = makerFor('image');
  if (!maker) {
    emit({ event: 'asset_forge_result', success: false, error: NO_MAKER_KEY });
    return;
  }
  try {
    // 1) Generate — the reference image (the shape armature) guides the material.
    const gen = await makeImage(maker, {
      prompt: body.prompt, referenceImage: body.referenceImage,
      size: body.size || '1024*1024', negativePrompt: body.negativePrompt,
    });
    // 2) Bring it home as a data: URL — the webview's fetch is CSP-restricted to
    // same-origin, so it can't pull the raw URL's bytes itself. Icon lane
    // only: matte here. Free-form images (matte === false) keep their
    // background — a hero / banner / illustration must not get cut out.
    let dataUrl = gen.url;
    try {
      const bytes = await imageBytes(gen.url);
      if (body.matte !== false) {
        const { png } = await removeWhiteBackground(bytes);
        dataUrl = `data:image/png;base64,${png.toString('base64')}`;
      } else {
        dataUrl = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
      }
    } catch { /* keep the raw url */ }
    emit({ event: 'asset_forge_result', success: true, dataUrl, rawUrl: gen.url, model: gen.model });
  } catch (err) {
    emit({ event: 'asset_forge_result', success: false, error: err instanceof Error ? err.message : 'Generation failed' });
  }
}

// ─── Git: what repo, which branch ─────────────────────────────────────
//
// The status bar used to print the literal string 'main'. It had never read
// git, so it said "main" while the operator sat on `development` — a coding
// tool stating the wrong branch with total confidence, which is worse than
// stating nothing, because you believe it right up until you commit.
//
// Everything here degrades to a usable answer rather than throwing: a folder
// that is not a repo still has a NAME, and the bar shows that with no branch
// beside it.

/** Run one git command in the project folder. Resolves null on any failure. */
function gitRun(args, cwd) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 4000, windowsHide: true }, (err, stdout) => {
      resolve(err ? null : String(stdout || '').trim());
    });
  });
}

/**
 * The repository name a person would recognise.
 *
 * Prefers the `origin` remote, because the operator asked for "the GitHub
 * repo" and a checkout folder is often renamed or nested. Falls back to the
 * folder name when there is no remote, which is still true and still useful.
 */
function repoNameFromRemote(remote) {
  if (!remote) return null;
  // git@github.com:Org/Repo.git  |  https://github.com/Org/Repo.git  |  .../Repo
  const cleaned = remote.replace(/\.git$/i, '').replace(/\/+$/, '');
  const tail = cleaned.split(/[/:]/).filter(Boolean).pop();
  return tail || null;
}

async function handleGitInfo(requestedCwd) {
  // The folder comes from the CALLER, the way every other command here takes
  // its cwd (see the dashboard's `cwd: localStorage.getItem(...)` callers).
  // The first version of this read globalThis.__avaProjectRoot instead, which
  // is set once at init and never again — so after switching project it
  // cheerfully reported the folder the sidecar had booted with. Same class of
  // bug as the hardcoded 'main' it replaced: confident, and wrong.
  //
  // Same guard as the init path: resolve it, and refuse anything with '..'
  // rather than letting a traversal pick the directory git runs in.
  let root = globalThis.__avaProjectRoot || process.cwd();
  if (typeof requestedCwd === 'string' && requestedCwd.trim() && requestedCwd !== '.' && requestedCwd !== '~') {
    const candidate = resolvePath(requestedCwd.trim());
    if (!candidate.includes('..')) root = candidate;
  }
  const name = basename(root) || root;

  const inside = await gitRun(['rev-parse', '--is-inside-work-tree'], root);
  if (inside !== 'true') {
    emit({ event: 'git_info', repo: name, branch: null, isRepo: false, root });
    return;
  }

  let branch = await gitRun(['rev-parse', '--abbrev-ref', 'HEAD'], root);
  if (branch === 'HEAD') {
    // Detached. Saying "HEAD" would be technically true and useless, so say
    // what it actually is.
    const sha = await gitRun(['rev-parse', '--short', 'HEAD'], root);
    branch = sha ? `detached @ ${sha}` : 'detached';
  }

  const remote = await gitRun(['config', '--get', 'remote.origin.url'], root);
  emit({
    event: 'git_info',
    repo: repoNameFromRemote(remote) || name,
    branch: branch || null,
    isRepo: true,
    remote: remote || null,
    root,
  });
}

// speech_rate, volume } and the chosen maker reads it on the user's own key, then we proxy the audio to
// a data: URL — Qwen's url is cross-origin with no CORS, which breaks the
// webview's Web Audio decode (the waveform) and can block playback. Result comes
// back as an `asset_forge_voice_result` event carrying the audio URL.
async function handleAssetForgeVoice(body, designRequestId, title) {
  const maker = makerFor('voice');
  // Answer the waiting design tool from HERE, and register the read so it shows
  // in the sidebar rail. Voice is synchronous, so the window in which the canvas
  // could unmount is seconds rather than minutes \u2014 but it is the identical
  // shape that lost a clip in the extension, and small is not none.
  const gm = generationJobs();
  const jobId = `ds-voice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  gm?.create({ id: jobId, type: 'voice', prompt: body.text || '', filename: 'voiceover.mp3', targetPath: '' });
  const answer = (r) => {
    if (!designRequestId) return;
    const pending = pendingDesignTools.get(designRequestId);
    if (!pending) return;   // already resolved, or timed out - nothing to do
    clearTimeout(pending.timer);
    pendingDesignTools.delete(designRequestId);
    pending.resolve(r);
  };
  if (!maker) {
    emit({ event: 'asset_forge_voice_result', success: false, error: NO_MAKER_KEY });
    gm?.fail(jobId, NO_MAKER_KEY);
    answer({ ok: false, error: NO_MAKER_KEY });
    return;
  }
  try {
    // speech_rate and volume, not `instructions`: written direction is
    // ignored entirely. Emotion reaches MiniMax only.
    const data = await makeVoice(maker, {
      text: body.text, voice: body.voice, language: body.language_type,
      speechRate: body.speech_rate, volume: body.volume, emotion: body.emotion,
    });
    if (!data.url) {
      emit({ event: 'asset_forge_voice_result', success: false, error: 'No audio returned' });
      gm?.fail(jobId, 'No audio returned');
      answer({ ok: false, error: 'No audio returned' });
      return;
    }
    gm?.update(jobId, { status: 'downloading', progress: 88 });
    // Proxy cross-origin audio to a same-origin data: URL so the waveform decodes.
    let audioUrl = data.url;
    if (/^https?:/i.test(audioUrl)) {
      try {
        const audioRes = await fetch(audioUrl);
        if (audioRes.ok) {
          const buf = Buffer.from(await audioRes.arrayBuffer());
          const mime = audioRes.headers.get('content-type') || 'audio/wav';
          audioUrl = `data:${mime};base64,${buf.toString('base64')}`;
        }
      } catch { /* fall back to the raw url */ }
    }
    emit({ event: 'asset_forge_voice_result', success: true, url: audioUrl, prompt: body.text, model: data.model });
    // Until 25 Dec 2026 neither of these was said on success, so a finished read
    // stayed at 88% in the sidebar.
    gm?.complete(jobId, {});
    answer({ ok: true, data: { voice: data.voice } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Voice generation failed';
    emit({ event: 'asset_forge_voice_result', success: false, error: msg });
    gm?.fail(jobId, msg);
    answer({ ok: false, error: msg });
  }
}

// Proxy a cross-origin media URL to a same-origin data: URL so the webview can
// both play AND persist it — its fetch is CSP-restricted to same-origin, so it
// can't pull the raw platform/Wan URL's bytes itself. Falls back to the raw URL.
async function proxyMediaToDataUrl(url, fallbackMime) {
  try {
    if (!/^https?:/i.test(url)) return url;
    const res = await fetch(url);
    if (!res.ok) return url;
    const buf = Buffer.from(await res.arrayBuffer());
    const mime = res.headers.get('content-type') || fallbackMime;
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch { return url; }
}

// ── Design Studio — video lane (mirror of handleAssetForgeGenerate) ──
// The canvas hands us { prompt, duration, resolution } and we run the async
// pipeline on the user's own key: submit (→ task id), then poll
// until the clip is ready. The host has no serverless timeout so polling here
// is fine. Result comes back as an
// `asset_forge_video_result` event carrying the finished clip URL.
async function handleAssetForgeVideo(body, designRequestId, title) {
  // Answer the waiting design tool from HERE. It used to travel back through
  // the canvas, and in the extension that cost a real clip: the canvas parks a
  // resolver in a ref, a ref does not survive a remount, and a video takes
  // minutes. When it went, the tool sat until its timeout and told the operator
  // the canvas had not responded - about a video playing in front of them.
  // The rail reads these. Registered before the submit so a job appears the
  // moment the operator asks for it, not when the maker gets round to it.
  const gm = generationJobs();
  const jobId = `ds-video-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  gm?.create({
    id: jobId,
    type: 'video',
    prompt: body.prompt || '',
    filename: 'video.mp4',
    targetPath: '',
  });
  const answer = (r) => {
    if (!designRequestId) return;
    const pending = pendingDesignTools.get(designRequestId);
    if (!pending) return;   // already resolved, or timed out - nothing to do
    clearTimeout(pending.timer);
    pendingDesignTools.delete(designRequestId);
    pending.resolve(r);
  };
  const maker = makerFor('video');
  if (!maker) {
    emit({ event: 'asset_forge_video_result', success: false, error: NO_MAKER_KEY });
    gm?.fail(jobId, NO_MAKER_KEY);
    answer({ ok: false, error: NO_MAKER_KEY });
    return;
  }
  try {
    // 1) Submit — the maker accepts the job and hands back a task id.
    const { taskId, model: videoModel, seconds } = await startClip(maker, {
      prompt: body.prompt, duration: body.duration, resolution: body.resolution, aspect: body.aspect,
    });
    // Accepted and queued. The bar advances on STAGE, never on a guessed
    // percentage — the status endpoint reports a state and no number.
    gm?.update(jobId, { status: 'generating', progress: 35 });
    // 2) Poll until terminal (5s, backing off to 15s; generous ceiling).
    const final = await finishClip(maker, taskId, { ceilingMs: VIDEO_POLL_CEILING_MS })
      .then((url) => ({ success: true, url }))
      .catch((e) => ({ success: false, error: e instanceof Error ? e.message : String(e) }));
    if (final.success) {
      // prompt + title ride along so the canvas can save to the gallery from
      // the EVENT. The IDE's gallery write is front-end (Tauri fs) so it cannot
      // move down here, but it must not depend on a ref set before the wait.
      gm?.update(jobId, { status: 'downloading', progress: 88 });
      emit({ event: 'asset_forge_video_result', success: true, url: await proxyMediaToDataUrl(final.url, 'video/mp4'), prompt: body.prompt, title, model: videoModel });
      gm?.complete(jobId, { url: final.url });
      answer({ ok: true, data: { duration: seconds } });
    } else {
      const msg = final.error || 'Video generation failed';
      emit({ event: 'asset_forge_video_result', success: false, error: msg });
      gm?.fail(jobId, msg);
      answer({ ok: false, error: msg });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Video generation failed';
    emit({ event: 'asset_forge_video_result', success: false, error: msg });
    gm?.fail(jobId, msg);
    answer({ ok: false, error: msg });
  }
}

// ─── State ──────────────────────────────────────────────────────────────────

let agent = null;
let conductor = null;
let autoCoordinator = null;
// The fleet you built that the chat is on (`fleet:<id>`), so an edit to it, or to
// the local servers, re-applies the fleet rather than one of its models.
let currentFleetKey = null;
let conversation = null;
// Conversation history → the SAME ~/.ava/history/*.json
// files the extension + CLI write, via core's HistoryManager. So a user who
// switches extension → IDE picks up their conversations with zero effort.
let historyManager = null;
let toolRegistry = null;
// Ava's memory (memory v4, ~/.ava/memory): one store of plain files, shared
// with the extension, the CLI and the hub. The old memory is only read once,
// by the import. Mirrors the extension.
let memorySession = null;
// The embedding settings memory last opened with, so a folder change reopens it the same way.
let memoryEmbeddingConfig = {};
/** Open memory for a project folder (first start: bring the old memory across once). */
let memoryProjectRoot = null;
async function openMemorySession(projectRoot) {
  memoryProjectRoot = projectRoot ?? null;
  const root = memoryV4Root();
  try {
    await ensureOldMemoryImported(new AvaMemory({ root }), AVA_HOME, (m) => emit({ event: 'info', message: m }));
    const session = await MemorySession.open({ root, projectPath: projectRoot ?? null, embeddingService: createEmbeddingServiceFromConfig(memoryEmbeddingConfig), profileHome: AVA_HOME });
    emit({ event: 'info', message: `Memory open (${root})${session.project ? `, project ${session.project.name}` : ''}` });
    return session;
  } catch (err) {
    emit({ event: 'info', message: `Memory could not open ${root}: ${err.message}` });
    return null;
  }
}
// Desktop mode's learned steps: machine know-how, kept out of Ava's memory.
let desktopStepsStore = null;
async function desktopSteps() {
  if (!desktopStepsStore) desktopStepsStore = await core.DesktopLearnedSteps.open(AVA_HOME);
  return desktopStepsStore;
}
// The fleet's own low-cost model for memory v4's end-of-session tidy-up.
let memoryModel = null;
// The Memory page's store: the same folder memorySession uses, opened even
// before a session exists (the page can be open with no chat started).
let memoryV4PageStore = null;
function memoryV4Store() {
  const root = memoryV4Root();
  if (!memoryV4PageStore || memoryV4PageStore.root !== root) memoryV4PageStore = new AvaMemory({ root });
  return memoryV4PageStore;
}
/** The sidebar badge (waiting for a yes) and the Command Centre's memory card. */
async function emitMemoryV4Status() {
  const mem = memoryV4Store();
  let pending = 0;
  let facts = 0;
  let latest = null;
  try {
    pending = (await mem.listFacts('pending')).length;
    const all = await mem.listFacts('fact');
    facts = all.length;
    latest = all.reduce((a, f) => (!a || f.from > a.from ? f : a), null)?.text ?? null;
  } catch { /* a count is not worth failing over */ }
  emit({ event: 'memory_v4_status', on: true, pending, facts, latest });
}

/** Memory v4 tidy-up model for a fleet (or, for a single model, any key held). Mirrors the extension. */
function pickMemoryModel(providerRegistry, sharedState, fleet, current) {
  if (!memorySession || !providerRegistry) return null;
  const availableProviders = new Set();
  if (sharedState.qwenApiKey) availableProviders.add('qwen');
  if (sharedState.minimaxApiKey) availableProviders.add('minimax');
  if (sharedState.kimiApiKey) availableProviders.add('kimi');
  if (sharedState.deepseekApiKey) availableProviders.add('deepseek');
  if (sharedState.mistralApiKey) availableProviders.add('mistral');
  // No key but a local model: the tidy-up runs on that (core decides it is local).
  return resolveMemoryModel(providerRegistry, availableProviders, fleet || undefined, fleet ? null : current);
}
let journalManager = null;
// Init lifecycle — flips true at the start of handleInit, false on
// completion or failure. handleMessage uses this to distinguish "init
// in flight, please wait" from "no init was ever attempted, real
// error" so a fast user click after spawn doesn't hit a misleading
// "Not initialized" error.
let initInFlight = false;
let taskManager = null;

/**
 * The IDE chat's own log (1 Dec 2026): ~/.ava/logs/ide.log. The sidecar kept
 * none, so a failed compression — or any warning from core — left no trace.
 * Kept small: past 2 MB the file becomes ide.log.old and a new one starts.
 */
const IDE_LOG = join(AVA_HOME, 'logs', 'ide.log');
let ideLogChecked = 0;
function ideLog(line) {
  try {
    mkdirSync(join(AVA_HOME, 'logs'), { recursive: true });
    if (Date.now() - ideLogChecked > 60_000) {
      ideLogChecked = Date.now();
      try { if (statSync(IDE_LOG).size > 2 * 1024 * 1024) renameSync(IDE_LOG, `${IDE_LOG}.old`); } catch { /* no file yet */ }
    }
    appendFileSync(IDE_LOG, `${new Date().toISOString()} ${line}\n`);
  } catch { /* the log must never break the chat */ }
}
setLogSink((level, message) => ideLog(`[core ${level}] ${message}`));
/** Stops the task-file watch that tells the screens to refresh. */
let stopTaskWatch = null;
let currentAbort = null;
let currentMode = 'work';

/**
 * The document open in the workspace pane, if any.
 *
 * Two jobs. It makes "tighten the second paragraph" work without the user
 * pasting a path — the surface knows what is open, so Ava should too. And
 * `editedByUser` carries the fact that the file moved under her, which is the
 * difference between re-reading and confidently describing a version that no
 * longer exists. Cleared once she has been told, so the warning appears on the
 * turn after the edit and not on every turn thereafter.
 */
let openDocument = null;
let isRunning = false;

// ─── Session reflection ─────────────────────────────────────────────────────
//
// Mirrors packages/extension/src/webview/AvaViewProvider.ts.
//
// Reflection used to have exactly ONE trigger here: handleInit, when a new
// session replaced an existing one. So it ran on a project or conversation
// switch and nowhere else — close the IDE after an evening's work and the
// whole session was lost. Worse than the extension, which at least had three
// transitions.
//
// It is worse again in this process specifically: the sidecar is killed when
// the Tauri app closes, so a fire-and-forget reflection at shutdown has even
// less chance of finishing than it did in the extension host. On Windows a
// killed child may receive no signal at all.
//
// So the idle timer is the PRIMARY path, not the backstop. Reflection happens
// when the session goes quiet, and shutdown is only a best-effort extra.
let idleReflectTimer = null;
/** User-turn count at last reflection, keyed by conversation id. A single
 *  counter would carry across a conversation switch and skip the new one. */
const lastReflectedTurns = new Map();
/** Ten minutes. Short windows would let a session feed its own memories back
 *  into its own context mid-flow, which is why reflection was kept off the hot
 *  path in the first place. */
const IDLE_REFLECT_MS = 10 * 60_000;

/** Reflect a session into memory, skipping material already reflected. */
async function reflectSession(conv) {
  if (!conv) return 0;
  const messages = conv.getMessages();
  const userTurns = messages.filter((m) => m.role === 'user').length;
  // The one writer is the end-of-session tidy-up, on the fleet's main model,
  // once per new material.
  if (memorySession) {
    if (!memoryModel || userTurns < 2) return 0;
    if (userTurns <= (lastReflectedTurns.get(conv.id) ?? 0)) return 0;
    const r = await consolidateSession({ session: memorySession, messages, provider: memoryModel.provider, model: memoryModel.model, log: (m) => emit({ event: 'info', message: m }) }).catch(() => null);
    lastReflectedTurns.set(conv.id, userTurns);
    if (r) void emitMemoryV4Status();
    if (r) emit({ event: 'info', message: `Memory tidy-up: ${r.dayLines} day lines, ${r.saved} saved, ${r.waiting} waiting for a yes, ${r.changed} changed, threads +${r.threadsOpened}/-${r.threadsClosed}` });
    return r ? r.saved + r.waiting + r.changed : 0;
  }
  return 0;
}

function cancelIdleReflection() {
  if (idleReflectTimer) {
    clearTimeout(idleReflectTimer);
    idleReflectTimer = null;
  }
}

/** Reflect once the session has been quiet. Cancelled by the next turn. */
function scheduleIdleReflection() {
  cancelIdleReflection();
  const conv = conversation;
  if (!conv) return;
  idleReflectTimer = setTimeout(() => {
    idleReflectTimer = null;
    void reflectSession(conv);
  }, IDLE_REFLECT_MS);
  // Never hold the process open just for this.
  idleReflectTimer.unref?.();
}

/** Bounded best-effort reflection when the process is going away. */
async function flushMemoryOnShutdown(timeoutMs = 4000) {
  cancelIdleReflection();
  if (!conversation) return;
  await Promise.race([
    reflectSession(conversation).then(() => undefined),
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}
// Second conversation thread — the focused "Ava Health & Fitness" room. Same
// agent + memory + tools as the main chat, but its own message history so
// health planning never lands in the main thread. The IDE's chat surfaces
// filter by `activeLane` (stamped on every emitted event). One run pipeline
// (the isRunning guard) → no concurrency, so a scalar lane is safe.
let healthConversation = null;
// Design Studio — the focused "Design Architect" lane. Its own thread so guided
// icon design never lands in the main chat (mirrors healthConversation).
let designConversation = null;
// Learning room — the focused "Ava Teach" lane. Unlike Health (one thread),
// each course owns its own conversation thread so progress + chat history are
// scoped per course (mirrors the extension's AvaViewProvider.learningConversations).
// Keyed by courseId, or '__lobby__' for the no-active-course landing thread.
const learningConversations = new Map();
const LEARNING_LOBBY_KEY = '__lobby__';
// The Brainstorm room: one thread per brainstorm, keyed by the brainstorm's id (sent as
// courseId — the room's thread key). Mirrors the extension's brainstormConversations.
const brainstormConversations = new Map();
let activeLane = 'main';

// Bracket tags the core agent's detectModeFromMessages() looks for at the
// start of a user message to apply MODE_ALLOWED_TOOLS. Without this prefix
// the agent ships ALL ~125 tool schemas every turn — fine for Qwen, but
// Mistral (Aurora) spirals on tool-stuffed prompts. Prepending the tag
// lets the agent shrink the schema list to the per-mode allowlist.
const MODE_PREFIX_TAG = {
  work:       '[Work Mode]',
  write:      '[Write Mode]',
  plan:       '[Plan Mode]',
  chat:       '[Chat Mode]',
  teach:      '[Teach Mode]',
  security:   '[Security Audit Mode]',
  desktop:    '[Desktop Automation Mode]',
};

/**
 * The FULL mode prefix, not just its tag.
 *
 * Each of these returns a block that already opens with the same tag as
 * MODE_PREFIX_TAG above — "[Plan Mode] You are Ava the Architect. Read-only…" —
 * and ends with the user's own text. So they REPLACE the bare tag rather than
 * being added to it; prepending both would announce the mode twice.
 *
 * Until 2026-08-19 the IDE sent only the tag. Core reads that tag and uses it
 * to RESTRICT her tools, so picking Plan or Security here took tools away and
 * never told her why — she had a smaller toolbox and no idea she was meant to
 * be a different thing. The extension has always sent the full prefix; this is
 * the parity fix, and it is wiring rather than authoring because every one of
 * these already exists and is already used over there.
 *
 * Teach, Health and Design are absent on purpose: those lanes build their own
 * room prefix further down, and their room tag drives the mode.
 */
/**
 * Where new projects go, as the user set it in ~/.ava/config.json.
 *
 * Read fresh each turn rather than cached at boot: someone who changes the
 * folder mid-session should not have to restart the app for Ava to notice.
 * Falls back to the default if the file is missing or unreadable.
 */
function resolveProjectsHome() {
  let configured;
  try {
    const raw = readFileSync(join(homedir(), '.ava', 'config.json'), 'utf-8');
    const value = JSON.parse(raw)?.preferences?.projectsHome;
    if (typeof value === 'string' && value.trim()) configured = value.trim();
  } catch { /* no config, or unreadable — the default applies */ }
  return projectsHomeFrom(homedir(), configured);
}

const MODE_PREFIX_FN = {
  work:       getWorkModePrefix,
  plan:       getPlanModePrefix,
  chat:       getChatModePrefix,
  // No brainstorm: it is the Brainstorm room's lane now (17 Nov 2026), not a
  // main-chat mode. The room builds its own prefix (see activeLane 'brainstorm').
  write:      getWriteModePrefix,
  security:   getSecurityModePrefix,
};

// Strip the mode tag + any leaked [Desktop state] / [What Ava knows] prefix
// blocks from a desktop message, leaving the clean user intent — so stored
// procedural memories and recall queries aren't polluted with scaffolding.
function cleanDesktopTask(content) {
  return String(content || '')
    .replace(/^\s*\[Desktop Automation Mode\]\s*/i, '')
    .replace(/^\s*\[What Ava knows about this machine\][\s\S]*?\n\n/i, '')
    .replace(/^\s*\[Desktop state\][\s\S]*?\n\n/i, '')
    .trim();
}

// Module-scoped so the handleMessage finally block can auto-close the
// Ava browser at end of turn. Toggled by the browserBridge inside
// handleInit.
let browserLaunched = false;

/** Map<confirmId, { resolve: Function }> */
const pendingConfirmations = new Map();

/** Map<requestId, { resolve: Function, reject: Function }> for desktop automation requests */
const pendingDesktop = new Map();
let desktopRequestId = 0;

/** Design Architect tool → canvas bridge. sharedState.designControl emits a
 *  `design_tool` event to the Design Studio webview and parks the resolver here,
 *  keyed by requestId; the webview's `design_tool_result` cmd fulfils it. Mirror
 *  of the extension's DashboardPanel.requestFromDesign / handleDesignToolResult. */
const pendingDesignTools = new Map();

/**
 * How long we keep asking Wan for a clip.
 *
 * Named once because TWO things wait on it - the poll loop and the design
 * tool's own timeout - and when they were separate numbers in the extension the
 * tool started giving up long before the poll did.
 *
 * Measured 28 August on wan3.0: two 30-second renders of the same shape took 8
 * minutes and 25. The spread is queue contention rather than clip length, so a
 * short clip is not reliably quick either. The old ceiling was 8 minutes, set
 * when wan2.5 made 5 and 10 second clips and nothing else.
 */
const VIDEO_POLL_CEILING_MS = 45 * 60 * 1000;
let designReqSeq = 0;

// ─── Secret working set ─────────────────────────────────────────────────────
//
// Session-lived in-memory store for granted secret values. Keyed by the
// opaque id that `secret_request` hands back to Ava as `{{secret:<id>}}`.
// When a tool's args contain a handle, the argsPreprocessor below
// substitutes the real value at execute time — the value never enters
// Ava's tool args, reasoning, or chat history. Cleared on chat reset.
//
// Persistence (OS keychain) is a separate follow-up feature; for now
// every session starts empty and the user re-enters values if needed.
const secretWorkingSet = new Map(); // Map<id, { label: string, value: string }>
const pendingSecretGrants = new Map(); // Map<grantId, { resolve, label }>

function clearSecretWorkingSet() {
  secretWorkingSet.clear();
}

async function requestSecretGrant(label, reason) {
  const grantId = crypto.randomUUID().slice(0, 8);
  return new Promise((resolve) => {
    pendingSecretGrants.set(grantId, { resolve, label });
    emit({
      event: 'secret_grant_request',
      grantId,
      label,
      reason: reason || '',
    });
  });
}

function handleSecretGrantResponse(data) {
  const pending = pendingSecretGrants.get(data.grantId);
  if (!pending) return;
  pendingSecretGrants.delete(data.grantId);
  if (data.deny || typeof data.value !== 'string' || data.value.length === 0) {
    pending.resolve(null);
    return;
  }
  const id = crypto.randomUUID();
  secretWorkingSet.set(id, { label: pending.label, value: data.value });
  pending.resolve({ id, label: pending.label });
}

/**
 * Grant a vault entry into the working set under an id the RENDERER chose.
 *
 * This is the composer path: the operator typed `@secret:<label>` themselves and
 * the renderer substituted the opaque `{{secret:<id>}}` handle into the message,
 * so the handle must resolve to something at tool-execute time. Typing the
 * reference IS the consent — no prompt.
 *
 * The value crosses the local stdio pipe to this process and stops here: it goes
 * into the session-lived working set only, never into the conversation, the model
 * request, or the saved transcript. Substitution happens in argsPreprocessor,
 * after the user has approved the tool call.
 */
function handleGrantSecret(data) {
  const id = typeof data?.id === 'string' ? data.id : '';
  const value = typeof data?.value === 'string' ? data.value : '';
  if (!id || !value) return;
  secretWorkingSet.set(id, { label: typeof data.label === 'string' ? data.label : id, value });
}

// Recursively replace `{{secret:<id>}}` tokens in strings with the
// working-set value for that id. Non-string / non-object values
// pass through. Unknown ids are left as the literal handle (safer
// than throwing — the downstream tool will then see a placeholder
// it can surface meaningfully rather than an unhelpful exception).
function substituteSecretHandles(args) {
  const HANDLE_RE = /\{\{secret:([^}\s]+)\}\}/g;
  const walk = (v) => {
    if (typeof v === 'string') {
      return v.replace(HANDLE_RE, (match, id) => {
        const entry = secretWorkingSet.get(id);
        return entry ? entry.value : match;
      });
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val);
      return out;
    }
    return v;
  };
  return walk(args);
}

/**
 * Send a desktop automation command to Tauri frontend and wait for the
 * response. The frontend calls the Tauri Rust command and sends back the
 * result.
 */
// Per-action timeout envelopes. Browser lifecycle actions are cold-start
// heavy: browser_launch spawns node + imports Playwright (~100MB of JS),
// and the first navigate boots Chromium itself — on a loaded machine that
// chain legitimately takes 20-40s. A flat 15s made the sidecar give up while
// the launch was still succeeding underneath it. Quick UIA actions keep the
// tight envelope so a genuinely-hung action still fails fast.
const DESKTOP_TIMEOUTS = {
  browser_launch: 60000,
  browser_send: 45000,   // navigate/snapshot ride this — page loads + first Chromium boot
  browser_close: 20000,
  // A human decision, not an I/O operation — the operator may be away from
  // the desk. 3 minutes, then the caller treats it as declined (safe default).
  native_confirm: 180000,
};

function desktopRequest(action, args = {}) {
  return new Promise((resolve, reject) => {
    // Kill-switch: reject immediately if the turn is already aborted, and
    // reject the moment it aborts mid-flight — so a long request (a slow
    // navigate, a stuck UIA call) can't outlive Ctrl+Alt+K.
    const sig = currentAbort?.signal;
    if (sig?.aborted) { reject(new Error('aborted')); return; }
    const requestId = `du_${++desktopRequestId}`;
    const timeoutMs = DESKTOP_TIMEOUTS[action] ?? 15000;
    let onAbort;
    const cleanup = () => { clearTimeout(timeout); if (sig && onAbort) sig.removeEventListener('abort', onAbort); };
    const timeout = setTimeout(() => {
      pendingDesktop.delete(requestId);
      cleanup();
      reject(new Error(`Desktop automation request timed out: ${action}`));
    }, timeoutMs);
    onAbort = () => { pendingDesktop.delete(requestId); cleanup(); reject(new Error('aborted')); };
    if (sig) sig.addEventListener('abort', onAbort, { once: true });

    pendingDesktop.set(requestId, {
      resolve: (result) => { cleanup(); resolve(result); },
      reject: (err) => { cleanup(); reject(err); },
    });

    emit({ event: 'desktop_request', requestId, action, ...args });
  });
}

/** Input bridge — text + key, plus coordinate click for the vision lane
 *  (UIA name-based targeting stays the primary path; coordinates are only
 *  used when an element was grounded visually). */
const inputBridge = {
  async typeText(text) { await desktopRequest('type_text', { text }); },
  async keyPress(key) { await desktopRequest('key_press', { key }); },
  async click(x, y) { await desktopRequest('click', { x, y }); },
  async doubleClick(x, y) { await desktopRequest('double_click', { x, y }); },
  async rightClick(x, y) { await desktopRequest('right_click', { x, y }); },
  async scroll(direction, amount) { await desktopRequest('scroll', { direction, amount }); },
  async drag(x, y, endX, endY) { await desktopRequest('drag', { x, y, endX, endY }); },
  async highlight(x, y, w, h, ms) { await desktopRequest('highlight_rect', { x, y, w, h, ms }); },
  async minimizeAll() { await desktopRequest('minimize_all'); },
};

/**
 * Vision bridge (Phase C3) — visual grounding for windows the accessibility
 * tree and DOM can't see. Cloud lane: screenshot → Holo (H Company, OpenAI-
 * compatible) → {x,y} in [0,1000] → screen pixels. The user's perception
 * setting gates everything: 'off' = never capture; the local lane lands when
 * the packaged small models ship. A screenshot ONLY leaves the machine on
 * the cloud lane the user explicitly enabled.
 */
const visionBridge = {
  // Modes are CONSENT, not preference. On-device or off:
  //   'off'   — never capture the screen.
  //   'local' — on-device model only. The screenshot never leaves the machine.
  //
  // The cloud lane was removed on 2026-09-03. There is no key to add and no
  // fallback to fall through to, which is a stronger promise than the one
  // "never falls through to cloud" used to make.
  /** Structured lane + honesty (verified?) via the shared core probe, so Scout
   *  advertises vision truthfully — on-device vision stays unverified until
   *  its quality and latency have actually been measured. */
  capability() {
    const ss = globalThis._sharedState || {};
    return desktopCore.probeVisionCapability({
      visionMode: ss.desktopVisionMode || 'off',
      localModelInstalled: !!ss.localVisionEndpoint,
    });
  },
  isAvailable() {
    return this.capability().available;
  },
  async localize(targetDescription) {
    const ss = globalThis._sharedState || {};
    if (!this.isAvailable()) return null;
    const shot = await desktopRequest('capture_screen');
    const { image, width, height, originX = 0, originY = 0 } = shot?.data ?? shot ?? {};
    if (!image) return null;

    // Normalized [0,1000] from the on-device model. There is no other lane:
    // the screenshot is read by a process on this machine and goes nowhere.
    // isAvailable() above already returned false if the model is not running,
    // so reaching here means the local endpoint is live.
    const norm = await holoLocalizeLocal(ss.localVisionEndpoint, image, targetDescription);
    if (!norm) return null;
    // Map normalized [0,1000] back to PHYSICAL virtual-screen pixels: the image
    // spans the whole virtual desktop, so add its origin (negative when a
    // monitor sits left of/above primary). This is the space SetCursorPos clicks.
    return {
      x: Math.round(originX + (norm.x / 1000) * (width || 0)),
      y: Math.round(originY + (norm.y / 1000) * (height || 0)),
    };
  },
};

/**
 * Private-lane engine management. When the user picks Private and the model
 * is installed, the sidecar runs llama-server on localhost and registers the
 * endpoint. Idempotent; killed with the sidecar so nothing lingers.
 */
let localVisionProc = null;
async function ensureLocalVisionServer() {
  const ss = globalThis._sharedState || {};
  if (ss.localVisionEndpoint) return ss.localVisionEndpoint;
  const { existsSync } = await import('node:fs');
  const { spawn } = await import('node:child_process');
  const model = join(AVA_HOME, 'models', 'holo-3.1-08b-Q4_K_M.gguf');
  const mmproj = join(AVA_HOME, 'models', 'mmproj-holo-3.1-08b-f16.gguf');
  const bin = join(AVA_HOME, 'bin', 'llama-server.exe');
  if (!existsSync(model) || !existsSync(mmproj) || !existsSync(bin)) return null;
  const port = 8123;
  localVisionProc = spawn(bin, [
    '-m', model, '--mmproj', mmproj,
    '--port', String(port), '--host', '127.0.0.1', '-c', '8192', '--jinja',
  ], { stdio: 'ignore', detached: false });
  localVisionProc.on('exit', () => {
    localVisionProc = null;
    if (globalThis._sharedState) globalThis._sharedState.localVisionEndpoint = null;
  });
  // Wait for the model to load (~15-30s on first start).
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 45; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.ok) {
        ss.localVisionEndpoint = base;
        emit({ event: 'info', message: 'Private vision: on-device model loaded.' });
        return base;
      }
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 2000));
  }
  emit({ event: 'info', message: 'Private vision: local engine failed to start.' });
  try { localVisionProc?.kill(); } catch { /* already dead */ }
  return null;
}
process.on('exit', () => { try { localVisionProc?.kill(); } catch { /* gone */ } });

// Best-effort reflection when the process is asked to go away.
//
// The Tauri shell kills this process on quit, so these may not fire at all —
// on Windows a killed child often receives no signal. That is precisely why
// the idle timer above is the primary path and this is only an extra chance,
// not the mechanism.
let shuttingDown = false;
for (const sig of ['SIGTERM', 'SIGINT', 'SIGBREAK', 'SIGHUP']) {
  try {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      flushMemoryOnShutdown()
        .catch(() => {})
        .finally(() => process.exit(0));
    });
  } catch { /* signal unsupported on this platform */ }
}

// Where the packaged model files are hosted. Overridable for testing;
// the public host is decided by the operator (publishing is held) — until
// it exists the download button reports an honest error instead of working
// by accident.
const LOCAL_VISION_BASE_URL = process.env.AVA_VISION_MODEL_BASE
  || 'https://github.com/AugmentedValueAcceleration/ava-models/releases/download/holo-vision-v1';
// Published 2026-07-03 at github.com/AugmentedValueAcceleration/ava-models
// (holo-vision-v1). Exact byte sizes from the release assets — used for
// download progress. The runner zip extracts into ~/.ava/bin (llama-server
// is a thin exe over a family of DLLs; shipping the whole build is the only
// robust shape) via Windows' native bsdtar.
const LOCAL_VISION_FILES = [
  { name: 'holo-3.1-08b-Q4_K_M.gguf', bytes: 672_330_784, dir: 'models' },
  { name: 'mmproj-holo-3.1-08b-f16.gguf', bytes: 204_987_776, dir: 'models' },
  { name: 'llama-server-win-x64.zip', bytes: 32_155_384, dir: 'bin', extract: true },
];

/** One-time Private-lane model download with progress events. */
async function handleDownloadLocalVisionModel() {
  const { mkdir, rename, unlink } = await import('node:fs/promises');
  const { createWriteStream, existsSync } = await import('node:fs');
  const modelsDir = join(AVA_HOME, 'models');
  const binDir = join(AVA_HOME, 'bin');
  await mkdir(modelsDir, { recursive: true });
  await mkdir(binDir, { recursive: true });
  const totalBytes = LOCAL_VISION_FILES.reduce((s, f) => s + f.bytes, 0);
  let doneBytes = 0;
  try {
    for (const f of LOCAL_VISION_FILES) {
      const destDir = f.dir === 'bin' ? binDir : modelsDir;
      const dest = join(destDir, f.name);
      // For the runner zip, "already installed" means the EXTRACTED binary
      // exists (the zip itself is deleted after extraction).
      const already = f.extract ? existsSync(join(binDir, 'llama-server.exe')) : existsSync(dest);
      if (already) { doneBytes += f.bytes; continue; }
      const resp = await fetch(`${LOCAL_VISION_BASE_URL}/${f.name}`);
      if (resp.status === 404) {
        throw new Error(`The model package is missing '${f.name}' — the release at ${LOCAL_VISION_BASE_URL} may be incomplete. Cloud vision (your own H Company key) works today.`);
      }
      if (!resp.ok || !resp.body) throw new Error(`download failed (${resp.status}) for ${f.name}`);
      const tmp = `${dest}.part`;
      const out = createWriteStream(tmp);
      const reader = resp.body.getReader();
      let lastPct = -1;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.write(Buffer.from(value));
        doneBytes += value.byteLength;
        const pct = Math.min(99, Math.floor((doneBytes / totalBytes) * 100));
        if (pct !== lastPct) { lastPct = pct; emit({ event: 'local_vision_download_progress', pct }); }
      }
      await new Promise((res, rej) => out.end((err) => err ? rej(err) : res()));
      await rename(tmp, dest);
      if (f.extract) {
        // Windows ships bsdtar (System32\tar.exe), which extracts zips —
        // no unzip dependency needed. The runner is llama-server.exe plus
        // its DLL family; everything lands flat in ~/.ava/bin.
        const { spawnSync } = await import('node:child_process');
        const tar = process.platform === 'win32'
          ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
          : 'tar';
        const res = spawnSync(tar, ['-xf', dest, '-C', destDir]);
        if (res.status !== 0) {
          throw new Error(`runner extraction failed: ${(res.stderr?.toString() || res.error?.message || 'unknown').slice(0, 140)}`);
        }
        await unlink(dest).catch(() => {}); // the zip has served its purpose
        if (!existsSync(join(binDir, 'llama-server.exe'))) {
          throw new Error('runner extracted but llama-server.exe is missing — the package may be malformed');
        }
      }
    }
    emit({ event: 'local_vision_download_done' });
    emit({ event: 'info', message: 'Private vision: model downloaded and installed.' });
    // If the user is already on Private, bring the engine up now.
    if ((globalThis._sharedState?.desktopVisionMode || 'off') === 'local') {
      ensureLocalVisionServer().catch(() => {});
    }
  } catch (err) {
    emit({ event: 'local_vision_download_error', message: err?.humanMessage || err?.message || String(err) });
  }
}

/** Private lane — on-device llama-server (OpenAI-compatible), localhost only. */
async function holoLocalizeLocal(endpoint, imageB64, targetDescription) {
  const resp = await fetch(`${endpoint}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: 'holo',
      max_tokens: 128,
      chat_template_kwargs: { enable_thinking: false },
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: `data:image/png;base64,${imageB64}` } },
          { type: 'text', text: `Localize this element on the screenshot: ${targetDescription}\nReturn ONLY the coordinates as JSON {"x": <0-1000>, "y": <0-1000>} (normalized to the image). No prose.` },
        ],
      }],
    }),
  });
  if (!resp.ok) throw new Error(`Local vision failed (${resp.status})`);
  const data = await resp.json();
  return parseHoloCoords(data?.choices?.[0]?.message?.content);
}

/** Tolerant coordinate parse: {"x":512,"y":340} | Click(512, 340) | (512, 340) */
function parseHoloCoords(text) {
  const m = String(text ?? '').match(/"x"\s*:\s*(\d+(?:\.\d+)?)\s*,\s*"y"\s*:\s*(\d+(?:\.\d+)?)/)
    || String(text ?? '').match(/\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\)/);
  if (!m) return null;
  const x = Number(m[1]); const y = Number(m[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

// (The platform-hosted vision lane was removed 2026-07-02 — cloud vision is
// BYOK-only so Ava's servers are never in the screenshot data path. If it
// returns, it returns as a deliberately priced feature, not a fallback.)

/** App launcher bridge — narrow scoped replacement for `bash` in desktop mode. */
const appLauncherBridge = {
  async launch(app) {
    const result = await desktopRequest('launch_app', { name: app });
    return result.data;
  },
};

/** UI Automation bridge — structured element detection */
const uiaBridge = {
  async listElements() {
    const result = await desktopRequest('list_ui_elements');
    return result.data;
  },
  async findElement(name) {
    const result = await desktopRequest('find_ui_element', { name });
    return result.data;
  },
  async clickElement(name) {
    const result = await desktopRequest('click_element', { name });
    return result.data;
  },
  async focusWindow(name) {
    const result = await desktopRequest('focus_window', { name });
    return result.data;
  },
  async foregroundWindowTitle() {
    const result = await desktopRequest('get_foreground_window_title');
    return typeof result?.data === 'string' ? result.data : '';
  },
  async listWindows() {
    const result = await desktopRequest('list_windows');
    return Array.isArray(result?.data) ? result.data : [];
  },
};

/**
 * Snapshot current desktop state for injection into the model's context
 * at the start of a desktop-mode turn. Gives Ava real eyes instead of
 * making her guess. Short timeout + swallowed errors — a failed capture
 * must never block the agent from running.
 *
 * Returns an empty string on failure, which callers detect to skip the
 * inject entirely rather than pollute context with noise.
 */
async function captureDesktopContext() {
  try {
    const [title, elementsRaw, windowsRaw] = await Promise.all([
      uiaBridge.foregroundWindowTitle().catch(() => ''),
      uiaBridge.listElements().catch(() => []),
      uiaBridge.listWindows().catch(() => []),
    ]);
    const windows = Array.isArray(windowsRaw) ? windowsRaw : [];

    const elements = Array.isArray(elementsRaw) ? elementsRaw : [];
    // Trim to the highest-signal subset: interactable controls, named
    // elements, first ones encountered in tree order. The full list can
    // easily be 50+ entries which wastes context.
    const isInteresting = (e) => {
      if (!e) return false;
      const ct = String(e.control_type || '').toLowerCase();
      if (ct.includes('group') || ct.includes('pane') || ct === 'custom') return false;
      return Boolean(e.name);
    };
    const interesting = elements.filter(isInteresting).slice(0, 12);

    if (!title && interesting.length === 0 && windows.length === 0) return '';

    const lines = [];
    if (title) lines.push(`Foreground window: "${title}"`);
    if (interesting.length > 0) {
      const bits = interesting.map((e) => `${e.control_type}: "${e.name}"`);
      lines.push(`Visible controls: ${bits.join(' · ')}`);
    }
    // Other open top-level windows — so Ava reuses an existing one (focus/restore)
    // instead of relaunching, and knows what's still open after a task finishes.
    const otherWindows = windows
      .filter((w) => w && w.title && w.title !== title)
      .slice(0, 15)
      .map((w) => `"${w.title}"${w.minimized ? ' (minimised)' : ''}`);
    if (otherWindows.length > 0) {
      lines.push(`Other open windows (reuse with desktop_focus_window instead of relaunching): ${otherWindows.join(', ')}`);
    }
    return `[Desktop state] ${lines.join(' — ')}`;
  } catch {
    return '';
  }
}

// ─── NDJSON I/O ─────────────────────────────────────────────────────────────

/**
 * Factory reset, IDE side.
 *
 * The engine is shared with the extension; what differs is where the host
 * keeps its keys and settings. The extension has a secret store and
 * globalState. The IDE has `~/.ava/config.json` and the webview's
 * localStorage — and a sidecar cannot touch localStorage, so the keys to
 * clear are handed back in the done event for the UI to finish the job.
 */
async function handleFactoryResetScan() {
  try {
    const sizes = await scanCategories(AVA_HOME, AVA_HOME);
    emit({
      event: 'factory_reset_scanned',
      sizes,
      categories: resetCategories().map((c) => ({
        id: c.id,
        severity: c.severity,
        defaultSelected: c.defaultSelected,
      })),
    });
  } catch (err) {
    emit({ event: 'factory_reset_scanned', sizes: [], categories: [], error: String(err?.message || err) });
  }
}

async function handleFactoryResetExecute(categories) {
  const clearedStateKeys = [];
  const host = {
    // The IDE's provider keys live in ~/.ava/config.json, not a secret store.
    // Strip the matching field rather than deleting the file, so a key the
    // reset was not asked to clear survives.
    deleteSecret: async (key) => {
      const field = String(key).split('.').pop();
      const cfgPath = join(AVA_HOME, 'config.json');
      let cfg;
      try {
        cfg = JSON.parse(await readFile(cfgPath, 'utf-8'));
      } catch {
        return; // no config, nothing to strip
      }
      let touched = false;
      for (const k of Object.keys(cfg)) {
        if (k === field || k.toLowerCase().includes(String(key).toLowerCase().split('.').pop())) {
          delete cfg[k];
          touched = true;
        }
      }
      if (touched) await writeFile(cfgPath, JSON.stringify(cfg, null, 2), 'utf-8');
    },
    // A sidecar cannot reach localStorage. Collect and hand back.
    clearStateKey: async (key) => { clearedStateKeys.push(key); },
    log: (m) => emit({ event: 'info', message: m }),
  };

  try {
    const report = await executeReset(categories || [], host, AVA_HOME, AVA_HOME);
    emit({
      event: 'factory_reset_done',
      ok: report.failed.length === 0,
      removed: report.removed.length,
      failed: report.failed,
      bytesFreed: report.bytesFreed,
      secretsCleared: report.secretsCleared,
      stateKeysCleared: report.stateKeysCleared,
      clearedStateKeys,
    });
  } catch (err) {
    emit({ event: 'factory_reset_done', ok: false, error: String(err?.message || err) });
  }
}

// ── Design Studio 3D (Blender) ─────────────────────────────────────────────
// The IDE's 3D room and Library read models through here, using exactly the
// core functions the extension uses — one implementation of the brief rules,
// the folder layout and the Library entry, on both surfaces.

const creativeRoot = () => dirname(core.modelsDir());

async function readCreativeIndex() {
  try {
    const parsed = JSON.parse(await readFile(join(creativeRoot(), 'metadata.json'), 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

/** Going back or picking didn't happen: say why, in the room. */
function modelNotReplaced(slug, err) {
  if (err instanceof core.UnsavedInBlenderError) emit({ event: 'model_unsaved_in_blender', slug });
  else emit({ event: 'model_action_result', ok: false, error: err?.message || 'That did not work.' });
}

async function emitModels() {
  // Each model's animations, for the Library. A change to the list reaches the
  // window by the watch on it (watchModels).
  await core.refreshLibraryClips().catch(() => {});
  try {
    const [models, items] = await Promise.all([core.listModels(), readCreativeIndex()]);
    emit({
      event: 'models_list',
      models: models.map((m) => {
        const entry = items.find((i) => i.id === `model_${m.slug}`);
        return {
          slug: m.slug,
          name: entry?.title || m.name,
          built: m.built,
          updatedAt: entry?.updatedAt || m.updatedAt,
          creativeId: entry?.id,
          previewPath: entry?.absolutePath,
          glbPath: entry?.glb ? join(creativeRoot(), entry.glb) : undefined,
          folder: join(core.modelsDir(), m.slug),
          files: entry?.files,
          triangles: entry?.triangles,
          sizeM: entry?.sizeM,
          blenderVersion: entry?.blenderVersion,
          references: m.references,
          clips: (m.clips || []).map((c) => ({
            clip: c.clip, status: c.status, editedByPerson: !!c.editedByPerson, pictureFrom: c.pictureFrom, made: !!c.madeAt, madeOn: c.madeOn, reasoning: c.reasoning,
            fields: core.clipCardFields(c),   // its beats too, edited as lines (brief plan, Phase 4)
          })),
          found: (m.found || []).map((p) => ({ ...p, path: join(core.modelsDir(), m.slug, 'references', 'found', p.file) })),
          options: m.options ? {
            set: m.options.set, question: m.options.question, picked: m.options.picked,
            items: m.options.options.map((o) => ({ label: o.label, note: o.note, triangles: o.triangles, path: join(core.modelsDir(), m.slug, o.preview), glbPath: join(core.modelsDir(), m.slug, o.glb) })),
          } : null,
          // Every saved step, with its picture: the same strip as the GIMP room.
          history: m.history.map((s) => ({ number: s.number, label: s.label, at: s.at, path: s.preview ? join(core.modelsDir(), m.slug, s.preview) : undefined })),
          brief: m.brief ? {
            status: m.brief.status,
            editedByPerson: !!m.brief.editedByPerson,
            reasoning: m.brief.reasoning,
            kind: m.brief.kind,
            pictureFrom: m.brief.pictureFrom,
            standInFor: m.brief.standInFor,
            mannequin: m.brief.mannequin,
            fields: core.briefFieldsFor(m.brief).map(([key, label]) => ({ key, label, value: m.brief[key] ?? '' })),
          } : null,
        };
      }),
    });
  } catch (err) {
    emit({ event: 'models_list', models: [], error: err?.message || 'Could not list models' });
  }
}

// Brand kits live in one file, shared with the extension and changed by Ava's
// tool, so the Studio is told whenever it moves. Its folder always exists.
async function emitBrandKits() {
  try {
    emit({ event: 'brand_kits', ...(await core.brandKitsForApps(globalThis.__avaProjectRoot)) });
  } catch (err) {
    emit({ event: 'brand_kits_error', error: err?.message || 'Could not read the brand kits' });
  }
}
let kitsWatcher = null;
let kitsTimer = null;
function watchBrandKits() {
  if (kitsWatcher) return;
  try {
    const file = core.brandKitsFile();
    kitsWatcher = fsWatch(dirname(file), (_type, name) => {
      if (name !== basename(file)) return;
      clearTimeout(kitsTimer);
      kitsTimer = setTimeout(emitBrandKits, 200);
    });
  } catch { /* the Studio still loads them when it opens */ }
}

// Model profiles (plan 2026-12-07): one file in ~/.ava, shared with the
// extension; core applies the active one on every user-facing call, so the
// sidecar's agents pick a change up on the next message with no restart.
async function emitModelProfiles(error) {
  // The saved local models get rows too (plan 2026-12-08-local-models, part 5).
  const local = globalThis._providerRegistry?.get('generic')?.listModels() ?? [];
  const rows = { models: core.profileModelRows(local), fleets: core.profileFleetRows(core.readCustomFleets()), thinkingFloor: core.THINKING_FLOOR };
  try {
    const { activeId, profiles } = await core.listModelProfiles();
    emit({ event: 'model_profiles', activeId, profiles: profiles.map((p) => ({ id: p.id, name: p.name, models: p.models, fleets: p.fleets, updatedAt: p.updatedAt })), ...rows, ...(error ? { error } : {}) });
  } catch (err) {
    // A damaged file: say so, never overwrite it.
    emit({ event: 'model_profiles', activeId: null, profiles: [], ...rows, error: `Your model profiles file could not be read (${err?.message || err}). Nothing was changed.` });
  }
}
// Your own fleets (plan 2026-12-09-custom-fleets): ~/.ava/fleets.json, shared
// with the extension. Settings → Models → Your fleets edits it; a change to
// the fleet in use applies at once.
function fleetSeatModelsNow() {
  const registry = globalThis._providerRegistry;
  const keyed = registry ? ['qwen', 'deepseek', 'kimi', 'zhipu', 'mistral', 'minimax', 'xiaomi', 'tencent', 'nvidia'].filter((p) => registry.get(p)) : [];
  return core.fleetSeatModels(keyed, registry?.get('generic')?.listModels() ?? []);
}
async function emitFleets(error, createdId) {
  const activeModel = currentFleetKey;
  try {
    emit({ event: 'fleets_state', ...core.fleetsState(fleetSeatModelsNow()), activeModel, ...(createdId ? { createdId } : {}), ...(error ? { error } : {}) });
  } catch (err) {
    const blank = { seats: { coordinator: null, builder: null, vision: null, quick: null }, overrides: {} };
    emit({ event: 'fleets_state', fleets: [], models: [], templates: { auto: blank, supernova: blank, aurora: blank }, suggestion: null, retired: {}, activeModel,
      error: `Your fleets could not be read (${err?.message || err}). Nothing was changed.` });
  }
}
let fleetsWatcher = null;
let fleetsTimer = null;
function watchFleets() {
  if (fleetsWatcher) return;
  try {
    const file = core.fleetsFile();
    mkdirSync(dirname(file), { recursive: true });
    fleetsWatcher = fsWatch(dirname(file), (_type, name) => {
      if (name !== basename(file)) return;
      clearTimeout(fleetsTimer);
      fleetsTimer = setTimeout(() => {
        emitFleets();
        // Model profiles list your fleets too (part 7).
        emitModelProfiles();
        if (currentFleetKey && globalThis._providerRegistry) handleSetModel({ model: currentFleetKey }).catch(() => {});
      }, 200);
    });
  } catch { /* the list still loads when Settings opens */ }
}
async function changeFleets(fn) {
  let error;
  let createdId;
  try { createdId = (await fn())?.id; } catch (err) { error = err?.message || String(err); }
  await emitFleets(error, createdId);
}

let profilesWatcher = null;
let profilesTimer = null;
function watchModelProfiles() {
  if (profilesWatcher) return;
  try {
    const file = core.modelProfilesFile();
    mkdirSync(dirname(file), { recursive: true });
    profilesWatcher = fsWatch(dirname(file), (_type, name) => {
      if (name !== basename(file)) return;
      clearTimeout(profilesTimer);
      profilesTimer = setTimeout(() => emitModelProfiles(), 200);
    });
  } catch { /* the editor still loads them when it opens */ }
}
async function changeModelProfiles(fn) {
  let error;
  try { await fn(); } catch (err) { error = err?.message || String(err); }
  await emitModelProfiles(error);
}

// Follow brief.json + the creative index while the IDE is open: Ava proposes
// briefs and builds models from her tools, not from the room, so the room and
// the Library must hear about it by themselves. The folder is created first —
// a watch on a missing folder never fires (the extension hit exactly that).
let modelsWatcher = null;
let modelsTimer = null;
function watchModels() {
  if (modelsWatcher) return;
  try {
    mkdirSync(core.modelsDir(), { recursive: true });
    mkdirSync(core.imagesDir(), { recursive: true });
    modelsWatcher = fsWatch(creativeRoot(), { recursive: true }, (_type, file) => {
      const f = String(file || '').replace(/\\/g, '/');
      if (f !== 'metadata.json' && !/^(blender|gimp)\/[^/]+\/(brief|options|finals|history|main)\.json$/.test(f) && !/^blender\/[^/]+\/options\/[^./][^/]*\/set\.json$/.test(f)) return;
      clearTimeout(modelsTimer);
      modelsTimer = setTimeout(() => { emitModels(); emitImageWork(); emit({ event: 'creative_changed' }); }, 400);
    });
  } catch { /* the room still works on demand */ }
}

/** The model folder for a slug — only if it really sits inside the models dir. */
function modelFolder(slug, tool) {
  if (!slug) return null;
  // 'upload': a model they brought in themselves, in creative/uploads/<slug> (core's library-upload).
  const root = resolvePath(tool === 'gimp' ? core.imagesDir() : tool === 'upload' ? join(creativeRoot(), 'uploads') : core.modelsDir());
  const folder = resolvePath(join(root, slug));
  const sep = process.platform === 'win32' ? '\\' : '/';
  return folder.toLowerCase().startsWith((root + sep).toLowerCase()) ? folder : null;
}

async function openModelInBlender(slug, tool, anyway) {
  const folder = modelFolder(slug, tool === 'upload' ? 'upload' : 'blender');
  const blend = folder && join(folder, `${slug}.blend`);
  if (!blend || !existsSync(blend)) throw new Error('Could not find that model’s Blender file.');
  // A newer Blender takes over when the file needs it; if there is none, the window asks them.
  const { install: blender, tooNew } = await core.blenderFor(blend);
  if (!blender) throw new Error(core.blenderMissingMessage());
  if (tooNew && !anyway) {
    emit({ event: 'model_needs_newer_blender', slug, tool, message: core.olderBlenderWarning(tooNew, blender.version) });
    return;
  }
  // The person's own Blender, with its window, detached — closing the IDE
  // never closes their work. Their saves are what Ava's next step builds on.
  const child = spawn(blender.path, [blend], { cwd: folder, detached: true, stdio: 'ignore' });
  child.on('error', (err) => emit({ event: 'model_action_result', ok: false, error: `Could not open Blender: ${err.message}` }));
  child.unref();
  emit({ event: 'model_action_result', ok: true, action: 'open' });
}

async function deleteModel(slug, tool) {
  const folder = modelFolder(slug, tool);
  const entryId = tool === 'gimp' ? `gimp_${slug}` : tool === 'upload' ? `upload_${slug}` : `model_${slug}`;
  if (!folder) throw new Error('Not a model folder.');
  await rm(folder, { recursive: true, force: true });
  await core.removeLibraryEntries([entryId]);
  emit({ event: 'model_action_result', ok: true, action: 'delete' });
  if (tool === 'gimp') emitImageWork(); else emitModels();
  emit({ event: 'creative_changed' });
}

async function copyModelToProject(slug, projectRoot, tool) {
  const folder = modelFolder(slug, tool);
  if (!folder) throw new Error('Not a model folder.');
  if (!projectRoot) throw new Error('Open a project folder first — there’s nowhere to copy the model to.');
  // Core copies FINISHED files only, made the way a folder download makes
  // them, into the place the project's engine looks — the same code as the
  // extension. Never Ava's briefs, scripts, history or tests.
  const entryId = tool === 'gimp' ? `gimp_${slug}` : tool === 'upload' ? `upload_${slug}` : `model_${slug}`;
  const item = (await readCreativeIndex()).find((i) => i.id === entryId);
  const r = await core.copyWorkToProject({ id: entryId, kind: tool === 'gimp' ? 'gimp' : 'model', title: item?.title ?? slug, absoluteFolder: folder }, projectRoot);
  if (!r.ok) throw new Error(r.error || 'Nothing could be copied.');
  emit({ event: 'model_action_result', ok: true, action: 'copy', relPath: r.relPath, warnings: r.warnings.map((w) => w.message) });
}

/** Every Library folder, after any change; a refused change carries its reason. */
async function emitFolders(res) {
  try {
    const folders = await core.readFolders();
    const missing = Object.fromEntries(folders.map((f) => [f.id, core.missingFiles(f)]).filter(([, m]) => m.length));
    // A GIMP work's finished files, so a folder can hold just some of a set.
    // The extension has these on its Library cards already; the IDE's cards don't.
    const work = await core.listImageWork().catch(() => []);
    const gimpFinals = Object.fromEntries(work.filter((w) => w.finals?.length).map((w) => [`gimp_${w.slug}`, w.finals]));
    const plans = await core.planStatuses(folders).catch(() => ({}));
    emit({ event: 'library_folders', folders, missing, gimpFinals, plans, ...(res && res.ok === false ? { error: res.error || 'That did not work.' } : {}) });
  } catch (err) {
    emit({ event: 'library_folders', folders: [], missing: {}, error: err?.message || 'Could not read the folders.' });
  }
}

async function emitImageWork() {
  try {
    const [work, items] = await Promise.all([core.listImageWork(), readCreativeIndex()]);
    emit({
      event: 'image_work_list',
      models: work.map((w) => {
        const entry = items.find((i) => i.id === `gimp_${w.slug}`);
        return {
          slug: w.slug,
          name: entry?.title || w.name,
          built: w.built,
          updatedAt: entry?.updatedAt || w.updatedAt,
          creativeId: entry?.id,
          previewPath: entry?.absolutePath,
          folder: join(core.imagesDir(), w.slug),
          files: entry?.files,
          imageCount: entry?.imageCount,
          references: w.references,
          finals: w.finals.map((file) => ({ file, path: join(core.imagesDir(), w.slug, file) })),
          versions: w.versions,
          main: w.main,
          history: w.history.map((s) => ({ number: s.number, label: s.label, at: s.at, path: s.preview ? join(core.imagesDir(), w.slug, s.preview) : undefined })),
          options: w.options ? {
            question: w.options.question,
            items: w.options.options.map((o) => ({ label: o.label, note: o.note, path: join(core.imagesDir(), w.slug, o.file) })),
          } : null,
          // Pictures Ava found: credited, for looking (brief plan, GIMP G2).
          found: (w.found || []).map((p) => ({ ...p, path: join(core.imagesDir(), w.slug, 'references', 'found', p.file) })),
          brief: w.brief ? {
            status: w.brief.status,
            editedByPerson: !!w.brief.editedByPerson,
            reasoning: w.brief.reasoning,
            fields: core.IMAGE_BRIEF_FIELDS.map(([key, label]) => ({ key, label, value: String(w.brief[key] ?? '') })),
          } : null,
        };
      }),
    });
  } catch (err) {
    emit({ event: 'image_work_list', models: [], error: err?.message || 'Could not list GIMP work' });
  }
}

async function openWorkInGimp(slug) {
  const folder = modelFolder(slug, 'gimp');
  if (!folder || !existsSync(folder)) throw new Error('Could not find that work.');
  const gimp = await core.findGimp();
  if (!gimp) throw new Error(core.gimpMissingMessage());
  // Their own GIMP, with its window, detached. Every image, so a set opens as a set.
  const xcfs = readdirSync(folder).filter((f) => f.endsWith('.xcf')).map((f) => join(folder, f));
  const child = spawn(gimp.appPath, xcfs, { cwd: folder, detached: true, stdio: 'ignore' });
  child.on('error', (err) => emit({ event: 'model_action_result', ok: false, error: `Could not open GIMP: ${err.message}` }));
  child.unref();
  emit({ event: 'model_action_result', ok: true, action: 'open' });
}

async function emitGimpStatus(error) {
  try {
    const { install, configured, note } = await core.gimpStatus();
    emit({ event: 'gimp_status', path: install?.path ?? null, version: install?.version ?? null, source: install?.source ?? null, configured, ...(error || note ? { error: error || note } : {}) });
  } catch (err) {
    emit({ event: 'gimp_status', path: null, version: null, source: null, configured: null, error: error || err?.message });
  }
}

// Blender Live: one setting for the room, shared with the extension (config.json).
async function emitBlenderLiveStatus(busy = false) {
  const s = core.BlenderLive.current().lastStatus;
  emit({ event: 'blender_live_status', wanted: await core.blenderLiveWanted(), state: s.state, message: s.message, blenderVersion: s.blenderVersion ?? null, addonBehind: s.addonBehind ?? null, ...(busy ? { busy: true } : {}) });
}
// ── His own MCP servers (plan 2026-11-17-mcp-servers) ──────────────────────
// Their keys are in the OS keychain the extension shares (entry mcp.secrets).
// Only the window can reach the keychain, so core's reads and writes are asked
// of it: 'mcp_keychain' out, 'mcp_keychain_reply' back.
const mcpKeychainPending = new Map();
function askMcpKeychain(op, value) {
  const id = crypto.randomUUID().slice(0, 8);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { mcpKeychainPending.delete(id); reject(new Error('The keychain did not answer.')); }, 15_000);
    mcpKeychainPending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    emit({ event: 'mcp_keychain', id, op, ...(op === 'write' ? { value } : {}) });
  });
}
core.setMcpKeychain({
  read: () => askMcpKeychain('read'),
  write: async (value) => { await askMcpKeychain('write', value); },
});
// Signing in to an online server: the window opens his browser with Tauri's
// opener (never a shell). Core has already checked the address.
core.setMcpBrowserOpener(async (url) => { emit({ event: 'mcp_open_url', url }); });
function handleMcpKeychainReply(data) {
  const p = mcpKeychainPending.get(data.id);
  if (!p) return;
  mcpKeychainPending.delete(data.id);
  if (data.error) p.reject(new Error(String(data.error)));
  else p.resolve(typeof data.value === 'string' ? data.value : null);
}
let mcpFollowing = false;
/** Once: start his servers for this project and keep their tools in Ava's registry. */
function followMcpServers(projectRoot) {
  if (mcpFollowing) return;
  mcpFollowing = true;
  core.McpServers.current().onChange(() => { if (toolRegistry) core.syncMcpTools(toolRegistry); });
  // Ava in Unreal's panel (plan 2026-11-18-unreal): her program ships beside the
  // sidecar (resources/unreal; in development, the build's resources folder),
  // and Ava.exe is a copy of the Node this sidecar runs on.
  const res = existsSync(join(__dirname, 'unreal')) ? __dirname : join(__dirname, '..', 'src-tauri', 'resources');
  core.setUnrealProgramSource({
    programDir: join(res, 'unreal'),
    dataDir: join(res, 'data'),
    fontsDir: join(res, 'fonts'),
    node: async () => process.execPath,
  });
  void core.McpServers.current().start(projectRoot ?? null)
    .catch((err) => emitError(`MCP servers failed to start: ${err?.message ?? err}`));
}

let blenderLiveFollowing = false;
/** Once: keep Ava's Live tools in step with Live, tell the room, reconnect if Live was left on. */
function followBlenderLive() {
  if (blenderLiveFollowing) return;
  blenderLiveFollowing = true;
  core.BlenderLive.current().onChange(() => {
    if (toolRegistry) core.syncBlenderLiveTools(toolRegistry);
    void emitBlenderLiveStatus();
  });
  void core.blenderLiveWanted().then((on) => { if (on) void core.BlenderLive.current().connect(); });
}

async function emitBlenderStatus(error) {
  try {
    const { install, configured } = await core.blenderStatus();
    emit({ event: 'blender_status', path: install?.path ?? null, version: install?.version ?? null, source: install?.source ?? null, configured, ...(error ? { error } : {}) });
  } catch (err) {
    emit({ event: 'blender_status', path: null, version: null, source: null, configured: null, error: error || err?.message });
  }
}

function emit(event) {
  // Stamp the lane of the in-flight turn so the IDE's two chat surfaces (main
  // chat + the Ava Health room) each render only their own stream. Default
  // 'main', so existing behaviour is unchanged; the health surface opts in by
  // filtering for lane === 'health'. Additive — non-chat consumers ignore it.
  if (event && event.lane === undefined) event.lane = activeLane;
  // All output goes to stdout as single-line JSON
  process.stdout.write(JSON.stringify(event) + '\n');
}

function emitError(message) {
  emit({ event: 'error', message });
}

// Every user's data lives in ~/.ava itself (no accounts, 1 Nov 2026). Account-era
// ~/.ava/users/<id>/ folders are merged up into it by the IDE's one-shot job
// (see --oneshot above) before this process is ever started.

/** The Health room's profile summary and plan list. ONE copy in core for every
 *  host (27 Nov 2026): this file's own version had drifted from the extension's
 *  and never sent training (days, lifts) or the kitchen, so the IDE's room
 *  planned a week without knowing how often someone can train. */
function getHealthProfileSummary() {
  try {
    return core.healthProfileSummary(core.readHealthProfileFile(AVA_HOME), core.readGeneralProfileFile(AVA_HOME));
  } catch {
    return undefined;
  }
}

function getHealthPlansSummary() {
  try {
    return core.healthPlansSummary(core.readHealthPlanFiles(AVA_HOME));
  } catch {
    return undefined;
  }
}

/**
 * What they ACTUALLY did, for the Health Room prefix.
 *
 * The room's rules tell her to read the log before planning and to report what
 * she saw rather than what the plan asked for — this is what she reads. Without
 * it those rules have nothing to look at, so she plans from the plan and calls
 * it observation.
 *
 * Costs a directory scan of small JSON files; a year of training is a few
 * hundred of them and only the last three weeks are summarised. Same files the
 * IDE renderer writes through health-sessions-store.ts and the same core
 * summariser the extension calls, so both surfaces phrase the week identically.
 */
function getTrainingLogSummary() {
  try {
    const dir = join(AVA_HOME, 'health', 'sessions');
    let files;
    try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return undefined; }
    const sessions = [];
    for (const f of files) {
      try {
        const s = JSON.parse(readFileSync(join(dir, f), 'utf-8'));
        // Version-gate on read: a file from a future schema is skipped rather
        // than half-read into something that looks like a session and is not.
        if (s && s.schema_version === 1) sessions.push(s);
      } catch { /* one bad file must not take the whole log with it */ }
    }
    if (!sessions.length) return undefined;
    return summariseTrainingLog(sessions, todayLocal()) ?? undefined;
  } catch {
    return undefined;
  }
}

/** Learning-room context for the Teach prefix — the learner's active courses,
 *  full course list and skills profile (earned + self-listed). Reads the same
 *  learning.json / learner.json the learning tools write, then defers to the
 *  shared core formatter so the IDE and extension build identical context.
 *  Returns undefined when there's nothing to inject. */
function getLearningContext() {
  try {
    if (typeof formatLearnerContext !== 'function') return undefined;
    let store;
    try { store = JSON.parse(readFileSync(join(AVA_HOME, 'learning.json'), 'utf-8')); } catch { return undefined; }
    let selfSkills = [];
    try {
      const learner = JSON.parse(readFileSync(join(AVA_HOME, 'learner.json'), 'utf-8'));
      if (Array.isArray(learner?.self?.skills)) selfSkills = learner.self.skills;
    } catch { /* no learner profile yet */ }
    return formatLearnerContext(store, selfSkills);
  } catch {
    return undefined;
  }
}

// ── Profile-fill (health_profile_ask) ────────────────────────────────────────
// Mirror of the extension's AvaViewProvider flow. The card payload + save both
// resolve the field shape from the shared core HEALTH_PROFILE_FIELDS registry,
// so "what Ava asks", "what the card renders", and "where it saves" never drift.
const generalProfilePath = () => join(AVA_HOME, 'general.json');
const healthProfilePath = () => join(AVA_HOME, 'health', 'profile.json');

function readJsonFile(path) {
  try { return JSON.parse(readFileSync(path, 'utf-8')); } catch { return null; }
}
function emptyGeneralProfile() {
  return { schema_version: 1, updated_at: null, display_name: null, sex: null, date_of_birth: null, height_cm: null, weight_kg: null, body_fat_pct: null, units: 'metric' };
}
function emptyHealthProfileObj() {
  return {
    schema_version: 1, updated_at: null,
    goals: { primary: null, weekly_focus: null },
    constraints: { allergens: [], dietary: [], injuries: [], equipment_available: [], minutes_per_day_target: null },
    food: { likes: [], dislikes: [], cuisines: [] },
    schedule: { training_window: { start: null, end: null }, meal_times: { breakfast: null, lunch: null, dinner: null }, sleep_target: { bedtime: null, wake: null } },
  };
}
function getByPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}
function setByPath(obj, path, value) {
  const keys = path.split('.');
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    if (cur[keys[i]] == null || typeof cur[keys[i]] !== 'object') cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  cur[keys[keys.length - 1]] = value;
}
// Normalise the cooking-time grid: keep only valid day keys ('0'–'6') and tiers
// ('15'|'30'|'60'|'60+'), and drop days where every meal is unset.
const COOK_TIER_SET = new Set(['15', '30', '60', '60+']);
function coerceCookingGrid(raw) {
  const out = {};
  const byDay = raw?.by_day;
  if (byDay && typeof byDay === 'object') {
    for (const key of Object.keys(byDay)) {
      if (!/^[0-6]$/.test(key)) continue;
      const d = byDay[key] ?? {};
      const tier = (v) => (typeof v === 'string' && COOK_TIER_SET.has(v) ? v : null);
      const day = { breakfast: tier(d.breakfast), lunch: tier(d.lunch), dinner: tier(d.dinner) };
      if (day.breakfast || day.lunch || day.dinner) out[key] = day;
    }
  }
  return { by_day: out };
}
function coerceProfileFieldValue(def, raw) {
  switch (def.control) {
    case 'number': {
      if (raw === '' || raw == null) return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    }
    case 'multiselect':
      return Array.isArray(raw) ? raw.filter((x) => typeof x === 'string') : [];
    // Without this the default branch returns null for anything that is not a
    // string, so the whole answer would be dropped on save without a word.
    // Mirrors the extension host; coerceLoad is core's, shared with the cards.
    case 'load_range':
      return coerceLoad(raw);
    case 'cooking_grid':
      return coerceCookingGrid(raw);
    case 'text': {
      if (def.asArray) {
        const s = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw.join('\n') : '';
        return s.split('\n').map((x) => x.trim()).filter(Boolean);
      }
      return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    }
    default: // select, date
      return typeof raw === 'string' && raw ? raw : null;
  }
}
function describeProfileValue(def, value) {
  if (value == null || (Array.isArray(value) && value.length === 0)) return 'none';
  if (def.control === 'cooking_grid') {
    const s = summariseCookingTime(value);
    return s ? s.replace(/^Cooking time[^:]*:\s*/, '').replace(/\.$/, '') : 'none';
  }
  if (Array.isArray(value)) return value.map((v) => humaniseSlug(String(v))).join(', ');
  if (def.control === 'number' && def.unit) return `${value} ${def.unit}`;
  if (def.control === 'select') return humaniseSlug(String(value));
  return String(value);
}
/** Build the confirm-card payload for a health_profile_ask: field id, Ava's
 *  question, and the current saved value (so the card pre-selects). */
function buildProfileFieldPayload(args) {
  const field = typeof args?.field === 'string' ? args.field : '';
  const def = HEALTH_PROFILE_FIELDS?.[field];
  if (!def) return undefined;
  const question = typeof args?.question === 'string' ? args.question : '';
  let currentValue;
  try {
    const store = def.target === 'general' ? readJsonFile(generalProfilePath()) : readJsonFile(healthProfilePath());
    if (store) currentValue = getByPath(store, def.path);
  } catch { /* default empty */ }
  return { field, question, currentValue };
}
/** Save one profile field's answer to general.json / health/profile.json and
 *  re-emit the updated profile so the IDE profile pages refresh. Returns a short
 *  confirmation for Ava. */
function applyProfileField(field, rawValue) {
  const def = HEALTH_PROFILE_FIELDS?.[field];
  if (!def) return `Couldn't save — unknown field "${field}".`;
  const value = coerceProfileFieldValue(def, rawValue);
  const label = field.replace(/_/g, ' ');
  try {
    if (def.target === 'general') {
      const g = readJsonFile(generalProfilePath()) ?? emptyGeneralProfile();
      setByPath(g, def.path, value);
      g.updated_at = new Date().toISOString();
      mkdirSync(AVA_HOME, { recursive: true });
      writeFileSync(generalProfilePath(), JSON.stringify(g, null, 2), 'utf-8');
      emit({ event: 'general_profile_saved', profile: g });
    } else {
      const h = readJsonFile(healthProfilePath()) ?? emptyHealthProfileObj();
      setByPath(h, def.path, value);
      h.updated_at = new Date().toISOString();
      mkdirSync(join(AVA_HOME, 'health'), { recursive: true });
      writeFileSync(healthProfilePath(), JSON.stringify(h, null, 2), 'utf-8');
      emit({ event: 'health_profile_saved', profile: h });
    }
  } catch (err) {
    return `Tried to save ${label} but hit an error: ${err?.message || err}.`;
  }
  return `Saved ${label}: ${describeProfileValue(def, value)}.`;
}

/** Create a task the user accepted from a task_suggest card. On the open
 *  project's list when she marked it project work (a plan's task tree, a build
 *  order), otherwise the personal list. Source 'ava'. Returns a confirmation. */
async function createSuggestedTask(p) {
  if (!taskManager) return 'Task manager unavailable.';
  const title = String(p?.title ?? '').trim();
  if (!title) return 'No task title.';
  try {
    await taskManager.addTask({
      title,
      description: p.description,
      priority: p.priority ?? 'medium',
      category: p.category ?? 'personal',
      dueDate: p.due_date,
      dueTime: p.due_time,
      reminderLead: p.reminder_lead,
      recurrence: p.recurrence ?? 'none',
      subtasks: Array.isArray(p.subtasks) ? p.subtasks.map((t) => ({ id: crypto.randomUUID(), title: t, done: false })) : undefined,
      scope: p.for_project === true ? 'project' : 'global',
      source: 'ava',
    });
  } catch (err) {
    return `Tried to add "${title}" but hit an error: ${err?.message || err}.`;
  }
  return `Added "${title}" to their tasks.`;
}

// Prevent unhandled errors from crashing the sidecar
process.on('uncaughtException', (err) => {
  emitError(`Uncaught: ${err.message}`);
});
process.on('unhandledRejection', (err) => {
  emitError(`Unhandled rejection: ${err?.humanMessage || err?.message || String(err)}`);
});

// ─── Fleets ─────────────────────────────────────────────────────────────────
//
// One setup for Maestro / Supernova / Aurora (and the dark Longxiang), used at
// startup AND when the user switches. Startup used to look the fleet's name up
// as if it were a model ("auto" is not one), so opening the IDE on a fleet
// failed with "No model available" — the account-era fallback that hid this
// went in Phase 3. Each fleet's seats come from core, locked to its providers.

/** The model a fleet coordinates on, for the plain agent beside it — the same
 *  seat AutoCoordinator.create picks. Null when the fleet's key is missing. */
function fleetCoordinatorSeat(mode, providerRegistry) {
  if (mode === 'auto') return resolveMaestroCoordinator(providerRegistry);
  if (mode === 'aurora') return resolveAuroraCoordinator(providerRegistry);
  const id = mode === 'supernova' ? 'deepseek:deepseek-flash' : 'kimi:kimi-k3';
  const r = providerRegistry.resolveModel(id);
  return r && r.provider.name === id.split(':')[0] ? r : null;
}

/** Which key a fleet that cannot be seated is missing. */
function fleetUnavailableMessage(mode) {
  if (mode === 'supernova') return 'Supernova runs on DeepSeek and Qwen — add both keys in Settings.';
  if (mode === 'aurora') return 'Aurora runs on Mistral — add a Mistral key in Settings.';
  if (mode === 'longxiang') return 'Longxiang unavailable — no providers found';
  return 'Maestro runs on Qwen — add a Qwen key in Settings.';
}

/** Why a fleet you built can't start. */
function customFleetUnavailableMessage(fleet) {
  return fleet
    ? `${fleet.name} can't start: its Coordinator isn't reachable. Check it in Settings → Models → Your fleets.`
    : 'That fleet no longer exists. Pick another model.';
}

/** The fleet's AutoCoordinator, or null when its key is missing. Core picks
 *  every seat (Aurora: Mistral Large 4; Supernova: DeepSeek V4.1 Flash;
 *  Maestro: Qwen 3.8 Flash) and never leaves the fleet's providers. */
function createFleetCoordinator(mode, { providerRegistry, toolRegistry, cwd, sharedState }) {
  const availableProviders = new Set();
  if (sharedState.qwenApiKey) availableProviders.add('qwen');
  if (sharedState.minimaxApiKey) availableProviders.add('minimax');
  if (sharedState.kimiApiKey) availableProviders.add('kimi');
  if (sharedState.deepseekApiKey) availableProviders.add('deepseek');
  if (sharedState.mistralApiKey) availableProviders.add('mistral');
  // Longxiang (dark) pins Kimi K3; the live fleets need no pin — core seats them.
  const preferredCoordinatorId = mode === 'longxiang' && providerRegistry.resolveModel('kimi:kimi-k3')
    ? 'kimi:kimi-k3'
    : undefined;
  return AutoCoordinator.create({
    providerRegistry, toolRegistry, cwd, sharedState, availableProviders, mode, preferredCoordinatorId,
  });
}

// ─── Command Handlers ───────────────────────────────────────────────────────

async function handleInit(data) {
  initInFlight = true;
  try {
    // If this init replaces an existing session (project / conversation
    // switch from the IDE front-end), reflect the OUTGOING conversation into
    // memory before we tear it down. Fire-and-forget; reflectSession takes the
    // outgoing session before anything awaits, so facts land in the project
    // that's ending — not the one we're opening. No-op on first init.
    if (conversation) {
      cancelIdleReflection();
      void reflectSession(conversation);
    }
    const config = data.config || {};
    // SECURITY: cwd must be a specific project folder, never fallback to home directory.
    // If no folder is set, use the process cwd (where the sidecar was launched from).
    const path = await import('path');
    let cwd = (config.cwd && config.cwd !== '.' && config.cwd !== '~') ? config.cwd : process.cwd();
    cwd = path.default.resolve(cwd);
    if (cwd.includes('..')) { cwd = process.cwd(); }
    // Change Node.js working directory so relative paths resolve correctly
    try { process.chdir(cwd); } catch { /* non-fatal */ }
    const projectRoot = detectProjectRoot(cwd) ?? undefined;
    // Stash for the audit security lens (out-of-workspace detection) — the
    // get_audit_log handler runs outside this scope.
    globalThis.__avaProjectRoot = projectRoot ?? cwd;
    currentMode = mainChatMode(config.mode);

    // Register providers from BYOK keys
    const providerRegistry = new ProviderRegistry();
    const providerMap = { glm: 'zhipu' };

    if (config.providers) {
      for (const [name, settings] of Object.entries(config.providers)) {
        if (!settings?.apiKey) continue;
        try {
          const registryKey = providerMap[name] || name;
          providerRegistry.register(registryKey, settings);
        } catch {
          // Provider not implemented, skip
        }
      }
    }

    // Local model servers: every one in ~/.ava/local-servers.json, behind one
    // provider; the file is watched so a change applies without a restart.
    await registerLocalServers(providerRegistry, config.local).catch((err) => emit({ event: 'info', message: `Local provider error: ${err?.message}` }));
    watchLocalServers();

    // Resolve the model. Every model runs on the user's own keys (or a local
    // model); `platform:` ids left over from the account era resolve onto those
    // keys in core.
    let activeModel = config.activeModel || 'auto';
    emit({ event: 'info', message: `Resolving model: ${activeModel}` });
    const startFleet = isRoutingMode(activeModel) ? activeModel : null;
    // A fleet you built (plan 2026-12-09-custom-fleets): its Coordinator seat.
    const startCustom = core.isCustomFleetId(activeModel) ? core.findCustomFleet(activeModel) ?? null : null;
    let resolved = startFleet
      ? fleetCoordinatorSeat(startFleet, providerRegistry)
      : startCustom
        ? (startCustom.seats.coordinator ? providerRegistry.resolveModel(startCustom.seats.coordinator) : undefined)
        : providerRegistry.resolveModel(activeModel);

    if (!resolved) {
      emitError(startFleet
        ? fleetUnavailableMessage(startFleet)
        : core.isCustomFleetId(activeModel)
          ? customFleetUnavailableMessage(startCustom)
          : 'No model available — add a provider key in Settings, or point Ava at a local model.');
      return;
    }
    currentFleetKey = startCustom ? activeModel : null;


    // Tools
    toolRegistry = new ToolRegistry();
    toolRegistry.registerBuiltins();
    // Desktop automation + browser control. These are NOT in registerBuiltins:
    // they're split into @ava/core/desktop-tools so the VS Code extension never
    // links them into its bundle (Microsoft required their removal to reinstate
    // the extension — see packages/core/src/tools/desktop-tools.ts). The IDE
    // ships outside the marketplace, so it registers the full toolkit here.
    registerDesktopTools(toolRegistry);
    // Blender Live: its tools are in the registry only while their Blender is ready.
    core.syncBlenderLiveTools(toolRegistry);
    followBlenderLive();
    core.syncMcpTools(toolRegistry);
    followMcpServers(projectRoot ?? cwd);
    toolRegistry.setPermissionMode(config.permissionMode || 'balanced');
    if (Object.keys(config.categoryPermissions ?? {}).length) toolRegistry.setCategoryPermissions(config.categoryPermissions);

    // ── Desktop Automation Mode — Tools live in @ava/core ───────────────
    // The desktop_* and browser_* tool classes are registered by
    // toolRegistry.registerBuiltins() above. They call into the Tauri
    // layer via the providers on sharedState (uiaProvider, inputProvider,
    // browserProvider). Nothing is registered inline here.
    //
    // Schema visibility per mode is enforced inside agent.ts: when the
    // user message has a [Desktop Automation Mode] prefix, the agent
    // applies MODE_ALLOWED_TOOLS.desktop; when no prefix is present
    // (default work / code turns), the agent applies DESKTOP_ONLY_TOOLS
    // as a deny-list so desktop_* / browser_* never leak into a coding
    // turn the operator never asked to spread to the desktop.
    //
    // DELETED (replaced by core tools): browser_navigate, browser_snapshot,
    // browser_click, browser_type, browser_close, desktop_list_elements,
    // desktop_click_by_name, desktop_type, desktop_key_press,
    // desktop_focus_window. Also deleted: desktop_screenshot and
    // desktop_click_xy — spec §2 classifies pixel-based targeting as a
    // failure mode; the pivot uses UIA tree + Playwright DOM exclusively.

    // Browser bridge — fulfils the @ava/core BrowserProvider contract by
    // round-tripping through the IDE frontend via desktopRequest, which
    // calls the Rust browser_launch + browser_send Tauri commands. The
    // Playwright worker (src-tauri/resources/browser-worker.mjs) handles
    // the actual navigate/snapshot/click/type/close operations.
    //
    // NOTE: `browserLaunched` lives at module scope so handleMessage's
    // finally block can auto-close at end of turn.
    async function ensureBrowser() {
      if (browserLaunched) return;
      try {
        await desktopRequest('browser_launch');
        browserLaunched = true;
      } catch (launchErr) {
        const msg = String(launchErr.message || launchErr);
        if (/already running/i.test(msg)) {
          browserLaunched = true;
          return;
        }
        throw new Error(
          `browser_launch failed: ${msg}. The Ava browser worker could not start — ` +
          `check that Playwright is installed and the Tauri dev server has picked up the latest Rust changes.`
        );
      }
    }
    async function browserSend(action, params) {
      await ensureBrowser();
      const res = await desktopRequest('browser_send', { browserAction: action, params });
      const payload = res?.data ?? res?.result ?? res;
      if (payload && typeof payload === 'object' && payload.ok === false) {
        // Stale-state recovery: if the worker reports a dead browser (user
        // closed Chromium, crash, disconnect), fully reset both sidecar and
        // Rust state and retry once. Without this, every second browser task
        // would fail and Ava would have to restart the session manually.
        const errMsg = String(payload.error || '');
        if (/browser has been closed|not connected|disconnected|launch first/i.test(errMsg)) {
          try { await desktopRequest('browser_close'); } catch {}
          browserLaunched = false;
          await ensureBrowser();
          const retry = await desktopRequest('browser_send', { browserAction: action, params });
          const retryPayload = retry?.data ?? retry?.result ?? retry;
          if (retryPayload && typeof retryPayload === 'object' && retryPayload.ok === false) {
            throw new Error(retryPayload.error || `browser ${action} failed after reset`);
          }
          return retryPayload?.result ?? retryPayload;
        }
        throw new Error(errMsg || `browser ${action} returned ok:false`);
      }
      return payload?.result ?? payload;
    }
    const browserBridge = {
      async navigate(url) {
        const result = await browserSend('navigate', { url });
        return { url: result?.url ?? url, title: result?.title ?? '' };
      },
      async snapshot() {
        // The worker returns { title, url, links[], buttons[], inputs[] };
        // flatten into our typed BrowserSnapshot shape.
        const raw = await browserSend('snapshot', {});
        const elements = [];
        for (const l of raw?.links || []) {
          elements.push({ tag: 'link', selector: l.selector, text: l.text, href: l.href });
        }
        for (const b of raw?.buttons || []) {
          elements.push({ tag: 'button', selector: b.selector, text: b.text });
        }
        for (const i of raw?.inputs || []) {
          elements.push({ tag: i.type === 'textarea' ? 'textarea' : 'input', selector: i.selector, placeholder: i.placeholder });
        }
        return { url: raw?.url ?? '', title: raw?.title ?? '', elements };
      },
      async click(selector) { await browserSend('click', { selector }); },
      async type(text, selector) { await browserSend('type', selector ? { text, selector } : { text }); },
      async key(key) { await browserSend('key', { key }); },
      async scroll(direction, amount) { await browserSend('scroll', { direction, amount }); },
      // Perception must only snapshot an ALREADY-open browser — snapshot()
      // would otherwise launch Chromium as a side effect of looking.
      isLive() { return browserLaunched; },
      async close() {
        try { await desktopRequest('browser_close'); }
        catch (err) {
          const msg = String(err.message || err);
          if (!/not running|already closed/i.test(msg)) throw err;
        }
        browserLaunched = false;
      },
    };

    // Confirmation handler — pauses and waits for IDE response
    // toolCallId is forwarded so the IDE frontend can attach the confirmation
    // card to the exact tool call instance, fixing the first-ask race where
    // the buttons rendered without working onClick handlers.
    toolRegistry.setConfirmationHandler(async (toolName, args, toolCallId, review) => {
      const id = crypto.randomUUID().slice(0, 8);
      const toolCategory = toolRegistry.getCategoryForTool(toolName);
      // health_plan_create carries the whole plan, already checked, for the
      // full-page preview (PlanReview) — same as the extension.
      const extra = toolName === 'health_profile_ask' ? { profileField: buildProfileFieldPayload(args) }
        : toolName === 'health_plan_create' && review ? { planReview: review } : {};
      emit({ event: 'confirm_required', id, toolCallId, toolName, toolCategory, args, summary: core.toolRequestInWords(toolName, args), ...extra });
      return new Promise((resolve) => {
        // args are kept so the confirmation handler can act on the CALL,
        // not just the answer — writePlanRecord needs the plan itself.
        pendingConfirmations.set(id, { resolve, toolName, args });
      });
    });

    // Secret handle substitution — runs after user approval, before the
    // tool's execute(). Confirmation dialogs still see the opaque handle
    // (safe to display); the tool receives the real value. This is the
    // mechanism that makes `secret_request` useful end-to-end in the IDE.
    toolRegistry.setArgsPreprocessor((_toolName, args) => substituteSecretHandles(args));

    // Audit callback — log every tool execution to BOTH the in-memory
    // recent buffer (fast first-paint) AND the persistent JSONL log
    // at ~/.ava/audit-log.jsonl via @ava/core/audit. Same pattern the
    // extension uses, same on-disk file — sign-in agnostic, BYOK
    // friendly, never leaves the user's machine.
    const auditLog = [];
    let appendAuditEntry = null;
    try {
      const audit = await import('@ava/core/audit');
      appendAuditEntry = audit.appendEntry;
    } catch {
      // Optional dep — sidecar still works without persistence.
    }
    toolRegistry.setAuditCallback((entry) => {
      auditLog.push(entry);
      if (auditLog.length > 500) auditLog.shift();
      if (appendAuditEntry) {
        try { appendAuditEntry(entry); } catch { /* never break a tool call on audit failure */ }
      }
    });
    globalThis.__avaAuditLog = auditLog;

    // Memory
    let memory = null;
    let projectInstructions = null;
    memoryEmbeddingConfig = {
      useLocalEmbeddings: config.useLocalEmbeddings,
      embeddingModel: config.embeddingModel,
      embeddingBaseUrl: config.embeddingBaseUrl,
    };
    // The memory tools (memory_recall, _save, _update, _delete) are core built-ins.
    memorySession = await openMemorySession(projectRoot);

    // Conversation history — ~/.ava/history, byte-identical
    // to the extension's HistoryManager so the files are cross-surface compatible.
    try {
      historyManager = new HistoryManager(projectRoot, AVA_HOME);
      await historyManager.init();
    } catch {
      historyManager = null;
    }

    // Decisions folder — the project's own record of what was decided and what
    // was rejected. The extension has always loaded this; the IDE never did, so
    // on this surface Ava could not read the folder, was not told to treat it
    // as law, and never offered to create one on a new project.
    //
    // It is the difference between planning against the project's history and
    // planning from scratch every time — which is how a settled decision gets
    // re-proposed.
    let decisionsState = null;
    try {
      decisionsState = projectRoot ? await loadDecisionsState(projectRoot) : null;
    } catch { /* no folder, or unreadable — the prompt handles both */ }

    // Personality
    let personalityPrefix = '';
    try {
      // ~/.ava/personality.json — the file the extension writes too. Called
      // with no folder this always fell back to the default style, so what the
      // user chose never reached Ava in the IDE.
      const personality = await loadPersonality(AVA_HOME);
      if (personality) personalityPrefix = buildPersonalityPrefix(personality);
    } catch { /* no personality set */ }
    emit({ event: 'info', message: 'Personality loaded' });

    // Locale
    const language = resolveLocale(config.language ?? 'auto');
    await setLocale(language);
    emit({ event: 'info', message: 'Locale set' });

    // Knowledge packs removed in v0.59.2. The 12 builtin domain packs
    // (marketing, finance, devops, game-development, etc.) added ~750-1000
    // tokens of static framework guidance per matched keyword — content
    // frontier models already cover from training. After the chat-tier
    // rebalance the silent injection started bumping ~1-credit chat
    // turns into the next bracket. Net: small lift, opaque cost.
    const knowledgeContext = undefined;

    // Stash args for rebuild on mode switch. The system prompt now varies
    // with currentMode (desktop mode injects an additional rules block
    // that doesn't apply in code mode), and the operator can toggle modes
    // mid-session via set_mode — when that happens we need to rebuild.
    const systemPromptArgs = {
      cwd,
      platform: platform(),
      shell: process.env.SHELL ?? (process.platform === 'win32' ? 'bash' : '/bin/bash'),
      supportsVision: resolved.model.supportsVision,
      projectInstructions: projectInstructions ?? undefined,
      memory: memory || undefined,
      autoMemory: config.autoMemory ?? true,
      personality: personalityPrefix || undefined,
      language,
      knowledgeContext,
      decisionsContext: decisionsState?.context ?? undefined,
      decisionsFolderExists: decisionsState?.hasFolder ?? false,
      decisionsOptInStatus: decisionsState?.optInStatus ?? undefined,
      // Memory v4 session block: core page, where you left off, open threads.
      coreMemory: memorySession ? ((await memorySession.sessionBlock().catch(() => '')) || undefined) : undefined,
      desktopMode: currentMode === 'desktop',
      // desktopPermissionLevel intentionally omitted at init — currentMode
      // at init is always 'work' so the desktop block isn't rendered yet,
      // and once the operator enters desktop mode the IDE pushes the level
      // via set_desktop_permission_level which triggers a rebuild with the
      // correct value. Avoids the temporal-dead-zone read of sharedState
      // (which is constructed further down in init).
    };
    globalThis._systemPromptArgs = systemPromptArgs;

    // Conversation + system prompt
    conversation = new Conversation();
    conversation.setSystemPrompt(buildSystemPrompt(systemPromptArgs));

    // Inject user identity so Ava knows who she's talking to. Stored as a
    // suffix on globalThis so rebuilds on mode switch can re-append it
    // without losing it.
    let userInfoSuffix = '';
    if (config.userName) {
      const msgs = conversation.getMessages();
      const sysMsgContent = msgs[0]?.role === 'system' ? msgs[0].content : '';
      const userInfo = `Name: ${config.userName}`;
      userInfoSuffix = `\n\n[User: ${userInfo}]\nAddress the user by their name when appropriate.`;
      globalThis._systemPromptUserInfoSuffix = userInfoSuffix;
      conversation.setSystemPrompt(sysMsgContent + userInfoSuffix);
    }

    // Inject working hours into the system prompt so Ava respects the user's schedule
    if (config.workingHours) {
      const { start, end } = config.workingHours;
      const fmt = (h) => `${String(h).padStart(2, '0')}:00`;
      const now = new Date().getHours();
      const isWorking = start <= end ? (now >= start && now < end) : (now >= start || now < end);
      const msgs = conversation.getMessages();
      const sysMsgContent = msgs[0]?.role === 'system' ? msgs[0].content : '';
      conversation.setSystemPrompt(
        sysMsgContent +
        `\n\n[User Working Hours: ${fmt(start)} — ${fmt(end)}]` +
        `\nCurrent time: ${fmt(now)}. User is ${isWorking ? 'currently working' : 'outside their set working hours'}.` +
        `\nNEVER suggest stopping, wrapping up, or taking breaks during working hours. The user decides when to stop.`
      );
    }

    // Warm-start: the sidecar deliberately doesn't BLOCK init on memory (the
    // graph can be large). Fulfil the original "load memory in the background"
    // intent here — once loaded, fold the Project Brain into the system prompt
    // so jumping into a project starts warm rather than blank. The first turn
    // may miss it; every turn after has it. Reads globalThis._systemPromptArgs
    // fresh so a mode switch that lands first is preserved, and bails if a
    // newer init has since swapped the conversation/manager out.
    // Journal manager (local-first, stored in ~/.ava/journal/)
    journalManager = new JournalManager({ globalDir: AVA_HOME, projectRoot: cwd });

    // Task manager — required so AutoCoordinator's TaskExecutor can pick up
    // session tasks created by todo_write and dispatch a Builder per task.
    // Tasks live in a dedicated tasks/ subfolder (mirrors creative/) so the
    // panel's open-folder button has a clean target; migrate any legacy file.
    migrateGlobalTasksToSubfolder(AVA_HOME);
    taskManager = new TaskManager({ globalDir: join(AVA_HOME, 'tasks'), projectRoot: cwd });
    // Every task screen refreshes when the task files change on disk — Ava's
    // writes, the screens' own, the extension's (30 Nov 2026). The sidebar
    // used to miss a task Ava created until it was reopened.
    if (stopTaskWatch) stopTaskWatch();
    stopTaskWatch = taskManager.watch(() => emit({ event: 'tasks_changed' }));

    // Project indexer
    let projectIndexer = null;
    try {
      projectIndexer = new ProjectIndexer(cwd);
      await projectIndexer.scan();
      emit({ event: 'info', message: `Project indexed: ${projectIndexer.getIndex()?.framework?.name || 'unknown'} project` });
    } catch { /* non-fatal */ }

    // Shared state
    const sharedState = {
      memorySession,
      // Machine-global dir (AVA_HOME) — lets record_machine_rule persist a
      // standing rule to <AVA_HOME>/Decisions/machine-rules.md.
      globalDir: AVA_HOME,
      // Creative Studio library root — outside any project, and
      // the SAME folder the extension writes to (see src/lib/creative-gallery.ts).
      // browse_library reads this so Studio assets are visible to Ava; without
      // it she only ever saw project files and would offer to regenerate things
      // the user already owned.
      creativeDir: join(AVA_HOME, 'creative'),
      journalManager,
      taskManager,
      // Surface-injected health plan store — Node-fs impl pointed at
      // ~/.ava/health/plans/*.json, the same files the renderer's
      // Tauri-fs store reads/writes. See COMMAND_PALETTE_PLAN.md §10.
      healthPlanStore: new NodeHealthPlanStore({ baseDir: join(AVA_HOME, 'health', 'plans') }),
      // Server-side plan generation — health_plan_create calls this when no
      // inline days are passed. Hits /api/health/generate/plan on the user's
      // own key, which builds the whole plan from the exercise/recipe library
      // and returns days.
      generateHealthPlanDays: async (i) => {
        // WHICH MODEL, AND WHOSE KEY.
        //
        // This sent neither. So a BYOK user's plan was generated on the
        // platform's Qwen key AND charged to their credits, and worse, it
        // refused outright without a platform key — a BYOK-only user could not
        // generate a plan at all despite paying for every token themselves.
        //
        // The active model id goes with the request so the server resolves the
        // right provider, and the user's OWN key goes with it whenever they are
        // not on the platform provider. Their key, their bill, no credits.
        const providerName = resolved.provider.name;
        // config.providers is keyed by the SETTINGS name, the registry by the
        // provider name, and they are not always the same — `glm` registers as
        // `zhipu` (providerMap above). Looking the key up by registry name
        // alone would find nothing for a GLM user and tell them to sign in
        // while their key sat right there in settings.
        const configKey = Object.keys(config.providers || {})
          .find((k) => (providerMap[k] || k) === providerName) || providerName;
        const byokKey = config.providers?.[configKey]?.apiKey || undefined;
        if (!byokKey) {
          throw new Error('Add a provider key in Settings to generate a plan.');
        }
        // Send the profile as an OBJECT. It used to be JSON.stringify'd and cut
        // at 1500 characters, which routinely truncated mid-object — so the
        // server received text it couldn't parse and fell back to asking the
        // model nicely to respect injuries. Structured, it filters the exercise
        // and recipe pools instead: an allergen or an 'avoid' contraindication
        // removes the item before the prompt exists, and daily targets are
        // computed from body + goal. The conditions never reach the model.
        let profile = null;
        try {
          profile = JSON.parse(readFileSync(join(AVA_HOME, 'health', 'profile.json'), 'utf-8'));
        } catch { /* no local profile — the server handles its absence */ }
        // The user's own key. The header pair is what the route's door accepts;
        // the body still carries the model so the provider is resolved from it.
        const headers = {
          'Content-Type': 'application/json',
          'X-BYOK-Provider': providerName,
          'X-BYOK-Key': byokKey,
        };
        const res = await fetch('https://avasupernova.com/api/health/generate/plan', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            type: i.type, duration_days: i.duration_days, goal: i.goal, title: i.title, profile,
            model: resolved.model.id,
            ...(byokKey ? { providerApiKey: byokKey } : {}),
            // Which weekday each generated day lands on. A plan created from the
            // room starts today unless the person moves it, and today is what
            // the store stamps on an active plan without a date.
            start_date: todayLocal(),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          // KEEP `detail`. The route sends a friendly line in `error` and the
          // real cause in `detail`; reading only `error` meant every failure
          // reached Ava as "please try again" with the explanation discarded
          // at the last possible moment. She then retried the same call seven
          // times because nothing she could see said otherwise.
          const parts = [data?.error || `Plan generation failed (${res.status})`, data?.detail].filter(Boolean);
          const msg = parts.join(' — ');
          emit({ event: 'info', message: `[health] plan generation failed (${res.status}): ${msg}` });
          throw new Error(msg);
        }
        return { days: data.days ?? [] };
      },
      // Design Studio control — the Design Architect's tools (design_find_shape,
      // design_generate_icon, …) drive the open Design Studio canvas through this
      // callback. It relays the command to the webview (which owns the shape
      // library, brand kit and the shape-as-dial generate path) and resolves with
      // what the canvas did. If the canvas isn't mounted nothing replies and the
      // timeout resolves with a clear "open the Studio" message. Mirror of the
      // extension's DashboardPanel.requestFromDesign.
      // The Studio rail: tools that register a job show in the sidebar
      // (Blender runs; the extension passes the same manager).
      generationManager: generationJobs(),
      designRoom: () => globalThis.__avaDesignRoom,
      designProject: () => globalThis.__avaProjectRoot ?? null,
      designControl: async (command, args) => {
        const slow = command === 'generate_icon' || command === 'generate_set';
        const setCount = command === 'generate_set' && Array.isArray(args?.shapes) ? args.shapes.length : 1;
        // Model-side generation is slow — a 12s default made generate_image time
        // out, so Ava saw "failed" and RETRIED while the first image was still
        // rendering (two generations). Give each lane a realistic ceiling.
        //   video  — async Wan; derived from the poll ceiling, never guessed
        //            alongside it. The tool has to OUTLAST the poll, or it
        //            reports "the canvas didn't respond" while the clip is
        //            still coming - and then the clip arrives anyway,
        //            contradicting what it just said.
        //   image  — Qwen-Image, tens of seconds
        //   logo / explore — constructed vector (fast) but loads fonts + renders
        //                    several candidates, so keep generous headroom
        const timeoutMs =
          command === 'generate_video' ? VIDEO_POLL_CEILING_MS + 60_000
          // A 13s read plus proxying the audio to a data: URL passes 12s, and
          // when it did the tool reported failure, Ava RETRIED, and the read
          // was generated and saved twice. Measured on disk 28 August: two
          // cards thirteen seconds apart. Same failure the image lane already
          // has a comment about; voice was simply never added to the list.
          : command === 'generate_voice' ? 90_000
          : command === 'generate_image' ? 300_000
          : (command === 'generate_logo' || command === 'explore_logos') ? 180_000
          : slow ? Math.min(600_000, 90_000 * Math.max(1, setCount))
          : 12_000;
        const requestId = `dtr-${++designReqSeq}`;
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            pendingDesignTools.delete(requestId);
            resolve({ ok: false, error: "The Design Studio canvas didn't respond. Open it in Creative Studio → Design Studio and try again." });
          }, timeoutMs);
          pendingDesignTools.set(requestId, { resolve, timer });
          emit({ event: 'design_tool', requestId, command, args: args || {} });
        });
      },
      projectIndexer,
      // Any saved key by provider id — core asks for 'brave' (web search) and
      // the specialist tools for whichever provider they run on. glm is saved
      // as glm and registered as zhipu, so both names find it.
      getProviderKey: (p) => {
        const id = p === 'zhipu' ? 'glm' : p;
        return config.providers?.[id]?.apiKey || undefined;
      },
      qwenApiKey: config.providers?.qwen?.apiKey || process.env.QWEN_API_KEY,
      minimaxApiKey: config.providers?.minimax?.apiKey || process.env.MINIMAX_API_KEY,
      kimiApiKey: config.providers?.kimi?.apiKey || process.env.KIMI_API_KEY,
      deepseekApiKey: config.providers?.deepseek?.apiKey || process.env.DEEPSEEK_API_KEY,
      mistralApiKey: config.providers?.mistral?.apiKey || process.env.MISTRAL_API_KEY,
      // No anthropicApiKey. Anthropic was removed on 2026-08-13 and core's
      // provider registry now refuses it outright — reading the key here only
      // let a stale config advertise a provider that cannot resolve.
      activeModelId: resolved.model.id,
      // Desktop Automation — bridges to Tauri desktop commands. UIA tree
      // for element targeting, narrow app launcher (replaces bash), and
      // Playwright-backed browser via Tauri worker.
      inputProvider: inputBridge,
      uiaProvider: uiaBridge,
      appLauncherProvider: appLauncherBridge,
      browserProvider: browserBridge,
      // Phase C3 — visual grounding. Gated by desktopVisionMode ('off' until
      // the user opts in via the perception setting); cloud lane uses the
      // user's OWN H Company key from BYOK config ONLY (~/.ava/config.json,
      // written by the IDE's key UI). No env fallback: exactly one way a
      // vision key exists, so "whose key is this?" always has one answer.
      visionProvider: visionBridge,
      desktopVisionMode: config.desktopVisionMode || 'off',
      // Desktop safety gate — the @ava/core tools call these on every
      // mutative action. Permission level and budget are read per call;
      // the approval handler emits a confirm_required NDJSON event and
      // awaits the IDE response, reusing the pendingConfirmations map
      // the generic ToolRegistry confirmation path already uses.
      // Two levels only (watch | drive) — legacy persisted 'ask' coerces to
      // watch (they were behaviourally identical: one up-front approval → run).
      desktopPermissionLevel: config.desktopPermissionLevel === 'drive' ? 'drive' : 'watch',
      desktopPrivilegedOptIn: !!config.desktopPrivilegedOptIn,
      desktopBudget: BudgetTracker ? new BudgetTracker() : undefined,
      desktopApprovalHandler: async (toolName, args, classification) => {
        const id = crypto.randomUUID().slice(0, 8);
        emit({
          event: 'confirm_required',
          id,
          toolName,
          toolCategory: 'system',
          args,
          desktopClassification: {
            riskClass: classification.riskClass,
            reasons: classification.reasons,
            requiresSecretHandle: classification.requiresSecretHandle,
          },
        });
        return new Promise((resolve) => {
          // args are kept so the confirmation handler can act on the CALL,
        // not just the answer — writePlanRecord needs the plan itself.
        pendingConfirmations.set(id, { resolve, toolName, args });
        });
      },
      desktopAutomationSettings: config.desktopAutomationSettings || undefined,
      clientSurface: 'ide',
    };

    // Intent Classifier — heuristic gate that nudges Ava toward worded
    // replies on conversational/ambiguous turns. Synchronous (no network
    // hop), so wiring it here costs nothing per turn and brings the IDE
    // to feature-parity with the extension's intent-shaped style notes.
    sharedState.intentClassifier = new IntentClassifier();

    // Vision bridge — a vision-capable model (Qwen Omni) used to describe
    // images when the active model is text-only (Supernova/DeepSeek, Aurora/
    // Mistral). The Agent only uses it when its own model can't see images.
    // Every option here used to be a qwen3.5-omni model. None of them exist in
    // any provider catalogue, so this resolved to undefined every time and the
    // vision bridge below was dead — attaching an image on a text-only model
    // (DeepSeek, Mistral) had nothing to route to. qwen3.7-plus is what core's
    // own VISION_REROUTE uses for exactly this, and it does see images.
    // Any vision-capable model this user actually holds a key for, cheapest
    // first — not just Qwen. See resolveVisionDescriber in core.
    const visionResolved = resolveVisionDescriber(providerRegistry, resolved?.model);

    // Build resilient provider with fallback
    const healthTracker = new ProviderHealthTracker();
    const fallbackChain = providerRegistry.buildFallbackChain(activeModel);
    const provider = fallbackChain && fallbackChain.length > 1
      ? new ResilientProvider({
          primary: fallbackChain[0],
          fallbacks: fallbackChain.slice(1),
          healthTracker,
          onFallback: (from, to, err) => {
            emit({
              event: 'info',
              message: `Provider failover: ${from.provider.displayName} → ${to.provider.displayName} (${err.message})`,
            });
          },
        })
      : resolved.provider;

    // Agent
    agent = new Agent({
      provider,
      model: resolved.model,
      visionProvider: visionResolved?.provider,
      visionModel: visionResolved?.model,
      toolRegistry,
      cwd,
      sharedState,
      secretGranter: requestSecretGrant,
      surface: 'ide',
    });

    // Conductor (persona orchestration)
    conductor = new Conductor({
      provider,
      model: resolved.model,
      visionProvider: visionResolved?.provider,
      visionModel: visionResolved?.model,
      toolRegistry,
      cwd,
      sharedState,
      secretGranter: requestSecretGrant,
      surface: 'ide',
    });

    // The fleet the user opened on — or none for a specific model, matching a
    // switch to one. This used to build a Maestro coordinator whenever two
    // keys were held, so a user who had picked a single model still ran
    // through Maestro after a restart.
    autoCoordinator = startFleet
      ? createFleetCoordinator(startFleet, { providerRegistry, toolRegistry, cwd, sharedState })
      : startCustom
        ? AutoCoordinator.create({ providerRegistry, toolRegistry, cwd, sharedState, availableProviders: new Set(), customFleet: startCustom })
        : null;
    memoryModel = pickMemoryModel(providerRegistry, sharedState, startFleet, resolved);
    if (memorySession) emit({ event: 'info', message: `Memory tidy-up model: ${memoryModel?.model.id ?? 'none reachable (tidy-up off; saves still work)'}` });

    // Store for hot-swap model changes
    globalThis._providerRegistry = providerRegistry;
    globalThis._cwd = cwd;
    // Where create_project puts a new folder — the same resolver the
    // Brainstorm prefix uses, so the address she quotes is the address she
    // writes to.
    sharedState.projectsHome = resolveProjectsHome();
    globalThis._sharedState = sharedState;
    globalThis._currentModel = resolved.model;
    globalThis._activeProvider = resolved.provider;

    emit({ event: 'ready', model: resolved.model.id, provider: resolved.provider.name });
  } catch (err) {
    emitError(`Init failed: ${err.message}`);
  } finally {
    initInFlight = false;
  }
}

// ── Desktop Automation conductor turn ──────────────────────────────────────
// In Desktop Automation Mode the turn is driven by the five-persona conductor
// (Scout → Planner → Actor → Verifier → Narrator) instead of the regular agent
// loop. Narrator lines stream as Ava's message (stream_start/delta/end → done);
// gated actions reuse the confirm_required card; the turn's abort signal (which
// the pause / Ctrl+Alt+K interrupt fires) stops it cleanly. isRunning /
// currentAbort are owned by the caller (handleMessage) and cleared on return.
async function runDesktopConductorTurn(task, signal, contextPrefix = '') {
  const provider = globalThis._activeProvider;
  const model = globalThis._currentModel;
  if (!provider || !model) {
    emitError('No model available for Desktop Automation Mode.');
    emit({ event: 'done', content: '' });
    return null;
  }

  // Fold Path B (standing rules + learned patterns) into the task the Planner
  // reasons over, so it obeys the machine's rules and reuses what worked. The
  // live screen state is NOT folded in — Scout re-captures it fresh each step.
  // CRITICAL framing: recalled memories describe PAST sessions. Without the
  // banner below, the Planner reads a recalled failure log as if it were the
  // current trajectory's history and declares "stuck" before acting (observed:
  // it cited the previous turn's steps as "three consecutive steps with no
  // progress" on step 1 of a fresh task).
  const cleanTask = cleanDesktopTask(task);
  const conductorTask = contextPrefix
    ? `[Notes from PREVIOUS sessions — background knowledge only. These are NOT steps of the current task. The current trajectory starts fresh: zero actions have been taken yet. Any element ids or selectors mentioned in these notes are EXPIRED snapshots — never reuse them; always target elements from the CURRENT screen list.]\n\n${contextPrefix}\n\n[Your task — starting now, from step 1]\n${cleanTask}`
    : cleanTask;

  const ss = globalThis._sharedState || {};
  const providers = {
    uia: ss.uiaProvider,
    input: ss.inputProvider,
    browser: ss.browserProvider,
    appLauncher: ss.appLauncherProvider,
    vision: ss.visionProvider,
  };

  // Planner + Verifier are one-shot completions on the active model.
  const callModel = async ({ systemPrompt, userContent }) => {
    const resp = await provider.createCompletion({
      model: model.id,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent },
      ],
      temperature: 0.2,
      max_tokens: 1500,
    }, signal);
    return {
      text: resp?.choices?.[0]?.message?.content ?? '',
      tokensIn: resp?.usage?.prompt_tokens ?? 0,
      tokensOut: resp?.usage?.completion_tokens ?? 0,
    };
  };

  // Mid-run approvals go to a NATIVE always-on-top card (Phase 0F-2): by this
  // point minimize_all may have hidden the IDE, so an in-chat card would force
  // the operator to restore the IDE on top of the very desktop being automated
  // — the exact dance the up-front chain approval exists to avoid. The native
  // dialog floats over everything; the IDE stays minimized. Falls back to the
  // in-chat card if the native path fails; a timeout counts as declined.
  const requestApproval = async ({ action, classification, element }) => {
    const target = element?.name || action.target
      || String(action.params?.url ?? action.params?.app ?? action.params?.text ?? action.params?.key ?? '');
    try {
      const lines = [`Ava wants to: ${action.kind}${target ? ` — "${target}"` : ''}`, ''];
      // Anti-injection banner (Phase 1): the operator must SEE that the screen,
      // not their own instructions, asked for this action.
      if (action.origin === 'observed') {
        lines.push('⚠ This came from the PAGE, not from you — something on the screen asked for this action.', '');
      }
      const riskWhy = Array.isArray(classification.reasons) ? classification.reasons.join('; ') : '';
      lines.push(`Risk: ${classification.riskClass}${riskWhy ? ` (${riskWhy})` : ''}`);
      if (action.reasoning) lines.push(`Why: ${action.reasoning}`);
      lines.push('', 'Allow this action?');
      const res = await desktopRequest('native_confirm', { title: 'Ava — approval needed', message: lines.join('\n') });
      const approved = !!(res?.approved ?? res?.data?.approved);
      emit({ event: 'info', message: `Desktop approval (${action.kind}${target ? ` → ${target}` : ''}): ${approved ? 'allowed' : 'declined'}` });
      return approved;
    } catch (err) {
      // Kill-switch fired while the card was up — the turn is dead; deny,
      // don't fall through to a second wait in the chat.
      if ((err?.message || '') === 'aborted' || currentAbort?.signal?.aborted) return false;
      // Native card unavailable (non-Windows host, timeout, or bridge error) —
      // fall back to the in-chat confirm card.
      const id = crypto.randomUUID().slice(0, 8);
      emit({
        event: 'confirm_required',
        id,
        toolName: 'desktop_action',
        toolCategory: 'desktop',
        args: {
          kind: action.kind,
          target,
          risk: classification.riskClass,
          reasoning: action.reasoning,
          origin: action.origin,
        },
      });
      return new Promise((resolve) => {
        pendingConfirmations.set(id, { resolve: (v) => resolve(!!v), toolName: 'desktop_action' });
      });
    }
  };

  // Narrator lines + per-step lines stream as Ava's message content.
  let fullContent = '';
  const pushLine = (line) => {
    if (!line) return;
    const chunk = `${line}\n`;
    fullContent += chunk;
    emit({ event: 'stream_delta', content: chunk });
  };
  const conductorEmit = (ev) => {
    if (ev.type === 'narrate') pushLine(ev.line);
    else if (ev.type === 'step') {
      pushLine(ev.step?.userUpdate?.line);
      if (ev.header) emit({ event: 'desktop_budget', header: ev.header });
      // Phase 2c — every executed conductor action lands in the audit log
      // (the conductor bypasses the ToolRegistry, so nothing else writes it).
      const a = ev.step?.proposedAction || {};
      const ex = ev.step?.executionResult || {};
      const vr = ev.step?.verificationResult || {};
      const dangerous = a.riskClass === 'mutative-irreversible' || a.riskClass === 'privileged';
      void appendDesktopAudit({
        timestamp: new Date().toISOString(),
        toolName: `desktop_${a.kind || 'action'}`,
        category: 'desktop',
        riskLevel: dangerous ? 'dangerous' : a.riskClass === 'mutative-reversible' ? 'write' : 'safe',
        approvalMethod: dangerous ? 'user-approved' : 'auto',
        status: ex.ok ? 'success' : 'failed',
        argsSummary: `${a.kind || '?'}${a.target ? ` → ${String(a.target).slice(0, 60)}` : ''}`
          + `${a.origin === 'observed' ? ' [screen-prompted]' : ''} · verify: ${vr.status || '?'}`,
      });
      // Phase 3 — the fork-point write trigger IS the Verifier verdict:
      // deviated/failed records the failure at this screen; a verified
      // success records/reinforces a correction on any matching fork-point.
      // (Observed-origin actions never teach — enforced inside core.)
      const key = ev.step?.screenKey;
      if (key && _forkStore && a.kind) {
        try {
          const act = { kind: a.kind, target: a.target, origin: a.origin };
          const verifiedOk = ex.ok && vr.status === 'verified';
          if (verifiedOk) {
            if (desktopCore.recordSuccess(_forkStore, key, act).length > 0) _forkStoreDirty = true;
          } else {
            const reason = ex.error || vr.deviation || vr.detail || 'did not verify';
            if (desktopCore.recordFailure(_forkStore, key, { ...act, reason: String(reason) })) _forkStoreDirty = true;
          }
        } catch { /* learning must never break a turn */ }
      }
    } else if (ev.type === 'error') {
      emit({ event: 'agent_error', message: ev.message });
    }
  };

  emit({ event: 'stream_start' });

  // Chain approval — Watch confirms the TASK once, up front. NO mode asks
  // per step: mid-run approval cards steal foreground from the very window
  // being automated, breaking the trajectory they're gating. After the chain
  // is approved, reversible actions flow; irreversible actions STILL confirm
  // individually in EVERY mode — that gate never graduates. Declining stops
  // before anything is touched. Drive skips the upfront card. (Legacy 'ask'
  // coerces to watch — the two were identical.)
  let permissionLevel = ss.desktopPermissionLevel === 'drive' ? 'drive' : 'watch';
  if (permissionLevel !== 'drive') {
    const chainId = crypto.randomUUID().slice(0, 8);
    emit({
      event: 'confirm_required',
      id: chainId,
      toolName: 'desktop_action',
      toolCategory: 'desktop',
      args: {
        kind: 'run_task',
        target: cleanTask.slice(0, 160),
        risk: 'mutative-reversible',
        reasoning: 'Approve this desktop task as a whole — Ava then runs the steps without interrupting you. Anything irreversible (send, pay, delete…) will still ask individually.',
      },
    });
    const approved = await new Promise((resolve) => {
      pendingConfirmations.set(chainId, { resolve: (v) => resolve(!!v), toolName: 'desktop_action' });
    });
    if (!approved) {
      const declineMsg = 'Understood — leaving the desktop untouched.';
      emit({ event: 'stream_delta', content: declineMsg });
      emit({ event: 'stream_end' });
      emit({ event: 'done', content: declineMsg });
      return null;
    }
    permissionLevel = 'drive';
  }

  // Phase 3 — screen keying + fork-point hindsight. The thumbnail is derived
  // from a screenshot, so it is CONSENT-GATED: vision off = no capture at all
  // (the conductor degrades to a textual app+task key on its own).
  await ensureForkStore().catch(() => {});
  const captureScreenKey = async () => {
    if ((globalThis._sharedState?.desktopVisionMode || 'off') === 'off') return null;
    try {
      const t = await desktopRequest('screen_thumb');
      const d = t?.data ?? t ?? {};
      if (!d.gray) return null;
      return desktopCore.imageKey(desktopCore.base64ToBytes(d.gray), d.w || 32, d.h || 32);
    } catch { return null; }
  };
  const forkPointHint = async (key) => {
    try {
      const store = await ensureForkStore();
      return desktopCore.retrieveHints(store, key);
    } catch { return null; }
  };

  let trajectory = null;
  try {
    trajectory = await desktopCore.runDesktopTrajectory({
      task: conductorTask,
      permissionLevel,
      whitelist: Array.isArray(ss.desktopWhitelist) ? ss.desktopWhitelist : [],
      privilegedOptIn: !!ss.desktopPrivilegedOptIn,
      providers,
      callModel,
      requestApproval,
      emit: conductorEmit,
      signal,
      captureScreenKey,
      forkPointHint,
      // Trace to a real file — the sidecar's stderr doesn't surface in the
      // Tauri dev output, so console.error alone leaves us blind on WHY a
      // trajectory chose what it chose. Fire-and-forget append; never blocks.
      log: (line) => {
        console.error(`[desktop-conductor] ${line}`);
        appendFile(join(AVA_HOME, 'desktop-conductor.log'), `${new Date().toISOString()} ${line}\n`).catch(() => {});
      },
    });
  } catch (err) {
    emit({ event: 'agent_error', message: err?.humanMessage || err?.message || String(err) });
  }
  // Persist any fork-point lessons this run produced (best-effort).
  void saveForkStore();
  emit({ event: 'stream_end' });

  const finalContent = fullContent.trim() || 'Done.';
  emit({ event: 'done', content: finalContent });

  // Keep chat history coherent for the next turn (best-effort).
  try {
    conversation?.addUserMessage?.(cleanTask);
    conversation?.addAssistantMessage?.(finalContent);
  } catch { /* conversation API mismatch — non-fatal */ }

  return trajectory;
}

/**
 * Fork-point store (Phase 3) — the runtime GRSD loop. Failures and their
 * later corrections, keyed by SSIM screen fingerprint, persisted at
 * ~/.ava/desktop-forkpoints.json. All matching/pairing logic is pure
 * @ava/core (fork-points.ts); this is just the I/O.
 */
let _forkStore = null;
let _forkStoreDirty = false;
const FORK_STORE_PATH = () => join(AVA_HOME, 'desktop-forkpoints.json');
async function ensureForkStore() {
  if (_forkStore) return _forkStore;
  try {
    const { readFile } = await import('node:fs/promises');
    const raw = await readFile(FORK_STORE_PATH(), 'utf-8');
    _forkStore = JSON.parse(raw);
    if (!_forkStore || _forkStore.version !== 1 || !Array.isArray(_forkStore.points)) {
      _forkStore = desktopCore.createEmptyForkPointStore();
    }
  } catch {
    _forkStore = desktopCore.createEmptyForkPointStore();
  }
  try { desktopCore.decayStore(_forkStore); } catch { /* decay is best-effort */ }
  return _forkStore;
}
async function saveForkStore() {
  if (!_forkStore || !_forkStoreDirty) return;
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(FORK_STORE_PATH(), JSON.stringify(_forkStore, null, 2), 'utf-8');
    _forkStoreDirty = false;
  } catch { /* a failed save loses a lesson, never a turn */ }
}

/**
 * Desktop audit writer (Phase 2c) — the conductor path doesn't go through the
 * ToolRegistry, so its actions never hit the registry's audit callback. This
 * helper writes the same AuditEntry shape to the same ~/.ava/audit-log.jsonl
 * (and mirrors into the in-memory buffer the UI reads). Release bar #6: every
 * executed action audited. Fail-safe — audit must never break a turn.
 */
let _appendAuditEntry = null;
async function appendDesktopAudit(entry) {
  try {
    if (!_appendAuditEntry) {
      const audit = await import('@ava/core/audit');
      _appendAuditEntry = audit.appendEntry;
    }
    _appendAuditEntry(entry);
    if (Array.isArray(globalThis.__avaAuditLog)) {
      globalThis.__avaAuditLog.push(entry);
      if (globalThis.__avaAuditLog.length > 500) globalThis.__avaAuditLog.shift();
    }
  } catch { /* never break a turn on audit failure */ }
}

/**
 * Path B (distil) for the conductor — turn a completed trajectory into a
 * global 'pattern' memory: the action sequence, how each step verified, and
 * the outcome. Mirrors the agent-flow distil but reads ProposedAction steps
 * instead of tool_calls. Fail-safe — a distil error never breaks the turn.
 */
async function distilDesktopTrajectory(trajectory, rawContent) {
  if (!trajectory || !Array.isArray(trajectory.steps) || trajectory.steps.length === 0) return;
  try {
    const cleanTask = cleanDesktopTask(rawContent);
    const launchStep = trajectory.steps.find(s => s.proposedAction?.kind === 'launch');
    const appName = launchStep?.proposedAction?.params?.app || 'the machine';
    // Memories must store INTENT, never selectors: element ids are snapshot-
    // scoped and recalling them poisons future runs (observed: the Planner
    // clicking a dead [data-ava-id] from memory while live elements sat in
    // front of it). Resolve to the element's human name; drop unresolvable
    // selector-ish targets entirely.
    const selectorLike = /^\[|^#|^\./i;
    const isSelectorish = (t) => selectorLike.test(t) || /data-ava-id|^web-\d+$|nth-of-type/i.test(t);
    const sequence = trajectory.steps.map((s, i) => {
      const a = s.proposedAction || {};
      const p = a.params || {};
      // NEVER let typed CONTENT reach memory (Phase 4 hardening): a `type`
      // action's params.text could be a password or secret — memory stores
      // the FIELD (a.target), never what went into it. Keys/URLs/app names
      // are navigational, not content, and stay.
      let target = a.target || p.app || p.key || p.url
        || (a.kind === 'type' ? '(a text field — typed content is never stored)' : '');
      if (target && isSelectorish(String(target))) {
        const el = (s.screenState?.elements || []).find((e) => e.id === a.target);
        target = (el?.name || '').trim() || 'an on-screen element';
      }
      const line = `${i + 1}. ${a.kind}${target ? ` → ${String(target).slice(0, 60)}` : ''}`;
      const ok = s.executionResult?.ok && s.verificationResult?.status === 'verified';
      if (!ok) {
        const reason = s.executionResult?.error || s.verificationResult?.deviation || s.verificationResult?.detail || s.verificationResult?.status || 'did not verify';
        return `${line}  ✗ ${String(reason).replace(/\s+/g, ' ').slice(0, 90)}`;
      }
      return `${line}  ✓`;
    }).join('\n');
    const anyFailed = trajectory.steps.some(s => !(s.executionResult?.ok && s.verificationResult?.status === 'verified'));
    const content = `**Desktop task:** ${cleanTask.slice(0, 200)}\n\n`
      + `**On this machine — what was tried and how it went:**\n${sequence}`
      + `\n\n_Outcome: ${trajectory.outcome}._`
      + (anyFailed ? `\n\n_✗ = tried and didn't verify; informative, not a hard rule — conditions change, so weigh it, don't blindly avoid it._` : '');
    const memoryNodeIds = [];
    const saved = await (await desktopSteps()).add(content, ['desktop', String(appName).toLowerCase().slice(0, 40)]);
    if (saved?.id) memoryNodeIds.push(String(saved.id));

    // ── Phase 2b: TYPED memory beside the free-text block ─────────────────
    // Free-text stays (the Planner reads it); the typed stores are what the
    // Phase 3 fork-point retrieval needs — structured, confidence-weighted,
    // and queryable by task/app instead of by prose similarity.
    const taskType = cleanTask.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80);
    const project = String(appName).toLowerCase().slice(0, 40);
    try {
      if (trajectory.outcome === 'completed') {
        // Procedural pattern — same task done the same way repeatedly
        // crystallises into reusable know-how (3+ observations).
        if (core.ProceduralObserver) {
          if (!globalThis._desktopProcedural) {
            globalThis._desktopProcedural = new core.ProceduralObserver(AVA_HOME);
            await globalThis._desktopProcedural.load();
          }
          const pattern = globalThis._desktopProcedural.observe({
            toolSequence: trajectory.steps.map(s => `desktop:${s.proposedAction?.kind || '?'}`),
            taskType,
            project,
          });
          await globalThis._desktopProcedural.save();
          if (pattern?.id) memoryNodeIds.push(`procedural:${pattern.id}`);
        }
        if (core.addLearning) {
          const learning = await core.addLearning(AVA_HOME, {
            type: 'technique',
            category: 'desktop',
            context: `app:${project}; task:${taskType}`,
            learned: `Worked on this machine: ${trajectory.steps.map(s => s.proposedAction?.kind).filter(Boolean).join(' → ').slice(0, 160)}`,
            confidence: 0.4,
            source: 'observation',
          });
          if (learning?.id) memoryNodeIds.push(`learning:${learning.id}`);
        }
      } else if (core.addLearning) {
        // Failure is signal too (the flywheel learns from both) — record the
        // FIRST failed step with its reason so Phase 3 can pair it with a
        // later correction.
        const failed = trajectory.steps.find(s => !(s.executionResult?.ok && s.verificationResult?.status === 'verified'));
        if (failed) {
          const fa = failed.proposedAction || {};
          const reason = failed.executionResult?.error || failed.verificationResult?.deviation || failed.verificationResult?.detail || 'did not verify';
          const learning = await core.addLearning(AVA_HOME, {
            type: 'error-recovery',
            category: 'desktop',
            context: `app:${project}; task:${taskType}`,
            learned: `Failed here: ${fa.kind}${fa.target ? ` → ${String(fa.target).slice(0, 50)}` : ''} — ${String(reason).replace(/\s+/g, ' ').slice(0, 120)}`,
            confidence: 0.35,
            source: 'feedback-negative',
          });
          if (learning?.id) memoryNodeIds.push(`learning:${learning.id}`);
        }
      }
    } catch { /* typed stores are additive — their failure never blocks distil */ }

    // ── Phase 2c: audit ⇄ memory back-link ────────────────────────────────
    // One summary row per trajectory carrying the ids of every memory it
    // produced: the audit log can answer "what did Ava learn from this run?"
    void appendDesktopAudit({
      timestamp: new Date().toISOString(),
      toolName: 'desktop_trajectory',
      category: 'desktop',
      riskLevel: 'safe',
      approvalMethod: 'auto',
      status: trajectory.outcome === 'completed' ? 'success' : 'failed',
      argsSummary: `"${cleanTask.slice(0, 60)}" · ${trajectory.steps.length} step${trajectory.steps.length === 1 ? '' : 's'} · outcome: ${trajectory.outcome}`,
      memoryNodeIds: memoryNodeIds.length > 0 ? memoryNodeIds : undefined,
    });

    emit({ event: 'info', message: `Learned the desktop steps for "${cleanTask.slice(0, 40)}" (${trajectory.steps.length} action${trajectory.steps.length === 1 ? '' : 's'}${anyFailed ? ', incl. failures' : ''})` });
  } catch (err) {
    emit({ event: 'info', message: `Desktop trajectory distil skipped: ${err.message}` });
  }
}

async function handleMessage(data) {
  // TEMP diagnostic: prove a message reached the sidecar + what surface it carries.
  emit({ event: 'diag', lane: data.surface || 'main', message: `SIDECAR recv: surface=${data.surface} isRunning=${isRunning} content="${String(data.content || '').slice(0, 40)}"` });
  // If a fresh sidecar process is still mid-init when the user fires
  // their first message, wait briefly for init to complete instead of
  // bailing with a misleading "Not initialized" error. Caps at 3s so
  // a genuinely-broken sidecar still surfaces the error rather than
  // hanging forever.
  if ((!agent || !conversation) && initInFlight) {
    const start = Date.now();
    while (initInFlight && (Date.now() - start) < 3000) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  if (!agent || !conversation) {
    emitError('Not initialized. Send "init" first.');
    return;
  }
  if (isRunning) {
    const halt = haltIntent(data.content);
    // "stop / abort / leave it" — emergency brake. Abort now, even mid-step.
    if (halt === 'stop') {
      handleCancel();
      emit({ event: 'stopped' });
      return;
    }
    // "wait / pause / hold on" — gentle hold: let the current step finish,
    // then stop cleanly at the next boundary (never mid-write). Graceful pause
    // is wired on the plain Agent; in team mode fall back to the hard stop.
    if (halt === 'pause') {
      if (!autoCoordinator && agent) {
        agent.requestPause();
        emit({ event: 'pause_requested' });
      } else {
        handleCancel();
        emit({ event: 'stopped' });
      }
      return;
    }
    // Otherwise it's added context — forward to whichever runner is currently
    // executing. AutoCoordinator routes to its active sub-agent (planning task
    // agent or current Builder); plain Agent queues into its own
    // pendingInterjections array, drained at the next step boundary so it
    // folds in without interrupting a mid-write.
    const runner = autoCoordinator || agent;
    if (runner) {
      runner.inject(data.content, talkMidRun(data));
      emit({ event: 'injected' });
    }
    return;
  }

  // Session is alive again — do not reflect mid-flow.
  cancelIdleReflection();
  isRunning = true;
  (autoCoordinator || agent)?.setTalkSwitch(null); // this turn's own mode says where the switch stands
  const abortController = new AbortController();
  currentAbort = abortController;

  // Lane swap — point the single run pipeline at the right conversation thread
  // for this turn. A health-room turn runs against the health thread (created
  // lazily, sharing the main system prompt) and is restored in the finally.
  // The isRunning guard guarantees no overlapping turn, so a pointer swap is
  // safe. activeLane (set here, cleared in finally) tags outbound events.
  const surface = data.surface === 'health' ? 'health'
    : data.surface === 'learning' ? 'learning'
    : data.surface === 'brainstorm' ? 'brainstorm'
    : data.surface === 'design' ? 'design'
    : 'main';
  activeLane = surface;
  let mainConversation = conversation;
  if (surface === 'health') {
    if (!healthConversation) {
      healthConversation = new Conversation();
      const sysMsg = conversation.getMessages().find(m => m.role === 'system');
      if (sysMsg) healthConversation.setSystemPrompt(typeof sysMsg.content === 'string' ? sysMsg.content : '');
    }
    conversation = healthConversation;
  } else if (surface === 'design') {
    // Design Architect lane — its own thread, sharing the main system prompt.
    if (!designConversation) {
      designConversation = new Conversation();
      const sysMsg = conversation.getMessages().find(m => m.role === 'system');
      if (sysMsg) designConversation.setSystemPrompt(typeof sysMsg.content === 'string' ? sysMsg.content : '');
    }
    conversation = designConversation;
  } else if (surface === 'brainstorm') {
    const key = data.courseId || '__none__';
    let bc = brainstormConversations.get(key);
    if (!bc) {
      bc = new Conversation();
      const sysMsg = conversation.getMessages().find(m => m.role === 'system');
      if (sysMsg) bc.setSystemPrompt(typeof sysMsg.content === 'string' ? sysMsg.content : '');
      brainstormConversations.set(key, bc);
    }
    conversation = bc;
  } else if (surface === 'learning') {
    // Per-course thread: each course owns its own history so switching the
    // active course swaps the whole conversation. '__lobby__' is the
    // no-course-yet landing thread (adopted by the first course created).
    const courseKey = data.courseId || LEARNING_LOBBY_KEY;
    let lc = learningConversations.get(courseKey);
    if (!lc) {
      lc = new Conversation();
      const sysMsg = conversation.getMessages().find(m => m.role === 'system');
      if (sysMsg) lc.setSystemPrompt(typeof sysMsg.content === 'string' ? sysMsg.content : '');
      learningConversations.set(courseKey, lc);
    }
    conversation = lc;
  }

  // Clear any active desktop-trajectory plan AND the per-turn mutative
  // counter at the start of each new user turn. A fresh message may be a
  // follow-up that needs its own approval scope — we don't blanket-approve
  // reversible actions from the previous task. The 5 min TTL on the plan
  // object is a second belt-and-braces. The counter is what the gate uses
  // to enforce "plan first" on the 2nd+ mutative action of a turn.
  if (globalThis._sharedState) {
    globalThis._sharedState.desktopActivePlan = null;
    globalThis._sharedState.desktopMutativeActionsThisTurn = 0;
  }

  // Desktop-mode state snapshot — capture foreground window + visible
  // controls and prepend them to the user message as a [Desktop state]
  // block. Without this, Ava can't see what's already open and ends up
  // second-guessing herself across turns ("is Notepad already open? did
  // the user see the first result?") burning hundreds of thinking tokens
  // per turn on state she could just be told. Kept outside the main
  // try/catch so a UIA hiccup never blocks the agent.
  // Desktop Automation Mode is now driven by the five-persona conductor
  // (runDesktopConductorTurn), routed below inside the try block. The
  // conductor's Scout re-perceives the screen every step, so we do NOT take a
  // static state snapshot here for desktop — only the standing rules + learned
  // patterns (Path B, computed below) are folded into the conductor task.
  let desktopStatePrefix = '';

  // Reset the desktop budget per turn. The BudgetTracker caps (5-min wall-clock,
  // 30 steps, 500K tokens) are meant to bound a SINGLE task ("per-trajectory"),
  // but sharedState builds the tracker once at session start — so its wall-clock
  // measured TOTAL session age (idle time between turns included) and blocked
  // EVERY desktop action once the IDE had been open ~5 min (observed: 611s breach
  // on a 2-step task). A fresh tracker per desktop turn restores the intended
  // per-task budget. The safety gate reads state.desktopBudget dynamically, so
  // reassigning here propagates.
  if (currentMode === 'desktop' && BudgetTracker && globalThis._sharedState) {
    globalThis._sharedState.desktopBudget = new BudgetTracker();
  }

  // Path B (recall) — surface what Ava has LEARNED about this machine. Global
  // 'pattern' memories tagged 'desktop' are procedural know-how distilled from
  // past successful turns (see the distil block after the run). Injected as a
  // [What Ava knows about this machine] block beside the live [Desktop state],
  // so she reuses the path that worked instead of rediscovering it each time.
  // Fail-safe: any error here just means no recall block — never blocks a turn.
  let desktopMemoryPrefix = '';
  if (currentMode === 'desktop' && typeof data.content === 'string' && data.content.length > 3) {
    try {
      const blocks = (await desktopSteps()).find(cleanDesktopTask(data.content), 3)
        .map(r => r.content.trim())
        .filter(Boolean);
      if (blocks.length > 0) {
        desktopMemoryPrefix = `[What Ava knows about this machine]\n${blocks.join('\n\n')}`;
        emit({ event: 'info', message: `Recalled ${blocks.length} learned desktop pattern${blocks.length === 1 ? '' : 's'} for this task` });
      }

      // Phase 2b — typed recall beside the free-text block:
      // (1) a crystallised procedural pattern for this exact task (3+
      //     identical successful runs) tells the Planner the known-good
      //     action sequence up front;
      // (2) confidence-weighted desktop learnings (incl. failures) from the
      //     self-improvement store, matched by task keywords.
      const typedBits = [];
      try {
        const taskType = cleanDesktopTask(data.content).toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 80);
        if (core.ProceduralObserver) {
          if (!globalThis._desktopProcedural) {
            globalThis._desktopProcedural = new core.ProceduralObserver(AVA_HOME);
            await globalThis._desktopProcedural.load();
          }
          const pattern = globalThis._desktopProcedural.findBestPattern(taskType);
          if (pattern?.crystallised) {
            typedBits.push(`[Proven sequence for this exact task — done successfully ${pattern.observationCount}× on this machine]\n${pattern.toolSequence.map(s => s.replace(/^desktop:/, '')).join(' → ')}`);
          }
        }
        if (core.buildSelfImprovementPrompt) {
          const learnings = core.buildSelfImprovementPrompt(AVA_HOME, `desktop ${taskType}`);
          if (learnings) typedBits.push(learnings);
        }
      } catch { /* typed recall is additive — never blocks the turn */ }
      if (typedBits.length > 0) {
        desktopMemoryPrefix = [desktopMemoryPrefix, ...typedBits].filter(Boolean).join('\n\n');
      }
    } catch (err) {
      emit({ event: 'info', message: `Desktop memory recall skipped: ${err.message}` });
    }
  }
  // Path B3 (recall) — standing machine RULES Ava must obey, from the machine-
  // global Decisions store (<AVA_HOME>/Decisions/machine-rules.md). Loaded first
  // so they frame the whole turn. These are constraints ("never auto-send"),
  // distinct from memory's how-to. Fail-safe — no rules file just means none.
  let desktopRulesPrefix = '';
  if (currentMode === 'desktop' && loadMachineRules) {
    try {
      const rules = await loadMachineRules(AVA_HOME);
      if (rules) desktopRulesPrefix = `[Standing rules for this machine — obey these]\n${rules}`;
    } catch { /* no rules — skip */ }
  }
  // Standing rules first (they frame everything), then learned how-to, then the
  // live screen state, then the task.
  const combinedDesktopPrefix = [desktopRulesPrefix, desktopMemoryPrefix, desktopStatePrefix].filter(Boolean).join('\n\n');

  // Mode-prefix tag — see MODE_PREFIX_TAG comment above. This is the
  // FALLBACK: when the mode has an entry in MODE_PREFIX_FN, that wins and
  // this is never read (the two are a ternary below, not a concatenation).
  // When a desktop snapshot is also
  // being prepended, the mode tag goes FIRST so detectModeFromMessages
  // sees it on its `text.startsWith(...)` check.
  //
  // BUT: the design / health / learning lanes carry their OWN room tag
  // ([Design Studio] / [Health Room] / [Teach Mode]) inside their prefix.
  // Prepending [Chat Mode] in front of that makes detectModeFromMessages read
  // 'chat' FIRST — which blocks the room's tools (e.g. design_generate_image).
  // So those lanes get no global mode tag; their room tag drives the mode.
  const inRoom = activeLane === 'design' || activeLane === 'health' || activeLane === 'learning' || activeLane === 'brainstorm';
  const modeTag = inRoom ? '' : (MODE_PREFIX_TAG[currentMode] || '');

  /**
   * The full mode prefix for this turn, when there is one.
   *
   * Applied INSTEAD of modeTag — see MODE_PREFIX_FN. When set, the mode's own
   * builder wraps the user's text and already carries the tag, so the bare-tag
   * path below is skipped for that turn.
   *
   * Desktop is excluded: it runs the five-persona conductor rather than the
   * regular loop, and already has its own rules block. Work gained one on
   * 2026-08-25 — it had run on the bare base prompt until then, being the
   * untagged default that nothing ever wrapped.
   */
  // Code mode's Talk switch (1 Nov 2026): she reads and discusses, changes
  // nothing. Only meaningful in work mode — every other mode decides for
  // itself whether it builds. The Talk prefix carries its own tag, which is
  // what core's tool gate reads.
  // The Creative Studio has its own switch (17 Dec 2026), and so do Learning
  // (Talk | Learn) and Health (Talk | Plan) (24 Dec 2026), same rule.
  const talk = (activeLane === 'design' || activeLane === 'learning' || activeLane === 'health' || (!inRoom && currentMode === 'work')) && data.talk === true;
  // The brainstormed plans assigned to the open project, read fresh each turn
  // (plan 2026-11-17-brainstorm, Phase 4) — Code (Build or Talk) and Plan.
  const plansContext = !inRoom && (currentMode === 'work' || currentMode === 'plan')
    ? await core.assignedPlansContext(globalThis.__avaProjectRoot).catch(() => undefined)
    : undefined;
  // The open project's open tasks, read fresh each turn (30 Nov 2026): she
  // asks to tick a step when the work shows it is done. Code and Plan.
  const tasksContext = !inRoom && (currentMode === 'work' || currentMode === 'plan')
    ? await core.openTasksContext(taskManager).catch(() => undefined)
    : undefined;
  const basePrefixFn = inRoom ? null : talk ? getWorkTalkPrefix : MODE_PREFIX_FN[currentMode];
  const modePrefixFn = basePrefixFn && (plansContext || tasksContext) ? (text) => basePrefixFn(text, plansContext, tasksContext) : basePrefixFn;

  /**
   * What is open in the document workspace, if anything.
   *
   * Two jobs, both about not making the user do work the app has already done.
   * "Tighten the second paragraph" must work without them pasting a path — the
   * pane knows what is open, so Ava should too. And when they have typed in it
   * she must be told, because she carries whatever she last read: without this
   * she keeps describing a version that no longer matches the screen, then
   * overwrites a paragraph they just fixed. The file is correct throughout,
   * which is exactly why it reads as unreliability rather than as a bug.
   *
   * The edited flag is one-shot. It belongs on the turn AFTER the edit, not on
   * every turn for the rest of the session.
   */
  const openDocPrefix = (() => {
    if (!openDocument) return '';
    const wasEdited = openDocument.editedByUser === true;
    openDocument.editedByUser = false;
    const lines = [`[Open document] ${openDocument.path}`];
    lines.push('This is what the user is looking at. When they say "this document", "the intro", or name a section, they mean this file — read it rather than asking which one.');
    if (wasEdited) {
      lines.push('They have EDITED it since you last read it. Re-read before proposing changes, and say what moved rather than silently replacing their version.');
    }
    return lines.join('\n');
  })();

  try {
    // ── Desktop Automation Mode → the five-persona conductor ──────────────
    // Desktop turns run the Scout→Planner→Actor→Verifier→Narrator wave
    // (runDesktopConductorTurn) instead of the regular agent loop. Path B
    // (standing rules + learned patterns — NOT the stale state snapshot;
    // Scout re-perceives each step) is folded into the conductor task, and
    // the resulting trajectory is distilled back into memory. The finally
    // block clears isRunning + auto-closes the browser, same as any turn.
    if (currentMode === 'desktop' && typeof data.content === 'string') {
      const conductorContext = [desktopRulesPrefix, desktopMemoryPrefix].filter(Boolean).join('\n\n');
      const trajectory = await runDesktopConductorTurn(data.content, abortController.signal, conductorContext);
      await distilDesktopTrajectory(trajectory, data.content);
      return; // finally handles cleanup
    }

    // The chat on screen is a saved one this sidecar does not hold (opened
    // from History, or reopened after a restart): load it from disk WHOLE —
    // tool results, times and the compression point (1 Dec 2026). The text
    // rebuild below lost all three, so a reopened chat was summarised again
    // from the top.
    let loadedFromDisk = false;
    if (surface === 'main' && typeof data.conversationId === 'string' && data.conversationId
        && conversation.id !== data.conversationId && historyManager) {
      try {
        const record = await historyManager.resumeConversation(data.conversationId);
        if (record?.messages?.length) {
          const sysMsg = conversation.getMessages().find(m => m.role === 'system');
          const loaded = core.conversationFromRecord(record, typeof sysMsg?.content === 'string' ? sysMsg.content : undefined);
          conversation = loaded;
          mainConversation = loaded;
          loadedFromDisk = true;
          ideLog(`Loaded saved chat ${record.id}: ${loaded.getMessages().length} messages${loaded.getCompaction() ? `, compression point at ${loaded.getCompaction().keptFrom}` : ''}`);
        }
      } catch (err) {
        ideLog(`Could not load saved chat ${data.conversationId}: ${err.message} — rebuilding from the screen`);
      }
    }

    // Sync conversation from UI history if provided (ensures sidecar sees full
    // chat window). The last resort now: a chat with no saved copy.
    if (!loadedFromDisk && data.history && Array.isArray(data.history) && data.history.length > 0) {
      const currentMessages = conversation.getMessages();
      const currentUserCount = currentMessages.filter(m => m.role === 'user').length;
      const historyUserCount = data.history.filter(m => m.role === 'user').length;
      // Only resync if the UI has more history than the sidecar (e.g. after model switch)
      if (historyUserCount > currentUserCount) {
        // Keep system message, rebuild from UI history
        const sysMsg = currentMessages.find(m => m.role === 'system');
        const rebuilt = [];
        if (sysMsg) rebuilt.push(sysMsg);
        const at = new Map();
        for (const h of data.history) {
          if (!h.text) continue;
          const m = { role: h.role === 'assistant' ? 'assistant' : 'user', content: h.text };
          rebuilt.push(m);
          if (typeof h.at === 'number') at.set(m, h.at);
        }
        conversation.setMessages(rebuilt);
        // Keep when each was said, so the saved transcript keeps its times.
        for (const [m, t] of at) conversation.setMessageTime(m, t);
      }
    }

    // Health room: wrap the user's message in the focused health briefing
    // (catalogue-first, profile-aware, safety rail). The prefix already carries
    // the [Health Room] tag the core agent reads for tool gating, so the
    // mode-tag path below stays empty for this lane.
    // Design Studio: the Designer reads the open project's Decisions folder
    // — overview, context, palette, typography, voice, assets log. The coding
    // path on this same sidecar has loaded that folder since handleInit (see
    // loadDecisionsState above) and the Designer, whose whole job is the look,
    // never saw it. Read fresh per message, not cached: edits to
    // Decisions/design/*.md take effect on the next turn with no plumbing.
    // No project open → null → she designs from the brand kit as before.
    let designProjectContext = null;
    if (activeLane === 'design') {
      try {
        designProjectContext = globalThis.__avaProjectRoot ? await loadFreshDesignContext(globalThis.__avaProjectRoot) : null;
      } catch { /* unreadable folder — the prefix handles null */ }
    }

    if (activeLane === 'design') globalThis.__avaDesignRoom = data.designRoom;
    // The kit for this project reaches her every turn (see the extension's note).
    // GIMP or Blender missing: she knows before she plans anything.
    const missingApp = activeLane === 'design' ? await core.missingAppLine(data.designRoom) : '';
    const designKitSummary = activeLane === 'design' ? await core.kitForProject(globalThis.__avaProjectRoot).then(core.brandKitSummary).catch(() => undefined) : undefined;
    const effectiveContent = activeLane === 'health'
      ? getHealthRoomPrefix(typeof data.content === 'string' && data.content ? data.content : 'Help me with a plan.', getHealthProfileSummary(), getHealthPlansSummary(), getTrainingLogSummary(), talk)
      : activeLane === 'design'
      ? getDesignStudioPrefix(typeof data.content === 'string' && data.content ? data.content : 'Help me design an icon.', designKitSummary, ['video', 'voice', 'icon', 'image', 'logo', 'model', 'gimp', 'brandkit'].includes(data.designRoom) ? data.designRoom : 'icon', missingApp + (typeof data.designPanel === 'string' ? data.designPanel.trim() : '') || undefined, designProjectContext, talk)
      : activeLane === 'learning'
      ? getTeachModePrefix(typeof data.content === 'string' && data.content ? data.content : 'Teach me something.', getLearningContext(), talk)
      : activeLane === 'brainstorm'
      // The room tells Ava which brainstorm this thread is and what's in it (plan 2026-11-17-brainstorm).
      ? getBrainstormModePrefix(typeof data.content === 'string' && data.content ? data.content : 'Help me brainstorm.', resolveProjectsHome(),
          (data.courseId ? await core.brainstormRoomContext(data.courseId).catch(() => undefined) : undefined)
            ?? 'This conversation is in the Brainstorm room.')
      : data.content;

    // Build multimodal content if attachments are present (images, files)
    if (data.attachments && Array.isArray(data.attachments) && data.attachments.length > 0) {
      emit({ event: 'info', message: `Attachments received: ${data.attachments.length}` });
      // A model without vision is NOT an error — it's a property of the model
      // the user picked, so Ava says it herself in her own voice (see the
      // vision bridge's fallbackNote in @ava/core) rather than us firing an
      // error bubble at them. Errors stay reserved for things that actually
      // went wrong.
      //
      // This used to emit `event: 'warning'`, which the IDE renders with
      // role:'error' — and it claimed "Images will be ignored", which was false
      // whenever the vision bridge relayed them through a describer model.
      const parts = [];
      const withDoc = effectiveContent ? core.withNoteAfterTag(effectiveContent, openDocPrefix) : effectiveContent;
      const baseContent = combinedDesktopPrefix && withDoc
        ? `${combinedDesktopPrefix}\n\n${withDoc}`
        : withDoc;
      const prefixedContent = modePrefixFn && baseContent
        ? modePrefixFn(baseContent)
        : modeTag && baseContent
        ? `${modeTag} ${baseContent}`
        : baseContent;
      if (prefixedContent) parts.push({ type: 'text', text: prefixedContent });
      for (const att of data.attachments) {
        if (att.mimeType?.startsWith('image/')) {
          let imageUrl = att.dataUri;
          // Handle file:// temp attachments — read back to data URI
          if (imageUrl?.startsWith('file://')) {
            try {
              const filePath = imageUrl.replace('file://', '');
              const { readFile } = await import('node:fs/promises');
              const bytes = await readFile(filePath);
              imageUrl = `data:${att.mimeType};base64,${bytes.toString('base64')}`;
              // Clean up temp file
              const { unlink } = await import('node:fs/promises');
              unlink(filePath).catch(() => {});
              emit({ event: 'info', message: `Image loaded from temp: ${att.name} (${Math.round(bytes.length / 1024)}KB)` });
            } catch (err) {
              emit({ event: 'info', message: `Failed to read temp image: ${err.message}` });
              continue;
            }
          }
          if (imageUrl) {
            parts.push({ type: 'image_url', image_url: { url: imageUrl } });
            emit({ event: 'info', message: `Image attached: ${att.name} (${att.mimeType})` });
          }
        }
      }
      conversation.addUserMessage(parts.length > 0 ? parts : (prefixedContent ?? effectiveContent));
    } else {
      const withDoc = effectiveContent ? core.withNoteAfterTag(effectiveContent, openDocPrefix) : effectiveContent;
      const baseContent = combinedDesktopPrefix && withDoc
        ? `${combinedDesktopPrefix}\n\n${withDoc}`
        : withDoc;
      const userContent = modePrefixFn && baseContent
        ? modePrefixFn(baseContent)
        : modeTag && baseContent
        ? `${modeTag} ${baseContent}`
        : baseContent;
      conversation.addUserMessage(userContent);
    }
    let messages = conversation.getMessages();

    // Memory v4: the app's own lookup for this message, in every mode, with no
    // second model call. Same [Memory Brief] label as before, so history
    // handling of stale primers is unchanged.
    if (memorySession && data.content) {
      try {
        const block = await memorySession.messageBlock(data.content);
        if (block) {
          const currentMsgs = conversation.getMessages();
          currentMsgs.push({ role: 'system', content: `[Memory Brief]\n${block}` });
          conversation.setMessages(currentMsgs);
          messages = conversation.getMessages();
        }
      } catch (err) {
        emit({ event: 'info', message: `Memory lookup failed: ${err.message}` });
      }
    }

    // One of her own rooms or features named in the main chat: the matching
    // docs go beside the message, like the memories. Mirrors the extension.
    if (activeLane === 'main' && data.content) {
      try {
        if (core.addPlatformDocs(conversation, data.content)) messages = conversation.getMessages();
      } catch (err) {
        emit({ event: 'info', message: `Docs lookup failed: ${err.message}` });
      }
    }

    // Check if conductor orchestration is needed (plan, teach, security, brainstorm modes)
    let conductorContext = null;
    // Talk is read-only, so if the team is asked for it is the planning team —
    // the work team carries a Builder. Mirrors the extension.
    // A room's turn gets the room's team, as in the extension (its room chat
    // sends the room's mode): it used to take the MAIN chat's mode, so a
    // Brainstorm room turn ran the work team whenever the main chat was on Code.
    const teamMode = activeLane === 'brainstorm' ? 'brainstorm' : activeLane === 'learning' ? 'teach' : talk ? 'plan' : currentMode;
    // No team for a conversation in a room: those personas plan code.
    if (!(talk && inRoom) && conductor && conductor.needsOrchestration(data.content, teamMode)) {
      emit({ event: 'orchestration_start', mode: teamMode });
      try {
        conductorContext = await conductor.orchestrate(
          data.content,
          teamMode,
          messages,
          (cEvent) => {
            emit({ event: 'conductor_event', ...cEvent });
          },
          abortController.signal,
          // A message sent meanwhile ends the team early, as in the extension.
          { hasPendingInjection: () => agent?.hasPendingInterjections() ?? false },
        );
      } catch (err) {
        if (err.name !== 'AbortError') {
          emit({ event: 'conductor_error', message: err.message });
        }
      }
      emit({ event: 'orchestration_end' });
    }

    // If conductor produced context, inject it
    if (conductorContext?.synthesisPrompt) {
      messages = [
        ...messages,
        { role: 'user', content: conductorContext.synthesisPrompt },
      ];
    }

    // ── Compact BETWEEN turns, and keep it ────────────────────────────────
    // Mirrors the extension (19 Sep 2026). The agent's in-turn compression
    // never reached the saved conversation, so every turn past the threshold
    // re-summarised the whole history and the context bar shot back up. The
    // host now asks the same gate before the turn and records the boundary
    // on the conversation: transcript untouched, model sees summary + tail.
    // `messages` was built from getMessages() plus this turn's primers; the
    // primers are the tail of it, so they survive the swap to the context view.
    const primersThisTurn = messages.slice(conversation.getMessages().length);
    const viewNow = conversation.getContextMessages();
    const viewTokens = agent && typeof agent.estimateTokenCount === 'function' ? agent.estimateTokenCount(viewNow) : 0;
    const wantsCompaction = agent && typeof agent.shouldCompact === 'function' && agent.shouldCompact(viewNow);
    if (wantsCompaction && !conversation.mayTryCompaction(viewTokens)) {
      ideLog(`Compaction waiting: the last one failed and the chat has not grown enough since (~${viewTokens} tokens)`);
    } else if (wantsCompaction) {
      try {
        const { compaction } = await agent.compact(conversation.getContextMessages(), (ev) => {
          if (ev.type === 'context_compression_start') emit({ event: 'context_compression_start' });
          if (ev.type === 'context_compression_end') emit({ event: 'context_compression_end', originalTokens: ev.originalTokens, compressedTokens: ev.compressedTokens });
          if (ev.type === 'context_usage') emit({ event: 'context_usage', ...ev.context });
          if (ev.type === 'context_compression_report') ideLog(describeCompressionReport(ev.report));
        }, abortController.signal);
        if (compaction) conversation.applyCompaction(compaction);
        else if (conversation.compactionFailed(viewTokens)) emit({ event: 'compression_failed' });
      } catch (err) {
        ideLog(`Between-turn compaction threw: ${err.message}`);
        emit({ event: 'info', message: `Compaction skipped: ${err.message}` });
      }
    }
    messages = [...conversation.getContextMessages(), ...primersThisTurn];

    // Run main agent loop (Auto Mode if available, otherwise direct agent)
    const runner = autoCoordinator || agent;
    const updated = await runner.run(
      messages,
      (agentEvent) => {
        // Forward all agent events to the IDE
        switch (agentEvent.type) {
          case 'stream_start':
            emit({ event: 'stream_start' });
            break;
          case 'stream_delta':
            emit({ event: 'stream_delta', content: agentEvent.content });
            break;
          case 'thinking_delta':
            emit({ event: 'thinking_delta', content: agentEvent.content });
            break;
          case 'stream_end':
            emit({ event: 'stream_end' });
            break;
          case 'tool_call_start':
            emit({
              event: 'tool_call_start',
              toolName: agentEvent.toolCall.function.name,
              args: safeParseArgs(agentEvent.toolCall.function.arguments),
              toolCallId: agentEvent.toolCall.id,
            });
            break;
          case 'tool_call_partial':
            emit({
              event: 'tool_call_partial',
              toolCallId: agentEvent.toolCallId,
              data: agentEvent.data,
            });
            break;
          case 'tool_call_end':
            emit({
              event: 'tool_call_end',
              toolName: agentEvent.toolCall.function.name,
              toolCallId: agentEvent.toolCall.id,
              result: truncateResult(agentEvent.result),
              success: agentEvent.success,
              // Read before the result is cut short: the plain message the studio shows.
              ...(agentEvent.success ? {} : { failure: core.studioFailure?.(agentEvent.result) }),
              // Forward metadata so the front-end can act on it — e.g. open the
              // authored .md in the editor for a live document preview.
              metadata: agentEvent.metadata,
            });
            break;
          case 'usage':
            // The provider's real count, beside the bar's line above.
            ideLog(`Usage: ${agentEvent.usage?.promptTokens ?? agentEvent.usage?.prompt_tokens ?? '?'}+${agentEvent.usage?.completionTokens ?? agentEvent.usage?.completion_tokens ?? '?'} tokens`);
            emit({
              event: 'usage',
              usage: agentEvent.usage,
              cost: agentEvent.cost,
            });
            break;
          case 'context_usage':
            ideLog(`Context bar: ${agentEvent.context.measured ? '' : '~'}${agentEvent.context.used} of ${agentEvent.context.limit} tokens (${agentEvent.context.percent}%)${agentEvent.context.measured ? ' — measured by the provider' : ' — estimated'}`);
            emit({ event: 'context_usage', ...agentEvent.context });
            break;
          case 'context_compression_report':
            ideLog(describeCompressionReport(agentEvent.report));
            break;
          case 'context_compression_start':
            emit({ event: 'context_compression_start' });
            break;
          case 'context_compression_end':
            emit({
              event: 'context_compression_end',
              originalTokens: agentEvent.originalTokens,
              compressedTokens: agentEvent.compressedTokens,
            });
            break;
          case 'context_truncated':
            emit({ event: 'context_truncated', droppedCount: agentEvent.droppedCount });
            break;
          case 'history_repaired':
            // The window shows one quiet line, as the extension does; the detail stays in the log.
            ideLog(`History repaired (${agentEvent.kind}): ${agentEvent.summary}`);
            emit({ event: 'history_repaired' });
            break;
          case 'picture_read_by':
            // A fleet you built, Mixed: a cloud seat read the picture the local model can't see.
            ideLog(`Picture read by ${agentEvent.model} (cloud)`);
            emit({ event: 'picture_read_by', model: agentEvent.model });
            break;
          case 'error':
            emit({ event: 'agent_error', message: agentEvent.error.message });
            break;
          case 'auto_routing':
            emit({ event: 'auto_routing', category: agentEvent.category, model: agentEvent.model, reason: agentEvent.reason });
            break;
          case 'auto_agent_start':
            emit({ event: 'auto_agent_start', model: agentEvent.model });
            break;
          case 'auto_agent_end':
            emit({ event: 'auto_agent_end', model: agentEvent.model, summary: agentEvent.summary });
            break;
          case 'execution_start':
            emit({ event: 'execution_start', total: agentEvent.total });
            break;
          case 'task_start':
            emit({
              event: 'task_start',
              taskId: agentEvent.taskId,
              title: agentEvent.title,
              index: agentEvent.index,
              total: agentEvent.total,
            });
            break;
          case 'task_complete':
            emit({
              event: 'task_complete',
              taskId: agentEvent.taskId,
              title: agentEvent.title,
              summary: agentEvent.summary,
            });
            break;
          case 'task_blocked':
            emit({
              event: 'task_blocked',
              taskId: agentEvent.taskId,
              title: agentEvent.title,
              reason: agentEvent.reason,
            });
            break;
          case 'task_failed':
            emit({
              event: 'task_failed',
              taskId: agentEvent.taskId,
              title: agentEvent.title,
              error: agentEvent.error,
            });
            break;
          case 'execution_complete':
            emit({
              event: 'execution_complete',
              completed: agentEvent.completed,
              blocked: agentEvent.blocked,
              total: agentEvent.total,
            });
            break;
          case 'done':
            // Final message content
            emit({
              event: 'done',
              content: agentEvent.finalMessage.content || '',
            });
            break;
        }
      },
      abortController.signal,
    );

    // Agent.run() returns ONLY the turn's new messages (core's Option 2
    // contract). setMessages(updated) here collapsed the conversation to that
    // turn every time; the "resync from UI history" above then rebuilt it from
    // text-only UI messages — no tool results, no mode tags. Append, as the
    // extension does, and keep the transcript whole.
    conversation.appendMessages(updated);
    const fullHistory = conversation.getMessages();

    // Persist the full conversation to the shared local history files (best-effort,
    // non-blocking) — same format + location the extension uses, so a user who
    // switches extension → IDE picks up right where they left off.
    if (historyManager && conversation) {
      historyManager.saveConversation(conversation).catch(() => { /* local-first, best-effort */ });
      // The screen keeps this id and sends it back, so a restart or a reopen
      // loads this exact chat from disk instead of rebuilding it from text.
      if (activeLane === 'main') emit({ event: 'conversation_id', id: conversation.id });
    }

    // Path B (distil) — after a desktop turn, capture the desktop_* action
    // sequence AND how each step went (worked / tried-but-failed), saved as a
    // global 'pattern' so the next similar task recalls the learned path —
    // including what NOT to do again (the compounding flywheel: learn from
    // failures, not just wins). Paired with the recall block before the run.
    // Fail-safe — a distil error never breaks the turn.
    if (currentMode === 'desktop' && typeof data.content === 'string') {
      try {
        // This turn's messages — exactly what run() returned.
        const turnMsgs = updated;
        // Index tool results by call id so each action can be marked worked/failed.
        const resultById = {};
        for (const m of turnMsgs) {
          if (m.role === 'tool') {
            const id = m.tool_call_id || m.toolCallId;
            if (id) resultById[id] = typeof m.content === 'string' ? m.content : '';
          }
        }
        const steps = [];
        for (const m of turnMsgs) {
          if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
            for (const tc of m.tool_calls) {
              const name = tc.function?.name || '';
              if (name.startsWith('desktop_')) {
                let args = {};
                try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* keep {} */ }
                const result = resultById[tc.id] || '';
                // Tool result strings surface failures plainly — heuristic classify.
                const failed = /\b(fail|failed|error|errored|cannot|blocked|breach|denied|not permitted|no approved plan)\b/i.test(result);
                steps.push({ tool: name, args, failed, result });
              }
            }
          }
        }
        if (steps.length > 0) {
          const cleanTask = cleanDesktopTask(data.content);
          const appName = steps.find(s => s.tool === 'desktop_launch_app')?.args?.app || 'the machine';
          const sequence = steps.map((s, i) => {
            const a = s.args || {};
            const target = a.name || a.window || a.app || a.text || a.key || a.title || '';
            const line = `${i + 1}. ${s.tool.replace('desktop_', '')}${target ? ` → ${String(target).slice(0, 60)}` : ''}`;
            if (s.failed) {
              const reason = String(s.result).replace(/\s+/g, ' ').slice(0, 90);
              return `${line}  ✗ tried, failed: ${reason}`;
            }
            return `${line}  ✓`;
          }).join('\n');
          const anyFailed = steps.some((s) => s.failed);
          const content = `**Desktop task:** ${cleanTask.slice(0, 200)}\n\n`
            + `**On this machine — what was tried and how it went:**\n${sequence}`
            + (anyFailed ? `\n\n_✗ = tried and failed; informative, not a hard rule — conditions change, so weigh it, don't blindly avoid it._` : '');
          await (await desktopSteps()).add(content, ['desktop', String(appName).toLowerCase().slice(0, 40)]);
          emit({ event: 'info', message: `Learned the desktop steps for "${cleanTask.slice(0, 40)}" (${steps.length} action${steps.length === 1 ? '' : 's'}${anyFailed ? ', incl. failures' : ''})` });
        }
      } catch (err) {
        emit({ event: 'info', message: `Desktop memory distil skipped: ${err.message}` });
      }
    }

    // Auto-journal: every 5th user message, Ava writes a brief observation
    const userMsgCount = fullHistory.filter(m => m.role === 'user').length;
    if (journalManager && userMsgCount > 0 && userMsgCount % 5 === 0) {
      try {
        const today = todayLocal();
        const lastFew = fullHistory.slice(-10).map(m => {
          const text = typeof m.content === 'string' ? m.content : (m.content?.[0]?.text || '');
          return `[${m.role}] ${text.slice(0, 200)}`;
        }).join('\n');
        const observation = `Session observation (${userMsgCount} messages):\n${lastFew}`;
        await journalManager.appendAvaEntry(today, observation, ['auto', 'session']);
        emit({ event: 'info', message: 'Auto-journal: Ava observation saved' });
      } catch { /* non-critical */ }
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      emit({ event: 'cancelled' });
    } else {
      emitError(`Message failed: ${err.message}`);
    }
  } finally {
    isRunning = false;
    currentAbort = null;
    // Turn over — start the idle clock. Cancelled if another turn arrives; if
    // the user wanders off or closes the IDE later, the session still reaches
    // memory, which it previously did not.
    scheduleIdleReflection();
    // Restore the main thread + lane after a room turn (health or learning).
    // The room thread keeps its appended messages (same object, still held in
    // healthConversation / learningConversations); only the active pointer flips
    // back so the main chat owns `conversation` again between turns.
    conversation = mainConversation;
    activeLane = 'main';
    // Her todo_write checklist is for one turn (30 Nov 2026), as in the
    // extension: it is cleared here or it piled up for the sidecar's lifetime.
    try { taskManager?.clearSessionTasks(); } catch { /* not initialised */ }

    // Auto-close the Ava browser at end of turn if Ava forgot.
    // Prompt-level "please call browser_close" is unreliable; the model
    // sometimes includes it in the plan and sometimes doesn't. Leaving
    // Chromium sitting on top of the IDE is always the wrong outcome —
    // Ava's browser is not the user's personal browser and has no
    // reason to persist between conversation turns. If the user wants
    // to keep browser state for a follow-up question, the stale-state
    // auto-recovery in browserSend handles the reopen transparently.
    if (browserLaunched) {
      try {
        await desktopRequest('browser_close');
        emit({ event: 'info', message: 'Ava browser auto-closed at end of turn.' });
      } catch { /* non-fatal — worker may already be dead */ }
      browserLaunched = false;
    }
  }
}

function handleCancel() {
  if (currentAbort) {
    currentAbort.abort();
  }
  // Safety: ensure isRunning clears even if finally block hasn't fired yet
  setTimeout(() => {
    if (isRunning && !currentAbort) {
      isRunning = false;
    }
  }, 500);
}

/**
 * Grade ONE open lesson answer, on the model the user chose.
 *
 * It runs here rather than against a platform route because this is the
 * only place holding both the selection and the keys. A route had to pick
 * the model itself and could proxy Qwen keys only, so the dropdown was
 * ignored and a learner on a DeepSeek or Mistral key could not be graded at
 * all. Operator's call, 9 Oct 2026: follow the selection, which also covers
 * every BYOK provider.
 *
 * The prompt and the parser come from @ava/core, shared with the extension
 * host, so a verdict means the same thing on both surfaces.
 */
async function handleGradeOpenAnswer(data) {
  const stepId = data?.stepId ?? null;
  const req = {
    kind: data?.kind === 'code' ? 'code' : 'free_text',
    prompt: String(data?.prompt ?? ''),
    rubric: String(data?.rubric ?? ''),
    answer: String(data?.answer ?? ''),
    starter: data?.starter ? String(data.starter) : undefined,
    lessonTitle: data?.lessonTitle ? String(data.lessonTitle) : undefined,
    locale: data?.locale ? String(data.locale) : undefined,
  };

  const gradeable = core.checkGradeable(req);
  if (!gradeable.ok) {
    // A missing rubric is a hole in the COURSE and must never reach the
    // learner as a failed answer.
    emit(gradeable.reason === 'no_rubric'
      ? { event: 'open_answer_graded', stepId, ok: false, reason: 'no_rubric', error: 'This step has no marking guide yet, so it cannot be graded.' }
      : { event: 'open_answer_graded', stepId, ok: false, reason: 'empty_answer', error: 'Write an answer first.' });
    return;
  }

  // The model the user is on RIGHT NOW. Read from the globals rather than
  // captured at init, because set_model hot-swaps without re-running init —
  // a cached copy would keep grading on the model from the last full start,
  // which is the silent-model-revert bug this file already warns about
  // elsewhere. Same pair runDesktopConductorTurn uses for the same reason.
  const provider = globalThis._activeProvider;
  const model = globalThis._currentModel;
  if (!provider || !model) {
    emit({ event: 'open_answer_graded', stepId, ok: false, reason: 'no_model', error: 'No model is configured yet, so your answer cannot be graded.' });
    return;
  }

  try {
    const response = await provider.createCompletion({
      model: model.id,
      messages: [
        { role: 'system', content: core.GRADE_SYSTEM_PROMPT },
        { role: 'user', content: core.buildGradeUserMessage(req) },
      ],
      // Low, not zero. Two learners comparing notes on the same step must
      // not get different verdicts; a dull phrasing is the cheaper price.
      temperature: 0.2,
      max_tokens: 700,
      // No reasoning pass: a bounded judgement against a written rubric.
      enable_thinking: false,
    });
    const raw = response?.choices?.[0]?.message?.content;
    const result = core.parseGradeResult(typeof raw === 'string' ? raw : '');
    if (!result) {
      // The grader did not answer. Say exactly that rather than inventing a
      // verdict, which would either mark a learner down for our failure or
      // hand out mastery for one.
      emit({ event: 'open_answer_graded', stepId, ok: false, reason: 'unreadable', error: 'Grading did not come back in a readable form. Your answer is untouched.' });
      return;
    }
    emit({ event: 'open_answer_graded', stepId, ok: true, result });
  } catch (err) {
    emit({ event: 'open_answer_graded', stepId, ok: false, error: err?.message || 'Grading failed.' });
  }
}

/** A hint or a reason for one wrong pick on the lesson cards, on the user's chosen model. */
async function handleCoachStep(data) {
  const provider = globalThis._activeProvider;
  const model = globalThis._currentModel;
  const text = provider && model && data?.request ? await core.coachStep(provider, model.id, data.request) : null;
  emit({ event: 'step_coached', stepId: data?.stepId ?? null, want: data?.request?.want, text });
}

async function handleInterrupt() {
  // Soft interrupt — stop current generation, then have Ava check in
  if (currentAbort) {
    currentAbort.abort();
  }

  // Wait for isRunning to clear
  await new Promise(resolve => {
    const check = () => { if (!isRunning) resolve(); else setTimeout(check, 50); };
    check();
  });

  // Inject an interrupt context and get Ava to respond naturally
  if (conversation) {
    const msgs = conversation.getMessages();
    // Add a system note about the interruption
    const sysContent = msgs[0]?.role === 'system' ? String(msgs[0].content) : '';
    conversation.setSystemPrompt(
      sysContent.replace(/\n\n\[INTERRUPT:[\s\S]*?\]/, '') +
      '\n\n[INTERRUPT: The user just interrupted you. They tapped the pause button to get your attention. ' +
      'Stop what you were doing, acknowledge the interruption politely, and ask what they need. ' +
      'Be warm — they interrupted because something is on their mind, not because you did anything wrong. ' +
      'Keep it brief — one or two sentences.]'
    );

    // Send a synthetic message to trigger Ava's response
    isRunning = true;
    currentAbort = new AbortController();
    try {
      conversation.addUserMessage('[User interrupted — wants your attention]');
      const updated = await agent.run(
        conversation.getContextMessages(),
        (agentEvent) => {
          switch (agentEvent.type) {
            case 'stream_start': emit({ event: 'stream_start' }); break;
            case 'stream_delta': emit({ event: 'stream_delta', content: agentEvent.content }); break;
            case 'stream_end': emit({ event: 'stream_end' }); break;
            default: break;
          }
        },
        currentAbort.signal,
      );
      conversation.appendMessages(updated);

      const lastAssistant = updated.filter(m => m.role === 'assistant').pop();
      const content = typeof lastAssistant?.content === 'string' ? lastAssistant.content : '';
      emit({ event: 'done', content });
    } catch { /* interrupt response failed — not critical */ }
    finally {
      isRunning = false;
      currentAbort = null;
      // Clean up the interrupt note from system prompt
      const cleanMsgs = conversation.getMessages();
      const cleanSys = cleanMsgs[0]?.role === 'system' ? String(cleanMsgs[0].content) : '';
      conversation.setSystemPrompt(cleanSys.replace(/\n\n\[INTERRUPT:[\s\S]*?\]/, ''));
    }
  }
}

/** Detect the models an OpenAI-compatible endpoint is serving (GET /models).
 *  Runs in the sidecar (Node) so localhost is reachable without the webview's
 *  CSP/CORS limits. Mirrors the extension host's detect path. */
// ─── Document export ────────────────────────────────────────────────────────
//
// Optional peers are loaded the same way the extension host loads them, so a
// missing pdfkit produces the same sentence in both places rather than a stack
// trace in one and silence in the other. odt/ods need neither.
async function handleExportDocument(data) {
  const sourcePath = data?.path;
  if (!sourcePath) {
    emit({ event: 'document_exported', sourcePath: null, ok: false, error: 'No document given.' });
    return;
  }

  const result = await exportDocument({
    sourcePath,
    format: data.format,
    loadDocx: () => import('docx'),
    loadPdf: () => import('pdfkit'),
  });

  emit(result.ok
    ? { event: 'document_exported', sourcePath, ok: true, path: result.path, bytes: result.bytes }
    : { event: 'document_exported', sourcePath, ok: false, error: result.error });
}

// ── Local model servers (plan 2026-12-08-local-models, part 6) ──────────────
// Several servers at once, in ~/.ava/local-servers.json, shared with the
// extension and the CLI. Keys live in the shared OS keychain, which only the
// window can read, so the window hands them over (`local_server_keys`). The
// file is watched: a server added, changed or removed here or in the
// extension takes effect without a restart.
let localServerKeys = {};
let localServersWatcher = null;

/** The first time, the one server saved the old way (passed in at init) moves in. */
async function loadLocalServerList(oldLocal) {
  const saved = readLocalServers();
  if (saved) return saved;
  if (!oldLocal?.baseUrl) return [];
  const models = Array.isArray(oldLocal.models) && oldLocal.models.length ? oldLocal.models : oldLocal.modelName ? [oldLocal.modelName] : [];
  return saveLocalServers([{ baseUrl: oldLocal.baseUrl, models, ...(oldLocal.modelLabel ? { label: oldLocal.modelLabel } : {}) }]);
}

function localServerConnections(servers) {
  return servers.map((s) => ({ ...s, apiKey: localServerKeys[s.baseUrl] || undefined }));
}

/** Register every saved server behind one provider; none saved = no local provider. */
async function registerLocalServers(registry, oldLocal) {
  if (!registry) return;
  const servers = localServerConnections(await loadLocalServerList(oldLocal));
  // A model downloaded since last time shows up by itself (his ask, 9 Dec).
  void refreshLocalModels();
  if (!servers.some((s) => s.models.length > 0)) { registry.unregister('generic'); return; }
  const register = () => registry.registerCustom('generic', new LocalServersProvider(servers));
  register();
  for (const s of servers.filter((x) => !readLocalServerInfo(x.baseUrl))) {
    probeLocalServer(s.baseUrl, s.apiKey)
      .then(saveLocalServerInfo)
      .then(() => { register(); emit({ event: 'info', message: `Local models probed @ ${s.baseUrl}` }); })
      .catch(() => { /* server not running yet — defaults stand until Detect */ });
  }
  emit({ event: 'info', message: `Local provider registered: ${servers.length} server(s)` });
}

/**
 * Ask the saved servers for models downloaded since Ava last looked; any found
 * are added to the list and the watcher re-registers and tells the window.
 * Runs at start, after a change and when the model list is opened.
 */
async function refreshLocalModels() {
  try {
    const { added } = await refreshLocalServers(localServerKeys);
    if (added.length) emit({ event: 'info', message: `New local models added to the picker: ${added.join(', ')}` });
  } catch (err) {
    emit({ event: 'info', message: `Local models refresh failed: ${err?.message}` });
  }
}

/** The saved servers, for the Settings page and the chat's model picker. */
async function emitLocalServers() {
  const servers = readLocalServers() ?? [];
  emit({
    event: 'local_servers',
    servers: servers.map((s) => ({ ...s, hasApiKey: !!localServerKeys[s.baseUrl], info: (readLocalServerInfo(s.baseUrl)?.models ?? []).filter((m) => m.chat !== false) })),
  });
}

/** After any change: register again, re-point a chat on a local model, tell the window. */
async function localServersChanged() {
  const registry = globalThis._providerRegistry;
  await registerLocalServers(registry);
  const current = globalThis._currentModel;
  if (registry && currentFleetKey) {
    await handleSetModel({ model: currentFleetKey }).catch(() => {});
  } else if (registry && current?.provider === 'generic') {
    await handleSetModel({ model: `generic:${current.id}` }).catch(() => {});
  }
  await emitLocalServers();
}

function watchLocalServers() {
  if (localServersWatcher) return;
  const file = localServersFile();
  let timer;
  try {
    localServersWatcher = fsWatch(dirname(file), (_event, name) => {
      if (name && basename(String(name)) !== basename(file)) return;
      clearTimeout(timer);
      timer = setTimeout(() => { localServersChanged().catch((err) => emit({ event: 'info', message: `Local servers change failed: ${err?.message}` })); }, 300);
    });
  } catch { /* no watching: changes apply at the next start */ }
}

async function saveLocalServer(data) {
  const baseUrl = normaliseBaseUrl(String(data.baseUrl || ''));
  if (!baseUrl) return;
  const previous = data.previousBaseUrl ? normaliseBaseUrl(String(data.previousBaseUrl)) : baseUrl;
  const servers = readLocalServers() ?? [];
  const label = typeof data.label === 'string' ? data.label.trim() : '';
  const entry = { baseUrl, models: (Array.isArray(data.models) ? data.models : []).map((m) => String(m).trim()).filter(Boolean), ...(label ? { label } : {}) };
  const at = servers.findIndex((s) => s.baseUrl === previous);
  await saveLocalServers(at >= 0 ? servers.map((s, i) => (i === at ? entry : s)) : [...servers, entry]);
  // The watcher registers and tells the window.
}

async function removeLocalServer(data) {
  const url = normaliseBaseUrl(String(data.baseUrl || ''));
  await saveLocalServers((readLocalServers() ?? []).filter((s) => s.baseUrl !== url));
}

async function detectLocalModels({ baseUrl, apiKey }) {
  const url = normaliseBaseUrl(String(baseUrl || ''));
  if (!url) {
    emit({ event: 'local_models_detected', baseUrl: url, models: [], errorCode: 'no_url' });
    return;
  }
  try {
    // What each model can do, kept in ~/.ava for every Ava app.
    const probed = await saveLocalServerInfo(await probeLocalServer(url, apiKey ? String(apiKey) : localServerKeys[url] || undefined));
    // Embedding-only models cannot chat, so they are not offered.
    const chat = probed.models.filter((m) => m.chat !== false);
    emit({ event: 'local_models_detected', baseUrl: url, models: chat.map((m) => m.id), info: chat });
  } catch (err) {
    const off = await lmStudioOffAt(url).catch(() => false);
    emit({ event: 'local_models_detected', baseUrl: url, models: [], errorCode: off ? 'lmstudio_off' : 'unreachable', error: err?.message });
  }
}

function handleConfirm(data) {
  const pending = pendingConfirmations.get(data.id);
  if (!pending) {
    emitError(`No pending confirmation: ${data.id}`);
    return;
  }
  pendingConfirmations.delete(data.id);

  // A tool from one of his MCP servers: "always" is for that one tool,
  // remembered in ~/.ava/mcp.json — never its whole category. The call's
  // args go too: for Unreal's call_tool, "always" is for the Unreal tool it names.
  if (data.approved && data.alwaysAllowCategory && core.isUserMcpTool(pending.toolName)) {
    void core.McpServers.current().allowTool(pending.toolName, true, pending.args);
  } else if (data.approved && data.alwaysAllowCategory && toolRegistry && pending.toolName) {
    // "Always Allow" — approve this category, now and after a restart (the
    // window saves it, lib/permissions.ts).
    const category = toolRegistry.getCategoryForTool(pending.toolName);
    toolRegistry.approveCategory(category);
    toolRegistry.setCategoryPermission(category, 'auto');
    emit({ event: 'category_always_allowed', category });
  }

  // health_profile_ask — the response is JSON { field, value } or
  // { field, skipped }. Save the answer to the profile and hand Ava a
  // confirmation string (mirrors the extension's handleConfirmationResponse).
  if (pending.toolName === 'health_profile_ask') {
    if (data.approved !== false && data.response) {
      let parsed = null;
      try { parsed = JSON.parse(data.response); } catch { /* malformed */ }
      if (parsed?.skipped && typeof parsed.field === 'string') {
        pending.resolve(`User skipped ${String(parsed.field).replace(/_/g, ' ')} for now — move on, don't re-ask it.`);
      } else if (parsed && typeof parsed.field === 'string') {
        pending.resolve(applyProfileField(parsed.field, parsed.value));
      } else {
        pending.resolve(`User response: ${data.response}`);
      }
    } else {
      pending.resolve('User closed the profile question without answering — move on, don\'t re-ask it.');
    }
    return;
  }

  // task_suggest — the response is the (user-edited) task JSON on Add; a
  // dismiss comes through as not-approved. The task persists only on Add.
  if (pending.toolName === 'task_suggest') {
    if (data.approved !== false && data.response) {
      let parsed = null;
      try { parsed = JSON.parse(data.response); } catch { /* malformed */ }
      if (parsed?.title) {
        createSuggestedTask(parsed)
          .then((msg) => pending.resolve(msg))
          .catch(() => pending.resolve('Added the task to their list.'));
      } else {
        pending.resolve('User added the suggested task.');
      }
    } else {
      pending.resolve('User dismissed the task suggestion — don\'t re-suggest it.');
    }
    return;
  }

  // present_plan — the answer is a DECISION, not a comment. The card sends
  // { selection, note }; core's formatPlanDecision turns that into the sentence
  // Ava reads, so this surface and the extension say the same thing. Before
  // this, the IDE passed the user's free text through verbatim and had no way
  // to send a chosen approach at all — which is why a plan offering eleven
  // tasks or a four-task subset was approved without either being picked.
  //
  // A rejection still falls through to the reasoned-denial branch below, so
  // "no, because…" keeps working.
  if (pending.toolName === 'present_plan' && data.approved !== false) {
    const decision = data.planDecision && typeof data.planDecision === 'object' ? data.planDecision : {};
    const note = decision.note ?? (typeof data.response === 'string' ? data.response : undefined);
    pending.resolve(core.formatPlanDecision({ selection: decision.selection, note }));

    // Record the decision in Decisions/records/. Only on approval, and only
    // where the folder already exists — writePlanRecord never creates one.
    // Best-effort: a project without the folder, or a read-only checkout,
    // must not turn an approved plan into an error.
    const projectRoot = globalThis.__avaProjectRoot;
    core.writePlanRecord(projectRoot, pending.args || {}, { selection: decision.selection, note })
      .then((written) => {
        if (written) emit({ event: 'decision_recorded', path: written });
      })
      .catch((err) => emitError(`Could not record the decision: ${err?.message || err}`));
    return;
  }

  // A REFUSAL is checked first, and it is checked first for a reason. The
  // branch below resolves any string as the tool's RESULT, which core reads as
  // approved — so a denial reason sent as a plain string would report success
  // and audit an approval for a call the user just stopped. On bash and
  // git_commit, the tools that actually raise these cards, that is the whole
  // safety guarantee inverted. The object shape cannot be mistaken for it.
  if (data.approved === false) {
    const reason = typeof data.response === 'string' ? data.response.trim() : '';
    pending.resolve(reason ? { approved: false, reason } : false);
    return;
  }

  if (data.response && typeof data.response === 'string') {
    // Free-text response (e.g., ask_user, present_plan approval) — approved,
    // and this string IS the result.
    pending.resolve(data.response);
  } else {
    // Boolean approve/deny
    pending.resolve(data.approved !== false);
  }
}

function handleClear(data) {
  // A new chat: "First Time" asks once again, as in the extension.
  toolRegistry?.resetSessionFirstTime();
  // Lane-aware: the Health room clears ONLY its own thread (drop the
  // healthConversation so the next health turn rebuilds it fresh); the main
  // chat is untouched. Default (no surface) clears the main conversation.
  if (data && data.surface === 'health') {
    if (healthConversation) {
      const messages = healthConversation.getMessages();
      const systemMsg = messages.find((m) => m.role === 'system');
      healthConversation.clear();
      if (systemMsg) healthConversation.setSystemPrompt(systemMsg.content);
    }
    emit({ event: 'cleared', lane: 'health' });
    return;
  }
  if (data && data.surface === 'design') {
    if (designConversation) {
      const messages = designConversation.getMessages();
      const systemMsg = messages.find((m) => m.role === 'system');
      designConversation.clear();
      if (systemMsg) designConversation.setSystemPrompt(systemMsg.content);
    }
    emit({ event: 'cleared', lane: 'design' });
    return;
  }
  if (data && data.surface === 'brainstorm') {
    if (data.courseId) brainstormConversations.delete(data.courseId);
    emit({ event: 'cleared', lane: 'brainstorm' });
    return;
  }
  if (data && data.surface === 'learning') {
    // Drop only the targeted course's thread (by courseId, or the lobby) so the
    // next learning turn for that course rebuilds fresh. Other courses' threads
    // and the main chat are untouched.
    const courseKey = data.courseId || LEARNING_LOBBY_KEY;
    learningConversations.delete(courseKey);
    emit({ event: 'cleared', lane: 'learning' });
    return;
  }
  if (isRunning) {
    handleCancel();
  }
  if (conversation) {
    // End-of-session reflection over the outgoing conversation before it's
    // cleared — distils durable user/project facts the per-turn capture may
    // have missed. Fire-and-forget, off the hot path; the session is ending so
    // it can't loop back. No-op if the conversation has < 2 user turns.
    if (memorySession) {
      void reflectSession(conversation).catch(() => {});
    }
    // Preserve system prompt, clear messages
    const messages = conversation.getMessages();
    const systemMsg = messages.find((m) => m.role === 'system');
    conversation.clear();
    if (systemMsg) {
      conversation.setSystemPrompt(systemMsg.content);
    }
  }
  // Clear secret working set on chat reset — session-lived only.
  clearSecretWorkingSet();
  emit({ event: 'cleared' });
}

/**
 * The Talk switch on a message sent while she works counts from her next step:
 * Code's for a main-chat run, a room's for a run in that room. Anything else
 * says nothing about the switch. Mirrors the extension.
 */
function talkMidRun(data) {
  if (['design', 'learning', 'health'].includes(data.surface)) return activeLane === data.surface ? data.talk === true : undefined;
  const main = !data.surface || data.surface === 'main';
  return main && activeLane === 'main' && currentMode === 'work' ? data.talk === true : undefined;
}

function handleInject(data) {
  if (isRunning) {
    const runner = autoCoordinator || agent;
    if (runner) {
      runner.inject(data.content, talkMidRun(data));
      emit({ event: 'injected' });
      return;
    }
  }
  emitError('Cannot inject — no active run.');
}

function handleSetDesktopVisionMode(data) {
  const VALID = new Set(['off', 'local', 'cloud']);
  const mode = VALID.has(data?.mode) ? data.mode : 'off';
  const sharedState = globalThis._sharedState || {};
  sharedState.desktopVisionMode = mode;
  emit({ event: 'desktop_vision_mode_changed', mode });
  // Private: bring the on-device engine up in the background so the first
  // look doesn't pay the ~20s model-load on top of inference.
  if (mode === 'local') {
    ensureLocalVisionServer().catch(() => { /* reported via info event */ });
  }
}

function handleSetDesktopPermissionLevel(data) {
  // Two levels only — anything that isn't 'drive' (incl. legacy 'ask') is watch.
  const level = data?.level === 'drive' ? 'drive' : 'watch';
  const sharedState = globalThis._sharedState || {};
  const previousLevel = sharedState.desktopPermissionLevel ?? 'watch';
  sharedState.desktopPermissionLevel = level;
  emit({ event: 'desktop_permission_level_changed', level });

  // Rebuild the system prompt so the level description Ava reads matches
  // the level the operator just set. Without this, the prompt's
  // permission-level line would lag the actual gate behaviour by a turn,
  // which is exactly the kind of trust-boundary slip we're closing.
  if (
    conversation &&
    globalThis._systemPromptArgs &&
    currentMode === 'desktop' &&
    previousLevel !== level
  ) {
    const newArgs = {
      ...globalThis._systemPromptArgs,
      desktopPermissionLevel: level,
    };
    globalThis._systemPromptArgs = newArgs;
    const suffix = globalThis._systemPromptUserInfoSuffix || '';
    conversation.setSystemPrompt(buildSystemPrompt(newArgs) + suffix);
    emit({ event: 'info', message: `Desktop permission level → ${level}; system prompt rebuilt` });
  }
}

async function handleSetKnowledgePacks(_data) {
  // Knowledge packs removed in v0.59.2. Handler kept as a no-op so
  // older IDE builds that still send `set_knowledge_packs` to a fresh
  // sidecar don't crash — they just see no effect, which is correct.
}

/** The main chat's mode. Brainstorm is a room now, not a mode it can be in. */
function mainChatMode(mode) {
  return !mode || mode === 'brainstorm' ? 'work' : mode;
}

function handleSetMode(data) {
  const previousMode = currentMode;
  currentMode = mainChatMode(data.mode);
  emit({ event: 'mode_changed', mode: currentMode });

  // Rebuild the system prompt when crossing the desktop boundary so the
  // desktop-mode rules block is added on entry and removed on exit. Code
  // mode treating desktop tools as just-another-tool is exactly the
  // failure mode we're avoiding — Ava must know what mode she's in.
  const crossedDesktopBoundary =
    (previousMode === 'desktop') !== (currentMode === 'desktop');
  if (crossedDesktopBoundary && conversation && globalThis._systemPromptArgs) {
    const sharedState = globalThis._sharedState || {};
    const newArgs = {
      ...globalThis._systemPromptArgs,
      desktopMode: currentMode === 'desktop',
      desktopPermissionLevel: sharedState.desktopPermissionLevel,
    };
    globalThis._systemPromptArgs = newArgs;
    const suffix = globalThis._systemPromptUserInfoSuffix || '';
    conversation.setSystemPrompt(buildSystemPrompt(newArgs) + suffix);
    emit({ event: 'info', message: `System prompt rebuilt for ${currentMode} mode` });
  }
}

// Switch Ava's reply language on the LIVE conversation. config.language is read
// only at boot, so without this a mid-session language change wouldn't reach Ava
// until restart. Mirrors handleSetMode: resolve, update the sidecar's own i18n,
// and rebuild the system prompt so the langLine reflects the new language.
async function handleSetLanguage(data) {
  const language = resolveLocale(data?.language ?? 'auto');
  try { await setLocale(language); } catch { /* non-fatal — affects only sidecar-emitted strings */ }
  if (conversation && globalThis._systemPromptArgs) {
    const newArgs = { ...globalThis._systemPromptArgs, language };
    globalThis._systemPromptArgs = newArgs;
    const suffix = globalThis._systemPromptUserInfoSuffix || '';
    conversation.setSystemPrompt(buildSystemPrompt(newArgs) + suffix);
  }
  emit({ event: 'language_changed', language });
}

async function handleSetModel(data) {
  // Hot-swap the model without restarting the sidecar
  if (!data.model) { emitError('No model specified'); return; }

  try {
    const providerRegistry = globalThis._providerRegistry;
    if (!providerRegistry) { emitError('Not initialized'); return; }
    const cwd = globalThis._cwd || process.cwd();
    const sharedState = globalThis._sharedState || {};

    // A fleet you built: its Coordinator runs the conversation, every other
    // task goes to its own seat (core's AutoCoordinator, customFleet).
    if (core.isCustomFleetId(data.model)) {
      const fleet = core.findCustomFleet(data.model);
      const seat = fleet?.seats.coordinator ? providerRegistry.resolveModel(fleet.seats.coordinator) : undefined;
      const coordinator = seat ? AutoCoordinator.create({ providerRegistry, toolRegistry, cwd, sharedState, availableProviders: new Set(), customFleet: fleet }) : null;
      if (!coordinator) { emitError(customFleetUnavailableMessage(fleet)); return; }
      autoCoordinator = coordinator;
      currentFleetKey = data.model;
      memoryModel = pickMemoryModel(providerRegistry, sharedState, undefined, seat);
      emit({ event: 'model_changed', model: data.model, provider: fleet.name });
      return;
    }
    currentFleetKey = null;

    memoryModel = pickMemoryModel(providerRegistry, sharedState, isRoutingMode(data.model) ? data.model : undefined, isRoutingMode(data.model) ? null : providerRegistry.resolveModel(data.model));

    // A fleet — the same setup as startup (createFleetCoordinator). isRoutingMode
    // comes from core, so every fleet id is recognised here, Longxiang included.
    if (isRoutingMode(data.model)) {
      autoCoordinator = createFleetCoordinator(data.model, {
        providerRegistry, toolRegistry, cwd, sharedState,
      });
      const label = data.model === 'supernova'
        ? 'Supernova'
        : data.model === 'aurora'
          ? 'Aurora'
          : data.model === 'longxiang'
            ? 'Longxiang'
            : 'Maestro';
      if (autoCoordinator) {
        emit({ event: 'model_changed', model: data.model, provider: label });
      } else {
        emitError(fleetUnavailableMessage(data.model));
      }
      return;
    }

    // Specific model — resolve and switch
    const resolved = providerRegistry.resolveModel(data.model);
    if (!resolved) { emitError(`Model not found: ${data.model}`); return; }

    sharedState.activeModelId = resolved.model.id;
    globalThis._currentModel = resolved.model;
    globalThis._activeProvider = resolved.provider;

    // Vision bridge for the newly-selected model (no-op if it sees images).
    // Every option here used to be a qwen3.5-omni model. None of them exist in
    // any provider catalogue, so this resolved to undefined every time and the
    // vision bridge below was dead — attaching an image on a text-only model
    // (DeepSeek, Mistral) had nothing to route to. qwen3.7-plus is what core's
    // own VISION_REROUTE uses for exactly this, and it does see images.
    // Any vision-capable model this user actually holds a key for, cheapest
    // first — not just Qwen. See resolveVisionDescriber in core.
    const visionResolved = resolveVisionDescriber(providerRegistry, resolved.model);

    agent = new Agent({
      provider: resolved.provider,
      model: resolved.model,
      visionProvider: visionResolved?.provider,
      visionModel: visionResolved?.model,
      toolRegistry,
      cwd,
      sharedState,
      secretGranter: requestSecretGrant,
      surface: 'ide',
    });

    conductor = new Conductor({
      provider: resolved.provider,
      model: resolved.model,
      visionProvider: visionResolved?.provider,
      visionModel: visionResolved?.model,
      toolRegistry,
      cwd,
      sharedState,
      secretGranter: requestSecretGrant,
      surface: 'ide',
    });

    // Disable auto coordinator when specific model selected
    autoCoordinator = null;

    emit({ event: 'model_changed', model: resolved.model.id, provider: resolved.provider.name });
  } catch (err) {
    emitError(`Model switch failed: ${err.message}`);
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function safeParseArgs(argsStr) {
  try {
    return typeof argsStr === 'string' ? JSON.parse(argsStr) : argsStr;
  } catch {
    return { raw: argsStr };
  }
}

function truncateResult(result) {
  if (!result) return '';
  const str = typeof result === 'string' ? result : JSON.stringify(result);
  // Limit tool result size sent to IDE (full result stays in conversation)
  return str.length > 2000 ? str.slice(0, 2000) + '…' : str;
}

// ─── stdin Command Router ───────────────────────────────────────────────────

// ── Conversation history (the shared ~/.ava/.../history/*.json files) ────────
// Read/manage the same transcripts the extension writes. The
// renderer uses these to list + resume conversations instead of its old
// localStorage silo, so history carries across CLI / extension / IDE.
async function handleListHistory(data) {
  try {
    if (!historyManager) { emit({ event: 'history_list', conversations: [] }); return; }
    const conversations = data?.query
      ? await historyManager.searchConversations(String(data.query), false)
      : await historyManager.listConversations(false);
    emit({ event: 'history_list', conversations });
  } catch (err) {
    emit({ event: 'history_list', conversations: [], error: err?.message });
  }
}

async function handleLoadHistory(data) {
  try {
    if (!historyManager || !data?.id) { emit({ event: 'history_loaded', id: data?.id ?? null, record: null }); return; }
    const record = await historyManager.resumeConversation(String(data.id));
    emit({ event: 'history_loaded', id: data.id, record });
  } catch (err) {
    emit({ event: 'history_loaded', id: data?.id ?? null, record: null, error: err?.message });
  }
}

async function handleDeleteHistory(data) {
  try {
    if (historyManager && data?.id) await historyManager.deleteConversation(String(data.id));
    emit({ event: 'history_deleted', id: data?.id ?? null });
  } catch (err) {
    emit({ event: 'history_deleted', id: data?.id ?? null, error: err?.message });
  }
}

async function handleRenameHistory(data) {
  try {
    if (historyManager && data?.id) await historyManager.renameConversation(String(data.id), String(data.title || ''));
    emit({ event: 'history_renamed', id: data?.id ?? null, title: data?.title });
  } catch (err) {
    emit({ event: 'history_renamed', id: data?.id ?? null, error: err?.message });
  }
}

async function handlePinHistory(data) {
  try {
    if (historyManager && data?.id) await historyManager.pinConversation(String(data.id), !!data.pinned);
    emit({ event: 'history_pinned', id: data?.id ?? null, pinned: !!data?.pinned });
  } catch (err) {
    emit({ event: 'history_pinned', id: data?.id ?? null, error: err?.message });
  }
}

const rl = createInterface({ input: process.stdin, terminal: false });

rl.on('line', async (line) => {
  if (!line.trim()) return;

  let data;
  try {
    data = JSON.parse(line);
  } catch {
    emitError(`Invalid JSON: ${line.slice(0, 100)}`);
    return;
  }

  switch (data.cmd) {
    case 'init':
      await handleInit(data);
      break;
    case 'message':
      handleMessage(data).catch((err) => emitError(err.message));
      break;
    case 'cancel':
      handleCancel();
      break;
    case 'interrupt':
      handleInterrupt().catch((err) => emitError(err.message));
      break;
    case 'confirm':
      handleConfirm(data);
      break;
    // The project's decision records, for the Plans tab. Read on demand rather
    // than pushed, because they change when a plan is approved or when the
    // user edits a file by hand — and the folder is theirs to edit.
    // A task screen's read or write (30 Nov 2026): one core operation on the
    // shared task files, under the lock. The screens used to write the files
    // themselves. Answers with tasks_result for the same requestId.
    case 'library_index':
      // The Library's list has one safe writer, in core (locked, swapped in whole).
      core.libraryIndexOp(String(data.op || ''), data.args || {})
        .then((result) => emit({ event: 'library_index_result', requestId: data.requestId, ok: true, result }))
        .catch((err) => emit({ event: 'library_index_result', requestId: data.requestId, ok: false, error: err instanceof Error ? err.message : String(err) }));
      break;
    case 'tasks':
      (async () => {
        try {
          const args = data.args || {};
          const result = await runTaskOp(taskManagerFor(AVA_HOME, args.projectRoot), String(data.op || ''), args);
          emit({ event: 'tasks_result', requestId: data.requestId, ok: true, result });
        } catch (err) {
          emit({ event: 'tasks_result', requestId: data.requestId, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      })();
      break;
    case 'list_decisions':
      core.listPlanRecords(globalThis.__avaProjectRoot)
        .then((records) => emit({ event: 'decisions_list', records }))
        .catch(() => emit({ event: 'decisions_list', records: [] }));
      break;
    case 'read_decision':
      core.readPlanRecord(data.path)
        .then((body) => emit({ event: 'decision_body', path: data.path, body }))
        .catch(() => emit({ event: 'decision_body', path: data.path, body: null }));
      break;
    // The user typed in the open document. Recorded, not acted on: the next
    // turn tells Ava the file moved under her, so she re-reads instead of
    // working from the copy she was carrying. Without it she keeps discussing
    // a version that no longer matches the screen and eventually overwrites a
    // paragraph the user just fixed — with the file correct throughout, so she
    // simply looks unreliable.
    case 'document_edited':
      openDocument = { path: data.path, editedByUser: true };
      break;
    // Library → Documents: re-render a source document into another format.
    case 'export_document':
      handleExportDocument(data).catch((err) => emit({
        event: 'document_exported', sourcePath: data?.path ?? null, ok: false,
        error: err?.message || 'export failed',
      }));
      break;
    case 'detect_local_models':
      detectLocalModels(data).catch((err) => emit({ event: 'local_models_detected', baseUrl: data.baseUrl, models: [], errorCode: 'unreachable', error: err?.message }));
      break;
    case 'refresh_local_models':
      refreshLocalModels();
      break;
    case 'list_local_servers':
      emitLocalServers().catch(() => {});
      break;
    case 'find_local_servers':
      // LM Studio open with its server off looks like "no models": say so.
      findLocalServers()
        .then(async (found) => emit({ event: 'local_servers_found', found, lmStudioOff: await lmStudioServerOff(found).catch(() => false) }))
        .catch(() => emit({ event: 'local_servers_found', found: [] }));
      break;
    case 'save_local_server':
      saveLocalServer(data).catch((err) => emit({ event: 'info', message: `Local server not saved: ${err?.message}` }));
      break;
    case 'remove_local_server':
      removeLocalServer(data).catch((err) => emit({ event: 'info', message: `Local server not removed: ${err?.message}` }));
      break;
    case 'local_server_keys':
      // The window read them from the shared keychain; register again with them.
      localServerKeys = data.keys && typeof data.keys === 'object' ? data.keys : {};
      localServersChanged().catch(() => {});
      break;
    case 'test_local_model': {
      const url = normaliseBaseUrl(String(data.baseUrl || ''));
      testLocalModel({ baseUrl: url, apiKey: localServerKeys[url] || undefined, modelId: String(data.modelId || '') })
        .then((test) => emit({ event: 'local_model_tested', baseUrl: url, modelId: data.modelId, test }));
      break;
    }
    case 'set_local_model_context':
      setLocalModelContext(normaliseBaseUrl(String(data.baseUrl || '')), String(data.modelId || ''), typeof data.contextLength === 'number' ? data.contextLength : null)
        .then(() => emitLocalServers())
        .catch((err) => emit({ event: 'info', message: `Local model context not saved: ${err?.message}` }));
      break;
    case 'coach_step':
      handleCoachStep(data).catch(() => emit({ event: 'step_coached', stepId: data?.stepId ?? null, want: data?.request?.want, text: null }));
      break;
    // Grade one open lesson answer on the user's chosen model. Every path
    // inside emits, so the player is never left waiting on a reply that
    // never comes.
    case 'grade_open_answer':
      handleGradeOpenAnswer(data).catch((err) => emit({
        event: 'open_answer_graded', stepId: data?.stepId ?? null, ok: false,
        error: err?.message || 'Grading failed.',
      }));
      break;
    case 'secret_grant_response':
      handleSecretGrantResponse(data);
      break;
    case 'grant_secret':
      handleGrantSecret(data);
      break;
    case 'clear':
      handleClear(data);
      break;
    case 'list_history':
      handleListHistory(data).catch((err) => emit({ event: 'history_list', conversations: [], error: err?.message }));
      break;
    case 'load_history':
      handleLoadHistory(data).catch((err) => emit({ event: 'history_loaded', id: data?.id ?? null, record: null, error: err?.message }));
      break;
    case 'factory_reset_scan':
      handleFactoryResetScan().catch(() => {});
      break;
    case 'factory_reset_execute':
      handleFactoryResetExecute(data.categories).catch(() => {});
      break;
    case 'delete_history':
      handleDeleteHistory(data).catch(() => {});
      break;
    case 'rename_history':
      handleRenameHistory(data).catch(() => {});
      break;
    case 'pin_history':
      handlePinHistory(data).catch(() => {});
      break;
    case 'creative_generation':
      handleCreativeGeneration(data).catch(() => {});
      break;
    case 'creative_user_action':
      handleCreativeUserAction(data);
      break;
    case 'asset_forge_generate':
      // Design Studio: run the shape-as-dial pipeline on the user's Qwen key
      // (Qwen image + local matte) and emit an `asset_forge_result` back to the canvas.
      handleAssetForgeGenerate(data.body || {}).catch((err) =>
        emit({ event: 'asset_forge_result', success: false, error: err && err.message ? err.message : 'Generation failed' }));
      break;
    case 'asset_forge_video':
      // Design Studio: submit a Wan job on the user's Qwen key + poll, then emit
      // an `asset_forge_video_result` with the finished clip URL back to the canvas.
      handleAssetForgeVideo(data.body || {}, data.designRequestId, data.title).catch((err) =>
        emit({ event: 'asset_forge_video_result', success: false, error: err && err.message ? err.message : 'Video generation failed' }));
      break;
    case 'git_info':
      // The status bar asking what repo and branch it is looking at.
      handleGitInfo(data.cwd).catch((err) =>
        emit({ event: 'git_info', repo: null, branch: null, isRepo: false, error: err && err.message ? err.message : 'git lookup failed' }));
      break;
    case 'studio_makers':
      // Who makes pictures, clips and voiceovers (~/.ava, shared with the extension).
      // What is on disk is what comes back, so a choice that could not be saved shows as not made.
      (data.kind ? saveMakerChoice(data.kind, data.maker).catch(() => {}) : Promise.resolve())
        .then(() => emit({ event: 'studio_makers', choices: readMakerChoices() }));
      break;
    case 'asset_forge_voice':
      // Design Studio: Qwen3-TTS on the user's Qwen key, then emit an
      // `asset_forge_voice_result` with the finished audio back to the canvas.
      handleAssetForgeVoice(data.body || {}, data.designRequestId, data.title).catch((err) =>
        emit({ event: 'asset_forge_voice_result', success: false, error: err && err.message ? err.message : 'Voice generation failed' }));
      break;
    // ── Design Studio 3D (Blender) — same core functions the extension uses ──
    case 'list_models':
      watchModels();
      emitModels();
      break;
    case 'check_outside_changes':
      // Changes made straight in Blender: picked up when the room loads, and on
      // its Refresh button. Same core function as the extension.
      emit({ event: 'outside_check', state: 'running' });
      core.checkOutsideChanges({ skip: Array.isArray(data.skip) ? data.skip : [], onStart: (slug) => emit({ event: 'outside_check', state: 'running', slug }) })
        .catch((err) => ({ checked: 0, changed: [], error: err?.message || String(err) }))
        .then((r) => { if (r.changed.length) { emitModels(); emit({ event: 'creative_changed' }); } emit({ event: 'outside_check', state: 'done', changed: r.changed, error: r.error }); });
      break;
    case 'agree_model_brief':
      // His button — the only way a brief becomes agreed; design_build_model
      // refuses until then (enforced in core).
      core.agreeModelBrief(String(data.slug || '')).finally(emitModels);
      break;
    case 'agree_clip_brief':
      core.agreeClipBrief(String(data.slug || ''), String(data.clip || '')).finally(emitModels);
      break;
    case 'save_clip_brief':
      core.saveClipBriefEdits(String(data.slug || ''), String(data.clip || ''), data.fields || {}).finally(emitModels);
      break;
    case 'remove_found_picture':
      if (data.room === 'gimp') core.removeFoundPicture(String(data.slug || ''), String(data.file || ''), 'person', undefined, 'gimp').finally(emitImageWork);
      else core.removeFoundPicture(String(data.slug || ''), String(data.file || '')).finally(emitModels);
      break;
    case 'save_model_brief':
      core.saveModelBriefEdits(String(data.slug || ''), data.fields || {}).finally(emitModels);
      break;
    case 'open_model_in_blender':
      openModelInBlender(String(data.slug || ''), data.tool, data.anyway === true).catch((err) =>
        emit({ event: 'model_action_result', ok: false, error: err?.message || 'Could not open Blender' }));
      break;
    case 'delete_model':
      deleteModel(String(data.slug || ''), data.tool).catch((err) =>
        emit({ event: 'model_action_result', ok: false, error: err?.message || 'Could not delete the model' }));
      break;
    case 'pdf_fonts_status': {
      pdfFontsCore.optionalFontsStatus().then((state) => emit({ event: 'pdf_fonts_state', state }));
      break;
    }
    case 'pdf_fonts_download': {
      (async () => {
        let last = 0;
        try {
          await pdfFontsCore.downloadOptionalFonts((done, total) => {
            if (done - last < 512 * 1024 && done < total) return;
            last = done;
            emit({ event: 'pdf_fonts_progress', done, total });
          });
          emit({ event: 'pdf_fonts_state', state: await pdfFontsCore.optionalFontsStatus() });
        } catch (err) {
          emit({ event: 'pdf_fonts_state', state: { ...(await pdfFontsCore.optionalFontsStatus()), error: err?.message || String(err) } });
        }
      })();
      break;
    }
    case 'pdf_fonts_remove': {
      pdfFontsCore.removeOptionalFonts().catch(() => {}).then(async () => emit({ event: 'pdf_fonts_state', state: await pdfFontsCore.optionalFontsStatus() }));
      break;
    }
    case 'memory_v4_status': {
      void emitMemoryV4Status();
      break;
    }
    case 'brainstorm_page': {
      // The Brainstorm room: one op of core's brainstormPage().
      (async () => {
        let result;
        try { result = await core.brainstormPage(data.op, data.args || {}); }
        catch (err) { result = { ok: false, error: err?.message || String(err) }; }
        emit({ event: 'brainstorm_page_result', requestId: data.requestId, result });
      })();
      break;
    }
    case 'mcp_page': {
      // The Connections page (his MCP servers): one op of core's mcpPage().
      (async () => {
        let result;
        try {
          const servers = core.McpServers.current();
          if (!servers.isStarted) await servers.start(globalThis.__avaProjectRoot ?? null);
          result = await core.mcpPage(data.op, data.args || {});
        } catch (err) {
          result = { ok: false, error: err?.message || String(err) };
        }
        emit({ event: 'mcp_page_result', requestId: data.requestId, result });
      })();
      break;
    }
    case 'rate_message': {
      // A rating, the same as the extension: kept in ~/.ava/feedback.json and
      // learned from. Nothing is sent (Shared Learning removed 14 Dec 2026).
      (async () => {
        let ok = true; let error = null;
        try { await core.recordFeedback(AVA_HOME, data.entry); } catch (err) { ok = false; error = err?.message || 'Could not save that.'; }
        emit({ event: 'rate_message_result', requestId: data.requestId, ok, error });
      })();
      break;
    }
    case 'profile_overview': {
      // The Profile page (plan 2026-11-27-profile-index, Part 2): each area as
      // Ava sees it. `set` flips one area's switch first. Mirrors the
      // extension's load_profile_overview / set_profile_visibility.
      (async () => {
        let sections = [];
        try {
          if (data.set?.section) core.writeProfileVisibility(data.set.section, data.set.visibility === 'room' ? 'room' : 'everywhere', AVA_HOME);
          const session = await MemorySession.open({ root: memoryV4Root(), profileHome: AVA_HOME });
          const sources = await session.profileSources();
          sections = sources ? core.profileOverview(sources, core.todayLocal()) : [];
        } catch (err) {
          console.error('[Profile] overview failed:', err?.message || err);
        }
        emit({ event: 'profile_overview_result', requestId: data.requestId, sections });
      })();
      break;
    }
    case 'memory_v4': {
      // The Memory page ("What Ava knows"): one op of core's memoryPage().
      (async () => {
        let result;
        try {
          const mem = memoryV4Store();
          result = await memoryPage(mem, data.op, data.args || {});
          if (data.op === 'forget_all') {
            // Everything they asked to forget: the old memory's files too, and
            // Ava's open session starts again on the empty memory.
            // (Not when memory is pointed at a test copy: the real old files stay.)
            if (!process.env.AVA_MEMORY_V4_ROOT?.trim()) await removeOldMemoryFiles(AVA_HOME);
            memorySession = await openMemorySession(memoryProjectRoot);
            if (globalThis._sharedState) globalThis._sharedState.memorySession = memorySession;
          }
        } catch (err) {
          result = { ok: false, error: err?.message || String(err) };
        }
        emit({ event: 'memory_v4_result', requestId: data.requestId, result });
        // Yes / No / Forget change the count waiting: keep the sidebar badge right.
        if (data.op !== 'overview' && data.op !== 'facts' && data.op !== 'threads' && data.op !== 'days') void emitMemoryV4Status();
      })();
      break;
    }
    case 'document_sheet': {
      // A spreadsheet for the document viewer: read here, where exceljs runs.
      (async () => {
        try {
          const sheets = await sheetViewCore.readSheetForView(String(data.path || ''));
          emit({ event: 'document_sheet_result', id: data.id, sheets });
        } catch (err) {
          emit({ event: 'document_sheet_result', id: data.id, error: err?.message || 'This spreadsheet could not be read.' });
        }
      })();
      break;
    }
    case 'health_for_you': {
      (async () => {
        try {
          const result = await forYouCore.buildForYou({
            profile: data.profile ?? null,
            activePlans: Array.isArray(data.activePlans) ? data.activePlans : [],
            today: String(data.today || ''),
          });
          emit({ event: 'health_for_you_result', result });
        } catch {
          emit({ event: 'health_for_you_result', result: null });
        }
      })();
      break;
    }
    case 'health_safety_check': {
      // Their hard rules against what the plan wizard is showing (Part 1,
      // 11 Nov 2026). Same as the extension host: the profile is read here,
      // on their machine; only slugs go to the server; EVERY slug asked about
      // gets an answer (no rules -> ok; not in the library -> not checked).
      (async () => {
        const recipes = Array.isArray(data.recipes) ? data.recipes.map(String) : [];
        const exercises = Array.isArray(data.exercises) ? data.exercises.map(String) : [];
        try {
          const { profile, level } = await core.loadSafetyProfile();
          const results = {};
          const ok = (slug) => ({ slug, verdict: 'ok', reasons: [], unverified: [] });
          if (!core.hasHardRules(profile)) {
            for (const slug of [...recipes, ...exercises]) results[slug] = ok(slug);
            emit({ event: 'health_safety_result', results, checked: true, rules: false });
            return;
          }
          const facts = await core.fetchSafetyFacts({ recipes, exercises, level });
          const unknown = (slug) => ({ slug, verdict: 'warn', reasons: ['not found in the library, so not checked against your rules'], unverified: [] });
          for (const slug of recipes) results[slug] = facts.recipes[slug] ? core.checkRecipeSafety(facts.recipes[slug], profile) : unknown(slug);
          for (const slug of exercises) results[slug] = facts.exercises[slug] ? core.checkExerciseSafety(facts.exercises[slug], profile) : unknown(slug);
          emit({ event: 'health_safety_result', results, checked: true, rules: true });
        } catch {
          emit({ event: 'health_safety_result', results: {}, checked: false, rules: true });
        }
      })();
      break;
    }
    case 'copy_model_to_project':
      copyModelToProject(String(data.slug || ''), String(data.projectRoot || ''), data.tool).catch((err) =>
        emit({ event: 'model_action_result', ok: false, error: err?.message || 'Could not copy the model' }));
      break;
    case 'blender_status':
      emitBlenderStatus();
      break;
    case 'mcp_keychain_reply':
      handleMcpKeychainReply(data);
      break;
    case 'blender_live_status':
      void emitBlenderLiveStatus();
      break;
    case 'blender_live_set':
      void (async () => {
        await core.setBlenderLiveWanted(data.on === true);
        await emitBlenderLiveStatus(true);
        if (data.on === true) await core.BlenderLive.current().connect();
        else await core.BlenderLive.current().disconnect();
        await emitBlenderLiveStatus();
      })();
      break;
    // ── Design Studio 2D (GIMP) — the same shape, on its own folder ──
    case 'list_image_work':
      watchModels();
      emitImageWork();
      break;
    case 'agree_image_brief':
      core.agreeImageBrief(String(data.slug || '')).finally(emitImageWork);
      break;
    case 'save_image_brief':
      core.saveImageBriefEdits(String(data.slug || ''), data.fields || {}).finally(emitImageWork);
      break;
    case 'brand_kits_connect':
      watchBrandKits();
      core.importBrandKits(data.kits, data.activeId).finally(emitBrandKits);
      break;
    case 'brand_kit_save':
      core.saveBrandKit(data.kit).finally(emitBrandKits);
      break;
    case 'brand_kit_delete':
      core.deleteBrandKit(String(data.id || '')).finally(emitBrandKits);
      break;
    case 'model_profiles_list':
      watchModelProfiles();
      watchFleets();   // your fleets are rows here too
      emitModelProfiles();
      break;
    case 'fleets_list':
      watchFleets();
      emitFleets();
      break;
    case 'fleet_create':
      changeFleets(() => core.createCustomFleet(String(data.name || ''), data.from || 'empty', fleetSeatModelsNow()));
      break;
    case 'fleet_save':
      changeFleets(async () => { await core.updateCustomFleet(data.fleet || {}); });
      break;
    case 'fleet_delete':
      changeFleets(async () => { await core.deleteCustomFleet(String(data.id || '')); });
      break;
    // A fleet shared as text (part 6): read against what this computer has, then saved as a new fleet.
    case 'fleet_import_preview':
      try { emit({ event: 'fleet_import_preview', ...core.previewFleetImport(String(data.text || ''), fleetSeatModelsNow()) }); }
      catch (err) { emit({ event: 'fleet_import_preview', fleet: null, local: [], retired: [], error: err?.message || String(err) }); }
      break;
    case 'fleet_import':
      changeFleets(() => core.importCustomFleet(data.fleet || {}));
      break;
    case 'model_profile_save':
      changeModelProfiles(() => core.saveModelProfile(data.profile || {}));
      break;
    case 'model_profile_delete':
      changeModelProfiles(() => core.deleteModelProfile(String(data.id || '')));
      break;
    case 'model_profile_activate':
      changeModelProfiles(() => core.setActiveModelProfile(data.id ?? null));
      break;
    case 'brand_kit_link':
      (data.link ? core.linkBrandKit : core.unlinkBrandKit)(String(data.id || ''), data.project || globalThis.__avaProjectRoot).finally(emitBrandKits);
      break;
    case 'brand_kit_library':
      core.kitLibraryChoices(!!data.everything).then((choices) => emit({ event: 'brand_kit_library', requestId: data.requestId, choices }));
      break;
    case 'brand_kit_logo_from_library':
      (core.isLibraryFile(String(data.path || '')) ? core.setBrandLogoFromFile(String(data.kitId || ''), 'primary', String(data.path)) : Promise.resolve(null))
        .then((kit) => { if (!kit) emit({ event: 'model_action_result', ok: false, error: 'That file could not be used as a logo.' }); })
        .finally(emitBrandKits);
      break;
    case 'brand_kit_fonts':
      core.fontChoices()
        .then((choices) => emit({ event: 'brand_kit_fonts', requestId: data.requestId, ...choices }))
        .catch(() => emit({ event: 'brand_kit_fonts', requestId: data.requestId, installed: null, google: [] }));
      break;
    case 'brand_kit_font_install':
      core.installFontTheyChose(String(data.family || ''))
        .then((result) => emit({ event: 'brand_kit_font_installed', requestId: data.requestId, ...result }))
        .catch((err) => emit({ event: 'brand_kit_font_installed', requestId: data.requestId, ok: false, message: String(err?.message || err) }));
      break;
    case 'brand_kit_piece_library':
      core.addPieceFromLibrary(String(data.kitId || ''), String(data.piece || ''), String(data.path || ''))
        .then((kit) => { if (!kit) emit({ event: 'model_action_result', ok: false, error: 'That file could not be added to the kit.' }); })
        .finally(emitBrandKits);
      break;
    case 'brand_kit_piece_upload':
      core.addPieceUpload(String(data.kitId || ''), String(data.piece || ''), String(data.name || ''), String(data.dataUrl || ''))
        .then((kit) => { if (!kit) emit({ event: 'model_action_result', ok: false, error: 'That file could not be added to the kit. Use a PNG, JPG, WebP or SVG.' }); })
        .finally(emitBrandKits);
      break;
    case 'brand_kit_piece_remove':
      core.removePieceFile(String(data.kitId || ''), String(data.piece || ''), data.file ? String(data.file) : undefined).finally(emitBrandKits);
      break;
    case 'brand_kit_piece':
      core.setBrandPiece(String(data.id || ''), String(data.piece || ''), data.state).finally(emitBrandKits);
      break;
    case 'brand_kit_agree':
      core.agreeBrandKit(String(data.id || '')).finally(emitBrandKits);
      break;
    case 'brand_kit_set_active':
      core.setActiveBrandKit(String(data.id || '')).finally(emitBrandKits);
      break;
    case 'remove_image_final':
      core.removeImageFinal(String(data.slug || ''), Array.isArray(data.file) ? data.file.map(String) : String(data.file || '')).finally(emitImageWork);
      break;
    // ── Library folders (Phase 1 of Library folders and packs). Names that
    // point at work — files never move. Same store as the extension (core).
    case 'folders_load':
      emitFolders();
      break;
    case 'folder_create':
      core.createFolder(String(data.name ?? ''), data.parentId ?? null).then(async (res) => {
        if (res.ok && Array.isArray(data.add) && data.add.length) await core.addToFolder(res.value.id, data.add);
        emitFolders(res);
      }).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'folder_rename':
      core.renameFolder(String(data.id || ''), String(data.name ?? '')).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'folder_move':
      core.moveFolder(String(data.id || ''), data.parentId ?? null).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'folder_delete':
      core.deleteFolder(String(data.id || '')).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'folder_add':
      core.addToFolder(String(data.id || ''), Array.isArray(data.items) ? data.items : []).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'folder_remove':
      core.removeFromFolder(String(data.id || ''), Array.isArray(data.refs) ? data.refs.map(String) : []).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    // Pack plans: only their clicks agree, edit or delete one.
    case 'plan_agree':
      core.agreePackPlan(String(data.id || '')).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'plan_item':
      core.editPlanItem(String(data.id || ''), data.itemId ?? null, data.fields ?? null).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'plan_delete':
      core.deletePackPlan(String(data.id || '')).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'folder_note':
      core.setFolderNote(String(data.id || ''), String(data.note ?? '')).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    case 'folder_pick':
      core.setMemberPick(String(data.id || ''), String(data.ref || ''), Array.isArray(data.pick) ? data.pick.map(String) : []).then(emitFolders).catch((err) => emitFolders({ ok: false, error: err?.message }));
      break;
    // ── Download a folder as a real folder (Phase 2). The IDE picks the place
    // in its own dialog and sends it here.
    case 'folder_export_preview':
      core.previewFolderExport(String(data.id || '')).then((summary) => emit({ event: 'folder_export_preview', id: data.id, summary, stores: core.STORE_PROFILES, trademark: core.STORE_TRADEMARK_NOTICE }))
        .catch(() => emit({ event: 'folder_export_preview', id: data.id, summary: null }));
      break;
    case 'folder_export':
      core.exportFolder(String(data.id || ''), String(data.dest || ''), {
        zip: !!data.zip,
        record: data.record !== false,
        store: data.store || undefined,
        onProgress: (done, total, label) => emit({ event: 'folder_export_progress', id: data.id, done, total, label }),
      }).then((res) => emit({ event: 'folder_export_result', id: data.id, ...res }))
        .catch((err) => emit({ event: 'folder_export_result', id: data.id, ok: false, warnings: [], error: err?.message || 'The download failed.' }));
      break;
    case 'library_upload': {
      // Their own files, picked in the IDE's own dialog: copied into the Library.
      const paths = Array.isArray(data.paths) ? data.paths.map(String) : [];
      core.uploadToLibrary(paths).then(async (results) => {
        const added = results.filter((r) => r.ok && r.id).map((r) => ({ ref: `creative:${r.id}` }));
        if (data.folderId && added.length) await core.addToFolder(String(data.folderId), added);
        emit({ event: 'creative_changed' });
        emitFolders();
        emit({ event: 'library_upload_result', results: results.map((r) => ({ name: r.source.split(/[\\/]/).pop(), ok: r.ok, error: r.error, note: r.note })) });
      }).catch((err) => emit({ event: 'library_upload_result', results: [{ name: '', ok: false, error: err?.message || 'Upload failed' }] }));
      break;
    }
    case 'image_version': {
      const slug = String(data.slug || '');
      const name = String(data.name || '');
      const done = data.action === 'main' ? core.chooseImageMain(slug, name)
        : data.action === 'keep' ? core.keepImageVersion(slug, name)
        : core.deleteImageVersion(slug, name);
      done.finally(() => { emitImageWork(); emit({ event: 'creative_changed' }); });
      break;
    }
    case 'restore_model_step':
      core.restoreModelStep(String(data.slug || ''), Number(data.number))
        .then(async (step) => {
          if (!step) return;
          await core.touchLibraryEntry(String(data.slug || '')).catch(() => {});
          emit({ event: 'model_replaced', slug: data.slug, step: Number(data.number) });
        })
        .catch((err) => modelNotReplaced(data.slug, err))
        .finally(() => { emitModels(); emit({ event: 'creative_changed' }); });
      break;
    case 'pick_model_option':
      // Their click on the stage: that version is the model from now on.
      core.pickModelOption(String(data.slug || ''), String(data.set || ''), Number(data.index))
        .then((chosen) => { if (chosen) emit({ event: 'model_replaced', slug: data.slug, picked: chosen.label }); })
        .catch((err) => modelNotReplaced(data.slug, err))
        .finally(() => { emitModels(); emit({ event: 'creative_changed' }); });
      break;
    case 'add_model_art':
      core.addModelReference(String(data.slug || ''), String(data.path || '')).then((res) => {
        emitModels();
        if (res.ok) emit({ event: 'image_art_added', slug: data.slug, file: res.file });
        else emit({ event: 'model_action_result', ok: false, error: res.error });
      }).catch((err) => emit({ event: 'model_action_result', ok: false, error: err?.message || 'Could not add that art' }));
      break;
    case 'restore_image_step':
      core.restoreImageStep(String(data.slug || ''), Number(data.number))
        .then((step) => (step ? core.touchLibraryEntry(String(data.slug || ''), 'gimp') : null))
        .catch(() => null)
        .finally(() => { emitImageWork(); emit({ event: 'creative_changed' }); });
      break;
    case 'pick_image_option':
      core.pickImageOption(String(data.slug || ''), Number(data.index)).finally(emitImageWork);
      break;
    case 'add_image_art':
      core.addImageReference(String(data.slug || ''), String(data.path || '')).then((res) => {
        emitImageWork();
        if (res.ok) emit({ event: 'image_art_added', slug: data.slug, file: res.file });
        else emit({ event: 'model_action_result', ok: false, error: res.error });
      }).catch((err) => emit({ event: 'model_action_result', ok: false, error: err?.message || 'Could not add that art' }));
      break;
    case 'open_work_in_gimp':
      openWorkInGimp(String(data.slug || '')).catch((err) =>
        emit({ event: 'model_action_result', ok: false, error: err?.message || 'Could not open GIMP' }));
      break;
    case 'gimp_status':
      emitGimpStatus();
      break;
    case 'set_gimp_path':
      core.setGimpPath(data.path ?? null)
        .then((res) => emitGimpStatus(res.ok ? undefined : res.error))
        .catch((err) => emitGimpStatus(err?.message || 'Could not save that path'));
      break;
    case 'set_blender_path':
      core.setBlenderPath(data.path ?? null)
        .then((res) => emitBlenderStatus(res.ok ? undefined : res.error))
        .catch((err) => emitBlenderStatus(err?.message || 'Could not save that path'));
      break;
    case 'design_tool_result': {
      // The Design Studio canvas replied to a design_tool command — resolve the
      // parked designControl promise so the design_* tool returns.
      const pending = pendingDesignTools.get(data.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingDesignTools.delete(data.requestId);
        pending.resolve({ ok: !!data.ok, data: data.data, error: data.error });
      }
      break;
    }
    case 'set_permission':
      if (toolRegistry && data.mode) {
        toolRegistry.setPermissionMode(data.mode);
        if (Object.keys(data.categories ?? {}).length) toolRegistry.setCategoryPermissions(data.categories);
        emit({ event: 'info', message: `Permission mode: ${data.mode}` });
      }
      break;
    case 'get_category_permissions':
      if (toolRegistry) {
        emit({ event: 'category_permissions', permissions: toolRegistry.getCategoryPermissions(), mode: toolRegistry.getPermissionMode() });
      }
      break;
    case 'get_audit_log': {
      // Read from the persistent JSONL store first — entries from
      // prior sessions surface in this view. Fall back to the live
      // in-memory buffer if the persistent read errors or is empty
      // (first run, fs error, etc.).
      let entries = [];
      let findings = [];
      try {
        const audit = await import('@ava/core/audit');
        entries = audit.readEntries({ limit: 1000 });
        // Verify file-mutation entries against disk, classify the security
        // lens, and detect nudge findings — all via the same shared engine the
        // extension uses so the two surfaces never drift.
        try { entries = audit.annotateIntegrity(entries); } catch { /* keep raw */ }
        try { entries = audit.annotateSecurity(entries, globalThis.__avaProjectRoot); } catch { /* keep */ }
        try { findings = audit.detectPatterns(entries); } catch { findings = []; }
      } catch { /* fall through */ }
      if (!entries || entries.length === 0) {
        entries = globalThis.__avaAuditLog || [];
      }
      emit({ event: 'audit_log', entries, findings });
      break;
    }
    case 'export_audit_log': {
      // Build the export bundle and send it back to the frontend; the
      // Tauri save dialog runs IDE-side (so the user sees a native
      // chooser) — sidecar's job is just to format the bytes.
      try {
        const audit = await import('@ava/core/audit');
        // Annotate integrity so the exported proof carries the disk-verified
        // verdicts, not just the recorded hashes.
        const entries = audit.annotateIntegrity(audit.readEntries({}));
        const bundle = audit.buildExport(entries, data?.format === 'json' ? 'json' : 'markdown');
        emit({ event: 'audit_export_ready', bundle });
      } catch (err) {
        emitError(`Audit export failed: ${err && err.message ? err.message : err}`);
      }
      break;
    }
    case 'export_backup': {
      // Data sovereignty — seal everything under ~/.ava with a passphrase.
      // Sidecar produces the opaque envelope; the IDE runs the Tauri save
      // dialog (mirrors export_audit_log).
      try {
        const envelope = await exportEncryptedBackup(AVA_HOME, data?.passphrase ?? '', { source: 'ide', scopedDir: AVA_HOME });
        emit({ event: 'backup_ready', envelope });
      } catch (err) {
        emitError(`Backup failed: ${err && err.message ? err.message : err}`);
      }
      break;
    }
    case 'export_readable': {
      // Plain JSON snapshot so the user can SEE what's on their machine.
      try {
        const bundle = await gatherBundle(AVA_HOME, { source: 'ide', scopedDir: AVA_HOME });
        emit({ event: 'readable_ready', json: JSON.stringify(bundle, null, 2) });
      } catch (err) {
        emitError(`Readable export failed: ${err && err.message ? err.message : err}`);
      }
      break;
    }
    case 'list_data_types': {
      emit({ event: 'data_types', types: CORE_DATA_TYPES });
      break;
    }
    case 'export_data': {
      // Per-type export. Sidecar formats the bytes; the IDE runs the native
      // save dialog (mirrors export_backup / export_audit_log).
      try {
        const roots = { avaHome: AVA_HOME, scopedDir: AVA_HOME };
        const types = (Array.isArray(data?.types) ? data.types : [data?.dataType]).filter(Boolean);
        const files = [];
        for (const t of types) {
          if (!isCoreDataType(t)) continue;
          // One absent type must never kill the whole export.
          try { files.push(await exportDataType(t, roots)); } catch { /* skip */ }
        }
        emit({ event: 'data_export_ready', files });
      } catch (err) {
        emitError(`Export failed: ${err && err.message ? err.message : err}`);
      }
      break;
    }
    case 'import_data': {
      try {
        const roots = { avaHome: AVA_HOME, scopedDir: AVA_HOME };
        const count = await importDataType(data?.dataType, data?.content ?? '', roots);
        emit({ event: 'data_imported', ok: true, dataType: data?.dataType, count });
      } catch (err) {
        // `audit` is deliberately export-only and says so in plain words.
        const message = err instanceof NotImportableError
          ? err.message
          : `Import failed: ${err && err.message ? err.message : err}`;
        emit({ event: 'data_imported', ok: false, dataType: data?.dataType, message });
      }
      break;
    }
    case 'import_backup': {
      // Restore an encrypted .ava-backup into ~/.ava (safe-merge by default).
      try {
        const { result } = await importEncryptedBackup(AVA_HOME, data?.content ?? '', data?.passphrase ?? '', { overwrite: !!data?.overwrite, scopedDir: AVA_HOME });
        emit({ event: 'backup_imported', ok: true, written: result.written, skipped: result.skipped });
      } catch (err) {
        emit({ event: 'backup_imported', ok: false, message: err && err.message ? err.message : String(err) });
      }
      break;
    }
    case 'inject':
      handleInject(data);
      break;
    case 'set_language':
      handleSetLanguage(data).catch((err) => emitError(err?.humanMessage || err?.message || String(err)));
      break;
    case 'set_mode':
      handleSetMode(data);
      break;
    case 'set_model':
      handleSetModel(data).catch((err) => emitError(err.message));
      break;
    case 'set_desktop_permission_level':
      handleSetDesktopPermissionLevel(data);
      break;
    case 'set_desktop_vision_mode':
      handleSetDesktopVisionMode(data);
      break;
    case 'download_local_vision_model':
      handleDownloadLocalVisionModel();
      break;
    case 'set_knowledge_packs':
      handleSetKnowledgePacks(data).catch((err) => emitError(err.message));
      break;
    case 'desktop_response': {
      const pending = pendingDesktop.get(data.requestId);
      if (pending) {
        pendingDesktop.delete(data.requestId);
        if (data.error) {
          pending.reject(new Error(data.error));
        } else {
          pending.resolve({ data: data.result });
        }
      }
      break;
    }
    case 'update_desktop_automation_settings': {
      // Live update desktop automation settings from the UI
      if (agent?.sharedState) {
        agent.sharedState.desktopAutomationSettings = data.settings;
        emit({ event: 'info', message: 'Desktop automation settings updated' });
      }
      break;
    }
    case 'set_cwd': {
      // Dynamic working directory update — called when user opens a new folder
      if (!data.cwd) { emitError('No cwd specified'); break; }
      try {
        const path = await import('path');
        let newCwd = path.default.resolve(data.cwd);
        if (newCwd.includes('..')) { emitError('Invalid cwd path'); break; }
        process.chdir(newCwd);
        globalThis._cwd = newCwd;

        // Update agent and conductor with new cwd
        if (agent) agent.setCwd(newCwd);
        if (conductor) conductor.setCwd(newCwd);

        // Re-detect project root for memory scoping
        const projectRoot = detectProjectRoot(newCwd) ?? undefined;
        void core.McpServers.current().setProjectRoot(projectRoot ?? newCwd);
        if (conversation) { cancelIdleReflection(); void reflectSession(conversation); }
        memorySession = await openMemorySession(projectRoot);
        if (globalThis._sharedState) globalThis._sharedState.memorySession = memorySession;

        // Re-index the new project
        try {
          const projectIndexer = new ProjectIndexer(newCwd);
          await projectIndexer.scan();
          if (globalThis._sharedState) globalThis._sharedState.projectIndexer = projectIndexer;
          emit({ event: 'info', message: `Re-indexed: ${projectIndexer.getIndex()?.framework?.name || 'unknown'} project in ${newCwd}` });
        } catch { /* non-fatal */ }

        emit({ event: 'cwd_changed', message: newCwd });
      } catch (err) {
        emitError(`Failed to change cwd: ${err.message}`);
      }
      break;
    }
    case 'set_working_hours':
      if (conversation && data.start != null && data.end != null) {
        const fmt = (h) => `${String(h).padStart(2, '0')}:00`;
        const now = new Date().getHours();
        const s = data.start, e = data.end;
        const isWorking = s <= e ? (now >= s && now < e) : (now >= s || now < e);
        const msgs = conversation.getMessages();
        const sysMsgContent = msgs[0]?.role === 'system' ? String(msgs[0].content) : '';
        // Strip old working hours block and append new one
        const cleaned = sysMsgContent.replace(/\n\n\[User Working Hours:[\s\S]*?The user decides when to stop\./, '');
        conversation.setSystemPrompt(
          cleaned +
          `\n\n[User Working Hours: ${fmt(s)} — ${fmt(e)}]` +
          `\nCurrent time: ${fmt(now)}. User is ${isWorking ? 'currently working' : 'outside their set working hours'}.` +
          `\nNEVER suggest stopping, wrapping up, or taking breaks during working hours. The user decides when to stop.`
        );
        emit({ event: 'info', message: `Working hours updated: ${fmt(s)} — ${fmt(e)}` });
      }
      break;
    default:
      emitError(`Unknown command: ${data.cmd}`);
  }
});

rl.on('close', () => {
  // Parent process closed stdin — exit cleanly
  process.exit(0);
});

// Signal readiness (process started)
emit({ event: 'started', pid: process.pid });
