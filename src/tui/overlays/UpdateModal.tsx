import { createSignal, For, Show } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { spawn } from "node:child_process";
import { GLYPH, palette, fit } from "../design.ts";
import { ModalFrame, kbNav } from "./Layer.tsx";
import { closeModal } from "../store.ts";
import * as kbs from "../keybinds.ts";

const ui = palette();
const MAX_LOG_LINES = 10;

export type UpdateInfo = {
  current: string;
  latest: string;
  name: string;
  command: string;
};

type Phase = "idle" | "running" | "done" | "error";

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

export function UpdateModal(props: { info: UpdateInfo; onRestart?: () => void }) {
  const [sel, setSel] = createSignal(0);
  const [phase, setPhase] = createSignal<Phase>("idle");
  const [detail, setDetail] = createSignal("");
  const [log, setLog] = createSignal<string[]>([]);

  const close = () => closeModal();

  const runUpgrade = () => {
    if (phase() === "running") return;
    setPhase("running");
    setSel(0);
    setLog([]);
    setDetail("Installing " + props.info.name + "@" + props.info.latest + "...");
    const args = ["install", "-g", props.info.name + "@latest", "--no-fund", "--no-audit"];
    let child: any;
    try {
      child = spawn("npm", args, {
        windowsHide: true,
        shell: process.platform === "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e: any) {
      setPhase("error");
      setSel(0);
      setDetail("Could not start npm: " + (e?.message || String(e)));
      return;
    }
    let settled = false;
    const append = (chunk: any) => {
      const text = stripAnsi(String(chunk)).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      const lines = text.split("\n").map((line) => line.trimEnd()).filter(Boolean);
      if (lines.length) setLog((prev) => prev.concat(lines).slice(-MAX_LOG_LINES));
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (e: any) => {
      settled = true;
      setPhase("error");
      setSel(0);
      setDetail("Upgrade failed: " + (e?.message || String(e)));
    });
    child.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      if (code === 0) {
        setPhase("done");
        setSel(0);
        setDetail("Updated to " + props.info.latest + ". Restart loom to load it.");
        return;
      }
      const tail = log().slice(-2).join(" ");
      setPhase("error");
      setSel(0);
      setDetail("npm exited with code " + String(code) + (tail ? ": " + tail : ""));
    });
  };

  const choose = (i: number) => {
    if (phase() === "done") {
      if (i === 0) props.onRestart?.();
      else close();
      return;
    }
    if (phase() === "error") {
      if (i === 0) runUpgrade();
      else close();
      return;
    }
    if (i === 0) runUpgrade();
    else close();
  };

  useKeyboard((key: any) => {
    if (phase() === "running") return;
    const ks = kbs.keyString(key);
    if (kbs.is("modal_cancel", ks)) { close(); return; }

    const seq = key.sequence;
    if (phase() === "done" || phase() === "error") {
      if (kbs.dialogIs("dialog_select_prev", ks) || kbs.dialogIs("dialog_select_next", ks)) {
        setSel((n) => (n === 0 ? 1 : 0));
        return;
      }
      if (!key.ctrl && !key.meta && seq === "1") { choose(0); return; }
      if (!key.ctrl && !key.meta && seq === "2") { close(); return; }
      if (kbs.dialogIs("dialog_select_submit", ks)) choose(sel());
      return;
    }

    if (kbs.dialogIs("dialog_select_prev", ks)) { setSel(0); return; }
    if (kbs.dialogIs("dialog_select_next", ks)) { setSel(1); return; }
    if (!key.ctrl && !key.meta && seq === "1") { setSel(0); runUpgrade(); return; }
    if (!key.ctrl && !key.meta && seq === "2") { setSel(1); close(); return; }
    if (kbs.dialogIs("dialog_select_submit", ks)) choose(sel());
  });

  const row = (i: number, label: string, hint?: string) => (
    <box flexDirection="row" backgroundColor={sel() === i ? ui.bgPanelAlt : undefined}
      onMouseDown={() => setSel(i)} onMouseUp={() => { setSel(i); choose(i); }}>
      <text fg={sel() === i ? ui.primary : ui.fgDim}>
        {(sel() === i ? GLYPH.pointer + " " : "  ") + "[" + (i + 1) + "] "}
      </text>
      <text fg={sel() === i ? ui.fg : ui.fgDim}>{label}</text>
      {hint ? <text fg={ui.fgMuted}>{"  " + fit(hint, 34)}</text> : null}
    </box>
  );

  const nav = kbNav();
  const footer = () => phase() === "idle"
    ? nav.prev + "/" + nav.next + " select | 1-2 answer | " + nav.cancel + " continue"
    : phase() === "running"
      ? "npm is installing - live output below"
      : phase() === "done"
        ? "1 restart | 2 close | " + nav.submit + " restart"
        : "1 retry | 2 close | " + nav.submit + " retry";

  return (
    <ModalFrame title={phase() === "running" ? "Updating loomcode" : phase() === "done" ? "Update installed" : phase() === "error" ? "Update failed" : "Update available"}
      subtitle={"loomcode " + props.info.current + " -> " + props.info.latest}
      footer={footer()}>
      <Show when={phase() === "idle"} fallback={
        <box flexDirection="column">
          <text fg={phase() === "done" ? ui.success : phase() === "error" ? ui.error : ui.primary}>{fit(detail(), 66)}</text>
          <Show when={phase() === "running"}>
            <text fg={ui.fgMuted} marginTop={1}>{"$ " + fit(props.info.command, 62)}</text>
          </Show>
          <Show when={log().length > 0}>
            <text fg={ui.fgMuted} marginTop={1}>npm output</text>
            <box flexDirection="column" height={Math.min(MAX_LOG_LINES, log().length)} overflow="hidden">
              <For each={log()}>{(line) => <text fg={ui.fgMuted}>{fit(line, 64)}</text>}</For>
            </box>
          </Show>
          <Show when={phase() === "running"}>
            <text fg={ui.fgMuted} marginTop={1}>Keep this open until npm finishes.</text>
          </Show>
          <Show when={phase() === "done"}>
            <box flexDirection="column" marginTop={1}>
              {row(0, "Restart loom now", "loads " + props.info.latest)}
              {row(1, "Close", "restart later")}
            </box>
          </Show>
          <Show when={phase() === "error"}>
            <box flexDirection="column" marginTop={1}>
              {row(0, "Retry upgrade", "run npm again")}
              {row(1, "Close", "fix manually")}
            </box>
            <text fg={ui.fgMuted} marginTop={1}>{"Manual: " + fit(props.info.command, 60)}</text>
          </Show>
        </box>
      }>
        <text fg={ui.fg}>A newer loomcode is available on npm.</text>
        <text fg={ui.fgMuted} marginTop={1}>{"current: " + props.info.current}</text>
        <text fg={ui.fgMuted}>{"latest:  " + props.info.latest}</text>
        <box flexDirection="column" marginTop={1}>
          {row(0, "Upgrade now", "npm install -g " + props.info.name + "@latest")}
          {row(1, "Continue with current version", "keep " + props.info.current)}
        </box>
      </Show>
    </ModalFrame>
  );
}
