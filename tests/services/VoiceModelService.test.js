/**
 * @jest-environment node
 */

/**
 * Local voice models (main process): download, integrity check, and the
 * `ct-voice://` path resolution the renderer's worker is served through.
 *
 * The shipped catalog pins real Hugging Face files of hundreds of megabytes,
 * so the service is exercised against a stand-in catalog of a few bytes whose
 * hashes are computed here. Everything else, including the stream pipeline
 * and the rename from `.part`, is the real code on a real temp directory.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const FILES = {
  'config.json': '{"model_type":"whisper"}',
  'onnx/encoder_model.onnx': 'encoder-bytes-0123456789',
  'onnx/decoder_model_merged.onnx': 'decoder-bytes-abcdef',
};

jest.mock('../../src/shared/voice-models', () => {
  const actual = jest.requireActual('../../src/shared/voice-models');
  const crypto = require('crypto');
  const h = (s) => crypto.createHash('sha256').update(s).digest('hex');
  const files = {
    'config.json': '{"model_type":"whisper"}',
    'onnx/encoder_model.onnx': 'encoder-bytes-0123456789',
    'onnx/decoder_model_merged.onnx': 'decoder-bytes-abcdef',
  };
  const tiny = {
    id: 'tiny',
    repo: 'onnx-community/whisper-tiny-test',
    revision: 'a'.repeat(40),
    dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
    files: Object.entries(files).map(([p, c]) => ({ path: p, size: Buffer.byteLength(c), sha256: h(c) })),
  };
  const models = { tiny };
  return {
    ...actual,
    LOCAL_VOICE_MODELS: models,
    getLocalVoiceModel: (id) => (Object.prototype.hasOwnProperty.call(models, id) ? models[id] : null),
    modelByRepo: (repo) => Object.values(models).find((m) => m.repo === repo) || null,
  };
});

const service = require('../../src/main/services/VoiceModelService');
const { LOCAL_VOICE_MODELS } = require('../../src/shared/voice-models');

const MODEL = LOCAL_VOICE_MODELS.tiny;
let root;
let ortDir;

/** A fetch that serves FILES, with optional per-path overrides. */
function fakeFetch(overrides = {}) {
  const calls = [];
  const impl = jest.fn(async (url, opts) => {
    calls.push(url);
    const rel = url.split(`/resolve/${MODEL.revision}/`)[1];
    if (opts?.signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    const body = Object.prototype.hasOwnProperty.call(overrides, rel) ? overrides[rel] : FILES[rel];
    if (body === undefined) return new Response('missing', { status: 404 });
    return new Response(body, { status: 200 });
  });
  impl.calls = calls;
  return impl;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-voice-models-'));
  ortDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-voice-ort-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(ortDir, { recursive: true, force: true });
});

describe('download', () => {
  test('fetches the pinned revision, verifies every file and marks the model installed', async () => {
    const fetchImpl = fakeFetch();
    const progress = [];
    const res = await service.download('tiny', { fetchImpl, root, onProgress: (p) => progress.push(p) });

    expect(res).toEqual({ ok: true });
    expect(fetchImpl.calls).toEqual(MODEL.files.map((f) => `https://huggingface.co/${MODEL.repo}/resolve/${MODEL.revision}/${f.path}`));
    for (const [rel, content] of Object.entries(FILES)) {
      expect(fs.readFileSync(path.join(root, 'tiny', ...rel.split('/')), 'utf8')).toBe(content);
    }
    expect(service.isInstalled(MODEL, root)).toBe(true);
    const last = progress[progress.length - 1];
    expect(last.received).toBe(last.total);
  });

  test('a file that does not hash to the pinned value is thrown away', async () => {
    // Same size, different bytes: only the hash can tell.
    const tampered = 'decoder-bytes-ABCDEF';
    expect(tampered.length).toBe(FILES['onnx/decoder_model_merged.onnx'].length);
    const res = await service.download('tiny', { fetchImpl: fakeFetch({ 'onnx/decoder_model_merged.onnx': tampered }), root });

    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/integrity/);
    const dest = path.join(root, 'tiny', 'onnx', 'decoder_model_merged.onnx');
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(service.isInstalled(MODEL, root)).toBe(false);
  });

  test('a file larger than pinned is refused before it is fully written', async () => {
    const res = await service.download('tiny', {
      fetchImpl: fakeFetch({ 'config.json': `${FILES['config.json']}${' '.repeat(1000)}` }),
      root,
    });
    expect(res.ok).toBe(false);
    expect(fs.existsSync(path.join(root, 'tiny', 'config.json'))).toBe(false);
  });

  test('a server error names the file and leaves nothing behind', async () => {
    const res = await service.download('tiny', {
      fetchImpl: jest.fn(async () => new Response('nope', { status: 503 })),
      root,
    });
    expect(res).toEqual({ ok: false, error: expect.stringContaining('503'), cancelled: false });
    expect(service.isInstalled(MODEL, root)).toBe(false);
  });

  test('files already verified on disk are not downloaded again', async () => {
    await service.download('tiny', { fetchImpl: fakeFetch(), root });
    // The manifest is what a new revision would invalidate; drop it to force a pass.
    fs.rmSync(path.join(root, 'tiny', 'model.json'));
    const fetchImpl = fakeFetch();
    const res = await service.download('tiny', { fetchImpl, root });
    expect(res.ok).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test('cancel stops the download and reports it as cancelled', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetchImpl = jest.fn(async (_url, opts) => {
      await gate;
      if (opts.signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      return new Response('x', { status: 200 });
    });
    const pending = service.download('tiny', { fetchImpl, root });
    expect(service.status(root).find((m) => m.id === 'tiny').downloading).toEqual({ received: 0, total: expect.any(Number) });
    expect(service.cancel('tiny')).toBe(true);
    release();
    const res = await pending;
    expect(res.cancelled).toBe(true);
    expect(service.status(root).find((m) => m.id === 'tiny').downloading).toBeNull();
  });

  test('a second download of the same model is refused while the first runs', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const first = service.download('tiny', {
      fetchImpl: jest.fn(async (url) => { await gate; return fakeFetch()(url, {}); }),
      root,
    });
    const second = await service.download('tiny', { fetchImpl: fakeFetch(), root });
    expect(second.ok).toBe(false);
    release();
    expect((await first).ok).toBe(true);
  });

  test('an unknown model id is refused', async () => {
    expect(await service.download('nope', { fetchImpl: fakeFetch(), root })).toEqual({ ok: false, error: expect.stringContaining('nope') });
  });
});

