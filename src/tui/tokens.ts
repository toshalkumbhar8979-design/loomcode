export type AttachmentToken = {
  start: number;
  end: number;
  kind: "image" | "file";
  value: string;
  text: string;
};

const TOKEN_RE = /\[ (image|file) ([^\]\n]+) \]/g;

export function attachmentTokens(text: string): AttachmentToken[] {
  const out: AttachmentToken[] = [];
  const src = String(text || "");
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(src))) {
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      kind: m[1] as "image" | "file",
      value: m[2],
      text: m[0],
    });
  }
  return out;
}

function withTrailingSpace(text: string, token: AttachmentToken): AttachmentToken {
  return text[token.end] === " " ? { ...token, end: token.end + 1 } : token;
}

export function tokenBefore(text: string, pos: number): AttachmentToken | null {
  for (const t of attachmentTokens(text)) {
    if (pos > t.start && pos <= t.end) return withTrailingSpace(text, t);
    if (pos === t.end + 1 && text[t.end] === " ") return withTrailingSpace(text, t);
  }
  return null;
}

export function tokenAfter(text: string, pos: number): AttachmentToken | null {
  for (const t of attachmentTokens(text)) {
    if (pos >= t.start && pos < t.end) return withTrailingSpace(text, t);
  }
  return null;
}

export function tokenStartAt(text: string, pos: number): number | null {
  for (const t of attachmentTokens(text)) {
    if (pos > t.start && pos <= t.end) return t.start;
  }
  return null;
}

export function tokenEndAt(text: string, pos: number): number | null {
  for (const t of attachmentTokens(text)) {
    if (pos >= t.start && pos < t.end) return t.end;
  }
  return null;
}
