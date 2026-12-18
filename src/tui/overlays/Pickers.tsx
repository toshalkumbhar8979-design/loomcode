// Pickers — provider/model selection, key and base-URL editors, settings.
import { createSignal, createMemo } from "solid-js";
import { useKeyboard, usePaste } from "@opentui/solid";
import { GLYPH, palette, fit } from "../design.ts";
import { ModalFrame, wheelStep, kbNav } from "./Layer.tsx";
import {
  openModal, closeModal, modal, PROVIDERS, PROVIDER_ORDER, PROVIDER_LABELS,
  refreshProviderState, showToast, getSession, allModelOptions, windowFor,
  showToolDetails, setShowToolDetails,
  showThinking, setShowThinking, persistUi,
  vimMode, toggleVim,
} from "../store.ts";
import { loadConfig, saveConfig, getBaseUrl, setBaseUrl } from "../../config/settings.js";
import { BUILTIN_PROVIDERS, mergeCustomProviders, isCustomProvider } from "../../providers/index.js";
import {
  getEffortLevels, resolveEffort, normalizeEffort, isEffortLevel,
} from "../../providers/effort.js";
import { customProviderId, normalizeBaseUrl } from "../../providers/custom.js";
import { saveCredential } from "../../auth/store.js";
import { hasAuth } from "../../auth/index.js";
import * as kbs from "../keybinds.ts";

const ui = palette();

export function ProviderPicker() {
  const opts = PROVIDER_ORDER.map((p: any) => ({
    label: PROVIDER_LABELS[p] || p,
    value: p,
    sub: PROVIDERS[p]?.models?.length ? String(PROVIDERS[p].models.length) + " models" : undefined,
  }));
  opts.push({
    label: "+ OpenAI-compatible...",
    value: "__custom_provider__",
    sub: "Ollama, LM Studio, vLLM",
  });
  const pick = (val: any) => {
    const p = String(val);
    if (p === "__custom_provider__") {
      closeModal();
      openCustomProviderSetup();
      return;
    }
    const sess = getSession();
    const cfg = loadConfig();
    const modelId = cfg.model?.[p] || (PROVIDERS[p]?.models?.[0]?.id);
    if (modelId) sess.setModel(p, modelId);
    else { cfg.provider = p; saveConfig(cfg); }
    closeModal(); refreshProviderState();
    showToast("Provider: " + (PROVIDER_LABELS[p] || p), "ok");
    if (p !== "local" && !isCustomProvider(p)) setTimeout(() => openKeyModal(p), 100);
  };
  return <SelectModal title="Connect Provider" options={opts} searchable={true} onPick={pick} />;
}

export function openModelPicker() {
  const opts = allModelOptions();
  openModal({
    type: "select", title: "Select Model", options: opts, searchable: true,
    onPick(val: string, opt: any) {
      if (val === "__custom__") { openCustomModelId(opt?.provider); return; }
      const provider = opt?.provider || loadConfig().provider;
      const sess = getSession();
      sess.setModel(provider, val);
      refreshProviderState(); closeModal();
      showToast("Model: " + provider + " -> " + val, "ok");
      if (getEffortLevels(provider, val).length) openEffortPicker(provider, val);
    },
  });
}

