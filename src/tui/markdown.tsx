// Markdown — parse once, render as OpenTUI text. Block-level lines,
// inline emphasis, fenced code with lightweight syntax tinting. Links keep
// their URL visible (terminals have no hover).
import { For } from "solid-js";
import { palette } from "./design.ts";

const ui = palette();

type Inline = { text: string; bold?: boolean; italic?: boolean; code?: boolean; link?: string };

// Streaming re-renders the same paragraph lines many times. Inline parsing is
// pure, so memoize whole lines; this also covers table cells and list items.
const INLINE_CACHE = new Map<string, Inline[]>();
const INLINE_CACHE_MAX = 600;

function parseInline(line: string): Inline[] {
  const cached = INLINE_CACHE.get(line);
  if (cached) return cached;
  const tokens: Inline[] = [];
  let i = 0;
  let buf = "";
  const flush = () => { if (buf) { tokens.push({ text: buf }); buf = ""; } };
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length && /[\\*_`\[\]()#~|:-]/.test(line[i + 1])) {
      buf += line[i + 1];
      i += 2;
      continue;
    }
    if (line[i] === "`") {
      const close = line.indexOf("`", i + 1);
      if (close > i) {
        flush();
        tokens.push({ text: line.slice(i + 1, close), code: true });
        i = close + 1;
        continue;
      }
      buf += line[i];
      i++;
      continue;
    }
    if (line.startsWith("**", i)) {
      const close = line.indexOf("**", i + 2);
      if (close > i + 2) {
        flush();
        tokens.push({ text: line.slice(i + 2, close), bold: true });
        i = close + 2;
        continue;
      }
    }
    if (line[i] === "*" && line[i + 1] !== "*" && i + 1 < line.length && /\S/.test(line[i + 1])) {
      let close = -1;
      for (let j = i + 1; ; j = close + 1) {
        close = line.indexOf("*", j);
        if (close < 0) break;
        if (line[close + 1] === "*") continue;
        if (close > i + 1) break;
        close = -1;
        break;
      }
      if (close > i + 1) {
        flush();
        tokens.push({ text: line.slice(i + 1, close), italic: true });
        i = close + 1;
        continue;
      }
      buf += "*";
      i++;
      continue;
    }
    if (line[i] === "[") {
      const closeL = line.indexOf("](", i);
      const closeP = closeL > i ? line.indexOf(")", closeL + 2) : -1;
      if (closeL > i && closeP > closeL) {
        flush();
        tokens.push({ text: line.slice(i + 1, closeL), link: line.slice(closeL + 2, closeP) });
        i = closeP + 1;
        continue;
      }
      buf += line[i];
      i++;
      continue;
    }
    buf += line[i];
    i++;
  }
  flush();
  if (INLINE_CACHE.size >= INLINE_CACHE_MAX) INLINE_CACHE.delete(INLINE_CACHE.keys().next().value as string);
  INLINE_CACHE.set(line, tokens);
  return tokens;
}

export type TableAlign = "left" | "center" | "right";

export type MdLine =
  | { kind: "heading"; level: 1 | 2 | 3; spans: Inline[] }
  | { kind: "bullet"; indent: number; spans: Inline[] }
  | { kind: "quote"; spans: Inline[] }
  | { kind: "rule" }
  | { kind: "table"; headers: Inline[][]; aligns: TableAlign[]; rows: Inline[][][] }
  | { kind: "text"; spans: Inline[] }
  | { kind: "code"; code: string; lang: string };

function splitTableRow(line: string): string[] {
  let raw = String(line || "").trim();
  if (raw.startsWith("|")) raw = raw.slice(1);
  if (raw.endsWith("|") && !raw.endsWith("\\|")) raw = raw.slice(0, -1);
  const cells: string[] = [];
  let buf = "";
  let escaped = false;
  for (const ch of raw) {
    if (escaped) { buf += ch; escaped = false; continue; }
    if (ch === "\\") { buf += ch; escaped = true; continue; }
    if (ch === "|") { cells.push(buf.trim()); buf = ""; continue; }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function tableAlign(line: string): TableAlign[] | null {
  if (!String(line || "").includes("-")) return null;
  const cells = splitTableRow(line);
  if (!cells.length) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    const value = cell.replace(/\s+/g, "");
    if (!/^:?-{3,}:?$/.test(value)) return null;
    const left = value.startsWith(":");
    const right = value.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : "left");
  }
  return aligns;
}

