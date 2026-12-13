// Clipboard/file attachments shared by the TUI and provider adapters.
// Images are copied into <config>/attachments so a resumed session still has
// them; text files are inlined (bounded) so any provider can read the content.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;
const MAX_ATTACHMENTS = 8;
const IMAGE_CACHE_MAX = 32;

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const IMAGE_MIMES = new Set(Object.values(IMAGE_MIME));
const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};
const TEXT_EXT = new Set([
  '.c', '.cc', '.cpp', '.css', '.csv', '.go', '.h', '.hpp', '.html', '.ini',
  '.java', '.js', '.jsx', '.json', '.jsonl', '.kt', '.less', '.log', '.lua',
  '.md', '.mdx', '.mjs', '.php', '.py', '.rb', '.rs', '.scss', '.sh', '.sql',
  '.svelte', '.svg', '.toml', '.ts', '.tsx', '.txt', '.vue', '.xml', '.yaml',
  '.yml', '.zsh',
]);

/**
 * @typedef {Object} Attachment
 * @property {string} id
 * @property {'image'|'file'} kind
 * @property {string} name
 * @property {string} mimeType
 * @property {number} size
 * @property {string} path
 * @property {string=} text
 * @property {boolean=} truncated
 * @property {string=} sourcePath
 */

/** @type {Map<string, {key: string, base64: string}>} */
const imageCache = new Map();

function configDir() {
  return process.env.LOOM_CONFIG_DIR || path.join(os.homedir(), '.loom');
}

function attachmentsDir() {
  return path.join(configDir(), 'attachments');
}

/**
 * @param {string} name
 * @returns {string}
 */
function safeName(name) {
  const base = path.basename(String(name || 'attachment'));
  const clean = base.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').slice(0, 120);
  return clean || 'attachment';
}

/**
 * @param {string} file
 * @returns {string}
 */
function mimeForPath(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (IMAGE_MIME[ext]) return IMAGE_MIME[ext];
  if (TEXT_EXT.has(ext)) return 'text/plain';
  return 'application/octet-stream';
}

/**
 * @param {Buffer|Uint8Array} bytes
 * @returns {boolean}
 */
function looksBinary(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : Buffer.from(bytes);
  const sample = view.subarray(0, 8192);
  if (sample.includes(0)) return true;
  let bad = 0;
  for (const b of sample) {
    if (b < 7 || (b > 13 && b < 32)) bad++;
  }
  return sample.length > 0 && bad / sample.length > 0.05;
}

/**
 * Save a clipboard image under <config>/attachments. The file is content
 * addressed, so pasting the same image twice reuses one file.
 * @param {Buffer|Uint8Array} bytes
 * @param {string} mimeType
 * @param {string=} name
 * @returns {Attachment}
 */
function saveImageAttachment(bytes, mimeType, name) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const mime = String(mimeType || '').toLowerCase();
  if (!IMAGE_MIMES.has(mime)) throw new Error('Unsupported image type: ' + (mime || 'unknown'));
  if (!buf.length) throw new Error('Empty image');
  if (buf.length > MAX_IMAGE_BYTES) throw new Error('Image is too large (max 10 MB)');
  const id = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
  const ext = EXT_BY_MIME[mime] || '.png';
  const dir = attachmentsDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + ext);
  if (!fs.existsSync(file)) {
    try {
      fs.writeFileSync(file, buf, { flag: 'wx' });
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
    }
  }
  let display = safeName(name || ('pasted-image' + ext));
  if (!path.extname(display)) display += ext;
  return {
    id,
    kind: 'image',
    name: display,
    mimeType: mime,
    size: buf.length,
    path: file,
  };
}

/**
 * Build an attachment from a local path. Images are copied to the attachment
 * store; text files are inlined; other files stay as path references.
 * @param {string} input
 * @returns {Attachment|null}
 */
function attachmentFromPath(input) {
  let abs = String(input || '').trim();
  if (!abs) return null;
  if (/^file:/i.test(abs)) {
    try { abs = fileURLToPath(abs); } catch { return null; }
  }
  abs = path.resolve(abs);
  let st;
  try { st = fs.statSync(abs); } catch { return null; }
  if (!st.isFile()) return null;
  const name = safeName(path.basename(abs));
  const mime = mimeForPath(abs);
  if (IMAGE_MIMES.has(mime) && st.size <= MAX_IMAGE_BYTES) {
    try {
      const saved = saveImageAttachment(fs.readFileSync(abs), mime, name);
      saved.sourcePath = abs;
      return saved;
    } catch {
      return null;
    }
  }
  const id = crypto.createHash('sha256').update(abs + ':' + st.size + ':' + st.mtimeMs).digest('hex').slice(0, 24);
  if ((mime.startsWith('text/') || TEXT_EXT.has(path.extname(abs).toLowerCase())) && st.size <= MAX_TEXT_BYTES) {
    try {
      const buf = fs.readFileSync(abs);
      if (!looksBinary(buf)) {
        return {
          id,
          kind: 'file',
          name,
          mimeType: mime === 'application/octet-stream' ? 'text/plain' : mime,
          size: st.size,
          path: abs,
          text: buf.toString('utf8'),
        };
      }
    } catch {}
  }
  return {
    id,
    kind: 'file',
    name,
    mimeType: mime,
    size: st.size,
    path: abs,
  };
}

