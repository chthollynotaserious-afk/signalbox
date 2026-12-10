'use strict';
// Patch Artifact contract: pure helpers for pulling a unified diff out of an
// external node's text answer and rejecting shapes we refuse to carry.
// Applying and scope-checking happens in dispatch.cjs inside a throwaway worktree.

const MAX_PATCH_BYTES = 512 * 1024;
const MAX_PATCH_FILES = 200;
const ALLOWED_MODES = new Set(['100644', '100755']);
const FENCE = /```[^\r\n]*\r?\n([\s\S]*?)```/g;

function looksLikeDiff(text) {
  return /^diff --git a\/.+ b\/.+$/m.test(text);
}

function withTrailingNewline(text) {
  return text.endsWith('\n') ? text : text + '\n';
}

// Prefers the last fenced block that looks like a git diff; otherwise accepts a
// bare diff (what `extract_last_fence` custom nodes return). Returns null if none.
function extractPatch(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  let last = null;
  let match;
  FENCE.lastIndex = 0;
  while ((match = FENCE.exec(source)) !== null) {
    if (looksLikeDiff(match[1])) last = match[1];
  }
  if (last !== null) return withTrailingNewline(last);
  const bare = source.trim();
  return bare.startsWith('diff --git ') && looksLikeDiff(bare) ? withTrailingNewline(bare) : null;
}

// Rejects shapes that cannot be reviewed safely as a plain text diff.
function prescreenPatch(patch) {
  if (Buffer.byteLength(patch) > MAX_PATCH_BYTES) return { ok: false, reason: 'patch_too_large' };
  let files = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      files += 1;
      if (/["\\]/.test(line)) return { ok: false, reason: 'unsupported_path_quoting' };
    } else if (/^(?:rename|copy) (?:from|to) /.test(line) || /^(?:similarity|dissimilarity) index /.test(line)) {
      return { ok: false, reason: 'unsupported_rename_or_copy' };
    } else if (/^GIT binary patch/.test(line) || /^Binary files /.test(line)) {
      return { ok: false, reason: 'unsupported_binary' };
    } else {
      const mode = /^(?:old mode|new mode|new file mode|deleted file mode) (\d+)$/.exec(line);
      if (mode && !ALLOWED_MODES.has(mode[1])) return { ok: false, reason: 'unsupported_file_mode' };
    }
  }
  if (files === 0) return { ok: false, reason: 'no_files' };
  if (files > MAX_PATCH_FILES) return { ok: false, reason: 'too_many_files' };
  return { ok: true, files };
}

// Instruction block prepended to the task when `deliver_patch` is requested.
function patchContractPrompt(allowedPaths) {
  return '[signalbox patch_contract: Reply with exactly one unified diff inside a single ```diff fenced block, '
    + 'in `git diff` format with a/ and b/ prefixes and paths relative to the repository root. '
    + 'Do not rename, copy, or change binary files or symlinks. '
    + `Touch only these paths: ${allowedPaths.join(', ')}. `
    + 'Put explanations outside the fenced block.]';
}

module.exports = { MAX_PATCH_BYTES, MAX_PATCH_FILES, extractPatch, prescreenPatch, patchContractPrompt };