describe('remove', () => {
  test('deletes the model folder', async () => {
    await service.download('tiny', { fetchImpl: fakeFetch(), root });
    expect(service.remove('tiny', { root })).toEqual({ ok: true });
    expect(fs.existsSync(path.join(root, 'tiny'))).toBe(false);
  });
});

describe('resolveVoiceUrl', () => {
  const base = `ct-voice://models/${MODEL.repo}/resolve/${MODEL.revision}`;

  beforeEach(async () => {
    await service.download('tiny', { fetchImpl: fakeFetch(), root });
  });

  test('serves a listed file of the pinned revision of an installed model', () => {
    expect(service.resolveVoiceUrl(`${base}/onnx/encoder_model.onnx`, { root, ortDir }))
      .toBe(path.join(root, 'tiny', 'onnx', 'encoder_model.onnx'));
  });

  test('refuses anything the catalog does not list', () => {
    const refused = [
      `${base}/onnx/other.onnx`,
      `${base}/../../../../etc/passwd`,
      `${base}/onnx/%2e%2e/%2e%2e/model.json`,
      `${base}/model.json`,
      `ct-voice://models/${MODEL.repo}/resolve/${'b'.repeat(40)}/config.json`,
      `ct-voice://models/${MODEL.repo}/resolve/dev/config.json`,
      `ct-voice://models/someone/else/resolve/${MODEL.revision}/config.json`,
      `ct-voice://models/${MODEL.repo}/blob/${MODEL.revision}/config.json`,
      'ct-voice://elsewhere/config.json',
      'not a url',
    ];
    for (const url of refused) expect([url, service.resolveVoiceUrl(url, { root, ortDir })]).toEqual([url, null]);
  });

  test('"main" serves the pinned revision, since transformers.js asks for config.json there', () => {
    expect(service.resolveVoiceUrl(`ct-voice://models/${MODEL.repo}/resolve/main/config.json`, { root, ortDir }))
      .toBe(path.join(root, 'tiny', 'config.json'));
  });

  test('refuses a model that is not fully installed', () => {
    fs.rmSync(path.join(root, 'tiny', 'onnx', 'decoder_model_merged.onnx'));
    expect(service.resolveVoiceUrl(`${base}/config.json`, { root, ortDir })).toBeNull();
  });

  test('serves only the listed onnxruntime files', () => {
    expect(service.resolveVoiceUrl('ct-voice://ort/ort-wasm-simd-threaded.asyncify.wasm', { root, ortDir }))
      .toBe(path.join(ortDir, 'ort-wasm-simd-threaded.asyncify.wasm'));
    expect(service.resolveVoiceUrl('ct-voice://ort/ort.all.min.js', { root, ortDir })).toBeNull();
    expect(service.resolveVoiceUrl('ct-voice://ort/..%2F..%2Fpackage.json', { root, ortDir })).toBeNull();
    expect(service.resolveVoiceUrl('ct-voice://ort/a/ort-wasm-simd-threaded.asyncify.wasm', { root, ortDir })).toBeNull();
  });
});

describe('the shipped catalog', () => {
  const real = jest.requireActual('../../src/shared/voice-models');

  test('pins every model to a commit and every file to a size and a SHA-256', () => {
    for (const model of Object.values(real.LOCAL_VOICE_MODELS)) {
      expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(model.repo).toMatch(/^onnx-community\/whisper-[\w.-]+$/);
      const paths = model.files.map((f) => f.path);
      expect(new Set(paths).size).toBe(paths.length);
      for (const f of model.files) {
        expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(Number.isInteger(f.size) && f.size > 0).toBe(true);
        expect(f.path).not.toMatch(/\.\.|^\/|\\/);
      }
      // The two graphs the worker loads must be the dtype the catalog names.
      for (const [graph, dtype] of Object.entries(model.dtype)) {
        expect(paths).toContain(`onnx/${graph}_${dtype}.onnx`);
      }
      for (const name of ['config.json', 'generation_config.json', 'preprocessor_config.json', 'tokenizer.json', 'tokenizer_config.json']) {
        expect(paths).toContain(name);
      }
    }
    expect(real.LOCAL_VOICE_MODELS[real.DEFAULT_LOCAL_VOICE_MODEL]).toBeTruthy();
  });

  test('sha256 helper sanity', () => {
    expect(sha256('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});