/**
 * Turn pasted paths / file:// URIs into attachments. Returns [] unless every
 * non-comment line is an existing file, so ordinary prose is never consumed.
 * @param {string} text
 * @returns {Attachment[]}
 */
function attachmentsFromPastedText(text) {
  const lines = String(text || '').split(/\r?\n/);
  const paths = [];
  for (const line of lines) {
    let raw = line.trim();
    if (!raw || raw.startsWith('#')) continue;
    if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      raw = raw.slice(1, -1);
    }
    if (!raw) continue;
    paths.push(raw);
    if (paths.length > MAX_ATTACHMENTS) return [];
  }
  if (!paths.length) return [];
  for (const p of paths) {
    try {
      if (!fs.statSync(/^file:/i.test(p) ? fileURLToPath(p) : p).isFile()) return [];
    } catch {
      return [];
    }
  }
  return attachmentsFromPaths(paths);
}

/**
 * @param {string[]} paths
 * @returns {Attachment[]}
 */
function attachmentsFromPaths(paths) {
  const out = [];
  const seen = new Set();
  for (const p of Array.isArray(paths) ? paths : []) {
    if (out.length >= MAX_ATTACHMENTS) break;
    const att = attachmentFromPath(p);
    if (!att || seen.has(att.id)) continue;
    seen.add(att.id);
    out.push(att);
  }
  return out;
}

/**
 * Read and cache an image as base64. Missing/unsupported files return null.
 * @param {Attachment|any} att
 * @returns {string|null}
 */
function imageBase64(att) {
  if (!att || att.kind !== 'image' || !att.path) return null;
  const mime = String(att.mimeType || mimeForPath(att.path)).toLowerCase();
  if (!IMAGE_MIMES.has(mime)) return null;
  let st;
  try { st = fs.statSync(att.path); } catch { return null; }
  const key = st.mtimeMs + ':' + st.ctimeMs + ':' + st.size;
  const cached = imageCache.get(att.path);
  if (cached && cached.key === key) return cached.base64;
  try {
    const base64 = fs.readFileSync(att.path).toString('base64');
    imageCache.delete(att.path);
    imageCache.set(att.path, { key, base64 });
    while (imageCache.size > IMAGE_CACHE_MAX) {
      const oldest = imageCache.keys().next().value;
      if (!oldest) break;
      imageCache.delete(oldest);
    }
    return base64;
  } catch {
    return null;
  }
}

/**
 * @param {Attachment|any} att
 * @returns {string|null}
 */
function imageDataUrl(att) {
  const base64 = imageBase64(att);
  if (!base64) return null;
  const mime = String(att.mimeType || mimeForPath(att.path)).toLowerCase();
  return 'data:' + mime + ';base64,' + base64;
}

/**
 * Turn an attachment into a text block providers can send alongside the
 * prompt. Binary files stay path references for the read tool.
 * @param {Attachment|any} att
 * @returns {string}
 */
function fileTextBlock(att) {
  const name = safeName(att && att.name);
  const filePath = String((att && att.path) || '');
  const size = Number((att && att.size) || 0);
  if (att && typeof att.text === 'string') {
    return '<attached-file name="' + name + '" path="' + filePath + '">\n' +
      att.text + '\n</attached-file>';
  }
  return '[Attached file: ' + name + ' (' + filePath + ', ' + size + ' bytes). ' +
    'Use the read tool if you need its contents.]';
}

/**
 * Describe attachments for UI chips.
 * @param {Attachment|any} att
 * @returns {string}
 */
function attachmentLabel(att) {
  const kind = att && att.kind === 'image' ? 'image' : 'file';
  const name = safeName(att && att.name);
  const size = Number((att && att.size) || 0);
  const kb = Math.max(1, Math.round(size / 1024));
  return '[' + kind + '] ' + name + ' (' + kb + ' KB)';
}

module.exports = {
  MAX_IMAGE_BYTES,
  MAX_TEXT_BYTES,
  MAX_ATTACHMENTS,
  attachmentsDir,
  saveImageAttachment,
  attachmentFromPath,
  attachmentsFromPastedText,
  attachmentsFromPaths,
  imageBase64,
  imageDataUrl,
  fileTextBlock,
  attachmentLabel,
  mimeForPath,
};
