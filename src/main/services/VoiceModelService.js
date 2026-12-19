'use strict';

/**
 * Local speech-to-text models: download, verify, store, serve.
 *
 * The renderer runs Whisper itself (transformers.js on WebGPU, in a worker),
 * but it never talks to huggingface.co. Main downloads the files of a pinned
 * revision, checks each one against the SHA-256 in src/shared/voice-models.js,
 * and serves them back over `ct-voice://` (see voice.ipc.js). So the network,
 * the disk and the integrity check stay here, and the renderer's CSP only has
 * to admit one scheme the app controls.
 *
 * Layout: ~/.claude-terminal/voice-models/<model id>/<file path>, plus a
 * `model.json` written last, once every file is in place. A file only ever
 * reaches its final name through a rename from `.part` after its hash matched,
 * so a file present with the pinned size is a verified file: status() checks
 * sizes, never re-hashes half a gigabyte.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

const { dataDir } = require('../utils/paths');
const {
  LOCAL_VOICE_MODELS,
  ORT_RUNTIME_FILES,
  getLocalVoiceModel,
  modelByRepo,
  downloadUrl,
  totalBytes,
} = require('../../shared/voice-models');

const MODELS_DIR = path.join(dataDir, 'voice-models');
const MANIFEST = 'model.json';

/** Where the onnxruntime-web wasm sits once the renderer is built. */
const ORT_DIR = path.join(__dirname, '..', '..', '..', 'dist', 'voice');

/** At most one progress event per model per this many ms. */
const PROGRESS_INTERVAL_MS = 250;

/** id -> { controller, received, total } */
const downloads = new Map();

function modelDir(model, root = MODELS_DIR) {
  return path.join(root, model.id);
}

function filePath(model, file, root = MODELS_DIR) {
  return path.join(modelDir(model, root), ...file.path.split('/'));
}

function sizeOf(p) {
  try {
    return fs.statSync(p).size;
  } catch {
    return -1;
  }
}

