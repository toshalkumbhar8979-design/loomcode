export type AttachmentToken = {
  start: number;
  end: number;
  kind: "image" | "file";
  value: string;
  text: string;
};

const TOKEN_RE = /\[ (image|file) ([^\]\n]+) \]/g;
const TOKEN_CACHE = new Map<string, AttachmentToken[]>();
const TOKEN_CACHE_MAX = 600;
const TOKEN_CACHE_MAX_CHARS = 128 * 1024;
let tokenCacheChars = 0;

export function attachmentTokens(text: string): AttachmentToken[] {
  const src = String(text || "");
  const cached = TOKEN_CACHE.get(src);
  if (cached) return cached;
  const out: AttachmentToken[] = [];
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
  // Skip huge drafts: a pasted megabyte would otherwise be retained once per
  // intermediate edit and pin far more memory than the scan saves.
  if (src.length > TOKEN_CACHE_MAX_CHARS / 4) return out;
  if (TOKEN_CACHE.size >= TOKEN_CACHE_MAX) {
    const oldest = TOKEN_CACHE.keys().next().value as string;
    TOKEN_CACHE.delete(oldest);
    tokenCacheChars -= oldest.length;
  }
  TOKEN_CACHE.set(src, out);
  tokenCacheChars += src.length;
  while (tokenCacheChars > TOKEN_CACHE_MAX_CHARS && TOKEN_CACHE.size > 0) {
    const oldest = TOKEN_CACHE.keys().next().value as string;
    TOKEN_CACHE.delete(oldest);
    tokenCacheChars -= oldest.length;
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