const MD_CACHE = new Map<string, MdLine[]>();
const MD_CACHE_MAX = 40;

// Streaming appends reparse the full message, but every complete line before
// the append is unchanged. Reuse those block objects by position so the For
// renderer can keep their terminal rows instead of rebuilding the whole chat
// bubble on every token flush.
const LINE_CACHE = new Map<string, MdLine>();
const LINE_CACHE_MAX = 2400;
const LINE_CACHE_MAX_CHARS = 200 * 1024;
const LINE_CACHE_MAX_KEY = 4096;
let lineCacheChars = 0;

function cachedLine(key: string, make: () => MdLine): MdLine {
  // Long fenced blocks grow on every streaming flush; caching each intermediate
  // full text would retain far more memory than it saves. Their rows are still
  // reused by highlightCode's own per-line cache.
  if (key.length > LINE_CACHE_MAX_KEY) return make();
  const hit = LINE_CACHE.get(key);
  if (hit) return hit;
  const line = make();
  if (LINE_CACHE.size >= LINE_CACHE_MAX) {
    const oldest = LINE_CACHE.keys().next().value as string;
    LINE_CACHE.delete(oldest);
    lineCacheChars -= oldest.length;
  }
  LINE_CACHE.set(key, line);
  lineCacheChars += key.length;
  while (lineCacheChars > LINE_CACHE_MAX_CHARS && LINE_CACHE.size > 0) {
    const oldest = LINE_CACHE.keys().next().value as string;
    LINE_CACHE.delete(oldest);
    lineCacheChars -= oldest.length;
  }
  return line;
}

