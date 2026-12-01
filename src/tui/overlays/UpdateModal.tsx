import { createSignal, Show } from "solid-js";
import { useKeyboard } from "@opentui/solid";
import { spawn } from "node:child_process";
import { GLYPH, palette, fit } from "../design.ts";
import { ModalFrame, kbNav } from "./Layer.tsx";
import { closeModal } from "../store.ts";
import * as kbs from "../keybinds.ts";

const ui = palette();

export type UpdateInfo = {
  current: string;
  latest: string;
  name: string;
  command: string;
};

type Phase = "idle" | "running" | "done" | "error";

export function UpdateModal(props: { info: UpdateInfo }) {
  const [sel, setSel] = createSignal(0);
  const [phase, setPhase] = createSignal<Phase>("idle");
  const [detail, setDetail] = createSignal("");

  const close = () => closeModal();

  const runUpgrade = () => {
    if (phase() === "running" || phase() === "done") return;
    setPhase("running");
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
      setDetail("Could not start npm: " + (e?.message || String(e)));
      return;
    }
    let out = "";
    const append = (chunk: any) => {
      out = (out + String(chunk)).slice(-2000);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    child.on("error", (e: any) => {
      setPhase("error");
      setDetail("Upgrade failed: " + (e?.message || String(e)));
    });
    child.on("close", (code: number | null) => {
      if (code === 0) {
        setPhase("done");
        setDetail("Updated to " + props.info.latest + ". Restart loom to use it.");
        return;
      }
      const tail = out.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ");
      setPhase("error");
      setDetail("npm exited with code " + String(code) + (tail ? ": " + tail : ""));
    });
  };

  const choose = (i: number) => {
    if (i === 0) runUpgrade();
    else close();
  };

  useKeyboard((key: any) => {
    const ks = kbs.keyString(key);
    if (kbs.is("modal_cancel", ks)) { close(); return; }
    if (phase() === "running") return;
    if (phase() === "done" || phase() === "error") {
      if (kbs.dialogIs("dialog_select_submit", ks)) close();
      return;
    }
    if (kbs.dialogIs("dialog_select_prev", ks)) { setSel(0); return; }
    if (kbs.dialogIs("dialog_select_next", ks)) { setSel(1); return; }
    const seq = key.sequence;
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
      ? "installing in the background | " + nav.cancel + " hide"
      : nav.submit + " close";

  return (
    <ModalFrame title={phase() === "running" ? "Updating loomcode" : phase() === "done" ? "Update installed" : phase() === "error" ? "Update failed" : "Update available"}
      subtitle={"loomcode " + props.info.current + " -> " + props.info.latest}
      footer={footer()}>
      <Show when={phase() === "idle"} fallback={
        <box flexDirection="column">
          <text fg={phase() === "done" ? ui.success : phase() === "error" ? ui.error : ui.primary}>{fit(detail(), 66)}</text>
          <Show when={phase() === "error"}>
            <text fg={ui.fgMuted} marginTop={1}>{"Manual: " + fit(props.info.command, 60)}</text>
          </Show>
          <Show when={phase() === "running"}>
            <text fg={ui.fgMuted} marginTop={1}>The update keeps running if you hide this panel.</text>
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
