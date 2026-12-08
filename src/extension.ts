// The pp pi extension (design §3.2): tools, poller, settle check, project state.
// Loaded only with `pi -e`, and inert unless the cwd is a project home.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { getAgentDir, isToolCallEventType, type ExtensionAPI, type ExtensionContext, type ThemeColor } from "@earendil-works/pi-coding-agent";
import { decodePrintableKey, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { footerLines, threadRow, threadUsage, type RowState } from "./footer.ts";
import { hiddenRenderers, runMarker } from "./compact.ts";
import { isTrustedHome } from "./cli.ts";
import { ensureDir, isHome, findThread, listThreads, listTurns, listWakes, loadConfig, MAX_TIMEOUT, paths, readJson, releaseLock, takeLock, writeJson, type AgentName, type Config, type Result, type ThreadRef, type Wake } from "./home.ts";
import { claimNew, decideSettle, formatBatch, markHandled, reportIds, unhandled, type Report } from "./reports.ts";
import { type PrDot, pollPrs as findPrs } from "./pr.ts";
import { agentLabel, ago, guide, memorySection, renderState, staleGuide, threadLines } from "./state.ts";
import { closeThread, newThread, queueMessage, runningCount, startTurn, stopThread, sweepLost, threadStatus, turnState } from "./threads.ts";
import { runWatch } from "./proc.ts";
import { hostErrors, launch, pollRemote } from "./rex.ts";
import { changedFiles, changeTree, fileLines, holdBack, viewLines, type Change, type Row } from "./view.ts";

const POLL_MS = 4000;
const UNTRUSTED = "pp.json is not trusted or changed; run pi-projects trust";
const RETRY_MS = 5 * 60_000;
const MAX_RETRIES = 3;
const MAX_ROWS = 8;
const PR_MS = 60_000;
const PR_RETRY_MS = 10 * 60_000;
const READ_CHARS = 4000;
// The report ids that reached the session, including ones compaction later summarised out of the context.
const inBranch = (c: ExtensionContext) => c.sessionManager.getBranch().flatMap((e) => (e.type === "custom_message" && e.customType === "pp-report" ? reportIds(e.details) : []));
// The guide asks for about 20 s; the cap is a backstop that still lets a slow fetch or merge finish (design §4.8).
const BASH_CAP_S = 60;
const WATCH = /\bgh\s([^|;&\n]*\s)?(--watch|run\s+watch)\b/;
const WATCH_REFUSED = "Refused: this waits inside a tool call and blocks the chat. Run it without --watch for the status now, or give the command to pp_wake as `command` to be woken when it exits.";
// The package's skills/, beside src/ and dist/. Not in package.json "pi": an installed package's skills reach every pi, worker threads included.
export const SKILLS = fileURLToPath(new URL("../skills", import.meta.url));
// A running pi keeps the build it loaded, even after an upgrade or /reload, so the installed version is compared at each poll.
const pkgVersion = (): string => { try { return String((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown }).version ?? ""); } catch { return ""; } };
const LOADED = pkgVersion();
// x.y.z only: a prerelease or malformed version is never newer.
const newer = (a: string, b: string) => { const [x, y] = [a, b].map((v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number)); return !!x && !!y && (x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]!) > 0; };
// A restart comes before an upgrade, which would need a restart too: updateNotice is shown only while this is "".
export const restartNotice = (loaded: string, onDisk: string) => (loaded && onDisk && onDisk !== loaded ? `pi-projects ${onDisk} installed, this session runs ${loaded}: restart pi` : "");
type Paint = { fg(c: ThemeColor, t: string): string; bold(t: string): string };
const PLAIN: Paint = { fg: (_c, t) => t, bold: (t) => t };
// A pi package lives in pi's own npm folder, where npm i -g would add a second copy; plain `pi update` updates pi itself.
export const updateCommand = (file = fileURLToPath(import.meta.url), agentDir = getAgentDir()) =>
  file.startsWith(join(agentDir, "npm") + sep) ? "pi update npm:@gscode1/pi-projects" : "npm i -g @gscode1/pi-projects";
// Three tones, no background: what it is, what to do, and the command to copy.
export const updateNotice = (current: string, latest: string, th = PLAIN, cmd = updateCommand()) =>
  newer(latest, current) ? `${th.fg("accent", th.bold(`pi-projects ${latest}`))} ${th.fg("muted", "available, update it:")} ${th.fg("mdCode", cmd)}` : "";