function readManifest(model, root = MODELS_DIR) {
  try {
    return JSON.parse(fs.readFileSync(path.join(modelDir(model, root), MANIFEST), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Whether every file of the pinned revision is on disk. The manifest guards
 * against a model folder left by an older revision whose files happen to share
 * names and sizes with the new one.
 */
function isInstalled(model, root = MODELS_DIR) {
  const manifest = readManifest(model, root);
  if (!manifest || manifest.revision !== model.revision) return false;
  return model.files.every((f) => sizeOf(filePath(model, f, root)) === f.size);
}

function bytesOnDisk(model, root = MODELS_DIR) {
  return model.files.reduce((sum, f) => {
    const s = sizeOf(filePath(model, f, root));
    return sum + (s === f.size ? s : 0);
  }, 0);
}

/** One row per model, for the settings list. */
function status(root = MODELS_DIR) {
  return Object.values(LOCAL_VOICE_MODELS).map((model) => {
    const dl = downloads.get(model.id);
    return {
      id: model.id,
      repo: model.repo,
      totalBytes: totalBytes(model),
      bytesOnDisk: bytesOnDisk(model, root),
      installed: isInstalled(model, root),
      downloading: dl ? { received: dl.received, total: dl.total } : null,
    };
  });
}

function describeDownloadError(err) {
  if (err?.name === 'AbortError') return 'Download cancelled.';
  if (err?.code === 'ENOSPC') return 'Not enough disk space for this model.';
  if (err?.code === 'EACCES' || err?.code === 'EPERM') return `Cannot write to ${MODELS_DIR}.`;
  return err?.message || 'Download failed.';
}

/**
 * Fetch one file to `<name>.part`, hashing it on the way, and rename it only
 * when the hash matches. A mismatch deletes the part: nothing unverified is
 * ever left under a name status() or the protocol would trust.
 */
async function downloadFile(model, file, { signal, onBytes, fetchImpl, root }) {
  const dest = filePath(model, file, root);
  if (sizeOf(dest) === file.size) {
    onBytes(file.size);
    return;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  fs.rmSync(part, { force: true });

  const res = await fetchImpl(downloadUrl(model, file), { signal, redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Hugging Face answered ${res.status} for ${file.path}.`);
  }

  const hash = crypto.createHash('sha256');
  let received = 0;
  const meter = new Transform({
    transform(chunk, _enc, callback) {
      received += chunk.length;
      if (received > file.size) {
        callback(new Error(`${file.path} is larger than expected.`));
        return;
      }
      hash.update(chunk);
      onBytes(chunk.length);
      callback(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(part), { signal });
  } catch (err) {
    fs.rmSync(part, { force: true });
    throw err;
  }

  const digest = hash.digest('hex');
  if (received !== file.size || digest !== file.sha256) {
    fs.rmSync(part, { force: true });
    throw new Error(`${file.path} failed its integrity check; nothing was kept.`);
  }
  fs.renameSync(part, dest);
}

/**
 * Download a model. Resolves once every file is verified and the manifest is
 * written; a second call for a model already downloading joins nothing and is
 * refused, so two downloads never write the same `.part`.
 *
 * @param {string} id
 * @param {Object} [opts]
 * @param {(p: {id: string, received: number, total: number}) => void} [opts.onProgress]
 * @param {typeof fetch} [opts.fetchImpl] - injected by tests
 * @param {string} [opts.root] - injected by tests
 * @returns {Promise<{ok: boolean, error?: string, cancelled?: boolean}>}
 */
async function download(id, { onProgress, fetchImpl = fetch, root = MODELS_DIR } = {}) {
  const model = getLocalVoiceModel(id);
  if (!model) return { ok: false, error: `Unknown voice model "${id}".` };
  if (downloads.has(id)) return { ok: false, error: 'This model is already downloading.' };
  if (isInstalled(model, root)) return { ok: true };

  const controller = new AbortController();
  const state = { controller, received: 0, total: totalBytes(model) };
  downloads.set(id, state);

  let lastEmit = 0;
  const emit = (force) => {
    const now = Date.now();
    if (!force && now - lastEmit < PROGRESS_INTERVAL_MS) return;
    lastEmit = now;
    try {
      onProgress?.({ id, received: state.received, total: state.total });
    } catch { /* a closed window is not the download's problem */ }
  };

  try {
    for (const file of model.files) {
      await downloadFile(model, file, {
        signal: controller.signal,
        fetchImpl,
        root,
        onBytes: (n) => {
          state.received += n;
          emit(false);
        },
      });
    }
    fs.writeFileSync(
      path.join(modelDir(model, root), MANIFEST),
      JSON.stringify({ id: model.id, repo: model.repo, revision: model.revision, installedAt: new Date().toISOString() }, null, 2)
    );
    emit(true);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: describeDownloadError(err), cancelled: err?.name === 'AbortError' };
  } finally {
    downloads.delete(id);
  }
}

function cancel(id) {
  const dl = downloads.get(id);
  if (!dl) return false;
  dl.controller.abort();
  return true;
}

/** Delete a model's files. Refused while it downloads. */
function remove(id, { root = MODELS_DIR } = {}) {
  const model = getLocalVoiceModel(id);
  if (!model) return { ok: false, error: `Unknown voice model "${id}".` };
  if (downloads.has(id)) return { ok: false, error: 'Cancel the download before deleting the model.' };
  fs.rmSync(modelDir(model, root), { recursive: true, force: true });
  return { ok: true };
}

/**
 * Map a `ct-voice://` URL to a file on disk, or null.
 *
 *   ct-voice://models/<org>/<repo>/resolve/<revision>/<file path>
 *   ct-voice://ort/<runtime file>
 *
 * Only names listed in src/shared/voice-models.js resolve, and only for the
 * pinned revision of an installed model: no path from the URL ever reaches
 * path.join unchecked, so `..` has nothing to work with.
 *
 * @param {string} url
 * @param {Object} [opts]
 * @param {string} [opts.root]
 * @param {string} [opts.ortDir]
 * @returns {string|null}
 */
function resolveVoiceUrl(url, { root = MODELS_DIR, ortDir = ORT_DIR } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const segments = parsed.pathname.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return null;
    }
  });
  if (segments.some((s) => s === null)) return null;

  if (parsed.host === 'ort') {
    if (segments.length !== 1 || !ORT_RUNTIME_FILES.includes(segments[0])) return null;
    return path.join(ortDir, segments[0]);
  }

  if (parsed.host === 'models') {
    // <org>/<repo>/resolve/<revision>/<file...>
    if (segments.length < 5 || segments[2] !== 'resolve') return null;
    const model = modelByRepo(`${segments[0]}/${segments[1]}`);
    // transformers.js does not pass the `revision` option to every request it
    // makes: config.json was asked for at `resolve/main`, got a 404 and failed
    // the whole load. What is served here is only ever the pinned revision,
    // downloaded and hash-checked, so `main` is an alias for it, not a way to
    // reach anything else.
    if (!model || (segments[3] !== model.revision && segments[3] !== 'main')) return null;
    const rel = segments.slice(4).join('/');
    const file = model.files.find((f) => f.path === rel);
    if (!file || !isInstalled(model, root)) return null;
    return filePath(model, file, root);
  }

  return null;
}

module.exports = {
  MODELS_DIR,
  ORT_DIR,
  status,
  download,
  cancel,
  remove,
  isInstalled,
  resolveVoiceUrl,
};
