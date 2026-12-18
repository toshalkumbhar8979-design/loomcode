// Loom Code — OpenTUI root. One keyboard dispatcher, one turn engine, one
// shell. Every key maps to a configured action; every turn streams into the
// Stage as numbered parts (thought, tool, output, patch, reply).
import { onMount, onCleanup, createMemo, createEffect, createSignal, Show } from "solid-js";
import { useKeyboard, usePaste, useRenderer, useSelectionHandler } from "@opentui/solid";
import { createTimeline } from "@opentui/core";
import path from "path";
import fs from "fs";
import os from "os";
import { execSync, spawn } from "child_process";
import { palette, setTheme, themeOptions, themeName, WORDMARK_CODE_PLAIN, VERSION } from "./design.ts";
import {
  messages, setMessages, input, setInput, cursor, setCursor, setDraft,
  selStart, selEnd, setSelStart, setSelEnd, clearSelection,
  pastedAt, setPastedAt, attachments, setAttachments, addAttachments, clearAttachments,
  thinking, setThinking,
  thinkStart, setThinkStart,
  modal, openModal, closeModal,
  suggestions, setSuggestions, autoKind, setAutoKind, setAutoIndex,
  refreshProviderState, refreshUsage, appendMessage, patchMessageAt, recomputeTodos,
  invalidateFilesCache,
  getSession, persistUi,
  providerName, modelName, sessionId, modelMeta,
  showToolDetails, setShowToolDetails, showThinking, setShowThinking,
  setThoughtClosed,
  inputMode, setInputMode,
  setSkillActive,
  SLASH_LIST, fuzzyFiles,
  type Suggestion,
  registerSuggestionPicker, pickSuggestion,
  recordPrompt, historyPrev, historyNext, historyReset,
  speedStats, setSpeedStats,
  permission, requestPermission, askSessionPermissions,
  setSessionAuto, autoPerm, setPointerPos,
  setUserExpandedIdx,
  showToast,
  wireTodoEvents,
  startSubagent, updateSubagent, endSubagent, persistSubagent, loadSubagentHistory,
  queueDraft, dequeueDraft, queuedDrafts,
  vimMode, vimNormal, setVimNormal, toggleVim,
} from "./store.ts";
import * as kbs from "./keybinds.ts";
import { prettyToolName, stripAnsi } from "./toolname.ts";
import { toolDisplay } from "./toolkit.ts";
import { Stage, estVisualLines, USER_PREVIEW_LINES } from "./shell/Stage.tsx";
import { LoomBar } from "./shell/LoomBar.tsx";
import { attachmentsFromText, readClipboardFiles, readClipboardImageAttachment } from "./clipboard.ts";
import { attachmentFromPath, MAX_ATTACHMENTS } from "../core/attachments.js";
import { tokenAfter, tokenBefore, tokenEndAt, tokenStartAt } from "./tokens.ts";
import { Boot } from "./shell/Boot.tsx";
import { Gate } from "./overlays/Gate.tsx";
import { Toasts } from "./overlays/Toasts.tsx";
import { Deck } from "./overlays/Deck.tsx";
import {
  ProviderPicker, SelectModal, InputModal, SettingsModal,
  openModelPicker, openKeyModal, openBaseUrlEditor, openEffortPicker, effortLevelLabel,
} from "./overlays/Pickers.tsx";
import { getEffortLevels, resolveEffort, isEffortLevel } from "../providers/effort.js";
import {
  McpModal, ConnectorsModal, SandboxModal, GraphModal, openGraphModal,
  SubagentPanel, SubagentDetailPanel,
} from "./overlays/Sheets.tsx";
import { UpdateModal, type UpdateInfo } from "./overlays/UpdateModal.tsx";
import { showHelpText, showProvidersText, showAgentsText } from "./reports.ts";
import { checkForUpdate } from "../core/update.js";
import { saveSession, saveSessionAsync, loadSession, listSessions, latestSession } from "../core/session-store.js";
import { loadConfig, saveConfig, hasApiKey } from "../config/settings.js";
import { loadAgents, resolveAgent } from "../core/agents.js";
import { snapshotBefore, snapshotAfter, snapshotBashBefore, diffBashAfter, discardBashSnapshot, clearFileDiffs } from "../core/file-diffs.js";
import { createRestorePointAsync, listRestorePoints, restoreTo } from "../core/restore.js";
import { createCheckpoint, createCheckpointAsync, listCheckpoints, rewindCheckpoint } from "../core/checkpoints.js";
import { TranscriptUndo } from "../core/transcript-undo.js";
import { PROVIDERS, PROVIDER_ORDER, PROVIDER_LABELS, isCustomProvider } from "../providers/index.js";
import * as plugin from "../core/plugin-cmd.js";
import * as sandbox from "../core/sandbox.js";
import { on } from "../core/events.js";
import { listSkills } from "../skills/skills-manager.js";

let _vimReg = "";
const _undo = new TranscriptUndo(50);
let _lastRestoreId: string | null = null;

const ui = palette();