const CHANGELOG_URL = "https://github.com/gscode1/pi-projects/blob/main/CHANGELOG.md";
const CHANGELOG_ROWS = 40;
// The bundled changelog ends at the installed version, so md is the online one when a newer release is known (latestCheck notes).
export function changelogNews(md: string | undefined, running: string, latest = ""): string {
  const sections = (md ?? "").split(/^(?=## )/m).flatMap((body) => { const v = /^## \[(\d+\.\d+\.\d+)\]/.exec(body)?.[1]; return v ? [{ v, body: body.trim() }] : []; });
  if (!sections.length) return `pp: no readable CHANGELOG.md; see ${CHANGELOG_URL}`;
  const news = sections.filter((s) => newer(s.v, running));
  const missing = newer(latest, running) && !news.some((s) => s.v === latest) ? `pi-projects ${latest} is available; its notes could not be read here: ${CHANGELOG_URL}` : "";
  if (!news.length) return missing || `pp: the changelog has nothing newer than ${running}: ${CHANGELOG_URL}`;
  const rows = news.map((s) => s.body).join("\n\n").split("\n");
  const cut = rows.length > CHANGELOG_ROWS ? [`… ${rows.length - CHANGELOG_ROWS} more lines: ${CHANGELOG_URL}`] : [];
  return [...rows.slice(0, CHANGELOG_ROWS), ...cut, ...(missing ? [missing] : [])].join("\n");
}
// The latest release on npm: one anonymous GET at the first poll, then daily after a success (hourly after a failure) per pi process, in memory only.
// A failure or an unusable reply (an error body, a proxy page) keeps the last value and retries in an hour; pi's opt-outs turn it off.
export function latestCheck(get: typeof fetch = fetch, env = process.env) {
  let version = "", next = 0, cached: [string, string] | undefined;
  const read = (url: string) => get(url, { signal: AbortSignal.timeout(3000) });
  return {
    // The changelog of a release newer than the installed one: its tag, or main if there is no such tag. One try per call.
    async notes(installed: string): Promise<string | undefined> {
      const v = version;
      if (!newer(v, installed) || env.PI_OFFLINE) return;
      if (cached?.[0] === v) return cached[1];
      try {
        const at = (ref: string) => read(`https://raw.githubusercontent.com/gscode1/pi-projects/${ref}/CHANGELOG.md`);
        let r = await at(`v${v}`);
        if (r.status === 404) r = await at("main");
        const md = r.ok ? (await r.text()).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "") : ""; // it reaches the terminal
        if (/^## \[\d/m.test(md)) return (cached = [v, md])[1];
      } catch {}
    },
    version: () => version,
    poll(now = Date.now()): void {
      if (now < next || env.PI_OFFLINE || env.PI_SKIP_VERSION_CHECK) return;
      next = now + 86_400_000;
      read("https://registry.npmjs.org/@gscode1/pi-projects/latest").then((r) => r.json()).then((j: { version?: unknown }) => { if (typeof j?.version !== "string") throw 0; version = j.version; }).catch(() => void (next = now + 3_600_000));
    },
  };
}
const latest = latestCheck();

// pi 1.8.0 compacts above contextWindow - reserveTokens, each setting resolved by the exact "provider/id" in
// compaction.modelOverrides, then compaction, then the default. A wrong key is silent, so mirror that and say so.
const COMPACT_CEILING = 400_000; // above every default trigger on windows up to 272K, far below 1M's 984K
export function compactionWarnings(s: ReturnType<ExtensionAPI["getSettings"]>["compaction"] = {}, m: NonNullable<ExtensionContext["model"]>, registry: Pick<ExtensionContext["modelRegistry"], "find" | "getAll">): { loud: string[]; soft: string[] } {
  const ov = s.modelOverrides ?? {};
  const reserve = (key: string) => ov[key]?.reserveTokens ?? s.reserveTokens ?? 16384;
  const keep = (key: string) => ov[key]?.keepRecentTokens ?? s.keepRecentTokens ?? 20000;
  const k = (n: number) => `${Math.round(n / 1000)}k`, loud: string[] = [], soft: string[] = [];
  const key = `${m.provider}/${m.id}`, w = m.contextWindow, at = w - reserve(key);
  for (const other of Object.keys(ov)) {
    const i = other.indexOf("/"), found = i > 0 ? registry.find(other.slice(0, i), other.slice(i + 1)) : undefined;
    if (!found) {
      const near = registry.getAll().filter((x) => x.id === other || x.id === other.slice(i + 1)).map((x) => `"${x.provider}/${x.id}"`);
      soft.push(`compaction.modelOverrides["${other}"] matches no model${near.length ? `; did you mean ${near.join(" or ")}?` : ""}`);
    } else if (other !== key && found.contextWindow > 0 && found.contextWindow - reserve(other) <= keep(other)) {
      soft.push(`${other} would compact on every check: reserveTokens ${reserve(other)} of a ${k(found.contextWindow)} window`);
    }
  }
  if (s.enabled === false) loud.push("auto-compaction is off: no threshold compaction and no overflow recovery, only /compact");
  else if (m.api === "pi-virtual") soft.push(`${key} is virtual: pi reads compaction settings for this id but the window of the routed model, so it is not checked`);
  else if (w > 0 && at <= keep(key)) loud.push(`${key} compacts on every check (trigger ${k(at)} of ${k(w)}): lower its compaction reserveTokens`);
  else if (at > COMPACT_CEILING) soft.push(`${key} compacts only at ${k(at)} of ${k(w)}; for ~100k set compaction.modelOverrides["${key}"].reserveTokens to ${w - 100_000}`);
  return { loud, soft };
}
const compactWarned = new Set<string>(); // per process: /new and /resume do not repeat a warning, /reload checks again

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

export function parseAt(at: string, now = Date.now()): Date {
  const rel = /^(\d+)\s*(m|min|h|d)$/.exec(at.trim());
  // new Date() reads "5" as a year-2001 date, so only a leading ISO date is accepted.
  const iso = /^\d{4}-\d\d-\d\d/.test(at.trim());
  const d = rel ? new Date(now + Number(rel[1]) * { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000 }[rel[2] as "m"]) : iso ? new Date(at) : new Date(NaN);
  // A rolled-over day ("2026-02-31" is 3 March) is not the date that was asked for.
  const [y, m, day] = at.trim().slice(0, 10).split("-").map(Number);
  const rolled = iso && new Date(Date.UTC(y!, m! - 1, day)).getUTCDate() !== day;
  if (Number.isNaN(d.getTime()) || rolled || d.getTime() <= now) throw new Error(`cannot read time ${JSON.stringify(at)}; use e.g. "30m", "2h" or a future ISO time`);
  return d;
}

const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(-n)}` : s);
// Titles are model text: newlines or escape bytes would break a row or reach the terminal.
const oneLine = (s = "") => s.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
const HELP = [
  "/pp, Ctrl+Q · watch a thread's current or last turn",
  "/pp <id> · watch that thread, open or closed",
  "/pp status · threads, wakes, cap and versions, no model call",
  "/pp view · the files open threads changed",
  "/pp view <path> · a file, in the project home, else in the repo",
  "/pp view <id> · the files that thread changed",
  "/pp changelog · changes newer than the running version",
  "Viewer: ↑↓ PgUp PgDn scroll · g G or Home End top, end · [ ] turns · b brief · f files · Tab next thread · Esc closes",
].join("\n");

export default function (pi: ExtensionAPI): void {
  let home: string | null = null;
  let ctx: ExtensionContext | null = null;
  let timer: NodeJS.Timeout | undefined;
  let ticking = false;
  let compacting = false;
  let watching = false; // the viewer is open: no thread rows below it
  let toolsRegistered = false;
  let stale = ""; // the installed version once it differs from LOADED; never cleared, the old code stays loaded
  let inactive = ""; // why session_start left pp off, for the commands' next-step message
  const open = new Map<string, Report>(); // claimed, not yet handled
  const sweepErrors = new Map<string, string>(); // turn dirs the sweep could not handle
  const claimErrors = new Map<string, string>(); // report ids claimNew could not build or mark
  const nudged = new Set<string>();
  const prMarks = new Map<string, PrDot[]>();
  const prPoll = { inFlight: false, next: 0, stopped: false };
  const retry = { failed: false, count: 0, next: 0 };

  const thread = (id: string): ThreadRef => {
    const ref = findThread(home!, id);
    if (!ref) throw new Error(`no thread ${id}; see pp_status`);
    return ref;
  };

  const statusText = () => `${threadLines(home!, Date.now(), Infinity)}\nRunning: ${runningCount(home!)} of ${loadConfig(home!).cap}.`;

  const hasNextStep = (id: string): boolean => {
    const ref = findThread(home!, id);
    if (!ref || ref.meta.state === "closed") return true;
    return threadStatus(ref).state === "running" || listWakes(home!).some((w) => w.wake.thread === id);
  };

  // Never awaited: an idle sendMessage waits for the whole run and can throw.
  // Shown as one dim marker line (runMarker); the label is fixed at send time, so it survives the thread.
  function send(customType: string, content: string, kind: string, list: Report[], ids: string[] = []): void {
    try {
      const titles = [...new Set(list.map((r) => r.thread && (oneLine(findThread(home!, r.thread)?.meta.title) || r.thread)).filter(Boolean))];
      Promise.resolve(pi.sendMessage({ customType, content, display: true, details: { ids, label: kind === "report" ? `message from thread: ${titles.join(" · ")}` : [kind, ...titles].join(" · ") } }, { triggerTurn: true, deliverAs: "followUp" }) as unknown).catch(() => {});
    } catch {
      // reported again at the next session start
    }
  }

  function report(list: Report[]): void {
    if (!list.length || !home) return;
    for (const r of list) open.set(r.id, r);
    const kind = list.some((r) => r.failed) ? "failed" : list.every((r) => r.id.endsWith(".json")) ? "wake" : "report";
    send("pp-report", formatBatch(list, threadLines(home)), kind, list, list.map((r) => r.id));
  }

  // Fire and forget from tick(): one gh call per repo, any failure shows nothing (design §3.2).
  function pollPrs(): void {
    if (!home || !ctx || prPoll.inFlight || prPoll.stopped || Date.now() < prPoll.next) return;
    const c = ctx;
    const todo = listThreads(home).filter((t) => t.meta.state === "open" && t.meta.repo && t.meta.branch && !t.meta.host).map((t) => ({ id: t.meta.id, repo: t.meta.repo!, worktree: t.meta.worktree ?? t.meta.repo!, branch: t.meta.branch! }));
    if (!todo.length) return;
    prPoll.inFlight = true;
    prPoll.next = Date.now() + PR_MS;
    void (async () => {
      try {
        const r = await findPrs(todo);
        if (ctx !== c) return;
        prMarks.clear();
        for (const [b, v] of r.found) prMarks.set(b, v);
        if (r.failed) prPoll.next = Date.now() + PR_RETRY_MS;
        if (r.stop) prPoll.stopped = true;
      } finally {
        prPoll.inFlight = false;
        if (ctx === c) updateStatus();
      }
    })();
  }

  // Footer: one widget row per open thread; the status line only shows exceptions (due or
  // unreported wakes, bad turns, unreadable meta.json, poll errors) and is cleared when there are none. No model call.
  const openThreads = (unreadable?: string[]) => listThreads(home!, unreadable).filter((t) => t.meta.state === "open");
  function updateStatus(): void {
    if (!home) return;
    const now = stale || !LOADED ? "" : pkgVersion(); // "" when unreadable: no notice
    if (now && now !== LOADED) stale = now;
    if (!ctx?.hasUI) return;
    const parts = [restartNotice(LOADED, stale || LOADED)].filter(Boolean);
    const rows: string[] = [];
    const unreported = retry.failed && retry.count >= MAX_RETRIES ? new Set([...open.values()].map((r) => r.thread ?? "wake")) : new Set<string>();
    const agentArgs = (() => { try { return loadConfig(home!).agentArgs; } catch { return {}; } })();
    const unreadable: string[] = [];
    for (const t of openThreads(unreadable)) {
      const id = t.meta.id;
      const title = oneLine(t.meta.title);
      const name = title ? (title.length > 24 ? title.slice(0, 23) + "…" : title) : id;
      const s = threadStatus(t);
      const prs = prMarks.get(id) ?? [];
      const row = (state: RowState, age = "") => rows.push(threadRow(ctx!.ui.theme, name, agentLabel(t.meta, agentArgs[t.meta.agent]), state, age, prs, threadUsage(t.dir, t.meta.agent), process.stdout.columns));
      if (s.state === "running") row("running", ago(Date.now() - (statSync(paths.prompt(paths.turn(t.dir, s.turn)), { throwIfNoEntry: false })?.mtimeMs ?? Date.now()), true));
      else if (unreported.has(id)) row("unreported");
      else row(hasNextStep(id) ? "waiting" : "idle");
    }
    const due = listWakes(home).filter((w) => Date.parse(w.wake.at) <= Date.now()).length;
    if (due) parts.push(`${due} wake due`);
    if (unreported.has("wake")) parts.push("wake unreported");
    if (unreadable.length) parts.push(`unreadable: ${unreadable.join(", ")}`);
    if (claimErrors.size) parts.push(`report error: ${[...claimErrors].map(([id, e]) => `${id}: ${e}`).join("; ")}`);
    for (const [h, e] of hostErrors) parts.push(`host ${h}: ${e.slice(0, 300)}`);
    if (sweepErrors.size) parts.push(`bad turn: ${[...sweepErrors].map(([d, e]) => `${basename(d)} of ${basename(dirname(dirname(d)))}: ${e}`).join("; ")}`);
    // Status text is flattened to one line by pi, so thread rows go in a widget below the editor.
    ctx.ui.setWidget("pp", rows.length && !watching ? [...rows.slice(0, MAX_ROWS), ...(rows.length > MAX_ROWS ? [`+${rows.length - MAX_ROWS} more`] : [])] : undefined, { placement: "belowEditor" });
    // Last, so it never pushes an error off a narrow screen. Only the TUI gets colour codes; RPC clients get plain text.
    const update = stale ? "" : updateNotice(LOADED, latest.version(), ctx.mode === "tui" ? ctx.ui.theme : PLAIN);
    ctx.ui.setStatus("pp", [parts.length ? `pp: ${parts.join(" · ")}` : "", update].filter(Boolean).join(" · ") || undefined);
  }

  function compactionGuard(c: ExtensionContext, m = c.model): void { // no report (a model turn) and not status "pp" (rewritten each poll)
    if (!m || !c.hasUI) return;
    const { loud, soft } = compactionWarnings(pi.getSettings().compaction, m, c.modelRegistry);
    c.ui.setStatus("pp-compact", loud[0] && `⚠ ${loud[0]}`);
    for (const msg of [...loud, ...soft]) if (!compactWarned.has(msg)) (compactWarned.add(msg), c.ui.notify(`pp: ${msg}`, loud.includes(msg) ? "error" : "warning"));
  }

  async function tick(): Promise<void> {
    if (!home || !ctx || ticking || compacting) return;
    const c = ctx;
    ticking = true;
    try {
      // pp.json is re-read at each use, so one changed since session_start (a pull) pauses pp until trusted again.
      if (!isTrustedHome(home)) return void c.ui.setStatus("pp", `pp: paused, ${UNTRUSTED}`);
      sweepErrors.clear();
      claimErrors.clear();
      await sweepLost(home, Date.now(), (dir, err) => sweepErrors.set(dir, err.message));
      if (ctx !== c) return; // the session shut down or restarted during the await
      // Esc clears pi's queue, dropping a queued report with no settle event: resend what never reached the session.
      if (open.size && ctx.isIdle()) {
        const inSession = new Set(inBranch(ctx));
        report([...open.values()].filter((r) => !inSession.has(r.id)));
      }
      report(claimNew(home, Date.now(), (id, err) => claimErrors.set(id, err.message)));
      if (retry.failed && open.size && Date.now() >= retry.next && retry.count < MAX_RETRIES && ctx.isIdle()) {
        retry.count++;
        retry.next = Date.now() + RETRY_MS;
        send("pp-retry", "The last run failed before it handled the reports above. Handle them now.", "retry", [...open.values()]);
      }
      updateStatus();
      pollPrs();
      if (!import.meta.url.endsWith(".ts")) latest.poll(); // a source checkout is not an install
      pollRemote(home).catch(() => {}); // a hung host must not hold up local reports
    } catch (err) {
      ctx?.ui.setStatus("pp", `pp: poll error: ${(err as Error).message}`);
    } finally {
      ticking = false;
    }
  }

  const needHome = () => {
    if (!home) throw new Error("not in a project home");
    if (!isTrustedHome(home)) throw new Error(UNTRUSTED);
  };

  function registerTools(): void {
    if (toolsRegistered) return;
    toolsRegistered = true;
    const cfg = () => loadConfig(home!);
    const done = (t: string) => {
      updateStatus();
      return text(t);
    };

    pi.registerTool({
      name: "pp_thread_new",
      label: "New thread",
      description: "Create a thread: an agent in its own git worktree (or none for research), and start its first turn with the brief. The report arrives by itself.",
      parameters: Type.Object({
        title: Type.String(),
        agent: Type.Union([Type.Literal("pi"), Type.Literal("claude"), Type.Literal("agy"), Type.Literal("opencode"), Type.Literal("codex")]),
        brief: Type.String({ description: "Goal, context, constraints and one line 'Done means: ...'" }),
        model: Type.Optional(Type.String({ description: "Agent model; overrides pp.json agentArgs" })),
        thinking: Type.Optional(Type.String({ description: "low, medium or high (pi --thinking, claude --effort, agy --effort, opencode model variant, needs model; codex model_reasoning_effort); overrides agentArgs" })),
        repo: Type.Optional(Type.String({ description: "Defaults to pp.json repo" })),
        base: Type.Optional(Type.String({ description: "Base ref, defaults to pp.json base" })),
        worktree: Type.Optional(Type.Boolean({ description: "false for research threads without a repo; not for agy, opencode or codex (use pi or claude)" })),
        host: Type.Optional(Type.String({ description: "Run on this pp.json hosts entry through Rex; repo is then a path on that host" })),
      }, { additionalProperties: false }),
      async execute(_id, p) {
        needHome();
        const { ref, turn } = await newThread(home!, cfg(), { ...p, agent: p.agent as AgentName });
        const where = ref.meta.worktree ? `worktree ${ref.meta.worktree}, branch ${ref.meta.branch}` : "no worktree";
        return done(`${ref.meta.id} created (${where}); turn ${turn} running. Its report will arrive by itself.`);
      },
    });

    pi.registerTool({
      name: "pp_send",
      label: "Send to thread",
      description: "Start the thread's next turn with this message; the agent resumes its session. While a turn runs, the message is handed to it (read before its next step) or refused with the reason. Refused at the cap.",
      parameters: Type.Object({
        thread: Type.String(),
        message: Type.String(),
        timeout: Type.Optional(Type.Number({ description: "Minutes; defaults to pp.json timeout" })),
        model: Type.Optional(Type.String({ description: "Switch the thread to this model from the turn this message starts; the session is kept. Refused while a turn runs, and for codex" })),
        thinking: Type.Optional(Type.String({ description: "low, medium or high; as model (opencode needs a model)" })),
      }, { additionalProperties: false }),
      async execute(_id, p) {
        needHome();
        if (p.timeout !== undefined && !(p.timeout > 0 && p.timeout <= MAX_TIMEOUT)) throw new Error(`timeout must be 1 to ${MAX_TIMEOUT} minutes`);
        const ref = thread(p.thread);
        const now = threadStatus(ref);
        const opts = { timeout: p.timeout, model: p.model, thinking: p.thinking };
        if (now.state === "running") return done(queueMessage(ref, now.turn, p.message, opts));
        const before = ref.meta; // restored if a host launch fails: nothing ran, so nothing switches
        const n = startTurn(home!, cfg(), ref, p.message, opts);
        if (ref.meta.host) await launch(home!, ref, n).catch((err) => { writeJson(paths.meta(ref.dir), before); throw err; });
        const on = p.model !== undefined || p.thinking !== undefined ? ` on ${agentLabel(ref.meta, cfg().agentArgs[ref.meta.agent])}` : "";
        return done(`${p.thread} turn ${n} running${on}. Its report will arrive by itself.`);
      },
    });

    pi.registerTool({
      name: "pp_status",
      label: "Status",
      description: "Open threads with their state, or one thread's turns.",
      parameters: Type.Object({ thread: Type.Optional(Type.String()) }, { additionalProperties: false }),
      async execute(_id, p) {
        needHome();
        // No char budget: the state block's cut points here for the rest.
        if (!p.thread) return text(statusText());
        const ref = thread(p.thread);
        const turns = listTurns(ref.dir).map((n) => {
          const r = readJson<Result>(paths.result(paths.turn(ref.dir, n)));
          return `turn ${n}: ${r ? (r.error ? `error: ${r.error}` : "ok") : threadStatus(ref).turn === n ? threadStatus(ref).state : "?"}`;
        });
        const brief = existsSync(paths.brief(ref.dir)) ? readFileSync(paths.brief(ref.dir), "utf8") : "";
        return text(`${JSON.stringify(ref.meta, null, 2)}\n\nBrief:\n${tail(brief, 1500)}\n\n${turns.join("\n") || "no turns"}`);
      },
    });

    pi.registerTool({
      name: "pp_read",
      label: "Read turn",
      description: "A turn's final message (last 4k characters), or the output tail of a running turn. Defaults to the last turn.",
      parameters: Type.Object({ thread: Type.String(), turn: Type.Optional(Type.Number()) }, { additionalProperties: false }),
      async execute(_id, p) {
        needHome();
        const ref = thread(p.thread);
        const n = p.turn ?? listTurns(ref.dir).at(-1);
        if (!n) return text(`${p.thread} has no turns`);
        const dir = paths.turn(ref.dir, n);
        if (!existsSync(dir)) return text(`${p.thread} has no turn ${n}`);
        const r = readJson<Result>(paths.result(dir));
        if (r) return text(`${p.thread} turn ${n}${r.error ? ` failed: ${r.error}` : ""}\n${tail(r.final, READ_CHARS) || "(no final message)"}`);
        const out = existsSync(paths.out(dir)) ? readFileSync(paths.out(dir), "utf8") : "";
        return text(`${p.thread} turn ${n} is ${turnState(dir)}; output tail:\n${tail(viewLines(ref.meta.agent, out).join("\n"), READ_CHARS)}`);
      },
    });

    pi.registerTool({
      name: "pp_stop",
      label: "Stop thread",
      description: "Kill the thread's running turn. Its report follows.",
      parameters: Type.Object({ thread: Type.String() }, { additionalProperties: false }),
      async execute(_id, p) {
        needHome();
        return done(await stopThread(thread(p.thread)));
      },
    });

    pi.registerTool({
      name: "pp_thread_close",
      label: "Close thread",
      description: "Mark the thread closed and drop its pending wakes. Its worktree is removed only if clean; the branch is kept.",
      parameters: Type.Object({ thread: Type.String() }, { additionalProperties: false }),
      async execute(_id, p) {
        needHome();
        const note = await closeThread(thread(p.thread));
        // A closed thread has no next step to wake for.
        markHandled(home!, listWakes(home!, true).filter((w) => w.wake.thread === p.thread).map((w) => w.id));
        return done(note);
      },
    });

    pi.registerTool({
      name: "pp_wake",
      label: "Wake",
      description: "Wake the coordinator later with a note. With command: run it in the background now and wake as soon as it exits, with its exit code and output tail; at is then the latest time. With thread, it is that thread's next step.",
      parameters: Type.Object({
        at: Type.String({ description: 'Relative ("30m", "2h", "1d") or an ISO time' }),
        note: Type.String(),
        thread: Type.Optional(Type.String()),
        command: Type.Optional(Type.String({ description: "Shell command, run from the project home" })),
      }, { additionalProperties: false }),
      async execute(_id, p) {
        needHome();
        if (p.thread && thread(p.thread).meta.state === "closed") throw new Error(`${p.thread} is closed`);
        const at = parseAt(p.at);
        // Node turns a setTimeout delay over 2^31-1 ms (~24.8 days) into 1 ms, which would kill the command at once.
        if (p.command && at.getTime() - Date.now() > 2 ** 31 - 1) throw new Error("with command, at must be within 24 days");
        ensureDir(paths.wakes(home!));
        const file = join(paths.wakes(home!), `${at.getTime()}-${randomUUID().slice(0, 8)}.json`);
        const wake: Wake = { at: at.toISOString(), note: p.note, ...(p.thread ? { thread: p.thread } : {}) };
        writeFileSync(file, JSON.stringify(p.command ? { ...wake, command: p.command } : wake, null, 2) + "\n");
        if (p.command) {
          const started = Date.now();
          runWatch(p.command, home!, at.getTime(), (how, out) => {
            // Gone: its thread was closed. Reported: the wake was claimed already.
            if (!existsSync(file) || existsSync(`${file}.reported`)) return;
            writeJson(file, { ...wake, at: new Date().toISOString(), note: `${p.note}\n\`${p.command}\` ${how} after ${Math.round((Date.now() - started) / 1000)} s:\n${out.trim() || "(no output)"}` });
          });
        }
        return done(`wake set for ${at.toISOString()}${p.command ? "; command started" : ""}`);
      },
    });
  }

  // Registered at load; inert (default rendering) until session_start finds a project home.
  pi.registerToolRenderer((_name, next) => (home ? hiddenRenderers() : next()));
  for (const type of ["pp-report", "pp-retry"]) pi.registerMessageRenderer(type, runMarker);

  // Fired after session_start, so only an active coordinator gets the pp-* skills; worker pi threads run with --no-extensions.
  pi.on("resources_discover", async () => (home ? { skillPaths: [SKILLS] } : {}));

  // The next step, or "" when the viewer can open.
  const notActive = (c: ExtensionContext) => (!home ? `pp: not active: ${inactive}` : c.mode !== "tui" ? "pp: not active: needs the interactive TUI" : "");
  // `/pp [thread [id]]` or ctrl+q shows a thread's current or last turn, `/pp view [path]` a file; live and read-only: nothing reaches the conversation.
  async function watch(c: ExtensionContext, args = ""): Promise<void> {
    const id = args.trim().replace(/^threads?(\s+|$)/, "") || undefined; // the operator rarely knows ids: `thread` is optional, `threads` works too
    if (id && !/^t\d+$/.test(id)) return c.ui.notify(`pp: unknown "${id}"\n${HELP}`, "warning");
    if (notActive(c)) return c.ui.notify(notActive(c), "warning");
    const threads = openThreads();
    if (!id && !threads.length) return c.ui.notify("pp: no open threads; ask the coordinator to start one (/pp view <path> still reads a file)", "warning");
    const pick = id ?? (threads.length === 1 ? threads[0]!.meta.id : (await c.ui.select("Watch thread", threads.map((t) => `${t.meta.id} · ${oneLine(t.meta.title)} · ${t.meta.agent} · ${threadStatus(t).state}`)))?.split(" ")[0]);
    const first = pick ? findThread(home!, pick) : null;
    if (!first) return void (pick && c.ui.notify(`pp: no thread ${pick}; /pp status lists them`, "warning"));
    const filesOf = await viewer(c, first);
    if (filesOf) await view(c, "", [filesOf]);
  }
  // Newest thread first: the file the operator wants was usually just written.
  const changesOf = (threads: ThreadRef[]) => threads.toReversed().flatMap((t) => changedFiles(t.meta, t.meta.base ?? loadConfig(home!).base));
  const TREE_OPEN_MAX = 30; // more changed files than this and the folders start collapsed
  // A collapsible tree of the changed files, each tagged with its threads (* = uncommitted). Resolves with the pick, or undefined on Esc.
  function pickChange(c: ExtensionContext, changes: Change[], title: string): Promise<Change[] | undefined> {
    return c.ui.custom<Change[] | undefined>((tui, theme, keys, done) => {
      const collapsed = new Set(changes.length > TREE_OPEN_MAX ? changeTree(changes, new Set()).flatMap((r) => (r.dir ? [r.dir] : [])) : []);
      let at = 0;
      return {
        render(w) {
          const rows = changeTree(changes, collapsed);
          const h = Math.max(1, tui.terminal.rows - 2);
          const top = Math.max(0, Math.min(at - Math.floor(h / 2), rows.length - h));
          const line = (r: Row, i: number) => {
            const tags = (r.changes ?? []).map((x) => `${x.thread}${x.dirty ? "*" : ""}`).join(" ");
            const text = `${"  ".repeat(r.depth)}${r.dir ? (collapsed.has(r.dir) ? "▸ " : "▾ ") : "  "}${r.name}${r.dir ? "/" : ""}${tags ? `  ${theme.fg("dim", tags)}` : ""}`;
            return i === at ? theme.bg("selectedBg", truncateToWidth(text, w, "…", true)) : truncateToWidth(text, w, "…", true);
          };
          const body = rows.slice(top, top + h).map((r, i) => line(r, top + i));
          const bar = (l: string) => theme.bg("selectedBg", truncateToWidth(` ${l} `, w, "…", true));
          return [bar(theme.fg("accent", theme.bold(`${title} · ${changes.length} changed`))), ...body, ...Array<string>(h - body.length).fill(" ".repeat(w)), bar(theme.fg("dim", "↑↓ move · Enter open or fold · ←→ fold · * uncommitted · Esc closes"))];
        },
        handleInput(d) {
          const rows = changeTree(changes, collapsed);
          const r = rows[at];
          if (keys.matches(d, "tui.select.cancel") || matchesKey(d, "ctrl+q")) return done(undefined);
          if (keys.matches(d, "tui.select.up")) at = Math.max(0, at - 1);
          else if (keys.matches(d, "tui.select.down")) at = Math.min(rows.length - 1, at + 1);
          else if (r?.dir && (keys.matches(d, "tui.select.confirm") || matchesKey(d, "left") || matchesKey(d, "right"))) {
            const fold = keys.matches(d, "tui.select.confirm") ? !collapsed.has(r.dir) : matchesKey(d, "left");
            if (fold) collapsed.add(r.dir);
            else collapsed.delete(r.dir);
          } else if (r?.changes && keys.matches(d, "tui.select.confirm")) return done(r.changes);
          tui.requestRender();
        },
        invalidate() {},
      };
    }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } });
  }
  async function view(c: ExtensionContext, path: string, only?: ThreadRef[]): Promise<void> {
    if (notActive(c)) return c.ui.notify(notActive(c), "warning");
    const threads = only ?? openThreads();
    const ref = /^t\d+$/.test(path) ? findThread(home!, path) : null;
    if (ref) return view(c, "", [ref]);
    // The usual home is <repo>/.pp, so a repo path such as README.md is tried in the repo next.
    const dirs = [...new Set([home!, readJson<Partial<Config>>(paths.config(home!))?.repo].filter((d): d is string => !!d))];
    const files = [...new Set(dirs.map((d) => resolve(d, path)))];
    if (path) return void (await viewer(c, { file: files.find((f) => existsSync(f)) ?? files[0]!, title: path, where: `looked in ${dirs.join(" and ")}` }));
    const changes = changesOf(threads);
    const remote = threads.filter((t) => t.meta.host).length;
    if (!changes.length) return c.ui.notify(`pp: no changed files${remote ? `; ${remote} of ${threads.length} threads run on a Rex host, their files are there` : threads.length ? " yet" : "; no open threads"}`, "warning");
    const picked = await pickChange(c, changes, threads.length === 1 ? threads[0]!.meta.id : "changed files");
    // Several threads changed the file: the operator chooses whose version to open.
    const label = picked && picked.length > 1 ? await c.ui.select(`${picked[0]!.rel} changed by`, picked.map((x) => x.thread)) : picked?.[0]?.thread;
    const item = picked?.find((x) => x.thread === label);
    if (item) await viewer(c, { file: item.file, title: `${item.thread} · ${item.rel}${item.dirty ? " *" : ""}` });
  }
  // Resolves with the thread when the operator pressed f to pick one of its files.
  function viewer(c: ExtensionContext, src: ThreadRef | { file: string; title: string; where?: string }): Promise<ThreadRef | undefined> {
    let ref = src;
    let [turn, shown, from] = [0, 0, undefined as ThreadRef | undefined]; // turn 0 follows the last; from: the thread whose brief is shown
    return c.ui.custom<ThreadRef | undefined>((tui, theme, keys, done) => {
      let [seen, head, back] = ["", "", "file" in src ? Infinity : 0]; // back: rows scrolled up from the end; a file opens at its top
      let total: number | undefined; // wrapped rows at the last render; undefined after a thread switch
      let [lines, text]: [string[], string | undefined] = [[], ""]; // a turn's lines, or a file's text: undefined if unreadable
      // EACCES, or the file gone since the stat: a throw from the timer would take pi down
      const read = (f: string) => { try { return readFileSync(f, "utf8"); } catch { return undefined; } };
      let wrapped: [string, number, string[]] = ["", 0, []]; // a file's rendered rows by content and width: markdown is not re-rendered per frame
      const rows = () => Math.max(1, tui.terminal.rows - 2); // the overlay covers the whole screen: only the header and hint bars are extra
      const load = () => { // file reads and `ps` happen here, once a second and per key, never in render()
        if ("file" in ref) {
          const st = statSync(ref.file, { throwIfNoEntry: false });
          const ok = st?.isFile() && st.size <= 2_000_000;
          if (`${st?.size}:${st?.mtimeMs}` !== seen || text === undefined) [seen, text] = [`${st?.size}:${st?.mtimeMs}`, ok ? read(ref.file) : ""];
          const bad = st?.isDirectory() ? ": is a folder" : !st ? `: not found${ref.where ? ` (${ref.where})` : ""}` : !ok ? ": over 2 MB" : text === undefined ? ": unreadable" : "";
          head = theme.fg(bad ? "error" : "accent", theme.bold(`${oneLine(ref.title)}${bad}`));
          return tui.requestRender();
        }
        const last = threadStatus(ref).turn;
        if (turn >= last) turn = 0; // past the last turn: follow the live end again
        const dir = paths.turn(ref.dir, (shown = turn || last));
        const s = { state: shown ? turnState(dir) : "none", result: readJson<Result>(paths.result(dir)) };
        const out = paths.out(dir);
        const st = shown ? statSync(out, { throwIfNoEntry: false }) : undefined;
        if (`${ref.meta.id}:${shown}:${st?.size}` !== seen) [seen, lines] = [`${ref.meta.id}:${shown}:${st?.size}`, viewLines(ref.meta.agent, st?.size ? read(out) ?? "" : "")];
        const state = s.result?.error ? `failed: ${oneLine(s.result.error)}` : s.state === "running" && st ? `running, quiet ${ago(Date.now() - st.mtimeMs, true)}` : s.state;
        head = theme.fg(s.result?.error ? "error" : "accent", theme.bold(`${ref.meta.id} turn ${shown}${turn ? ` of ${last}` : ""} ${state} · ${ref.meta.agent} · ${oneLine(ref.meta.title)}`));
        tui.requestRender();
      };
      load(); // before the timer: a throw here must not leave it running
      const timer = setInterval(load, 1000).unref();
      watching = true;
      updateStatus();
      return {
        render(w) {
          if ("file" in ref && (wrapped[0] !== seen || wrapped[1] !== w)) wrapped = [seen, w, fileLines(ref.file, text ?? "", w).flatMap((l) => wrapTextWithAnsi(l, w))];
          const all = "file" in ref ? wrapped[2] : lines.flatMap((l) => (l.startsWith("→ ") ? [theme.fg("dim", truncateToWidth(l, w))] : wrapTextWithAnsi(l, w)));
          back = holdBack(back, total, all.length, rows());
          total = all.length;
          const body = all.slice(Math.max(0, all.length - rows() - back), all.length - back);
          // Every row is padded and the bars have a background: the chat underneath must not show through.
          const bar = (l: string) => theme.bg("selectedBg", ` ${truncateToWidth(l, w - 2, "…", true)} `);
          const pad = (l: string) => l + " ".repeat(Math.max(0, w - visibleWidth(l)));
          const hint = theme.fg("dim", `${back ? `↓ ${back} more · ` : ""}↑↓ scroll · ${"file" in ref ? (from ? "b back · " : "") : "[ ] turns · b brief · f files · Tab next thread · "}Esc closes`);
          return [bar(head), ...body.map((l) => pad(truncateToWidth(l, w))), ...Array<string>(rows() - body.length).fill(" ".repeat(w)), bar(hint)];
        },
        handleInput(d) {
          if (keys.matches(d, "tui.select.cancel") || matchesKey(d, "ctrl+q")) return done(undefined);
          const t = "file" in ref ? null : ref;
          if (t && matchesKey(d, "f")) return done(t);
          if (t && keys.matches(d, "tui.input.tab")) [ref, back, total, turn] = [openThreads().find((_t, i, a) => a[i - 1]?.meta.id === t.meta.id) ?? openThreads()[0] ?? t, 0, undefined, 0];
          const k = decodePrintableKey(d) ?? d; // some terminals send even plain keys as CSI-u under the Kitty protocol
          if (t && (k === "[" || k === "]")) [turn, back, total] = [k === "[" ? Math.max(1, shown - 1) : shown + 1, 0, undefined];
          if (matchesKey(d, "b") && (t || from)) [ref, back, total, from] = t ? [{ file: paths.brief(t.dir), title: `${t.meta.id} brief` }, Infinity, undefined, t] : [from!, 0, undefined, undefined];
          back += keys.matches(d, "tui.select.up") ? 1 : keys.matches(d, "tui.select.down") ? -1 : keys.matches(d, "tui.select.pageUp") ? rows() : keys.matches(d, "tui.select.pageDown") ? -rows() : 0;
          if (k === "g" || matchesKey(d, "home")) back = Infinity; // holdBack clamps it to the top
          if (k === "G" || matchesKey(d, "end")) [back, turn] = [0, 0];
          load();
        },
        dispose: () => void (clearInterval(timer), (watching = false), updateStatus()), // pi also disposes without done(): /reload, session switch
        invalidate() {},
      };
    }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } });
  }
  async function changelog(c: ExtensionContext): Promise<void> {
    let md: string | undefined;
    try { md = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"); } catch {}
    c.ui.notify(changelogNews((await latest.notes(pkgVersion() || LOADED)) ?? md, LOADED, latest.version()), "info");
  }
  // The home's own notes (NOW.md, memory/, changelog/): files the operator is pointed at.
  const homeFiles = () => ["", "memory/", "changelog/"].flatMap((d) => { try { return readdirSync(join(home!, d), { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith(".")).map((e) => d + e.name); } catch { return []; } });
  const completions = (prefix: string) => {
    if (!home) return null;
    const all = listThreads(home);
    const ids = [...all.filter((t) => t.meta.state === "open"), ...all.filter((t) => t.meta.state === "closed").slice(-5).reverse()].map((t) => ({ value: t.meta.id, label: t.meta.id, description: `${t.meta.state === "closed" ? "closed · " : ""}${oneLine(t.meta.title)}` }));
    if (prefix.startsWith("view ")) return [...homeFiles().map((f) => ({ value: f, label: f })), ...changesOf(openThreads()).map((i) => ({ value: i.file, label: `${i.thread} · ${i.rel}` })), ...ids].map((i) => ({ ...i, value: `view ${i.value}` })).filter((i) => i.label.includes(prefix.slice(5).trim()));
    const words = [["status", "threads, wakes, cap and versions"], ["view", "a file an open thread changed, or a path"], ["changelog", "changes newer than the running version"], ["help", "commands and viewer keys"]].map(([w, d]) => ({ value: w!, label: w!, description: d! }));
    return [...words, ...ids].filter((i) => i.value.startsWith(prefix.replace(/^threads?\s+/, "")));
  };
  pi.registerCommand("pp", {
    description: "watch a thread, view its files, status; /pp help lists all",
    getArgumentCompletions: completions,
    handler: async (args, c) => {
      const [word, rest] = [args.trim().split(/\s/)[0], args.trim().replace(/^\S+\s*/, "")];
      if (word === "view") return view(c, rest);
      if (word === "changelog") return changelog(c);
      if (word === "help" || word === "?") return c.ui.notify(HELP, "info");
      if (word !== "status") return watch(c, args);
      if (!home) return c.ui.notify(`pp: not active: ${inactive}`, "warning");
      c.ui.notify(`${statusText()}\npi-projects ${LOADED} running, ${pkgVersion() || "unknown"} installed.`, "info");
    },
  });
  pi.registerShortcut("ctrl+q", { description: "Watch a thread (/pp)", handler: (c) => watch(c) });

  pi.on("session_start", async (_e, c) => {
    clearInterval(timer);
    if (!isTrustedHome(c.cwd)) {
      home = null; // a new session elsewhere must not keep the old home
      ctx = null;
      inactive = isHome(c.cwd) ? UNTRUSTED : "no pp.json here; start with pi-projects chat";
      if (c.hasUI && isHome(c.cwd)) c.ui.setStatus("pp", `pp: not active, ${UNTRUSTED}`);
      return;
    }
    let busy: string | null;
    try {
      const other = takeLock(c.cwd);
      busy = other ? `coordinator pid ${other} already runs this home` : null;
    } catch (err) {
      busy = (err as Error).message;
    }
    if (busy) { // two coordinators would both claim reports; the other one keeps the home
      [home, ctx, inactive] = [null, null, busy];
      if (c.hasUI) c.ui.setStatus("pp", `pp: not active, ${busy}`);
      return;
    }
    home = c.cwd;
    ctx = c;
    if (c.hasUI) { // hideThinkingBlock leaves a "Thinking..." label per block; an empty label renders nothing, not even a blank line.
      c.ui.setHiddenThinkingLabel("");
      c.ui.setFooter((tui, theme, data) => ({
        dispose: data.onBranchChange(() => tui.requestRender()),
        invalidate() {},
        render: (w) => footerLines(c, data.getGitBranch(), data.getExtensionStatuses(), (col, t) => theme.fg(col, t), w),
      }));
    }
    registerTools();
    open.clear();
    prMarks.clear();
    Object.assign(prPoll, { next: 0, stopped: false });
    Object.assign(retry, { failed: false, count: 0, next: 0 });
    // At-least-once: whatever was claimed but never confirmed is reported again.
    report(unhandled(home));
    timer = setInterval(() => void tick(), POLL_MS);
    timer.unref(); // pi keeps itself alive; a leaked timer must not
    updateStatus();
    compactionGuard(c);
  });
  pi.on("model_select", async (e, c) => void (home && compactionGuard(c, e.model)));

  pi.on("session_shutdown", async (event) => {
    clearInterval(timer);
    // /new, /reload, /resume and fork start the next session in this process, which keeps the lock (§4 item 7).
    if (home && (event.reason === "quit" || !event.reason)) releaseLock(home);
    timer = undefined;
    ctx = null;
  });

  pi.on("session_before_compact", async () => void (compacting = true));
  pi.on("session_compact", async () => void (compacting = false));
  pi.on("session_compact_failed", async () => void (compacting = false));

  pi.on("before_agent_start", async (event) => {
    if (!home) return;
    const o = event.systemPromptOptions;
    // pi also loads AGENTS.md from folders above the home, such as the code repo's,
    // which is written for thread agents; .pp/AGENTS.md points to it instead (design §3.1).
    const above = (file: string) => !`${dirname(file)}${sep}`.startsWith(`${home}${sep}`) && `${home}${sep}`.startsWith(`${dirname(file)}${sep}`);
    if (o.contextFiles) o.contextFiles = o.contextFiles.filter((f) => !above(f.path));
    const memory = memorySection(home);
    Object.assign(o.sections, { pp_guide: guide(home), ...(memory ? { pp_memory: memory } : {}), ...renderState(home) }, stale ? { pp_stale: staleGuide(stale, LOADED) } : {});
  });

  pi.on("tool_call", async (event) => {
    if (!home || !isToolCallEventType("bash", event)) return;
    if (WATCH.test(event.input.command)) return { block: true, reason: WATCH_REFUSED };
    event.input.timeout = Math.min(event.input.timeout ?? BASH_CAP_S, BASH_CAP_S);
  });

  pi.on("agent_before_settle", async (event, c) => {
    if (!home) return;
    const ids = (msgs: unknown[]) =>
      msgs.flatMap((m) => {
        const c = m as { role?: string; customType?: string; details?: unknown };
        return c.role === "custom" && c.customType === "pp-report" ? reportIds(c.details) : [];
      });
    const pending = new Set(ids(event.context.pendingMessages));
    // The branch too: compaction (before a model call, or just before settle) can summarise a report out of the context.
    const seen = [...new Set([...ids(event.context.contextMessages), ...inBranch(c)])].filter((id) => !pending.has(id));
    if (event.outcome === "error" && seen.some((id) => open.has(id)) && !retry.failed) {
      Object.assign(retry, { failed: true, count: 0, next: Date.now() + RETRY_MS });
    }
    const { handled, nudge } = decideSettle({ outcome: event.outcome, seen, open, nudged, hasNextStep });
    markHandled(home, handled);
    for (const id of handled) open.delete(id);
    if (handled.length) Object.assign(retry, { failed: false, count: 0 });
    updateStatus();
    if (!nudge) return;
    return {
      entries: [...event.entries, { type: "custom_message" as const, customType: "pp-nudge", content: `${nudge}\n\n${threadLines(home)}`, display: false }],
      continue: true,
    };
  });
}