export function parseMarkdown(md: string): MdLine[] {
  const source = String(md);
  const cached = MD_CACHE.get(source);
  if (cached) return cached;
  const out: MdLine[] = [];
  const lines = source.split("\n");
  let fence = false;
  let fenceLang = "";
  let fenceStart = 0;
  let codeBuf: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const fenceM = raw.match(/^\s*```\s*([a-zA-Z0-9+-]*)?\s*$/);
    if (fenceM) {
      if (fence) {
        const code = codeBuf.join("\n");
        out.push(cachedLine("c:" + fenceStart + ":" + fenceLang + ":" + code, () => ({ kind: "code", code, lang: fenceLang })));
        codeBuf = [];
        fenceLang = "";
        fence = false;
      } else {
        fence = true;
        fenceStart = i;
        fenceLang = (fenceM[1] || "").toLowerCase();
      }
      continue;
    }
    if (fence) { codeBuf.push(raw); continue; }
    if (/^\s*$/.test(raw)) {
      out.push(cachedLine("b:" + i, () => ({ kind: "text", spans: [] })));
      continue;
    }

    // Pipe table: header row immediately followed by a |---|---| divider.
    if (raw.includes("|") && i + 1 < lines.length) {
      const aligns = tableAlign(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(raw).map(parseInline);
        const rows: Inline[][][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const row = lines[j];
          if (!row.trim() || !row.includes("|")) break;
          const cells = splitTableRow(row).map(parseInline);
          while (cells.length < headers.length) cells.push([]);
          rows.push(cells.slice(0, headers.length));
          j++;
        }
        while (aligns.length < headers.length) aligns.push("left");
        const shownAligns = aligns.slice(0, headers.length);
        const tableSource = lines.slice(i, j).join("\n");
        out.push(cachedLine("t:" + i + ":" + tableSource, () => ({ kind: "table", headers, aligns: shownAligns, rows })));
        i = j - 1;
        continue;
      }
    }

    if (/^\s*(-{3,}|_{3,}|\*{3,})\s*$/.test(raw)) {
      out.push(cachedLine("r:" + i + ":" + raw, () => ({ kind: "rule" })));
      continue;
    }
    const hm = raw.match(/^(#{1,3})\s+(.*)$/);
    if (hm) {
      out.push(cachedLine("h:" + i + ":" + raw, () => ({ kind: "heading", level: Math.min(3, hm[1].length) as 1 | 2 | 3, spans: parseInline(hm[2]) })));
      continue;
    }
    const qm = raw.match(/^\s*>\s?(.*)$/);
    if (qm) {
      out.push(cachedLine("q:" + i + ":" + raw, () => ({ kind: "quote", spans: parseInline(qm[1]) })));
      continue;
    }
    const bm = raw.match(/^(\s*)([-*+]|\d+\.)\s+(.*)$/);
    if (bm) {
      out.push(cachedLine("u:" + i + ":" + raw, () => ({ kind: "bullet", indent: Math.min(12, bm[1].length), spans: parseInline(bm[3]) })));
      continue;
    }
    out.push(cachedLine("p:" + i + ":" + raw, () => ({ kind: "text", spans: parseInline(raw) })));
  }
  if (fence && codeBuf.length) {
    const code = codeBuf.join("\n");
    out.push(cachedLine("c:" + fenceStart + ":" + fenceLang + ":" + code, () => ({ kind: "code", code, lang: fenceLang })));
  }
  if (MD_CACHE.size >= MD_CACHE_MAX) MD_CACHE.delete(MD_CACHE.keys().next().value as string);
  MD_CACHE.set(source, out);
  return out;
}

export type CodeTok = { text: string; style: "kw" | "str" | "com" | "num" | "call" | "plain" };

const KW: Record<string, string[]> = {
  js: ["const", "let", "var", "function", "return", "if", "else", "for", "while", "do", "switch", "case", "default", "break", "continue", "import", "export", "from", "class", "extends", "super", "new", "typeof", "instanceof", "try", "catch", "finally", "throw", "await", "async", "yield", "in", "of", "delete", "void", "null", "undefined", "true", "false", "this", "type", "interface", "enum", "implements", "public", "private", "protected", "static", "readonly", "namespace", "declare", "as", "satisfies"],
  py: ["def", "return", "if", "elif", "else", "for", "while", "import", "from", "class", "try", "except", "finally", "with", "as", "lambda", "None", "True", "False", "and", "or", "not", "in", "is", "global", "nonlocal", "assert", "yield", "raise", "break", "continue", "pass", "del", "print", "range", "len"],
  bash: ["echo", "if", "then", "else", "elif", "fi", "for", "while", "do", "done", "case", "esac", "function", "return", "exit", "export", "local", "source", "cd", "mkdir", "rm", "cp", "mv", "ls", "cat", "grep", "sed", "awk", "printf", "set"],
};
const KW_ALL = Array.from(new Set(KW.js.concat(KW.py, KW.bash)));

function langFamily(lang: string): string {
  const l = (lang || "").toLowerCase();
  if (/(^js$|jsx|ts|tsx|javascript|typescript|mjs|cjs)/.test(l)) return "js";
  if (/(^py$|python|pyw)/.test(l)) return "py";
  if (/(^sh$|bash|zsh|shell)/.test(l)) return "bash";
  return "";
}

// Regex compilation is per language family, not per line. Streaming used to
// build a new RegExp for every line of every code block on every update.
type HighlightConfig = { re: RegExp };
const HIGHLIGHT_CONFIG: Record<string, HighlightConfig> = {};

function highlightConfig(fam: string): HighlightConfig {
  const key = fam || "all";
  const cached = HIGHLIGHT_CONFIG[key];
  if (cached) return cached;
  const kws = fam && KW[fam] ? KW[fam] : KW_ALL;
  const isPyBash = kws.includes("lambda") || kws.includes("elif");
  const kwAlt = "\\b(?:" + kws.join("|") + ")\\b";
  const re = new RegExp(
    "(" + (isPyBash ? "#.*$" : "\\/\\/.*$|\\/\\*.*") + ")" +
      "|(" + "\"(?:[^\"\\\\\\n]|\\\\.)*\"|'(?:[^'\\\\\\n]|\\\\.)*'|`(?:[^`\\\\\\n]|\\\\.)*`" + ")" +
      "|(\\b\\d[\\d._xa-fA-F]*\\b)" +
      "|(" + kwAlt + ")" +
      "|([A-Za-z_$][\\w$]*(?=\\())",
    "g"
  );
  const cfg = { re };
  HIGHLIGHT_CONFIG[key] = cfg;
  return cfg;
}

function highlightLine(line: string, re: RegExp): CodeTok[] {
  const out: CodeTok[] = [];
  re.lastIndex = 0;
  let last = 0;
  let m: RegExpExecArray | null;
  const pushPlain = (t: string) => { if (t) out.push({ text: t, style: "plain" }); };
  while ((m = re.exec(line))) {
    if (m.index > last) pushPlain(line.slice(last, m.index));
    if (m[1]) out.push({ text: m[1], style: "com" });
    else if (m[2]) out.push({ text: m[2], style: "str" });
    else if (m[3]) out.push({ text: m[3], style: "num" });
    else if (m[4]) out.push({ text: m[4], style: "kw" });
    else if (m[5]) out.push({ text: m[5], style: "call" });
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  if (last < line.length) pushPlain(line.slice(last));
  return out;
}

// Per-line token cache: when one line is appended while streaming, the other
// lines of the block are pure cache hits instead of full regex scans.
const LINE_CODE_CACHE = new Map<string, CodeTok[]>();
const LINE_CODE_CACHE_MAX = 1200;

function highlightLineCached(line: string, lang: string, index: number): CodeTok[] {
  const fam = langFamily(lang);
  const key = (fam || "all") + "\u0000" + index + "\u0000" + line;
  if (line.length > LINE_CACHE_MAX_KEY) return highlightLine(line, highlightConfig(fam).re);
  const cached = LINE_CODE_CACHE.get(key);
  if (cached) return cached;
  const tokens = highlightLine(line, highlightConfig(fam).re);
  if (LINE_CODE_CACHE.size >= LINE_CODE_CACHE_MAX) LINE_CODE_CACHE.delete(LINE_CODE_CACHE.keys().next().value as string);
  LINE_CODE_CACHE.set(key, tokens);
  return tokens;
}

const CODE_CACHE = new Map<string, CodeTok[][]>();
const CODE_CACHE_MAX = 40;
const CODE_CACHE_MAX_CHARS = 512 * 1024;

export function highlightCode(code: string, lang: string): CodeTok[][] {
  const source = String(code);
  const key = (lang || "") + "\u0000" + source;
  const cached = CODE_CACHE.get(key);
  if (cached) return cached;
  const lines = source.split("\n").map((l, i) => highlightLineCached(l, lang, i));
  if (source.length <= CODE_CACHE_MAX_CHARS) {
    if (CODE_CACHE.size >= CODE_CACHE_MAX) CODE_CACHE.delete(CODE_CACHE.keys().next().value as string);
    CODE_CACHE.set(key, lines);
  }
  return lines;
}

const CODE_COLORS: Record<CodeTok["style"], () => string> = {
  kw: () => ui.syntax.kw,
  str: () => ui.syntax.str,
  com: () => ui.syntax.com,
  num: () => ui.syntax.num,
  call: () => ui.syntax.call,
  plain: () => ui.syntax.plain,
};

export function codeColor(style: CodeTok["style"]): string {
  return (CODE_COLORS[style] || CODE_COLORS.plain)();
}

function renderSpans(spans: Inline[]): any[] {
  const out: any[] = [];
  spans.forEach((s) => {
    if (s.code) {
      out.push(<span style={{ fg: ui.accent }}>{s.text}</span>);
      return;
    }
    if (s.link) {
      out.push(<span style={{ fg: ui.secondary }}>{s.text}</span>);
      out.push(<span style={{ fg: ui.fgMuted }}>{" (" + s.link + ")"}</span>);
      return;
    }
    if (s.bold && s.italic) {
      out.push(<span style={{ fg: ui.fg }}><b><i>{s.text}</i></b></span>);
      return;
    }
    if (s.bold) out.push(<b><span style={{ fg: ui.fg }}>{s.text}</span></b>);
    else if (s.italic) out.push(<i><span style={{ fg: ui.fgDim }}>{s.text}</span></i>);
    else out.push(<span>{s.text}</span>);
  });
  return out;
}

function spansText(spans: Inline[]): string {
  return spans.map((s) => s.text).join("");
}

function clipSpans(spans: Inline[], width: number): Inline[] {
  if (width <= 0) return [];
  const total = spansText(spans).length;
  if (total <= width) return spans;
  if (width === 1) return [{ text: "…" }];
  const out: Inline[] = [];
  let left = width - 1;
  for (const s of spans) {
    if (left <= 0) break;
    if (s.text.length <= left) { out.push(s); left -= s.text.length; continue; }
    out.push({ ...s, text: s.text.slice(0, left) });
    left = 0;
  }
  out.push({ text: "…" });
  return out;
}

function tableWidths(headers: Inline[][], rows: Inline[][][], maxTotal: number): number[] {
  const widths = headers.map((h) => Math.max(3, Math.min(28, spansText(h).length)));
  for (const row of rows) {
    row.forEach((cell, i) => {
      const len = spansText(cell).length;
      if (len > (widths[i] || 0)) widths[i] = Math.max(3, Math.min(28, len));
    });
  }
  let total = widths.reduce((n, w) => n + w + 3, 0) + 1;
  while (total > maxTotal) {
    let idx = 0;
    for (let i = 1; i < widths.length; i++) if (widths[i] > widths[idx]) idx = i;
    if (!widths.length || widths[idx] <= 3) break;
    widths[idx]--;
    total--;
  }
  return widths;
}

function TableRow(props: { cells: Inline[][]; widths: number[]; aligns: TableAlign[]; header?: boolean }) {
  const children: any[] = [];
  props.cells.forEach((cell, i) => {
    const width = props.widths[i] || 3;
    const shown = clipSpans(cell, width);
    const used = spansText(shown).length;
    const pad = Math.max(0, width - used);
    const align = props.aligns[i] || "left";
    const lead = align === "right" ? pad : align === "center" ? Math.floor(pad / 2) : 0;
    const trail = pad - lead;
    children.push(<span style={{ fg: ui.border }}>{"│ "}</span>);
    if (lead) children.push(" ".repeat(lead));
    if (props.header) {
      children.push(<span style={{ fg: ui.primary }}><b>{renderSpans(shown)}</b></span>);
    } else {
      children.push(renderSpans(shown));
    }
    if (trail) children.push(" ".repeat(trail));
    children.push(" ");
  });
  children.push(<span style={{ fg: ui.border }}>{"│"}</span>);
  return <text>{children}</text>;
}

function TableBlock(props: { ln: any }) {
  const headers = (props.ln.headers || []) as Inline[][];
  const rows = (props.ln.rows || []) as Inline[][][];
  const aligns = (props.ln.aligns || []) as TableAlign[];
  const maxTotal = Math.max(40, (process.stdout?.columns || 96) - 10);
  const widths = tableWidths(headers, rows, maxTotal);
  const rule = (left: string, mid: string, right: string) =>
    left + widths.map((w) => "─".repeat(w + 2)).join(mid) + right;
  return (
    <box flexDirection="column" marginTop={1} marginBottom={1}>
      <text fg={ui.border}>{rule("┌", "┬", "┐")}</text>
      <TableRow cells={headers} widths={widths} aligns={aligns} header />
      <text fg={ui.border}>{rule("├", "┼", "┤")}</text>
      {rows.map((row) => <TableRow cells={row} widths={widths} aligns={aligns} />)}
      <text fg={ui.border}>{rule("└", "┴", "┘")}</text>
    </box>
  );
}

export function Md(props: { md: string }) {
  return (
    <box flexDirection="column">
      <For each={parseMarkdown(props.md)}>{(ln: any) => {
        switch (ln.kind) {
          case "heading": {
            const color = ln.level === 1 ? ui.primary : ln.level === 2 ? ui.fg : ui.fgDim;
            return <text fg={color}><b>{renderSpans(ln.spans)}</b></text>;
          }
          case "bullet":
            return (
              <text paddingLeft={(ln.indent || 0) + 1}>
                <span style={{ fg: ui.primarySoft }}>{"• "}</span>
                {renderSpans(ln.spans)}
              </text>
            );
          case "quote":
            return <text fg={ui.fgDim} paddingLeft={1}>{"│ "}{renderSpans(ln.spans)}</text>;
          case "rule":
            return <text fg={ui.border}>{"─".repeat(40)}</text>;
          case "table":
            return <TableBlock ln={ln} />;
          case "code": {
            const rows = highlightCode(ln.code, ln.lang);
            return (
              <box marginTop={1} marginBottom={1} flexDirection="column">
                <text fg={ui.fgMuted}>{"┌─ " + (ln.lang || "code")}</text>
                <For each={rows}>{(toks: any) => (
                  <text>
                    <span style={{ fg: ui.border }}>{"│ "}</span>
                    {toks.map((t: any) => (
                      <span style={{ fg: CODE_COLORS[t.style]() }}>{t.text}</span>
                    ))}
                  </text>
                )}</For>
                <text fg={ui.fgMuted}>{"└─"}</text>
              </box>
            );
          }
          default:
            return <text>{renderSpans(ln.spans)}</text>;
        }
      }}</For>
    </box>
  );
}