export function App(props: { initialPrompt?: string; resumeSession?: string; autoMode?: boolean }) {
  const renderer = useRenderer();
  if (props.autoMode) setSessionAuto(true);

  let escArmAt: number | null = null;
  let lastTextPasteAt = 0;
  let clipboardPasteBusy = false;
  let imagePasteSeq = 0;
  let pointerTimer: any = null;
  let pendingPointer = { x: 0, y: 0 };

  // Session writes run on the JS timer queue and use async fs calls, so a big
  // transcript no longer blocks streaming or keystrokes. Live turn saves
  // append; structural edits rewrite. Quit waits for any in-flight write.
  let sessionSaveTimer: any = null;
  let sessionSaveInFlight: Promise<any> | null = null;
  let sessionSaveQueued = false;
  let sessionSaveAppend = true;
  let sessionClosing = false;

  const [pendingUpdate, setPendingUpdate] = createSignal<UpdateInfo | null>(null);

  createEffect(() => {
    const info = pendingUpdate();
    if (!info) return;
    if (permission() || modal() || thinking()) return;
    if (input().trim()) {
      setPendingUpdate(null);
      showToast("Update " + info.latest + " available - run " + info.command, "info", 6000);
      return;
    }
    setPendingUpdate(null);
    openModal({ type: "update", ...info });
  });

  // Mouse movement is only consumed by the splash robot. Coalesce it to one
  // update per frame and skip it entirely once the transcript is docked, so
  // hovering/scrolling the slash list does not re-render the splash art.
  function trackPointer(e: any) {
    if (messages().length > 0) return;
    pendingPointer = { x: Number(e.x) || 0, y: Number(e.y) || 0 };
    if (pointerTimer) return;
    pointerTimer = setTimeout(() => {
      pointerTimer = null;
      setPointerPos(pendingPointer.x, pendingPointer.y);
    }, 16);
  }

  async function quit(code: number = 0) {
    persistUi();
    sessionClosing = true;
    if (sessionSaveTimer) { clearTimeout(sessionSaveTimer); sessionSaveTimer = null; }
    sessionSaveQueued = false;
    if (sessionSaveInFlight) { try { await sessionSaveInFlight; } catch {} }
    let sid = "";
    try {
      const saved = saveSession(syncSessionForSave());
      if (saved.file) sid = saved.id;
    } catch {}
    try { renderer.destroy(); } catch {}
    setTimeout(() => {
      console.log("");
      console.log(WORDMARK_CODE_PLAIN);
      console.log("");
      const binName = process.env.LOOM_BIN_NAME || "loom";
      if (sid) console.log("   Resume this session: " + binName + " -s " + sid);
      else console.log("   Nothing to save yet. Start chatting and Loom will save automatically.");
      console.log("");
      process.exit(code);
    }, 150);
  }

  async function restart() {
    persistUi();
    sessionClosing = true;
    if (sessionSaveTimer) { clearTimeout(sessionSaveTimer); sessionSaveTimer = null; }
    sessionSaveQueued = false;
    if (sessionSaveInFlight) { try { await sessionSaveInFlight; } catch {} }
    let savedId = "";
    try {
      const saved = saveSession(syncSessionForSave());
      if (saved.id) savedId = saved.id;
    } catch {}
    try { renderer.destroy(); } catch {}
    setTimeout(() => {
      const raw = process.argv.slice(1);
      const args = raw.length ? [raw[0]] : [];
      for (let i = 1; i < raw.length; i++) {
        const a = raw[i];
        if (a === "-s" || a === "--session") { i++; continue; }
        if (a === "-c" || a === "--continue") continue;
        if (a === "--auto" || a === "-a") {
          if (!args.includes(a)) args.push(a);
          continue;
        }
        if (a === "--") break;
      }
      if (savedId) args.push("-s", savedId);
      try {
        const child = spawn(process.execPath, args, {
          cwd: process.cwd(),
          env: { ...process.env, LOOM_START_CWD: process.env.LOOM_START_CWD || process.cwd() },
          stdio: "inherit",
          windowsHide: false,
        });
        const fallback = setTimeout(() => process.exit(0), 2000);
        child.once("spawn", () => { clearTimeout(fallback); process.exit(0); });
        child.once("error", (e) => {
          clearTimeout(fallback);
          console.error("Restart failed:", e);
          process.exit(1);
        });
      } catch (e) {
        console.error("Restart failed:", e);
        process.exit(1);
      }
    }, 150);
  }

  function runShell(cmd: string): string {
    try {
      return (execSync(cmd, { cwd: process.cwd(), encoding: "utf8", timeout: 15000, stdio: "pipe", windowsHide: true }) || "(no output)").slice(0, 4000);
    } catch (e: any) { return "Error: " + String(e?.message || e).slice(0, 500); }
  }

  function expandAt(text: string): string {
    return text.replace(/@([\w\.\-\/\\]+)/g, (_, r) => {
      const p = path.join(process.cwd(), r);
      if (fs.existsSync(p)) {
        try { return "\n\n[File: " + r + "]\n" + fs.readFileSync(p, "utf8").slice(0, 5000); } catch {}
      }
      return _;
    });
  }

  function updateAutocomplete(text: string) {
    if (!text) { setSuggestions([]); setAutoKind("none"); setAutoIndex(0); return; }
    if (text.startsWith("/")) {
      const q = text.slice(1).toLowerCase();
      // Empty "/" shows a curated shortlist; typing searches every command
      // (and custom commands). Keeps the popup scannable without hiding power
      // commands: /san still finds /sandbox on the first keystrokes.
      const pool = q ? SLASH_LIST : SLASH_LIST.filter(c => c.featured);
      const hits = pool.filter(c => c.cmd.startsWith(q)).map(c => ({ label: "/" + c.cmd, desc: c.desc } as Suggestion));
      if (q) {
        try {
          const { listCustomCommands } = require("../core/custom-commands.js");
          for (const cc of listCustomCommands()) {
            if (cc.name.toLowerCase().startsWith(q)) hits.push({ label: "/" + cc.name, desc: "custom command" });
          }
        } catch {}
      }
      setSuggestions(hits); setAutoKind("slash"); setAutoIndex(0);
    } else if (text.startsWith("@") && !/\s/.test(text.slice(text.lastIndexOf("@") + 1))) {
      const m = text.match(/@([\w\.\-\/\\]*)$/);
      const q = (m ? m[1] : "").toLowerCase();
      const agentHits = Object.values(loadAgents()).filter((a: any) =>
        a.mode === "subagent" && (a.id.startsWith(q) || a.name.toLowerCase().startsWith(q))
      ).map((a: any) => ({ label: "@" + a.id, desc: a.description } as Suggestion));
      const fileHits = fuzzyFiles(m ? m[1] : "").slice(0, Math.max(1, 10 - agentHits.length)).map(f => ({ label: "@" + f } as Suggestion));
      setSuggestions(agentHits.concat(fileHits)); setAutoKind("at"); setAutoIndex(0);
    } else if (text.startsWith("@")) {
      setSuggestions([]); setAutoKind("none"); setAutoIndex(0);
    } else if (text.startsWith("!")) {
      setSuggestions([{ label: "!ls -la" }, { label: "!git status" }, { label: "!git diff" }, { label: "!pwd" }] as Suggestion[]);
      setAutoKind("shell"); setAutoIndex(0);
    } else {
      setSuggestions([]); setAutoKind("none"); setAutoIndex(0);
    }
  }

  function submit(text: string, atts: any[] = []) {
    const haveAtts = Array.isArray(atts) && atts.length > 0;
    const raw = text.trim() || (haveAtts ? "Please review the attached file(s)." : "");
    if (!raw) return;
    setSuggestions([]); setAutoKind("none"); setAutoIndex(0);

    if (raw.startsWith("/")) { recordPrompt(raw); setDraft(""); processSlash(raw); return; }
    if (raw.startsWith("!")) {
      recordPrompt(raw); setDraft("");
      appendMessage({ role: "user", content: raw });
      appendMessage({ role: "system", content: runShell(raw.slice(1)) });
      return;
    }

    if (sandbox.isReadySignal(raw)) {
      if (sandbox.sandboxPending()) {
        recordPrompt(raw); setDraft("");
        appendMessage({ role: "user", content: raw });
        sandbox.sandboxStatusAsync().then((st0: any) => {
          if (st0.docker === "ready" || st0.docker === "no_daemon") {
            appendMessage({ role: "system", content: "Docker detected — pick an OS to finish the sandbox setup." });
            openModal({ type: "sandbox" });
          } else {
            sandbox.markInstallPending();
            appendMessage({ role: "system", content: sandbox.installGuide() });
          }
        });
        return;
      }
      if (!thinking()) {
        sandbox.sandboxStatusAsync().then((st0: any) => {
          if (st0.docker === "ready" && st0.container === "absent" && /set ?up|build|create|make/i.test(raw)) {
            recordPrompt(raw); setDraft("");
            appendMessage({ role: "user", content: raw });
            appendMessage({ role: "system", content: "Docker detected — pick an OS to finish the sandbox setup." });
            openModal({ type: "sandbox" });
          } else {
            recordPrompt(raw); setDraft("");
            runPrompt(raw, false);
          }
        });
        return;
      }
    }

    let agentId: string | null = null;
    let userText: string | undefined;
    let expanded = raw;
    if (raw.startsWith("@")) {
      const atMatch = raw.match(/^@([\w\-]+)\s*([\s\S]*)$/);
      if (atMatch) {
        const atAgent = resolveAgent(atMatch[1]);
        if (atAgent && atAgent.mode === "subagent") {
          agentId = atAgent.id;
          userText = atMatch[2].trim() || "Continue with your task.";
        }
      }
      if (!agentId) expanded = expandAt(raw);
    }

    if (thinking()) return;
    recordPrompt(expanded);
    setDraft("");
    runPrompt(userText != null ? userText : expanded, false, agentId, userText, atts);
  }

  function runPrompt(raw: string, shown: boolean, agentId?: string | null, userText?: string, atts: any[] = []) {
    const preUi = messages().slice();
    const preSess = getSession().messages.slice();
    const preTodos = (getSession().todos || []).slice();
    const preConversationId = getSession().conversationId || null;
    const preStep = _undo.push({ ui: preUi, session: preSess, todos: preTodos }, raw);

    if (!shown) appendMessage({ role: "user", content: raw, attachments: atts });
    setTimeout(async () => {
      let rp: any = null;
      try {
        rp = await createRestorePointAsync(raw);
        if (rp && rp.id) {
          _lastRestoreId = rp.id;
          if (preStep) preStep.restoreId = rp.id;
        }
      } catch {}
      try {
        await createCheckpointAsync({
          label: raw,
          cwd: process.cwd(),
          restoreId: rp && rp.id ? rp.id : null,
          skipRestore: !!(rp && rp.id),
          conversationId: preConversationId,
          messages: preSess,
          todos: preTodos,
          ui: preUi,
        });
      } catch {}
    }, 0);
    setThinking(true); setThinkStart(Date.now());
    const sess = getSession();
    const turnId = (sess.turnCount || 0) + 1;
    const idx = messages().length;
    appendMessage({ role: "assistant", content: "", thinking: true, agentLabel: agentId || undefined, turnId });
    setThoughtClosed(new Set<number>());
    const t0 = Date.now();

    sess.setMode(inputMode());
    setSpeedStats({ live: { elapsedMs: 0, firstTokenMs: null, tokensPerSec: 0 }, last: sess.getSpeed().last });
    clearFileDiffs();
    let turnDiffs: any[] = [];
    let lastSpeedPush = 0;
    let contentAcc = "";
    let reasonAcc = "";
    let flushTimer: any = null;
    const parts: any[] = [];
    let lastToolPatch = 0;
    const subAcc: any = { agent: "", text: "", log: "", status: "" };

    function snapshotParts() {
      return parts.map(p => p.type === "reasoning"
        ? { ...p, thinkMs: Math.max(0, (p.lastAt || p.firstAt || 0) - (p.firstAt || 0)) }
        : p);
    }
    function ensureTextPart(txt: string) {
      if (!txt) return;
      if (!parts.some(p => p.type === "text")) parts.push({ type: "text", text: String(txt) });
    }
    function flushStream() {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      const patch: any = {};
      if (contentAcc) patch.content = contentAcc;
      if (reasonAcc) patch.thinkingContent = reasonAcc;
      if (parts.length) patch.parts = snapshotParts();
      if (subAcc.agent) patch.subagent = { agent: subAcc.agent, text: subAcc.text, log: subAcc.log, status: subAcc.status };
      if (Object.keys(patch).length) patchMessageAt(idx, patch);
    }
    const speedTimer = setInterval(() => {
      if (thinking()) setSpeedStats({ live: sess.getSpeed().live, last: sess.getSpeed().last });
    }, 1000);
    const offTodos: (() => void) | null = on("todos:changed", (list: any[]) => {
      patchMessageAt(idx, {
        todos: (Array.isArray(list) ? list : []).map((t: any) => ({
          done: t.status === "completed", inProgress: t.status === "in_progress",
          cancelled: t.status === "cancelled", text: String(t.content || ""),
        })),
      });
    });
    const sendOpts: any = {};
    if (agentId) sendOpts.agentId = agentId;
    if (atts.length) sendOpts.attachments = atts;
    const turnOpts = Object.keys(sendOpts).length ? sendOpts : undefined;

    try {
      sess.sendUserMessage(raw, {
        onDelta(txt: string) {
          contentAcc += txt;
          const last = parts[parts.length - 1];
          if (last && last.type === "text") last.text += txt;
          else parts.push({ type: "text", text: String(txt) });
          if (!flushTimer) flushTimer = setTimeout(flushStream, 100);
          const now = Date.now();
          if (now - lastSpeedPush > 500) {
            lastSpeedPush = now;
            setSpeedStats({ live: sess.getSpeed().live, last: sess.getSpeed().last });
          }
        },
        onReasoning(txt: string) {
          reasonAcc += txt;
          const last = parts[parts.length - 1];
          if (last && last.type === "reasoning") {
            last.text += txt;
            last.lastAt = Date.now();
          } else {
            const now = Date.now();
            parts.push({ type: "reasoning", text: String(txt), firstAt: now, lastAt: now });
          }
          if (!flushTimer) flushTimer = setTimeout(flushStream, 100);
        },
        onSubagent(ev: any) {
          if (!ev) return;
          try {
            const runId = ev.runId || subAcc.runId;
            if (ev.type === "start" && runId) {
              subAcc.runId = runId;
              startSubagent({ runId, agent: ev.agent || "", agentId: ev.id || "", prompt: String(ev.text || ""), sessionId: getSession()?.conversationId });
            } else if (runId) {
              if (ev.type === "delta" || ev.type === "reasoning") updateSubagent(runId, { contentAppend: String(ev.text || "") });
              else if (ev.type === "tool") updateSubagent(runId, { toolLogAppend: String(ev.text || "") });
              else if (ev.type === "done") {
                const wasInterrupted = !!ev.interrupted;
                const finished = endSubagent(runId, {
                  status: wasInterrupted ? "cancelled" : "done",
                  content: String(ev.text || ""),
                  interrupted: wasInterrupted,
                  durationMs: typeof ev.durationMs === "number" ? ev.durationMs : undefined,
                  tokensIn: typeof ev.tokensIn === "number" ? ev.tokensIn : undefined,
                  tokensOut: typeof ev.tokensOut === "number" ? ev.tokensOut : undefined,
                  costUsd: typeof ev.costUsd === "number" ? ev.costUsd : undefined,
                });
                if (finished) persistSubagent(finished);
              } else if (ev.type === "error") {
                const finished = endSubagent(runId, { status: "error", content: String(ev.text || ""), interrupted: false });
                if (finished) persistSubagent(finished);
              }
            }
          } catch {}
          if (ev.agent) subAcc.agent = ev.agent;
          if (ev.type === "delta" || ev.type === "reasoning") subAcc.text += String(ev.text || "");
          else if (ev.type === "tool") subAcc.log += (subAcc.log ? " · " : "") + String(ev.text || "");
          else if (ev.type === "status") subAcc.status = String(ev.text || "");
          if (!flushTimer) flushTimer = setTimeout(flushStream, 100);
        },
        onAutoCompact(res: any) {
          if (res?.compacted) {
            appendMessage(compactionMessage(res));
            refreshUsage();
          }
        },
        async onTool(name: string, inp: any, callId: string) {
          const pn = prettyToolName(name);
          const dsp = toolDisplay(pn);
          parts.push({ type: "tool", tool: { name: pn, icon: dsp.icon, pending: dsp.pending, label: dsp.label(inp || {}), status: "running", callId: callId || undefined } });
          if (Date.now() - lastToolPatch > 150) {
            lastToolPatch = Date.now();
            flushStream();
          } else if (!flushTimer) {
            flushTimer = setTimeout(flushStream, 100);
          }
          if (dsp.diffs === "file") {
            const fp = inp?.filePath;
            if (fp) snapshotBefore(fp);
          }
          if (dsp.diffs === "bash") await snapshotBashBefore(inp?.command, callId);
        },
        onPermissionRequest(name: string, command: string, label: string, options?: string[], permKey?: string) {
          return requestPermission(
            String(name), String(command || ""), String(label || ""),
            name === "ask", Array.isArray(options) ? options.map(String) : undefined,
            permKey ? String(permKey) : undefined
          );
        },
        onToolOutput(tc: any, chunk: string) {
          const cid = tc && tc.id;
          let pi = -1;
          for (let k = parts.length - 1; k >= 0; k--) {
            const pt = parts[k];
            if (pt.type !== "tool" || pt.tool.status !== "running") continue;
            if (cid) { if (pt.tool.callId && pt.tool.callId === cid) { pi = k; break; } continue; }
            if (!pt.tool.callId) { pi = k; break; }
          }
          if (pi >= 0) {
            let buf = (parts[pi].tool.liveOutput || "") + String(chunk || "");
            if (buf.length > 6000) buf = "… (stream truncated)\n" + buf.slice(-6000);
            parts[pi].tool.liveOutput = buf;
          }
          if (!flushTimer) flushTimer = setTimeout(flushStream, 100);
        },
        async onToolResult(name: string, out: any, inp: any, callId: string) {
          const pn = prettyToolName(name);
          let doneIdx = -1;
          for (let k = parts.length - 1; k >= 0; k--) {
            const pt = parts[k];
            if (pt.type === "tool" && pt.tool.name === pn && pt.tool.status === "running") {
              if (callId && pt.tool.callId && pt.tool.callId !== callId) continue;
              pt.tool.status = out?.error ? "error" : "done";
              delete pt.tool.liveOutput;
              doneIdx = k;
              break;
            }
          }
          if (doneIdx >= 0 && !out?.error && typeof out?.result === "string") {
            let resTxt = stripAnsi(out.result).trim();
            if (resTxt.length > 4000) resTxt = resTxt.slice(0, 4000) + "\n… (truncated)";
            if (resTxt) parts[doneIdx].tool.output = resTxt;
          }
          flushStream();
          let diffs2: any[] = [];
          const fp = inp?.filePath;
          const dsp = toolDisplay(pn);
          if (dsp.diffs === "file" && fp && !out?.error) {
            try {
              const d = snapshotAfter(fp);
              if (d.added || d.removed) diffs2.push(d);
            } catch {}
          }
          if (dsp.diffs === "bash") {
            if (out?.error) discardBashSnapshot(callId);
            else {
              try {
                const changed = await diffBashAfter(callId);
                diffs2 = diffs2.concat(changed.filter((d2: any) => !d2.isNew));
              } catch {}
            }
          }
          if (diffs2.length) {
            if (doneIdx >= 0) parts[doneIdx].tool.fileDiffs = diffs2.slice();
            const merged = turnDiffs.filter(x => !diffs2.some(y => y.abs === x.abs)).concat(diffs2);
            turnDiffs = merged;
            const cur = messages()[idx]?.fileDiffs || [];
            if (cur.length !== merged.length || cur.some((x: any, i: number) => x.abs !== merged[i].abs)) {
              patchMessageAt(idx, { fileDiffs: merged });
            }
          }
        },
        onModelSwitch(info: any) {
          appendMessage({ role: "system", content: "Model — tokens finished on " + info.from + ", auto-switched to " + info.to + " and retrying." });
          refreshProviderState();
        },
      }, turnOpts).then((resp: any) => {
        ensureTextPart(resp.content);
        flushStream();
        const isErr = resp.type === "error";
        if (resp.interrupted) {
          patchMessageAt(idx, { thinking: false, interrupted: true, thinkTime: Date.now() - t0, isError: false, parts: snapshotParts() });
          const keptChars = String(resp.content || "").length;
          let inProgress = null;
          const tdNow = sess.todos || [];
          for (const td of tdNow) { if (td.status === "in_progress") { inProgress = td; break; } }
          appendMessage({ role: "system", content: "Interrupted — kept " + keptChars + " chars of the partial response" + (inProgress ? " (in progress: " + inProgress.content + ")" : "") + ". Type \"continue\" to resume the task." });
        } else {
          patchMessageAt(idx, { content: resp.content || "(the model ended the turn without any text)", thinking: false, thinkTime: Date.now() - t0, isError: isErr, parts: snapshotParts() });
          const openTodos = resp.openTodos;
          if (!isErr && openTodos && openTodos.length) {
            const openNames: string[] = [];
            for (let oi = 0; oi < Math.min(openTodos.length, 8); oi++) openNames.push("- [" + openTodos[oi].status + "] " + openTodos[oi].content);
            appendMessage({ role: "system", content: "Stopped with " + openTodos.length + " todo(s) still open:\n" + openNames.join("\n") + (openTodos.length > 8 ? "\n- …" : "") + "\nSay \"continue\" to keep going." });
          }
        }
        if (!isErr && sess.mode === "plan") {
          let plannedSteps = 0;
          const planTodos = sess.todos || [];
          for (const td of planTodos) { if (td.status !== "completed" && td.status !== "cancelled") plannedSteps++; }
          appendMessage({ role: "system", content: "Plan complete — " + (plannedSteps ? plannedSteps + " step(s) planned. " : "") + "press Tab to switch to Build, then send \"go\" to execute." });
        }
        setSpeedStats({ live: null, last: sess.getSpeed().last });
      }).catch((e: any) => {
        ensureTextPart("Error: " + String(e?.message || e).slice(0, 500));
        flushStream();
        patchMessageAt(idx, { content: "Error: " + String(e?.message || e).slice(0, 500), thinking: false, isError: true, thinkTime: Date.now() - t0, parts: snapshotParts() });
      }).finally(() => {
        clearInterval(speedTimer);
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        if (offTodos) offTodos();
        scheduleSessionSave();
        if (subAcc.agent) patchMessageAt(idx, { subagent: { agent: subAcc.agent, text: subAcc.text, log: subAcc.log, status: subAcc.status, done: true } });
        setTimeout(() => {
          setThinking(false); setThinkStart(null); recomputeTodos(); refreshUsage();
          flushQueueSoon();
        }, 0);
      });
    } catch (e: any) {
      ensureTextPart("Error: " + String(e?.message || e).slice(0, 500));
      flushStream();
      patchMessageAt(idx, { content: "Error: " + String(e?.message || e).slice(0, 500), thinking: false, isError: true, thinkTime: Date.now() - t0 });
      clearInterval(speedTimer);
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (offTodos) offTodos();
      setTimeout(() => {
        setThinking(false); setThinkStart(null); recomputeTodos(); refreshUsage();
        flushQueueSoon();
      }, 0);
    }
  }

  function flushQueueSoon() {
    setTimeout(() => {
      if (thinking() || permission() || modal()) return;
      const next = dequeueDraft();
      if (next) submit(next.text, next.attachments);
    }, 60);
  }

  createEffect(() => {
    const v = input();
    const atts = attachments();
    if (!atts.some((a: any) => a && a.placeholder && !v.includes(a.placeholder))) return;
    setAttachments(atts.filter((a: any) => !a || !a.placeholder || v.includes(a.placeholder)));
  });

  function insertAttachmentToken(attachment: any) {
    const kind = attachment && attachment.kind === "image" ? "image" : "file";
    let placeholder = "";
    if (kind === "image") {
      const existing = attachments().filter((a: any) => a && a.kind === "image");
      let max = 0;
      for (const a of existing) {
        const m = String(a.placeholder || "").match(/\[ image (\d+) \]/);
        if (m) max = Math.max(max, Number(m[1]));
      }
      placeholder = "[ image " + (max + 1) + " ]";
    } else {
      const raw = String(attachment?.name || attachment?.path || "file").split(/[\\/]/).pop() || "file";
      const name = raw.replace(/[\[\]\r\n]/g, "").trim().slice(0, 64) || "file";
      const existing = attachments().filter((a: any) => a && a.kind !== "image");
      let max = 0;
      for (const a of existing) {
        const m = String(a.placeholder || "").match(/\[ file (\d+):/);
        if (m) max = Math.max(max, Number(m[1]));
      }
      placeholder = "[ file " + (max + 1) + ": " + name + " ]";
    }
    const att = {
      ...attachment,
      kind,
      id: String(attachment.id || attachment.path || kind) + "-" + (++imagePasteSeq),
      sourceId: attachment.id,
      placeholder,
    };
    const token = placeholder + " ";
    const v = input();
    const ss = selStart(), se = selEnd();
    const hasSel = ss >= 0 && se > ss;
    const p = Math.min(cursor(), v.length);
    const at = hasSel ? ss : p;
    const lead = at > 0 && !/\s/.test(v[at - 1]) ? " " : "";
    const insert = lead + token;
    const n = hasSel ? v.slice(0, ss) + insert + v.slice(se) : v.slice(0, p) + insert + v.slice(p);
    clearSelection();
    setDraft(n, at + insert.length);
    setPastedAt(0);
    updateAutocomplete(n);
    historyReset();
    addAttachments([att]);
    showToast("Attached " + placeholder, "ok");
  }

  async function pasteClipboardAttachment(opts: { quiet?: boolean } = {}) {
    if (clipboardPasteBusy || modal()) return;
    clipboardPasteBusy = true;
    const started = Date.now();
    try {
      const image = await readClipboardImageAttachment();
      if (image) {
        insertAttachmentToken(image);
        return;
      }
      if (process.platform !== "win32") return;
      // A normal text paste arrives as a bracketed paste event in the same
      // keystroke; only fall back to Explorer's FileDropList when it did not.
      await new Promise((r) => setTimeout(r, 120));
      if (lastTextPasteAt >= started) return;
      const files = await readClipboardFiles();
      if (files.length) {
        for (const file of files) insertAttachmentToken(file);
      } else if (lastTextPasteAt < started && !opts.quiet) {
        showToast("Could not read an image or file from the clipboard.", "info");
      }
    } finally {
      clipboardPasteBusy = false;
    }
  }

  function syncSessionForSave() {
    const sess = getSession();
    const uiMsgs = messages();
    const sessMsgs = sess.messages.slice();
    // A UI assistant row represents the WHOLE turn (thoughts + tools + final
    // reply), while the session stores one assistant row per model pass. Map
    // each UI row to the LAST assistant row with the same turnId; the old
    // reverse-order pairing attached a previous turn's parts to an earlier
    // tool-call row.
    const lastAssistantForTurn = new Map<number, number>();
    for (let i = 0; i < sessMsgs.length; i++) {
      const m = sessMsgs[i];
      if (m.role === "assistant" && typeof m.turnId === "number") lastAssistantForTurn.set(m.turnId, i);
    }
    for (const u of uiMsgs) {
      if (u.role !== "assistant" || typeof u.turnId !== "number") continue;
      const i = lastAssistantForTurn.get(u.turnId);
      if (i == null) continue;
      if (!(u.parts || u.thinkingContent || u.todos || u.fileDiffs || u.isError || u.interrupted)) continue;
      const cleanParts = Array.isArray(u.parts) ? u.parts.map((p: any) => {
        if (p.type === "tool" && p.tool && p.tool.liveOutput) {
          const t = Object.assign({}, p.tool);
          delete t.liveOutput;
          return Object.assign({}, p, { tool: t });
        }
        return p;
      }) : u.parts;
      sessMsgs[i] = {
        ...sessMsgs[i], parts: cleanParts, tools: u.tools, thinkingContent: u.thinkingContent,
        todos: u.todos, fileDiffs: u.fileDiffs, isError: u.isError,
        interrupted: u.interrupted, thinkTime: u.thinkTime,
      };
    }
    sess.messages = sessMsgs;
    return sess;
  }

  function pumpSessionSave() {
    if (sessionClosing || !sessionSaveQueued || sessionSaveInFlight) return;
    sessionSaveQueued = false;
    const append = sessionSaveAppend;
    sessionSaveAppend = true;
    const p = saveSessionAsync(syncSessionForSave(), { append }).catch(() => {});
    sessionSaveInFlight = p;
    p.finally(() => {
      if (sessionSaveInFlight === p) sessionSaveInFlight = null;
      if (sessionSaveQueued && !sessionClosing && !sessionSaveTimer) {
        sessionSaveTimer = setTimeout(() => { sessionSaveTimer = null; pumpSessionSave(); }, 0);
      }
    });
  }

  function scheduleSessionSave(append = true, delay = 350) {
    if (sessionClosing) return;
    sessionSaveAppend = sessionSaveQueued ? (sessionSaveAppend && append) : append;
    sessionSaveQueued = true;
    if (sessionSaveTimer) clearTimeout(sessionSaveTimer);
    sessionSaveTimer = setTimeout(() => { sessionSaveTimer = null; pumpSessionSave(); }, delay);
  }

  async function settleSessionSave() {
    if (sessionSaveTimer) { clearTimeout(sessionSaveTimer); sessionSaveTimer = null; }
    sessionSaveQueued = false;
    if (sessionSaveInFlight) { try { await sessionSaveInFlight; } catch {} }
    if (sessionSaveTimer) { clearTimeout(sessionSaveTimer); sessionSaveTimer = null; }
    sessionSaveQueued = false;
  }

  async function forkSession() {
    if (thinking()) { showToast("Wait for the current turn to finish before forking", "error"); return; }
    try {
      await settleSessionSave();
      if (thinking()) { showToast("Wait for the current turn to finish before forking", "error"); return; }
      const src = syncSessionForSave();
      if (!src.messages?.some((m: any) => m.role === "user" || m.role === "assistant")) {
        showToast("Nothing to fork yet", "info");
        return;
      }
      saveSession(src);
      const saved = saveSession({
        messages: src.messages.map((m: any) => ({ ...m })),
        config: src.config,
      });
      getSession().conversationId = saved.id;
      refreshProviderState();
      appendMessage({ role: "system", content: "Forked session: " + saved.id + ". The original is still saved." });
      showToast("Forked to " + saved.id, "ok");
    } catch (e: any) {
      scheduleSessionSave(true, 0);
      showToast("Fork failed: " + String(e?.message || e), "error");
    }
  }

  function compactionMessage(r: any) {
    const method = String(r?.method || "summary");
    const removed = Number(r?.removed || 0);
    const after = typeof r?.tokensAfter === "number" ? r.tokensAfter : null;
    const summary = typeof r?.summary === "string" && r.summary.trim() ? r.summary : null;
    return {
      role: "system",
      content: "Compacted (" + method + "): " + (summary ? "summarized" : "truncated") + " " + removed +
        " earlier messages" + (after != null ? "; ~" + after + " tokens remain." : "."),
      compaction: {
        method,
        removed,
        tokensBefore: typeof r?.tokensBefore === "number" ? r.tokensBefore : null,
        tokensAfter: after,
        summary,
      },
    };
  }

  function resumeSessionById(id: string) {
    const data = loadSession(id);
    if (!data) { showToast("Session not found: " + id, "error"); return; }
    if (!data.messages?.length) {
      showToast("Session is empty: " + (data.title || id), "error");
      return;
    }
    getSession().conversationId = id;
    const pendingParts: Record<string, any> = {};
    getSession().messages = data.messages.map((m: any) => {
      const clean: any = {
        role: m.role,
        content: m.content,
        toolCalls: m.toolCalls || m.tool_calls,
        toolCallId: m.toolCallId || m.tool_call_id,
        turnId: m.turnId,
      };
      if (m.reasoning) clean.reasoning = m.reasoning;
      if (Array.isArray(m.attachments) && m.attachments.length) clean.attachments = m.attachments;
      return clean;
    });
    setMessages(data.messages.map((m: any) => {
      if (m.role === "tool" && m.toolCallId && pendingParts[m.toolCallId]) {
        pendingParts[m.toolCallId].output = m.content;
        return null;
      }
      const out: any = { role: m.role, content: m.content, toolCalls: m.toolCalls, thinkTime: m.thinkTime, turnId: m.turnId };
      if (Array.isArray(m.attachments) && m.attachments.length) out.attachments = m.attachments;
      if (m.role === "assistant") {
        if (m.reasoning && !m.thinkingContent) out.thinkingContent = m.reasoning;
        if (Array.isArray(m.parts) && m.parts.length) {
          out.parts = m.parts;
        } else {
          const calls = Array.isArray(m.toolCalls) ? m.toolCalls : [];
          if (calls.length) {
            out.parts = calls.map((c: any) => {
              const pn = prettyToolName(c.name);
              const dsp = toolDisplay(pn);
              const tool: any = { name: pn, icon: dsp.icon, pending: dsp.pending, label: dsp.label(c.input || {}), status: "done" };
              if (c.id) pendingParts[c.id] = tool;
              return { type: "tool", tool };
            });
          }
        }
        out.todos = m.todos; out.fileDiffs = m.fileDiffs; out.isError = m.isError; out.interrupted = m.interrupted;
      }
      return out;
    }).filter((x: any) => x !== null));
    showToast("Resumed " + (data.title || id) + " (" + data.messages.length + " messages)", "ok");
    refreshUsage();
  }

  function checkpointUi(cp: any): any[] {
    if (Array.isArray(cp?.ui)) return cp.ui.slice();
    return (Array.isArray(cp?.messages) ? cp.messages : [])
      .filter((m: any) => m && (m.role === "user" || m.role === "assistant"))
      .map((m: any) => ({ role: m.role, content: m.content }));
  }

  function applyRewind(ref: string) {
    const sessNow = getSession();
    _undo.push({
      ui: messages().slice(),
      session: sessNow.messages.slice(),
      todos: (sessNow.todos || []).slice(),
      restoreId: _lastRestoreId || undefined,
    }, "before rewind");
    const res = rewindCheckpoint(ref, { cwd: process.cwd() });
    const cp: any = res.checkpoint;
    if (!res.ok) {
      showToast("Rewind failed: " + res.error, "error", 5000);
      appendMessage({ role: "system", content: "Rewind failed: " + res.error });
      return;
    }
    setMessages(checkpointUi(cp));
    const sess = getSession();
    sess.messages = (Array.isArray(cp.messages) ? cp.messages : []).slice();
    sess.todos = (Array.isArray(cp.todos) ? cp.todos : []).slice();
    if (cp.conversationId) sess.conversationId = cp.conversationId;
    if (cp.restoreId) _lastRestoreId = cp.restoreId;
    recomputeTodos();
    invalidateFilesCache();
    clearFileDiffs();
    scheduleSessionSave(false, 0);
    refreshUsage();
    let line = "Rewound to checkpoint " + cp.id + " (" + (cp.label || "no label") + ")";
    if (res.restore) line += " — restored " + res.restore.restored.length + " files" + (res.restore.deleted.length ? ", removed " + res.restore.deleted.length : "");
    line += "; " + sess.messages.length + " messages restored.";
    appendMessage({ role: "system", content: line });
    showToast("Rewound — files and conversation restored", "ok");
  }

  function processSlash(raw: string) {
    const parts = plugin.tokenizeCli(raw.slice(1));
    if (!parts.length) return;
    const cmd = parts[0].toLowerCase();
    const args = parts.slice(1).filter(a => !/^\[.*\]$/.test(a));

    try {
      const { expandCustomCommand } = require("../core/custom-commands.js");
      const expanded = expandCustomCommand(cmd, args.join(" "));
      if (expanded !== null) {
        setInput(""); setCursor(0);
        submit(expanded);
        return;
      }
    } catch {}

    const sess = getSession();
    const cfg = loadConfig();

    switch (cmd) {
      case "help": showHelpText(); return;
      case "agents": showAgentsText(); return;
      case "update": {
        if (thinking()) { showToast("Wait for the current turn to finish before checking for updates", "error"); return; }
        showToast("Checking npm and GitHub for updates...", "info", 2000);
        void checkForUpdate({ force: true, ignoreDisabled: true, github: true }).then((info: UpdateInfo | null) => {
          if (!info) { showToast("loomcode " + VERSION + " is up to date", "ok", 4000); return; }
          openModal({ type: "update", ...info });
        }).catch(() => showToast("Update check failed", "error", 4000));
        return;
      }
      case "review": {
        if (thinking()) { showToast("Wait for the current turn to finish before starting a review", "error"); return; }
        const { buildReviewPrompt } = require("../core/review-command.js");
        const target = args.join(" ").trim();
        appendMessage({ role: "user", content: raw });
        runPrompt(buildReviewPrompt(target), true, "reviewer");
        return;
      }
      case "github": {
        const gh = require("../core/github-workflows.js");
        if (!args.length || args[0] === "help" || args[0] === "--help" || args[0] === "-h") {
          appendMessage({ role: "system", content: gh.githubHelp() });
          return;
        }
        if (thinking()) { showToast("Wait for the current turn to finish before starting a GitHub workflow", "error"); return; }
        showToast("Preparing GitHub workflow…", "info", 2500);
        setTimeout(() => {
          try {
            const wf = gh.runGithubWorkflow(args, { cwd: process.cwd(), prepareBranch: args[0].toLowerCase() === "issue" });
            if (!wf.ok) {
              showToast("GitHub workflow failed: " + String(wf.error || "").slice(0, 100), "error", 5000);
              appendMessage({ role: "system", content: "GitHub workflow failed: " + wf.error });
              return;
            }
            if (wf.branch) appendMessage({ role: "system", content: "GitHub workflow: " + wf.title + "\nBranch: " + wf.branch });
            appendMessage({ role: "user", content: raw });
            runPrompt(wf.prompt || "", true, wf.agent);
          } catch (e: any) {
            showToast("GitHub workflow failed: " + String(e?.message || e).slice(0, 100), "error", 5000);
            appendMessage({ role: "system", content: "GitHub workflow failed: " + String(e?.message || e) });
          }
        }, 0);
        return;
      }
      case "security": {
        if (thinking()) { showToast("Wait for the current turn to finish before starting a security audit", "error"); return; }
        const { buildSecurityPrompt } = require("../core/security-command.js");
        const target = args.join(" ").trim();
        appendMessage({ role: "user", content: raw });
        runPrompt(buildSecurityPrompt(target), true, "security");
        return;
      }
      case "subagents": loadSubagentHistory({ limit: 200 }); openModal({ type: "subagents" }); return;
      case "editor": appendMessage({ role: "system", content: plugin.editorCmd() }); return;
      case "context": {
        const msgs = getSession().messages || [];
        const est = (s: any) => Math.ceil(String(s == null ? "" : (typeof s === "object" ? JSON.stringify(s) : s)).length / 4);
        let sys = 0, user = 0, asst = 0, tool = 0, schemas = 0;
        try { sys += est(getSession().systemPrompt); } catch {}
        try { schemas += est(getSession()._agentBlock) + est(getSession()._resolvedPrimary) + est(getSession()._resolvedSandbox) + Math.ceil((getSession()._toolSchemaChars || 0) / 4); } catch {}
        for (const m of msgs) {
          const t = est(m.content) + est(m.toolCalls);
          if (m.role === "user") user += t;
          else if (m.role === "assistant") asst += t;
          else if (m.role === "tool") tool += t;
          else sys += t;
        }
        const total = sys + user + asst + tool + schemas;
        let winLine = "";
        let autoLine = "";
        try {
          const ce = getSession().contextEstimate();
          winLine = ce.active
            ? "Window:  ~" + ce.tokens.toLocaleString() + " / " + ce.window.toLocaleString() + " tokens (" + ce.pct + "% used)"
            : "Window:  no messages yet (fixed system/tool prompt ~" + ce.totalTokens.toLocaleString() + " tokens; gauge starts at 0)";
          const threshold = Math.round((getSession().config.compactThreshold ?? 0.75) * 100);
          autoLine = "Auto-compact at: " + threshold + "% of the window";
        } catch {}
        appendMessage({ role: "system", content: [
          "=== Context (~tokens, chars/4 estimate) ===",
          "System+memory: " + sys,
          "User messages: " + user,
          "Assistant:     " + asst,
          "Tool results:  " + tool,
          "Schemas+turn:  " + schemas,
          "TOTAL:         " + total + "  (" + msgs.length + " messages)",
          winLine,
          autoLine,
          "", "Tip: /compact frees context when this grows large.",
        ].join("\n") });
        return;
      }
      case "compact": {
        appendMessage({ role: "system", content: "Compacting…" });
        const compactIdx = messages().length - 1;
        getSession().compact({
          onCompact: (r: any) => {
            patchMessageAt(compactIdx, compactionMessage(r));
            refreshUsage();
          },
        }).then((r: any) => {
          if (!r.compacted) {
            patchMessageAt(compactIdx, {
              role: "system",
              content: r.reason === "conversation too short"
                ? "Nothing to compact — the conversation is still short."
                : "Compaction failed — try again.",
            });
          }
          refreshUsage();
          scheduleSessionSave(false, 0);
        }).catch((e: any) => patchMessageAt(compactIdx, {
          role: "system",
          content: "Compaction failed: " + String(e?.message || e),
        }));
        return;
      }
      case "think": {
        const lvl = String(args[0] || "").toLowerCase();
        if (!["off", "low", "medium", "high"].includes(lvl)) { showToast("Usage: /think off|low|medium|high", "error"); return; }
        saveConfig(Object.assign({}, loadConfig(), { thinkLevel: lvl }));
        getSession().refresh();
        showToast("Thinking: " + lvl, "ok");
        return;
      }
      case "effort": {
        const active = sess.provider?.active?.name || cfg.provider || "";
        const model = sess.config?.model?.[active] || cfg.model?.[active] || "";
        if (!getEffortLevels(active, model).length) {
          showToast("Effort is not supported for this model", "error");
          return;
        }
        if (!args.length) { openEffortPicker(active, model); return; }
        const raw = String(args[0] || "").trim().toLowerCase();
        const lvl = raw === "extra-high" || raw === "extra_high" ? "xhigh" : raw;
        if (!isEffortLevel(lvl)) {
          showToast("Usage: /effort default|low|medium|high|xhigh|max|ultra", "error");
          return;
        }
        const c = loadConfig();
        c.effortLevel = lvl;
        saveConfig(c);
        sess.refresh();
        refreshProviderState();
        const r = resolveEffort(active, model, lvl);
        showToast(
          "Effort: " + effortLevelLabel(lvl) + (r.requested !== r.effective ? " (effective: " + effortLevelLabel(r.effective) + ")" : ""),
          "ok",
        );
        return;
      }
      case "approve": {
        if (inputMode() !== "plan") { showToast("/approve only applies in Plan mode", "error"); return; }
        let plan = "";
        const ms2 = messages();
        for (let i = ms2.length - 1; i >= 0; i--) {
          const m: any = ms2[i];
          if (m.role === "assistant" && String(m.content || "").includes("## Plan")) { plan = String(m.content); break; }
        }
        openModal({
          type: "select", title: "Approve plan & switch to Build?", searchable: false,
          options: [{ label: "Approve — execute in Build", value: "go" }, { label: "Stay in Plan", value: "stay" }],
          onPick(v: string) {
            closeModal();
            if (v !== "go") return;
            setInputMode("build");
            getSession().setMode("build");
            appendMessage({ role: "system", content: "Plan approved — switched to Build." });
            submit(plan ? "Execute this plan:\n\n" + plan : "Proceed with the approved plan.");
          },
        });
        return;
      }
      case "tasks": {
        const bt = require("../core/background-tasks.js");
        const rows = bt.listBackgroundTasks();
        appendMessage({ role: "system", content: rows.length
          ? "=== Background tasks ===\n" + rows.map((t: any) => `${t.status === "running" ? "[>]" : t.status === "done" ? "[x]" : "[-]"} ${t.id}  ${t.command.slice(0, 50)}\n    ${t.status}${t.exitCode != null ? " exit=" + t.exitCode : ""} · ${(t.output.match(/\n/g) || []).length} lines`).join("\n")
          : "No background tasks. Start one: ask the agent to run bash with background:true." });
        return;
      }
      case "index": {
        appendMessage({ role: "system", content: plugin.indexCmd(args) });
        return;
      }
      case "lsp": {
        Promise.resolve(plugin.lspCmd(args)).then((out: any) => {
          appendMessage({ role: "system", content: String(out || "") });
          if (args[0] === "rename" && !args.includes("--dry-run")) invalidateFilesCache();
        }).catch((e: any) => {
          appendMessage({ role: "system", content: "LSP command failed: " + String(e?.message || e) });
        });
        return;
      }
      case "checkpoint": {
        const label = args.join(" ").trim() || "manual checkpoint";
        const sessCp = getSession();
        const pre = {
          label,
          cwd: process.cwd(),
          conversationId: sessCp.conversationId || null,
          messages: sessCp.messages || [],
          todos: sessCp.todos || [],
          ui: messages().slice(),
        };
        try {
          const cp = createCheckpoint(pre);
          appendMessage({ role: "system", content: "Checkpoint saved: " + cp.id + " — " + label + (cp.restoreId ? "" : " (conversation only)") });
        } catch (e: any) {
          showToast("Checkpoint failed: " + String(e?.message || e), "error");
        }
        return;
      }
      case "checkpoints": {
        const list = listCheckpoints(process.cwd());
        if (!list.length) {
          appendMessage({ role: "system", content: "No checkpoints yet. One is saved automatically before every prompt; /checkpoint adds one manually." });
          return;
        }
        const lines = list.map((cp: any, i: number) => {
          const when = new Date(cp.at).toLocaleString();
          const kind = cp.restoreId ? "files+chat" : "chat";
          return "  " + (i + 1) + ". " + cp.id + "  " + when + "  [" + kind + "]  " + (cp.label || "(no label)");
        });
        appendMessage({ role: "system", content: "Checkpoints (newest first):\n" + lines.join("\n") + "\nUse /rewind <number|id|last> to restore files and conversation." });
        return;
      }
      case "rewind": {
        if (args.length) {
          applyRewind(args[0]);
          return;
        }
        let cps: any[] = [];
        try { cps = listCheckpoints(process.cwd()) || []; } catch {}
        if (cps.length) {
          openModal({
            type: "select", title: "Rewind files + conversation", searchable: false,
            options: cps.slice(0, 12).map((p: any) => ({
              label: p.label || p.id,
              sub: new Date(p.at).toLocaleString() + " — " + (p.messages || []).length + " msgs" + (p.restoreId ? " + files" : ""),
              value: p.id,
            })),
            onPick(id: string) {
              closeModal();
              applyRewind(id);
            },
          });
          return;
        }
        let pts: any[] = [];
        try { pts = listRestorePoints() || []; } catch {}
        if (!pts.length) { showToast("No checkpoints or restore points yet", "error"); return; }
        openModal({
          type: "select", title: "Rewind files to restore point", searchable: false,
          options: pts.slice(0, 12).map((p: any) => ({ label: p.label || p.id, sub: new Date(p.at || Date.now()).toLocaleString(), value: p.id })),
          onPick(id: string) {
            closeModal();
            const r = restoreTo(id);
            if (r && r.ok) { invalidateFilesCache(); clearFileDiffs(); }
            showToast(r && r.ok ? "Files rewound to " + id : "Restore failed", r && r.ok ? "ok" : "error");
          },
        });
        return;
      }
      case "share": {
        try {
          const fsx = require("fs"); const pathx = require("path");
          const dir = pathx.join(process.cwd(), ".loom", "shares");
          fsx.mkdirSync(dir, { recursive: true });
          const esc = (s: string) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
          const body = messages().map((m: any) => `<div class="m ${esc(m.role)}"><b>${esc(m.role)}</b><pre>${esc(String(m.content ?? ""))}</pre></div>`).join("\n");
          const html = `<!doctype html><meta charset="utf-8"><title>Loom session</title><style>body{background:#0b0d10;color:#d7dee6;font-family:ui-monospace,monospace;max-width:900px;margin:2rem auto;padding:0 1rem}.m{border-left:3px solid #2b333d;padding:.25rem .75rem;margin:.6rem 0}.m.user{border-color:#6fd3b6}.m.assistant{border-color:#e5b567}.m.system{color:#61707d}pre{white-space:pre-wrap;font-family:inherit;margin:.2rem 0}</style><h1>Loom Code session</h1>${body}`;
          const f = pathx.join(dir, (sessionId() || "session") + ".html");
          fsx.writeFileSync(f, html);
          showToast("Shared: " + f, "ok", 6000);
        } catch (e: any) { showToast("Share failed: " + String(e?.message || e), "error"); }
        return;
      }
      case "export": {
        try {
          const fsx = require("fs"); const pathx = require("path");
          const dir = pathx.join(process.cwd(), ".loom", "exports");
          fsx.mkdirSync(dir, { recursive: true });
          const lines: string[] = [];
          lines.push("# Loom Code session", "");
          lines.push("- Date: " + new Date().toISOString().slice(0, 19).replace("T", " "));
          lines.push("- Model: " + providerName() + " / " + modelName());
          lines.push("- Messages: " + messages().length, "");
          for (const m of messages()) {
            const who = m.role === "user" ? "User" : m.role === "assistant" ? "Assistant" : "System";
            lines.push("## " + who, "");
            const text = String(m.content ?? "").trim();
            if (text) { lines.push(text, ""); }
            if (Array.isArray(m.parts)) {
              for (const p of m.parts) {
                if (p.type === "tool" && p.tool) {
                  const t = p.tool;
                  let row = "- tool `" + t.name + "` " + (t.status || "");
                  const out = String(t.output || "").trim();
                  if (out) row += ": " + out.replace(/\s+/g, " ").slice(0, 300);
                  lines.push(row);
                } else if (p.type === "text" && String(p.text || "").trim()) {
                  lines.push(String(p.text).trim(), "");
                }
              }
            }
            if (m.isError) lines.push("**(turn ended with an error)**", "");
            lines.push("---", "");
          }
          const f = pathx.join(dir, (sessionId() || "session") + ".md");
          fsx.writeFileSync(f, lines.join("\n"));
          showToast("Exported: " + f, "ok", 6000);
        } catch (e: any) { showToast("Export failed: " + String(e?.message || e), "error"); }
        return;
      }
      case "worktree": {
        const name = String(args[0] || "").replace(/[^\w-]/g, "");
        if (!name) { showToast("Usage: /worktree <name>", "error"); return; }
        const out2 = runShell(`git worktree add ../loom-${name} -b wt/${name}`);
        showToast(out2.toLowerCase().includes("fatal") ? "Worktree failed — see chat" : "Worktree ../loom-" + name + " ready (branch wt/" + name + ")", out2.toLowerCase().includes("fatal") ? "error" : "ok", 6000);
        appendMessage({ role: "system", content: out2.slice(0, 1500) });
        return;
      }
      case "style": {
        const text = args.join(" ").trim();
        const presets: Record<string, string> = { concise: "Reply in at most 2 sentences. No summaries of obvious steps.", explain: "Explain key decisions briefly after acting; teach the why." };
        const val = text ? (presets[text.toLowerCase()] || text) : "";
        saveConfig(Object.assign({}, loadConfig(), { outputStyle: val }));
        getSession().refresh();
        showToast(val ? "Output style set" : "Output style cleared", "ok");
        return;
      }
      case "remember": {
        const fact = args.join(" ").trim();
        if (!fact) { showToast("Usage: /remember <fact>", "error"); return; }
        try {
          const mem = require("../core/memory.js");
          const ok2 = mem.appendMemory(fact, "project");
          showToast(ok2 ? "Remembered → LOOM.md" : "Could not write LOOM.md", ok2 ? "ok" : "error");
        } catch { showToast("Could not write LOOM.md", "error"); }
        return;
      }
      case "vim": {
        const on2 = toggleVim();
        showToast("Vim mode: " + (on2 ? "on — Esc toggles NORMAL" : "off"), "ok");
        return;
      }
      case "build": case "plan": case "chat": {
        const modeInfo: Record<string, string> = {
          build: "Build — all tools enabled",
          plan: "Plan — read-only, no file changes",
          chat: "Chat — conversation only, no tools",
        };
        setInputMode(cmd as any);
        sess.setMode(cmd);
        showToast("Mode: " + modeInfo[cmd] + ". Press Tab to cycle.");
        return;
      }
      case "models": openModelPicker(); return;
      case "connect": {
        const pv = args[0]?.toLowerCase();
        if (!pv) { openModal({ type: "provider" }); return; }
        if (!PROVIDERS[pv]) { showToast("Unknown provider: " + pv + ". Try /connect to pick.", "error"); return; }
        const modelId = cfg.model?.[pv] || PROVIDERS[pv]?.models?.[0]?.id;
        if (modelId) sess.setModel(pv, modelId);
        else { cfg.provider = pv; saveConfig(cfg); }
        refreshProviderState();
        showToast("Provider: " + (PROVIDER_LABELS[pv] || pv), "ok");
        if (pv !== "local" && !isCustomProvider(pv)) openKeyModal(pv);
        return;
      }
      case "key": openKeyModal(cfg.provider); return;
      case "baseurl": openBaseUrlEditor(args[0] || cfg.provider); return;
      case "model": {
        if (args.length) {
          sess.setModel(cfg.provider, args[0]);
          refreshProviderState();
          showToast("Model: " + args[0], "ok");
        } else openModelPicker();
        return;
      }
      case "providers": showProvidersText(); return;
      case "status": {
        const keySet = hasApiKey(cfg.provider);
        appendMessage({ role: "system", content: "Provider: " + cfg.provider + "\nModel: " + (cfg.model?.[cfg.provider] || "default") + "\nCredential: " + (keySet ? "configured" : "NOT SET") });
        return;
      }
      case "doctor": {
        const bunVer = (process.versions as any).bun;
        let skillCount = 0;
        try { skillCount = listSkills().length; } catch {}
        const configFile = path.join(process.env.LOOM_CONFIG_DIR || path.join(os.homedir(), ".loom"), "config.json");
        const projectMemory = path.join(process.cwd(), "LOOM.md");
        appendMessage({ role: "system", content: [
          "=== Loom Code Diagnostics ===",
          "Version: " + VERSION,
          "Runtime: " + (bunVer ? "Bun " + bunVer + " · Node " + process.version : "Node " + process.version),
          "Platform: " + os.platform() + " " + os.arch(),
          "CWD: " + process.cwd(),
          "Config: " + configFile + (fs.existsSync(configFile) ? "" : " (missing)"),
          "Provider: " + cfg.provider,
          "Model: " + (cfg.model?.[cfg.provider] || "default"),
          "Credential: " + (hasApiKey(cfg.provider) ? "configured" : "NOT SET"),
          "API keys: " + (Object.keys(cfg.apiKeys || {}).join(", ") || "none"),
          "Project: " + (fs.existsSync(path.join(process.cwd(), ".git")) ? "git" : "no git") + " · LOOM.md " + (fs.existsSync(projectMemory) ? "yes" : "no"),
          "Skills: " + skillCount,
          "Attachments: " + attachments().length + "/" + MAX_ATTACHMENTS,
          "Session: " + (sessionId() || "unsaved"),
        ].join("\n") });
        return;
      }
      case "memory": {
        appendMessage({ role: "system", content: [
          path.join(process.cwd(), "LOOM.md"),
          path.join(os.homedir(), ".loom", "LOOM.md"),
        ].map(l => (fs.existsSync(l) ? "+" : "-") + " " + l).join("\n") });
        appendMessage({ role: "system", content: plugin.editorCmd() });
        return;
      }
      case "graph": openGraphModal(); return;
      case "permissions": {
        const sub = String(args[0] || "").toLowerCase();
        const { profilesText } = require("../core/permissions.js");
        const perms = sess.permissions;
        if (sub === "auto") {
          const next = !perms.auto;
          perms.setAuto(next);
          setSessionAuto(next);
          showToast("Auto-approve permissions: " + (next ? "ON" : "OFF") + (next ? " (asks are auto-approved, denies still block)" : ""), next ? "ok" : "info");
          return;
        }
        if (sub === "reset") {
          const rules = perms.sessionRules;
          for (const rk of Array.from(rules.keys())) perms.clearRule(rk as string);
          showToast("Permission rules cleared.", "ok");
          return;
        }
        if (sub === "profile") {
          const name = args[1];
          if (!name) {
            appendMessage({ role: "system", content: profilesText(perms.getProfile()) });
            return;
          }
          const res = sess.setPermissionProfile(name);
          if (!res.ok) { showToast(String(res.error || "Unknown permission profile"), "error"); return; }
          const line = res.changed
            ? "Permission profile: " + res.previous + " -> " + res.profile
            : "Permission profile: " + res.profile + " (unchanged)";
          appendMessage({ role: "system", content: line + (res.persisted ? "" : "\nWarning: could not save permissionProfile to config; active for this session.") });
          showToast("Permission profile: " + res.profile, "ok");
          return;
        }
        if (sub && sub !== "status" && sub !== "help") {
          showToast("Usage: /permissions [status | profile <name> | auto | reset]", "error");
          return;
        }
        const rules = perms.sessionRules;
        const lines: string[] = [];
        rules.forEach((v: string, k: string) => {
          const i = k.indexOf("|");
          lines.push("  " + (i > 0 ? "[" + k.slice(0, i) + "] " + k.slice(i + 1) : "legacy " + k) + "  ->  " + v);
        });
        if (!lines.length) lines.push("  (no saved rules)");
        appendMessage({ role: "system", content:
          "Permission profile: " + perms.getProfile() + "\n" +
          "Auto-approve: " + (perms.auto ? "ON" : "OFF") + "\n" +
          "Audit log: " + (sess.auditEnabled() ? "ON" : "OFF") + "\n\n" +
          profilesText(perms.getProfile()) + "\n\n" +
          "Saved permission rules (set via \"Always allow\" / \"Always deny\" in the popup):\n" + lines.join("\n") + "\n" +
          "Use /permissions profile <name>, /permissions auto, or /permissions reset." });
        return;
      }
      case "audit": {
        const audit = require("../core/audit-log.js");
        const cwd = sess.cwd || process.cwd();
        const sub = String(args[0] || "").toLowerCase();
        const help = () => audit.auditHelp(sess.auditEnabled(), audit.auditFile({ cwd }));
        if (!sub || sub === "status" || sub === "help") {
          appendMessage({ role: "system", content: help() });
          if (sub !== "help") {
            const recent = audit.readAudit({ cwd, limit: 10 });
            if (recent.length) appendMessage({ role: "system", content: "Recent audit entries:\n" + audit.formatAudit(recent) });
          }
          return;
        }
        if (sub === "tail") {
          const rawN = args[1] === undefined ? 20 : parseInt(args[1], 10);
          if (!Number.isFinite(rawN) || rawN <= 0) { showToast("Usage: /audit tail [n] (default 20, max 200)", "error"); return; }
          const n = Math.min(rawN, 200);
          const entries = audit.readAudit({ cwd, limit: n });
          appendMessage({ role: "system", content: entries.length ? audit.formatAudit(entries) : "No audit entries yet." });
          return;
        }
        if (sub === "on" || sub === "off") {
          const res = sess.setAuditEnabled(sub === "on");
          appendMessage({ role: "system", content: "Audit logging: " + (res.enabled ? "ON" : "OFF") + (res.persisted ? "" : "\nWarning: could not save auditLog to config; active for this session.") });
          showToast("Audit logging: " + (res.enabled ? "ON" : "OFF"), "ok");
          return;
        }
        if (sub === "clear") {
          const res = audit.clearAudit({ cwd });
          appendMessage({ role: "system", content: res.cleared ? "Audit log cleared: " + res.file : "No audit log to clear." });
          showToast(res.cleared ? "Audit log cleared" : "No audit log to clear", res.cleared ? "ok" : "info");
          return;
        }
        if (sub === "export") {
          const res = audit.exportAudit({ cwd, out: args[1] });
          if (res.error) { showToast("Audit export failed: " + res.error, "error"); appendMessage({ role: "system", content: "Audit export failed: " + res.error }); return; }
          appendMessage({ role: "system", content: "Exported " + res.exported + " audit entr" + (res.exported === 1 ? "y" : "ies") + " to " + res.file });
          showToast("Audit log exported", "ok");
          return;
        }
        showToast("Usage: /audit [status | tail [n] | on | off | clear | export [path]]", "error");
        return;
      }
      case "budget": {
        const { LEVELS, pickModel, describeLevel } = require("../core/model-router.js");
        const { budgetStatus, setMonthlyBudget, setDailyAlert, dayStatus, requestOverride, formatUsd } = require("../core/usage.js");
        const cur = cfg.budgetLevel || "auto";
        const arg = args[0]?.toLowerCase();
        if (arg === "override") {
          requestOverride();
          showToast("Budget override set — exactly one paid turn will go through despite the cap.", "ok");
          refreshUsage();
          return;
        }
        if (arg === "daily") {
          const num = args[1] === undefined ? NaN : parseFloat(args[1].replace(/^[$]/, ""));
          if (!Number.isNaN(num)) {
            setDailyAlert(num);
            showToast("Daily spend alert: " + formatUsd(num) + " / day (0 disables)", "ok");
            refreshUsage();
            return;
          }
          const day = dayStatus();
          showToast("Daily spend today: " + formatUsd(day.dayCostUsd) + (day.alertUsd > 0 ? " (alert at " + formatUsd(day.alertUsd) + ")" : " (no alert set)") + " — set one: /budget daily 3", "ok");
          return;
        }
        const num = arg === undefined ? NaN : parseFloat(arg.replace(/^[$]/, ""));
        if (!Number.isNaN(num)) {
          setMonthlyBudget(num);
          showToast("Monthly budget: " + formatUsd(num), "ok");
          refreshUsage();
          return;
        }
        if (!arg) {
          const info = describeLevel(cur);
          const spend = budgetStatus();
          const day = dayStatus();
          const picked = info.picked ? info.picked.provider + " / " + info.picked.model : "(none available)";
          const dayLine = "Day:      " + formatUsd(day.dayCostUsd) + (day.alertUsd > 0 ? " today (alert at " + formatUsd(day.alertUsd) + ")" : " today") + (day.alert ? "  daily alert reached" : "");
          appendMessage({ role: "system", content:
            "=== Budget ===\n" +
            "Level:    " + cur + (cur === "auto" ? "  (explicit picks, no routing)" : "  (auto-routed per turn)") + "\n" +
            "Would pick: " + picked + (info.freeAvailable ? "" : "  — no free models reachable") + "\n" +
            "Spend:    " + formatUsd(spend.monthCostUsd) + " of " + formatUsd(spend.budgetUsd) + " this month (" + Math.round(spend.pct) + "%)" + (spend.over ? "  cap reached — paid turns blocked" : "") + "\n" +
            dayLine + "\n" +
            "Levels:  free (only $0 models)  cheap (free + low-cost)  best (frontier)  auto (default)\n" +
            "Try: /budget free  — every turn stays free, paid models are blocked.  /budget 50 — set the monthly cap.  /budget override — one paid turn past the cap.  /budget daily 3 — alert when a day spends $3." });
          return;
        }
        if (!LEVELS.includes(arg)) { showToast("Budget: free, cheap, best, auto — or a dollar cap, e.g. /budget 50", "error"); return; }
        cfg.budgetLevel = arg; saveConfig(cfg); sess.config = cfg; refreshProviderState();
        if (arg === "free") {
          const info = describeLevel("free");
          if (!info.picked) showToast("Budget: free — but NO free model reachable yet. Run /connect for a free provider.", "error");
          else showToast("Budget: free — every turn now routes to " + info.picked.provider + " / " + info.picked.model, "ok");
        } else {
          showToast("Budget: " + arg, "ok");
        }
        return;
      }
      case "new": case "clear": {
        const msgCount = messages().length;
        openModal({
          type: "select", title: "Clear session?", searchable: false,
          options: [
            { label: "Keep it", sub: "esc / enter to keep", value: "keep" },
            { label: "Clear session (" + msgCount + " messages)", sub: "irreversible", value: "clear" },
          ],
          onPick(val: any) {
            closeModal();
            if (val !== "clear") { showToast("Session kept.", "info"); return; }
            sess.reset(); setMessages([]); clearAttachments(); showToast("Session cleared.", "ok"); refreshUsage();
          },
        });
        return;
      }
      case "restore": {
        const points = listRestorePoints();
        if (!points.length) { showToast("No restore points yet. A point is saved automatically before every prompt."); return; }
        openModal({
          type: "select", title: "Restore Point",
          options: points.map(p => {
            const t = new Date(p.at);
            const pad = (n: number) => String(n).padStart(2, "0");
            const when = pad(t.getMonth() + 1) + "-" + pad(t.getDate()) + " " + pad(t.getHours()) + ":" + pad(t.getMinutes());
            return { label: (p.label ? p.label : "(no prompt)"), sub: when + " — " + Object.keys(p.files).length + " files", value: p.id };
          }),
          onPick(id: string) {
            const r = restoreTo(id);
            closeModal();
            if (!r.ok) { showToast("Restore failed: " + r.error, "error"); return; }
            let line = "Restored to earlier state: " + r.restored.length + " files written back";
            if (r.deleted.length) line += ", " + r.deleted.length + " files removed";
            if (r.errors.length) line += "\nErrors: " + r.errors.join("; ").slice(0, 300);
            appendMessage({ role: "system", content: line });
            invalidateFilesCache();
            clearFileDiffs();
          },
        });
        return;
      }
      case "undo": {
        if (!_undo.canUndo()) { showToast("Nothing to undo.", "info"); return; }
        const curSnap = {
          ui: messages().slice(),
          session: getSession().messages.slice(),
          todos: (getSession().todos || []).slice(),
          restoreId: _lastRestoreId || undefined,
        };
        const target = _undo.undo(curSnap);
        if (!target) { showToast("Nothing to undo.", "info"); return; }
        setMessages(target.ui || []);
        getSession().messages = (target.session || []).slice();
        getSession().todos = (target.todos || []).slice();
        let undoLine = "Undone — transcript restored" + (target.label ? " to before: " + target.label.slice(0, 60) : "") + ".";
        if (target.restoreId) {
          _lastRestoreId = target.restoreId;
          undoLine += "\nAlso rewind the working tree to match? Run /undo-files to restore files from the same point.";
        }
        appendMessage({ role: "system", content: undoLine });
        scheduleSessionSave(false, 0);
        refreshUsage();
        return;
      }
      case "redo": {
        if (!_undo.canRedo()) { showToast("Nothing to redo.", "info"); return; }
        const curSnap2 = {
          ui: messages().slice(),
          session: getSession().messages.slice(),
          todos: (getSession().todos || []).slice(),
          restoreId: _lastRestoreId || undefined,
        };
        const target2 = _undo.redo(curSnap2);
        if (!target2) { showToast("Nothing to redo.", "info"); return; }
        setMessages(target2.ui || []);
        getSession().messages = (target2.session || []).slice();
        getSession().todos = (target2.todos || []).slice();
        if (target2.restoreId) _lastRestoreId = target2.restoreId;
        appendMessage({ role: "system", content: "Redone — transcript restored" + (target2.label ? " to: " + target2.label.slice(0, 60) : "") + "." });
        scheduleSessionSave(false, 0);
        refreshUsage();
        return;
      }
      case "undo-files": {
        if (!_lastRestoreId) { showToast("No file restore point bound to the last undo.", "error"); return; }
        const rr = restoreTo(_lastRestoreId);
        if (!rr.ok) { showToast("File restore failed: " + rr.error, "error"); return; }
        appendMessage({ role: "system", content: "Working tree rewound — " + rr.restored.length + " files restored, " + rr.deleted.length + " removed." });
        invalidateFilesCache();
        clearFileDiffs();
        return;
      }
      case "usage": {
        refreshUsage();
        const { formatTokens, formatUsd, getUsage } = require("../core/usage.js");
        const u = getUsage();
        const meta = modelMeta();
        const sess2 = getSession();
        const ce = sess2.contextEstimate();
        const budgetPct = u.budgetUsd ? Math.round((u.month.costUsd / u.budgetUsd) * 100) : 0;
        const priceLine = meta ? " ($" + (meta.priceIn || 0) + "/$" + (meta.priceOut || 0) + " per 1M in/out)" : "";
        appendMessage({ role: "system", content:
          "=== Usage ===\n" +
          "Model:    " + providerName() + " / " + modelName() + priceLine + "\n" +
          "Session:  " + formatTokens(sess2.tokensUsed) + " tokens (" + formatTokens(sess2.tokensIn) + " in / " + formatTokens(sess2.tokensOut) + " out)  ·  " + formatUsd(sess2.sessionCost) + "\n" +
          "Context:  ~" + formatTokens(ce.tokens) + " / " + formatTokens(ce.window) + " tokens (" + ce.pct + "% used)\n" +
          "Lifetime: " + formatTokens(u.totalTokens) + " tokens · " + formatUsd(u.totals.costUsd) + "\n" +
          "Month " + u.monthKey + ": " + formatTokens(u.monthTokens) + " tokens · " + formatUsd(u.month.costUsd) + "  ·  " + budgetPct + "% of " + formatUsd(u.budgetUsd) + " budget" });
        return;
      }
      case "skills": {
        const sub = args[0];
        if (sub === "install") {
          appendMessage({ role: "system", content: plugin.installSkillCmd(args.slice(1)) });
          sess.systemPrompt = sess.buildSystemPrompt();
          return;
        }
        if (sub === "remove") {
          appendMessage({ role: "system", content: plugin.removeSkillCmd(args.slice(1)) });
          sess.systemPrompt = sess.buildSystemPrompt();
          return;
        }
        if (sub === "help") { appendMessage({ role: "system", content: plugin.skillHelp() }); return; }
        const cfgNow = loadConfig();
        const disabledNow = (cfgNow.skillDisabled || []);
        const list = listSkills();
        if (!list.length) { appendMessage({ role: "system", content: plugin.listSkillsText() }); return; }
        const bySource: Record<string, any[]> = { global: [], agents: [], project: [] };
        for (const sk of list) (bySource[sk.source] = bySource[sk.source] || []).push(sk);
        const skillOptions: any[] = [];
        const sourceTitles: Record<string, string> = { global: "Global (~/.loom/skills)", agents: "Agents (~/.agents/skills)", project: "Project (.loom/skills)" };
        for (const srcKey of ["global", "agents", "project"]) {
          if (!bySource[srcKey].length) continue;
          skillOptions.push({ isHeader: true, header: sourceTitles[srcKey] });
          for (const sk3 of bySource[srcKey]) {
            const sid3 = sk3.id || sk3.name;
            const off3 = disabledNow.includes(sid3) || disabledNow.includes(sk3.name);
            const nameBit = sk3.name && sk3.name !== sid3 ? sk3.name + " - " : "";
            const desc3 = String(sk3.description || "").replace(/\s+/g, " ").trim();
            skillOptions.push({ label: sid3, value: sid3, sub: "[" + (off3 ? "off" : "on") + "] " + nameBit + desc3.slice(0, 44), tags: [srcKey] });
          }
        }
        skillOptions.push({ label: "+ Install skill", value: "__install__", sub: "from a local folder or git URL (--trust for remote)" });
        openModal({
          type: "select", title: "Skills — Enter toggle on/off", searchable: true, options: skillOptions, footer: "https://skills.sh",
          onPick(val: any) {
            if (val === "__install__") {
              closeModal();
              openModal({
                type: "input", title: "Install skill",
                placeholder: "folder path or git URL [--trust]",
                onCancel() { setTimeout(() => processSlash("/skills"), 10); },
                onPick(target: string) {
                  if (!target.trim()) { closeModal(); return; }
                  const out = plugin.installSkillCmd(target.trim().split(/\s+/));
                  showToast(out.split("\n")[0].slice(0, 90), out.indexOf("blocked") >= 0 || out.indexOf("failed") >= 0 ? "error" : "ok", 6000);
                  appendMessage({ role: "system", content: out });
                  sess.systemPrompt = sess.buildSystemPrompt();
                  closeModal();
                  setTimeout(() => processSlash("/skills"), 10);
                },
              });
              return;
            }
            const cfg2 = loadConfig();
            const d = (cfg2.skillDisabled || []);
            const picked = list.find((s: any) => (s.id || s.name) === val);
            const aliases = new Set([val, picked?.name].filter(Boolean));
            if (d.some((n: string) => aliases.has(n))) {
              cfg2.skillDisabled = d.filter((n: string) => !aliases.has(n));
              showToast("skill ON: " + val, "ok");
            } else {
              cfg2.skillDisabled = d.concat([val]);
              showToast("skill OFF: " + val, "ok");
            }
            saveConfig(cfg2);
            sess.config = cfg2;
            sess.systemPrompt = sess.buildSystemPrompt();
            closeModal(); setTimeout(() => processSlash("/skills"), 10);
          },
        });
        return;
      }
      case "mcp": {
        const sub2 = args[0];
        if (sub2 === "add") { appendMessage({ role: "system", content: plugin.mcpAddCmd(args.slice(1)) }); return; }
        if (sub2 === "remove") { appendMessage({ role: "system", content: plugin.mcpRemoveCmd(args.slice(1)) }); return; }
        if (sub2 === "toggle") { appendMessage({ role: "system", content: plugin.mcpToggleCmd(args.slice(1)) }); return; }
        if (sub2 === "help") { appendMessage({ role: "system", content: plugin.mcpHelp() }); return; }
        openModal({ type: "mcp" });
        return;
      }
      case "connectors": {
        const sub3 = args[0];
        if (sub3 === "add") { appendMessage({ role: "system", content: plugin.connectorAddCmd(args.slice(1)) }); return; }
        if (sub3 === "remove") { appendMessage({ role: "system", content: plugin.mcpRemoveCmd(args.slice(1)) }); return; }
        if (sub3 === "toggle") { appendMessage({ role: "system", content: plugin.mcpToggleCmd(args.slice(1)) }); return; }
        if (sub3 === "help") { appendMessage({ role: "system", content: plugin.mcpHelp() }); return; }
        openModal({ type: "connectors" });
        return;
      }
      case "sandbox": {
        const ssub = args[0];
        if (!ssub || ssub === "setup" || ssub === "os") { openModal({ type: "sandbox" }); return; }
        if (ssub === "guide") { appendMessage({ role: "system", content: sandbox.installGuide() }); return; }
        if (ssub === "off") {
          sandbox.setSandboxEnabled(false);
          appendMessage({ role: "system", content: "Sandbox off — the sandbox tool is disabled; the agent works on your machine as usual. The container is kept (run /sandbox on to re-enable, /sandbox rm to delete it)." });
          return;
        }
        if (ssub === "on") {
          sandbox.sandboxStatusAsync().then((stOn: any) => {
            if (stOn.container !== "running") { appendMessage({ role: "system", content: "Sandbox container is not running. Run /sandbox setup first." }); return; }
            sandbox.setSandboxEnabled(true);
            appendMessage({ role: "system", content: "Sandbox on — the agent can use the sandbox tool for isolated commands inside " + sandbox.CONTAINER + " when needed. Everything else stays on your machine." });
          });
          return;
        }
        if (ssub === "rm") {
          appendMessage({ role: "system", content: "Removing the sandbox container…" });
          const rmCp = require("child_process");
          const rmSpawn = rmCp.spawn("docker", ["rm", "-f", sandbox.CONTAINER], { windowsHide: true });
          let rmDone = false;
          const rmTimer = setTimeout(() => {
            if (!rmDone) { rmDone = true; try { rmSpawn.kill(); } catch {} appendMessage({ role: "system", content: "Sandbox removal timed out. Is Docker running?" }); }
          }, 30000);
          rmSpawn.on("close", (rmCode: number) => {
            if (rmDone) return;
            rmDone = true;
            clearTimeout(rmTimer);
            if (rmCode === 0) {
              sandbox.setSandboxEnabled(false);
              appendMessage({ role: "system", content: "Sandbox container removed. Run /sandbox setup to rebuild it." });
            } else {
              appendMessage({ role: "system", content: "No sandbox container to remove." });
            }
          });
          rmSpawn.on("error", () => {
            if (rmDone) return;
            rmDone = true;
            clearTimeout(rmTimer);
            appendMessage({ role: "system", content: "No sandbox container to remove (docker not reachable)." });
          });
          return;
        }
        if (ssub === "status") {
          sandbox.sandboxStatusAsync().then((st: any) => {
            let line = "Sandbox: ";
            if (st.docker === "not_installed") line += "Docker not installed";
            else if (st.docker === "no_daemon") line += "Docker installed, daemon not running";
            else line += "Docker " + st.dockerVersion + " · container " + st.container + (st.enabled ? " · sandbox tool on" : " · sandbox tool off");
            if (st.pending) line += "\nWaiting for you to install Docker — when it's done say \"docker is ready\" (or run /sandbox).";
            else if (st.docker === "not_installed") line += "\nRun /sandbox for the setup wizard.";
            else if (st.container === "absent") line += "\nRun /sandbox to build it.";
            appendMessage({ role: "system", content: line });
          });
          return;
        }
        appendMessage({ role: "system", content: "Usage: /sandbox (wizard) | status | on | off | rm | guide" });
        return;
      }
      case "attach": {
        const target = args.join(" ").trim();
        if (!target) { showToast("Usage: /attach <path>", "error"); return; }
        if (attachments().length >= MAX_ATTACHMENTS) {
          showToast("Attachment limit reached (" + MAX_ATTACHMENTS + ")", "error");
          return;
        }
        const att = attachmentFromPath(target);
        if (!att) { showToast("Could not attach: " + target, "error", 4000); return; }
        insertAttachmentToken(att);
        return;
      }
      case "fork": {
        void forkSession();
        return;
      }
      case "sessions": {
        const saved = listSessions();
        if (!saved.length) {
          appendMessage({ role: "system", content: "No saved sessions yet. This project's next conversation will appear here automatically." });
          return;
        }
        openModal({
          type: "select", title: "Saved Sessions", searchable: true,
          options: saved.map(s => {
            const when = (s.updatedAt || s.createdAt || s.mtime || "").replace("T", " ").slice(5, 16);
            return { label: s.title || s.id, sub: when + " / " + s.messageCount + " msgs", value: s.id };
          }),
          onPick(id: string) { closeModal(); resumeSessionById(id); },
        });
        return;
      }
      case "resume": case "continue": {
        const last = latestSession();
        if (!last) {
          showToast("No saved sessions in this project yet.", "info");
          return;
        }
        resumeSessionById(last.id);
        return;
      }
      case "settings": openModal({ type: "settings" }); return;
      case "thinking": setShowThinking(v => !v); persistUi(); showToast("Thinking display: " + (showThinking() ? "on" : "off")); return;
      case "details": setShowToolDetails(v => !v); showToast("Tool details: " + (showToolDetails() ? "on" : "off")); return;
      case "theme": {
        const tOpts = themeOptions().map(t => ({ label: t.label, value: t.id, sub: t.desc }));
        if (args.length) {
          if (setTheme(args[0].toLowerCase())) showToast("Theme: " + args[0].toLowerCase(), "ok");
          else showToast("Unknown theme: " + args[0] + ". Try /theme to pick.", "error");
          return;
        }
        const prevTheme = themeName();
        openModal({
          type: "select", title: "Select Theme", options: tOpts, searchable: false, preview: true,
          onPick(val: any, opt: any) {
            if (setTheme(val)) { closeModal(); showToast("Theme: " + (opt?.label || val), "ok"); }
          },
          onPreview(val: any) { if (val) { try { setTheme(val); } catch {} } },
          onCancel() {
            if (themeName() !== prevTheme) { try { setTheme(prevTheme); } catch {} }
            closeModal();
          },
        });
        return;
      }
      case "exit": {
        persistUi();
        let saved: any = null;
        try { saved = saveSession(syncSessionForSave()); } catch {}
        if (saved?.file) showToast("Session saved: " + (sess.conversationId || "???") + " - Goodbye!", "ok");
        else showToast("Nothing to save yet - Goodbye!", "info");
        setTimeout(() => quit(), 500);
        return;
      }
      default: showToast("Unknown command: /" + cmd + ". Try /help.", "error"); return;
    }
  }

  function editDelete(kind: "backspace" | "delete") {
    const ss = selStart(), se = selEnd();
    if (ss >= 0 && se > ss) {
      const v = input();
      setDraft(v.slice(0, ss) + v.slice(se), ss);
      clearSelection();
      updateAutocomplete(input());
      historyReset();
      return;
    }
    const p = Math.min(cursor(), input().length);
    const v = input();
    const tok = kind === "backspace" ? tokenBefore(v, p) : tokenAfter(v, p);
    if (tok) {
      const n = v.slice(0, tok.start) + v.slice(tok.end);
      setDraft(n, tok.start);
      updateAutocomplete(n);
      historyReset();
      return;
    }
    let n: string, np: number;
    if (kind === "backspace") { if (p === 0) return; n = v.slice(0, p - 1) + v.slice(p); np = p - 1; }
    else { if (p >= v.length) return; n = v.slice(0, p) + v.slice(p + 1); np = p; }
    setDraft(n, np);
    updateAutocomplete(n);
    historyReset();
  }

  function caretOrHistory(dir: number) {
    const s2 = suggestions();
    if (s2.length) {
      if (dir < 0) setAutoIndex(i => Math.max(0, i - 1));
      else setAutoIndex(i => Math.min(s2.length - 1, i + 1));
      return;
    }
    clearSelection();
    if (input().includes("\n")) {
      const text = input();
      const pos = Math.min(cursor(), text.length);
      const upto = text.slice(0, pos);
      const lineIdx = (upto.match(/\n/g) || []).length;
      const col = pos - (upto.lastIndexOf("\n") + 1);
      const rows = text.split("\n");
      const target = Math.max(0, Math.min(rows.length - 1, lineIdx + dir));
      let tp = 0;
      for (let li = 0; li < target; li++) tp += rows[li].length + 1;
      setCursor(tp + Math.min(col, rows[target].length));
      return;
    }
    const recall = dir < 0 ? historyPrev() : historyNext();
    if (recall !== null) setDraft(recall);
  }

  function runAction(action: string, ks?: string) {
    switch (action) {
      case "app_exit": quit(); return;
      case "input_select_all": {
        const len = input().length;
        setSelStart(0); setSelEnd(len);
        setCursor(len);
        return;
      }
      case "user_expand": {
        const msgs = messages();
        for (let i = msgs.length - 1; i >= 0; i--) {
          const um = msgs[i];
          if (um.role === "user" && estVisualLines(String(um.content || "")) > USER_PREVIEW_LINES) {
            setUserExpandedIdx(cur => (cur === i ? null : i));
            return;
          }
        }
        return;
      }
      case "subagent_list":
        loadSubagentHistory({ limit: 200 });
        openModal({ type: "subagents" });
        return;
      case "command_list": {
        if (!modal()) openModal({ type: "palette", onPick: (cmd: string) => processSlash(cmd) });
        return;
      }
      case "session_interrupt": {
        if (thinking()) {
          const now = Date.now();
          if (escArmAt && now - escArmAt < 2500) {
            escArmAt = null;
            try { getSession().interrupt(); } catch {}
            setThinking(false);
          } else {
            escArmAt = now;
            showToast("Press ESC again to interrupt the running task");
          }
          return;
        }
        if (modal() && ks && kbs.is("modal_cancel", ks)) {
          const m = modal();
          closeModal();
          if (m && m.onCancel) m.onCancel();
          return;
        }
        setDraft(""); setSuggestions([]); setAutoKind("none"); setAutoIndex(0); historyReset(); clearSelection(); setPastedAt(0); clearAttachments();
        return;
      }
      case "modal_cancel": {
        const m = modal();
        closeModal();
        if (m && m.onCancel) m.onCancel();
        return;
      }
      case "input_submit": {
        if (pickSuggestion()) return;
        const text = input().trim();
        const atts = attachments();
        if (!text && !atts.length) return;
        const wantsCmd = text.startsWith("/") || text.startsWith("!");
        if (text.startsWith("# ") && text.slice(2).trim()) {
          try {
            const memR = require("../core/memory.js");
            const okR = memR.appendMemory(text.slice(2).trim(), "project");
            showToast(okR ? "Remembered → LOOM.md" : "Could not write LOOM.md", okR ? "ok" : "error");
          } catch { showToast("Could not write LOOM.md", "error"); }
          clearSelection(); setDraft(""); setPastedAt(0); clearAttachments();
          return;
        }
        if (thinking() && !wantsCmd) {
          queueDraft(text, atts);
          clearSelection(); setDraft(""); setPastedAt(0); clearAttachments();
          showToast("Queued — " + queuedDrafts().length + " waiting", "ok");
          return;
        }
        clearSelection(); setDraft(""); setPastedAt(0); clearAttachments();
        submit(text, atts);
        return;
      }
      case "input_newline": {
        clearSelection(); setPastedAt(0);
        const p = Math.min(cursor(), input().length);
        const v = input();
        setDraft(v.slice(0, p) + "\n" + v.slice(p), p + 1);
        historyReset();
        return;
      }
      case "input_move_left": {
        clearSelection();
        const v = input();
        const p = Math.min(cursor(), v.length);
        const start = tokenStartAt(v, p);
        setCursor(start != null ? start : Math.max(0, p - 1));
        return;
      }
      case "input_move_right": {
        clearSelection();
        const v = input();
        const p = Math.min(cursor(), v.length);
        const end = tokenEndAt(v, p);
        setCursor(end != null ? end : Math.min(v.length, p + 1));
        return;
      }
      case "line_home": clearSelection(); setCursor(0); return;
      case "line_end": clearSelection(); setCursor(input().length); return;
      case "input_backspace": setPastedAt(0); editDelete("backspace"); return;
      case "input_delete": setPastedAt(0); editDelete("delete"); return;
      case "prompt_autocomplete_next": {
        const s = suggestions();
        if (s.length) { setAutoIndex(i => Math.min(s.length - 1, (i || 0) + 1)); return; }
        const modes = ["build", "plan", "chat"];
        const mi = modes.indexOf(inputMode());
        const nm = modes[(mi + 1) % 3];
        setInputMode(nm as any);
        getSession().setMode(nm);
        return;
      }
      case "up_context": caretOrHistory(-1); return;
      case "down_context": caretOrHistory(1); return;
      case "input_paste": void pasteClipboardAttachment(); return;
      default: {
        const slash = kbs.slashFor(action);
        if (slash) { processSlash(slash); return; }
        return;
      }
    }
  }

  useKeyboard((key: any) => {
    const k = key.name;
    const ks = kbs.keyString(key);
    const ma = modal();

    if (kbs.is("app_exit", ks)) {
      const ss = selStart(), se = selEnd();
      if (!ma && ss >= 0 && se > ss) {
        const selText = input().slice(ss, se);
        clearSelection();
        setCursor(se);
        if (selText) {
          copyText(selText);
          showToast("Copied \"" + selText.slice(0, 24) + (selText.length > 24 ? "…" : "") + "\" to clipboard.", "ok");
        }
        return;
      }
      quit(); return;
    }
    if (kbs.is("input_select_all", ks)) { runAction("input_select_all"); return; }

    if (kbs.tapLeader(ks)) return;
    if (kbs.isLeaderPending()) {
      const la = kbs.leaderMatch(ks);
      if (la) { kbs.cancelLeader(); runAction(la, ks); return; }
      kbs.cancelLeader();
    }

    if (kbs.is("input_paste", ks) || (key.ctrl && !key.shift && !key.meta && k === "v")) { runAction("input_paste"); return; }

    if (permission()) return;

    if (k === "tab" && key.shift && !ma) {
      const next = !autoPerm();
      setSessionAuto(next);
      showToast(next
        ? "Auto-approve ON · all commands allowed this session (Shift+Tab to toggle)"
        : "Auto-approve OFF · per-command asks are back (Shift+Tab to toggle)",
        next ? "ok" : "info", 4000);
      return;
    }

    if (kbs.is("user_expand", ks)) { runAction("user_expand"); return; }
    if (k === "escape" && kbs.isLeaderPending()) { kbs.cancelLeader(); return; }

    if (vimMode() && !ma && !permission()) {
      if (k === "escape") { setVimNormal(v => !v); return; }
      if (vimNormal()) {
        const vl = input();
        const vc = Math.min(cursor(), vl.length);
        const wordFwd = () => { const m2 = vl.slice(vc).match(/^\W*\w+/); return m2 ? vc + m2[0].length : vl.length; };
        const wordBack = () => { const head = vl.slice(0, vc); const m2 = head.match(/\w+\W*$|\W+$/); return m2 ? vc - m2[0].length : 0; };
        switch (k) {
          case "h": if (vc > 0) setCursor(vc - 1); return;
          case "l": if (vc < vl.length) setCursor(vc + 1); return;
          case "0": setCursor(0); return;
          case "$": setCursor(vl.length); return;
          case "w": setCursor(wordFwd()); return;
          case "b": setCursor(wordBack()); return;
          case "x": setInput(vl.slice(0, vc) + vl.slice(vc + 1)); return;
          case "D": _vimReg = vl.slice(vc); setInput(vl.slice(0, vc)); return;
          case "S": _vimReg = vl; setInput(""); return;
          case "p": setInput(vl.slice(0, vc) + _vimReg + vl.slice(vc)); setCursor(vc + _vimReg.length); return;
          case "i": setVimNormal(false); return;
          case "a": setVimNormal(false); setCursor(Math.min(vl.length, vc + 1)); return;
          case "I": setVimNormal(false); setCursor(0); return;
          case "A": setVimNormal(false); setCursor(vl.length); return;
        }
        return;
      }
    }

    if (kbs.is("session_interrupt", ks) || kbs.is("modal_cancel", ks)) { runAction("session_interrupt", ks); return; }
    if (kbs.is("command_list", ks)) { runAction("command_list"); return; }
    if (ma) return;
    if (kbs.is("prompt_autocomplete_next", ks)) { runAction("prompt_autocomplete_next"); return; }
    if (kbs.is("up_context", ks)) { runAction("up_context"); return; }
    if (kbs.is("down_context", ks)) { runAction("down_context"); return; }
    if (kbs.is("input_move_left", ks)) { runAction("input_move_left"); return; }
    if (kbs.is("input_move_right", ks)) { runAction("input_move_right"); return; }
    if (kbs.is("line_home", ks)) { runAction("line_home"); return; }
    if (kbs.is("line_end", ks)) { runAction("line_end"); return; }
    if (kbs.is("input_submit", ks)) { runAction("input_submit"); return; }
    if (kbs.is("input_newline", ks)) { runAction("input_newline"); return; }
    if (kbs.is("input_backspace", ks)) { runAction("input_backspace"); return; }
    if (kbs.is("input_delete", ks)) { runAction("input_delete"); return; }

    if (!key.ctrl && !key.meta && key.sequence && key.sequence.indexOf("\x1b") < 0 && key.sequence.length <= 10 && key.sequence !== "\r" && key.sequence !== "\n" && key.sequence !== "\t") {
      const v = input();
      const ss = selStart(), se = selEnd();
      const hasSel = ss >= 0 && se > ss;
      const p = Math.min(cursor(), v.length);
      const n = hasSel ? v.slice(0, ss) + key.sequence + v.slice(se) : v.slice(0, p) + key.sequence + v.slice(p);
      clearSelection();
      setDraft(n, hasSel ? ss + key.sequence.length : p + key.sequence.length);
      setPastedAt(0);
      updateAutocomplete(n);
      historyReset();
    }
  });

  function copyText(text: string) {
    try { process.stdout.write("\x1b]52;c;" + Buffer.from(text, "utf8").toString("base64") + "\x07"); } catch {}
    if (process.platform === "win32" && process.env.LOOM_NO_CLIPBOARD !== "1") {
      try {
        execSync('powershell -NoProfile -NonInteractive -Command "$input | Set-Clipboard"', { input: text, stdio: ["pipe", "ignore", "ignore"], timeout: 8000, windowsHide: true });
      } catch {}
    }
  }
  useSelectionHandler((sel: any) => {
    if (!sel || sel.isDragging || sel.isStart) return;
    const ax = Math.min(Number(sel.anchor.x), Number(sel.focus.x));
    const ay = Math.min(Number(sel.anchor.y), Number(sel.focus.y));
    const bx = Math.max(Number(sel.anchor.x), Number(sel.focus.x));
    const by = Math.max(Number(sel.anchor.y), Number(sel.focus.y));
    if (ax === bx && ay === by) return;
    try {
      const lines = new TextDecoder().decode(renderer.currentRenderBuffer.getRealCharBytes(true)).split("\n");
      const out: string[] = [];
      for (let y = ay; y <= by; y++) out.push((lines[y] || "").slice(ax, bx + 1));
      const text = out.join("\n").replace(/\s+$/g, "").trimEnd();
      if (!text.trim()) return;
      copyText(text);
      showToast("Copied " + text.length + " chars to clipboard.", "ok");
    } catch {}
  });

  usePaste((event: any) => {
    if (modal()) return;
    const meta = event?.metadata || {};
    const mime = String(meta.mimeType || "").toLowerCase();
    if (meta.kind === "binary" || mime.startsWith("image/")) {
      void pasteClipboardAttachment();
      return;
    }
    const txt = new TextDecoder().decode(event?.bytes || "").replace(/\r\n?/g, "\n");
    if (!txt) {
      if (process.platform === "win32") void pasteClipboardAttachment({ quiet: true });
      return;
    }
    if (permission()) return;
    lastTextPasteAt = Date.now();
    const attached = attachmentsFromText(txt);
    if (attached.length) {
      for (const att of attached) insertAttachmentToken(att);
      historyReset();
      return;
    }
    const v = input();
    const ss = selStart(), se = selEnd();
    const hasSel = ss >= 0 && se > ss;
    const p = Math.min(cursor(), v.length);
    const n = hasSel ? v.slice(0, ss) + txt + v.slice(se) : v.slice(0, p) + txt + v.slice(p);
    clearSelection();
    setDraft(n, hasSel ? ss + txt.length : p + txt.length);
    setPastedAt(Date.now());
    updateAutocomplete(n);
    historyReset();
  });

  let _skillToastOff: (() => void) | null = null;
  let _skillDoneOff: (() => void) | null = null;
  let _taskToastOff: (() => void) | null = null;
  onMount(() => {
    createTimeline({ duration: Infinity, autoplay: true });
    refreshProviderState();
    refreshUsage();
    wireTodoEvents();
    loadSubagentHistory({ limit: 200 });
    registerSuggestionPicker((label: string) => {
      if (label.startsWith("/")) processSlash(label);
      else if (label.startsWith("!")) { appendMessage({ role: "user", content: label }); appendMessage({ role: "system", content: runShell(label.slice(1)) }); }
      else if (label.startsWith("@")) setDraft(label + " ");
    });
    if (props.resumeSession) resumeSessionById(props.resumeSession);
    if (props.initialPrompt) setTimeout(() => submit(props.initialPrompt!), 200);
    if (!process.env.LOOM_NO_SESSION_PROMPT && !autoPerm() && !permission() && !modal() && !props.resumeSession) {
      setTimeout(() => { if (!autoPerm() && !permission() && !modal()) askSessionPermissions(); }, 500);
    }
    const updateTimer = setTimeout(() => {
      void checkForUpdate({ force: true, github: true }).then((info: UpdateInfo | null) => {
        if (info) setPendingUpdate(info);
      }).catch(() => {});
    }, 900);
    onCleanup(() => clearTimeout(updateTimer));
    try {
      if (!process.env.LOOM_NO_SESSION_PROMPT && sandbox.sandboxPending()) {
        setTimeout(() => {
          appendMessage({ role: "system", content: "Docker sandbox setup is still pending. Install Docker (see /sandbox guide), then say \"docker is ready\" and I'll build it automatically." });
        }, 800);
      }
    } catch {}
    _skillToastOff = on("trigger:skill", (d: any) => {
      showToast("skill: " + (d?.skills || []).join(", "), "ok", 5000);
      setSkillActive(d?.skills || []);
    });
    _skillDoneOff = on("turn:end", (d: any) => {
      if (d?.skills?.length) showToast("skill handled: " + d.skills.join(", "), "ok");
    });
    const taskStatuses: Record<string, string> = {};
    _taskToastOff = on("tasks:changed", () => {
      try {
        const bt = require("../core/background-tasks.js");
        const rows = bt.listBackgroundTasks();
        for (const t of rows) {
          const prev = taskStatuses[t.id];
          taskStatuses[t.id] = t.status;
          if (prev === "running" && t.status !== "running") {
            showToast("Task " + t.id + " " + t.status + (t.exitCode != null ? " (exit " + t.exitCode + ")" : "") + " — /tasks for output", t.status === "done" ? "ok" : "error", 6000);
          }
        }
      } catch {}
    });
  });
  onCleanup(() => { persistUi(); if (_skillToastOff) _skillToastOff(); if (_skillDoneOff) _skillDoneOff(); if (_taskToastOff) _taskToastOff(); });

  const chatMessages = createMemo(() => {
    const msgs = messages();
    if (showToolDetails()) return msgs;
    return msgs.map((m: any) => {
      if (m.role !== "assistant" || (!m.parts && !m.tools)) return m;
      return Object.assign({}, m, {
        parts: (m.parts || []).filter((p: any) => p.type !== "tool" || p.tool.status !== "done"),
        tools: (m.tools || []).filter((t: any) => t.status !== "done"),
      });
    });
  });

  const Shell = () => {
    return (
      <box flexDirection="column" flexGrow={1} paddingX={1}>
        <Show
          when={messages().length === 0}
          fallback={
            <>
              <Stage messages={chatMessages} thinking={thinking()} />
              <Gate />
              <LoomBar />
            </>
          }
        >
          <Show when={!permission()} fallback={
            <box flexDirection="column" flexGrow={1} justifyContent="center">
              <Gate />
            </box>
          }>
            <box flexDirection="column" flexGrow={1} justifyContent="center">
              <Boot />
              <LoomBar splash />
            </box>
            <Gate />
          </Show>
        </Show>
      </box>
    );
  };

  return (
    <box position="absolute" top={0} left={0} right={0} bottom={0} flexDirection="column" backgroundColor={ui.bg}
      onMouseMove={(e: any) => trackPointer(e)}>
      <Shell />

      <Show when={messages().length === 0 && !permission() && !modal()}>
        <box position="absolute" top={0} right={1} zIndex={20}>
          <text fg={ui.fgMuted} height={1}>{"loomcode " + VERSION}</text>
        </box>
      </Show>

      {(() => {
        const m = modal();
        if (!m) return null;
        return (
          <box position="absolute" top={0} left={0} right={0} bottom={0} flexDirection="column" alignItems="center" justifyContent="center" zIndex={99}>
            {m.type === "provider" ? <ProviderPicker /> : null}
            {m.type === "select" ? <SelectModal title={m.title} options={m.options ?? []} onPick={m.onPick} searchable={m.searchable} onCancel={m.onCancel} onPreview={m.onPreview} footer={m.footer} /> : null}
            {m.type === "input" ? <InputModal title={m.title} placeholder={m.placeholder} onPick={m.onPick} isKey={m.isKey} value={m.value} caretStart={m.caretStart} onCancel={m.onCancel} /> : null}
            {m.type === "settings" ? <SettingsModal /> : null}
            {m.type === "palette" ? <Deck onPick={m.onPick} /> : null}
            {m.type === "mcp" ? <McpModal /> : null}
            {m.type === "connectors" ? <ConnectorsModal /> : null}
            {m.type === "sandbox" ? <SandboxModal /> : null}
            {m.type === "graph" ? <GraphModal graph={m.graph} err={m.graphError} /> : null}
            {m.type === "subagents" ? <SubagentPanel /> : null}
            {m.type === "subagent_detail" ? <SubagentDetailPanel /> : null}
            {m.type === "update" ? <UpdateModal info={m} onRestart={restart} /> : null}
          </box>
        );
      })()}

      <Toasts />
    </box>
  );
}