export const EFFORT_LABELS: Record<string, string> = {
  default: "Default",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

export function effortLevelLabel(level: string): string {
  const key = normalizeEffort(level);
  return EFFORT_LABELS[key] || key;
}

function effortLevelSub(level: string, provider: string, model: string): string {
  if (level === "default") return "model default";
  if (level === "ultra") return "proactive subagents";
  if (level === "xhigh") {
    const r = resolveEffort(provider, model, level);
    if (r.wire && r.wire !== "xhigh") return "maps to " + r.wire;
    return "extra reasoning depth";
  }
  if (level === "max") return "deepest single-model effort";
  if (level === "high") return "deep reasoning";
  if (level === "medium") return "balanced reasoning";
  if (level === "low") return "quick reasoning";
  return "";
}

export function openEffortPicker(provider?: string, model?: string): boolean {
  const sess = getSession();
  const cfg = loadConfig();
  const pv = provider || sess.config?.provider || sess.provider?.active?.name || cfg.provider || "";
  const md = model || sess.config?.model?.[pv] || cfg.model?.[pv] || "";
  const levels = getEffortLevels(pv, md);
  if (!levels.length) return false;
  const current = normalizeEffort(cfg.effortLevel || "default");
  const opts = levels.map((level: any) => {
    const sub = effortLevelSub(level, pv, md);
    return {
      label: EFFORT_LABELS[level] || level,
      value: level,
      sub: level === current ? (sub ? "current · " + sub : "current") : sub,
    };
  });
  openModal({
    type: "select", title: "Select Effort", options: opts, searchable: false,
    onPick(val: string) {
      const chosen = normalizeEffort(val);
      if (!isEffortLevel(chosen)) return;
      const c = loadConfig();
      c.effortLevel = chosen;
      saveConfig(c);
      const live = getSession();
      live.refresh();
      refreshProviderState(); closeModal();
      const r = resolveEffort(pv, md, chosen);
      const clamped = r.supported && r.requested !== r.effective;
      showToast(
        "Effort: " + effortLevelLabel(chosen) + (clamped ? " (effective: " + effortLevelLabel(r.effective) + ")" : ""),
        "ok",
      );
    },
  });
  return true;
}

export function openKeyModal(provider: string) {
  const cur = (loadConfig().apiKeys || {})[provider] || "";
  const exists = !!cur || hasAuth(provider);
  openModal({
    type: "input", title: "API key for " + (PROVIDER_LABELS[provider] || provider),
    placeholder: exists ? "(already set — leave blank to keep)" : "Paste your key",
    isKey: true,
    onPick(val: string) {
      if (val.trim()) {
        try {
          saveCredential(provider, {
            type: "api", method: "api", apiKey: val.trim(),
            label: (PROVIDER_LABELS[provider] || provider) + " API key",
          });
          const c = loadConfig();
          if (c.apiKeys && c.apiKeys[provider]) { delete c.apiKeys[provider]; saveConfig(c); }
          showToast("Key saved for " + provider, "ok");
        } catch (err: any) {
          showToast("Could not save key: " + (err?.message || String(err)), "error");
        }
      } else showToast("Using env var " + provider.toUpperCase() + "_API_KEY");
      refreshProviderState(); closeModal();
    },
  });
}

export function openBaseUrlEditor(provider: string) {
  const cur = getBaseUrl(provider) || "(default)";
  openModal({
    type: "input", title: "Base URL for " + (PROVIDER_LABELS[provider] || provider),
    placeholder: "Current: " + cur,
    onPick(val: string) {
      if (!val.trim()) { closeModal(); return; }
      const next = isCustomProvider(provider) ? normalizeBaseUrl(val) : val.trim();
      if (!next) { showToast("Enter an http(s) base URL", "error"); return; }
      setBaseUrl(provider, next);
      if (isCustomProvider(provider)) mergeCustomProviders();
      closeModal();
      showToast("Base URL: " + next, "ok");
    },
  });
}

export function openCustomModelId(provider?: string) {
  const pv = provider || loadConfig().provider || "nvidia";
  openModal({
    type: "input", title: "Custom model ID for " + (PROVIDER_LABELS[pv] || pv),
    placeholder: "e.g. deepseek-ai/deepseek-v4-flash",
    onPick(val: string) {
      const modelId = val.trim();
      if (!modelId) { closeModal(); return; }
      const c = loadConfig();
      if (c.customProviders?.[pv]) {
        const prev = c.customProviders[pv];
        prev.models = Array.from(new Set([...(Array.isArray(prev.models) ? prev.models : []), modelId]));
        saveConfig(c);
        mergeCustomProviders();
      }
      getSession().setModel(pv, modelId);
      refreshProviderState(); closeModal();
      showToast("Model: " + pv + " -> " + modelId, "ok");
    },
  });
}

export function openCustomProviderSetup() {
  const save = (name: string, baseUrl: string, modelId: string) => {
    const cfg = loadConfig();
    cfg.customProviders = cfg.customProviders || {};
    let id = customProviderId(name);
    if (BUILTIN_PROVIDERS.includes(id)) {
      const stem = id;
      let n = 2;
      do { id = stem + "-" + n++; } while (BUILTIN_PROVIDERS.includes(id));
    }
    const prev = cfg.customProviders[id] || {};
    const models = Array.from(new Set([
      ...(Array.isArray(prev.models) ? prev.models : []),
      modelId,
    ]));
    cfg.customProviders[id] = { name, baseUrl, models };
    if (cfg.baseUrls) delete cfg.baseUrls[id];
    saveConfig(cfg);
    mergeCustomProviders();
    getSession().setModel(id, modelId);
    refreshProviderState();
    closeModal();
    showToast("Provider: " + name + " -> " + modelId, "ok");
  };
  const stepModel = (name: string, baseUrl: string) => {
    openModal({
      type: "input",
      title: "Model ID for " + name,
      placeholder: "e.g. AtomicChat/Qwen4-35B-A3B-Uncensored-AD-IQ2_XS",
      onPick(val: string) {
        const modelId = val.trim();
        if (!modelId) { showToast("Enter a model ID", "error"); stepModel(name, baseUrl); return; }
        save(name, baseUrl, modelId);
      },
    });
  };
  const stepBaseUrl = (name: string, initial = "") => {
    openModal({
      type: "input",
      title: "Base URL for " + name,
      placeholder: "http://127.0.0.1:1337/v1",
      value: initial,
      onPick(val: string) {
        const baseUrl = normalizeBaseUrl(val);
        if (!baseUrl) {
          showToast("Enter an http(s) base URL", "error");
          stepBaseUrl(name, val.trim());
          return;
        }
        stepModel(name, baseUrl);
      },
    });
  };
  openModal({
    type: "input",
    title: "Add OpenAI-compatible provider",
    placeholder: "Name (e.g. Atomic Chat)",
    onPick(val: string) {
      const name = val.trim() || "Custom";
      stepBaseUrl(name);
    },
  });
}

export function SelectModal(props: {
  title: string;
  options: { label: string; value: any; sub?: string; provider?: string; header?: string; isHeader?: boolean; tags?: string[]; recent?: boolean }[];
  onPick: (value: any, option: any) => void;
  searchable?: boolean;
  onCancel?: () => void;
  onPreview?: (value: any) => void;
  footer?: string;
}) {
  const LABEL_MAX = 26, SUB_MAX = 20;
  const [index, setIndex] = createSignal(0);
  const [q, setQ] = createSignal("");

  const filtered = () => {
    const query = q().trim().toLowerCase();
    if (!query) return props.options;
    return props.options.filter(o => {
      if (o.isHeader) return false;
      const hay = (o.label + " " + (o.sub || "") + " " + (o.provider || "") + " " + String(o.tags || []).toLowerCase() + " " + String(o.value)).toLowerCase();
      return query.split(/\s+/).every(part => hay.includes(part));
    });
  };

  function firePreview() {
    if (!props.onPreview) return;
    setTimeout(() => { try { props.onPreview!(filtered()[index()]?.value); } catch {} }, 0);
  }

  const firstSelectable = () => {
    const list = filtered();
    const i = list.findIndex(o => o && !o.isHeader);
    return i < 0 ? 0 : i;
  };
  const stepSelectable = (i: number, dir: number) => {
    const list = filtered();
    let j = i + dir;
    while (j >= 0 && j < list.length && list[j] && list[j].isHeader) j += dir;
    if (j < 0 || j >= list.length) return i;
    return j;
  };
  const pageJump = (i: number, dir: number) => {
    const list = filtered();
    if (!list.length) return i;
    let j = i;
    for (let n = 0; n < 12; n++) {
      const next = stepSelectable(j, dir);
      if (next === j) return j;
      j = next;
    }
    return j;
  };
  const lastSelectable = () => {
    const list = filtered();
    for (let j = list.length - 1; j >= 0; j--) if (list[j] && !list[j].isHeader) return j;
    return 0;
  };
  setIndex(firstSelectable());

  let hoverLockUntil = 0;
  const lockHover = () => { hoverLockUntil = Date.now() + 250; };
  const setIndexByKey = (fn: (i: number) => number) => { setIndex(fn); lockHover(); };

  const nav = kbNav();

  useKeyboard((key: any) => {
    const ks = kbs.keyString(key);
    if (kbs.is("modal_cancel", ks)) { closeModal(); if (props.onCancel) props.onCancel(); return; }
    if (kbs.dialogIs("dialog_select_prev", ks)) { setIndexByKey(i => stepSelectable(i, -1)); firePreview(); return; }
    if (kbs.dialogIs("dialog_select_next", ks)) { setIndexByKey(i => stepSelectable(i, 1)); firePreview(); return; }
    if (kbs.dialogIs("dialog_select_page_up", ks)) { setIndexByKey(i => pageJump(i, -1)); firePreview(); return; }
    if (kbs.dialogIs("dialog_select_page_down", ks)) { setIndexByKey(i => pageJump(i, 1)); firePreview(); return; }
    if (kbs.dialogIs("dialog_select_home", ks)) { setIndexByKey(firstSelectable); firePreview(); return; }
    if (kbs.dialogIs("dialog_select_end", ks)) { setIndexByKey(lastSelectable); firePreview(); return; }
    if (kbs.dialogIs("dialog_select_submit", ks)) {
      const opt = filtered()[index()];
      if (!opt || opt.isHeader) return;
      props.onPick(opt.value, opt);
      return;
    }
    if (props.searchable) {
      if (key.name === "backspace") { setQ(v => v.slice(0, -1)); setIndexByKey(() => 0); firePreview(); return; }
      const s = key.sequence;
      if (!key.ctrl && !key.meta && s && s.length <= 10 && s !== "\r" && s !== "\n") {
        setQ(v => v + s);
        setIndexByKey(() => 0);
        firePreview();
      }
    }
  });

  const scrollBy = (e: any) => {
    const step = wheelStep(e, 1);
    const dir = step < 0 ? -1 : 1;
    let i = index();
    for (let n = 0; n < Math.abs(step); n++) {
      const j = stepSelectable(i, dir);
      if (j === i) break;
      i = j;
    }
    setIndexByKey(() => i);
  };
  const clickRow = (i: number) => {
    if (i !== index()) { setIndex(i); firePreview(); }
    const o = filtered()[i];
    if (o?.isHeader) return;
    props.onPick(o?.value, o);
  };
  let lastStart = 0;
  const win = createMemo(() => {
    const total = filtered().length;
    lastStart = windowFor(index(), total, 12, lastStart);
    return { total, start: lastStart, items: filtered().slice(lastStart, lastStart + 12) };
  });
  const rangeSub = () => {
    const w = win();
    if (w.total <= 12) return "";
    return "  showing " + (w.start + 1) + "-" + Math.min(w.start + 12, w.total) + " of " + w.total;
  };

  return (
    <ModalFrame title={props.title}
      subtitle={(props.searchable ? "search: " + (q() || "_") + rangeSub() : rangeSub())}
      footer={nav.prev + "/" + nav.next + " nav · " + nav.submit + " select · " + nav.cancel + " cancel" + (props.footer ? " · " + props.footer : "")}>
      <box onMouseScroll={scrollBy} height={12} flexShrink={0}>
        {win().items.map((opt: any, i: number) => {
          const abs = win().start + i;
          if (opt.isHeader) return <text fg={ui.secondary}>{opt.header + ":"}</text>;
          const active = abs === index();
          return (
            <box flexDirection="row" paddingLeft={2}
              backgroundColor={active ? ui.bgPanelAlt : undefined}
              onMouseOver={() => { if (Date.now() >= hoverLockUntil && abs !== index()) { setIndex(abs); firePreview(); } }}
              onMouseDown={() => setIndex(abs)}
              onMouseUp={() => clickRow(abs)}>
              <text fg={active ? ui.primary : ui.fgDim}>
                {(active ? GLYPH.pointer + " " : "  ") + fit(opt.label, LABEL_MAX)}
              </text>
              {opt.recent ? <text fg={ui.fgMuted}>{"  " + GLYPH.check + " recent"}</text> : null}
              {opt.sub ? <text fg={active ? ui.fg : ui.fgDim}>{"  (" + fit(opt.sub, SUB_MAX) + ")"}</text> : null}
            </box>
          );
        })}
      </box>
    </ModalFrame>
  );
}

export function InputModal(props: {
  title: string;
  placeholder: string;
  onPick: (value: string) => void;
  isKey?: boolean;
  value?: string;
  caretStart?: number;
  onCancel?: () => void;
}) {
  const [val, setVal] = createSignal(props.value || "");
  const [caret, setCaret] = createSignal(
    typeof props.caretStart === "number" ? props.caretStart : (props.value || "").length
  );
  const shown = () => {
    const d = val();
    const c = Math.min(caret(), d.length);
    return d.slice(0, c) + "█" + d.slice(c);
  };

  useKeyboard((key: any) => {
    const ks = kbs.keyString(key);
    if (kbs.is("modal_cancel", ks)) { closeModal(); if (props.onCancel) props.onCancel(); return; }
    if (kbs.dialogIs("dialog_select_submit", ks)) { props.onPick(val()); return; }
    if (key.name === "backspace") {
      setVal(v => { const c = Math.min(caret(), v.length); return v.slice(0, Math.max(0, c - 1)) + v.slice(c); });
      setCaret(c => Math.max(0, c - 1));
      return;
    }
    if (key.name === "left") { setCaret(c => Math.max(0, c - 1)); return; }
    if (key.name === "right") { setCaret(c => Math.min(val().length, c + 1)); return; }
    if (key.name === "home") { setCaret(0); return; }
    if (key.name === "end") { setCaret(val().length); return; }
    const s = key.sequence;
    if (!key.ctrl && !key.meta && s && s.length <= 10 && s !== "\r" && s !== "\n") {
      setVal(v => { const c = Math.min(caret(), v.length); return v.slice(0, c) + s + v.slice(c); });
      setCaret(c => Math.min(val().length, c) + s.length);
    }
  });

  usePaste((event: any) => {
    const txt = new TextDecoder().decode(event?.bytes || "").replace(/[\r\n]+/g, "");
    if (txt) {
      setVal(v => { const c = Math.min(caret(), v.length); return v.slice(0, c) + txt + v.slice(c); });
      setCaret(c => Math.min(val().length, c) + txt.length);
    }
  });

  return (
    <ModalFrame title={props.title} subtitle={props.placeholder}
      footer={kbNav().submit + " confirm · ←→ move · ctrl+v paste · " + kbNav().cancel + " cancel"}>
      <box paddingX={1} marginTop={1}>
        <text fg={ui.fg}>{shown()}</text>
      </box>
    </ModalFrame>
  );
}

export function SettingsModal() {
  useKeyboard((key: any) => {
    const ks = kbs.keyString(key);
    if (kbs.is("modal_cancel", ks)) { closeModal(); return; }
    if (key.name === "d" || key.name === "D") { setShowToolDetails(v => !v); persistUi(); }
    if (key.name === "t" || key.name === "T") { setShowThinking(v => !v); persistUi(); }
    if (key.name === "v" || key.name === "V") { toggleVim(); persistUi(); }
  });

  return (
    <ModalFrame title="Settings" footer={"d/t/v toggle · " + kbNav().cancel + " close"}>
      <text fg={ui.fg}>{"[d] Tool details   " + (showToolDetails() ? "on" : "off") + "   show tool output"}</text>
      <text fg={ui.fg}>{"[t] Thinking       " + (showThinking() ? "on" : "off") + "   show think time"}</text>
      <text fg={ui.fg}>{"[v] Vim editing    " + (vimMode() ? "on" : "off") + "   Esc toggles NORMAL"}</text>
    </ModalFrame>
  );
}
