'use strict';

/**
 * Local speech-to-text models: what can be downloaded, from where, and how it
 * is checked.
 *
 * Shared by main (VoiceModelService downloads and serves the files over
 * `ct-voice://`) and the renderer (the settings list and the worker's dtype
 * choice), so both agree on one list without either asking the other.
 *
 * Every model is pinned to a Hugging Face commit, and every file to its size
 * and SHA-256. A download that does not hash to the pinned value is thrown
 * away: the files end up executed by onnxruntime in the renderer, so "whatever
 * huggingface.co served today" is not good enough. Bumping a model means
 * updating the revision and the hashes together.
 *
 * Measured in Electron 43 on WebGPU (RTX-class GPU), 8.8 s of French speech:
 * turbo transcribed it word for word in 1.6 s warm, small in 1.2 s. The same
 * small model on the single-threaded WASM backend took 25 s, which is why the
 * local engine requires WebGPU rather than falling back to the CPU.
 */

const HF_HOST = 'https://huggingface.co';

/** Files every Whisper pipeline reads besides its two ONNX graphs. */
function configFiles(hashes) {
  return [
    { path: 'config.json', ...hashes.config },
    { path: 'generation_config.json', ...hashes.generation },
    { path: 'preprocessor_config.json', ...hashes.preprocessor },
    { path: 'tokenizer.json', ...hashes.tokenizer },
    { path: 'tokenizer_config.json', ...hashes.tokenizerConfig },
  ];
}

const LOCAL_VOICE_MODELS = {
  turbo: {
    id: 'turbo',
    repo: 'onnx-community/whisper-large-v3-turbo',
    revision: '360ebcde2559d60bb474678be3c1de9ef347d01a',
    // q4f16 on both graphs: 563 MB instead of 1.6 GB for the fp16 encoder, and
    // it still transcribed the test sentence exactly.
    dtype: { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
    requiresShaderF16: true,
    files: [
      ...configFiles({
        config: { size: 1332, sha256: '35cd83669f75bc2867f3b3a4461850392d5e308cd6ea951c3700539883c28df1' },
        generation: { size: 3897, sha256: '16f95291d2f47c944d3c2b19390bba7965666555c1ea2a0bdc850d1fab45612f' },
        preprocessor: { size: 340, sha256: '7ccc62c6f2765af1f3b46c00c9b5894426835a05021c8b9c01eecb6dfb542711' },
        tokenizer: { size: 2480617, sha256: '6d8cbd7cd0d8d5815e478dac67b85a26bbe77c1f5e0c6d76d1ce2abc0e5f21ca' },
        tokenizerConfig: { size: 282843, sha256: '844b642c73a91359722f47b35705f7174686df33d252695d8572cf9ac03a6389' },
      }),
      { path: 'onnx/encoder_model_q4f16.onnx', size: 369974078, sha256: 'aafd3383f1aa372db0825a885730ebbbae7e34871ec0460428663c69641a63d0' },
      { path: 'onnx/decoder_model_merged_q4f16.onnx', size: 193505017, sha256: '45981cdd958a4c8e1447839850d2e6e27e30974ccbe31b4a1e5ebe9ad8965a5f' },
    ],
  },
  small: {
    id: 'small',
    repo: 'onnx-community/whisper-small',
    revision: '36050c46d777d46dc4b5f43f6d90574fc38f8732',
    dtype: { encoder_model: 'fp16', decoder_model_merged: 'q4' },
    requiresShaderF16: true,
    files: [
      ...configFiles({
        config: { size: 2227, sha256: '457854d452f17661e197d74aee12b8e74fb75ba30ebfaa7426d0d61ea1e08a18' },
        generation: { size: 3893, sha256: 'f538b28220c6a6d6f1af1458d4141cacb4ef4963df3de98a19490440c412ddf0' },
        preprocessor: { size: 339, sha256: 'a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d' },
        tokenizer: { size: 2480466, sha256: '27fc476bfe7f17299480be2273fc0608e4d5a99aba2ab5dec5374b4482d1a566' },
        tokenizerConfig: { size: 282683, sha256: '2a4c4281cf9f51ac6ccc406fdc711a087afe6530f671fa7b80953edc498275ce' },
      }),
      { path: 'onnx/encoder_model_fp16.onnx', size: 176607756, sha256: '5549cd8666ff4b694ceb128bfa48b95bdcceec29075cf2c2212f90002cc058de' },
      { path: 'onnx/decoder_model_merged_q4.onnx', size: 233149327, sha256: '795c61b344576719c2b249cc9911c78b4cc552c8c6a5407be21a3380a0791b13' },
    ],
  },
};

const DEFAULT_LOCAL_VOICE_MODEL = 'turbo';

/**
 * The onnxruntime-web files the worker loads at runtime. The JS of the WebGPU
 * build is bundled into the worker; only the wasm and its loader are fetched,
 * from `ct-voice://ort/`. Copied to dist/voice/ by scripts/build-renderer.js.
 */
const ORT_RUNTIME_FILES = [
  'ort-wasm-simd-threaded.asyncify.mjs',
  'ort-wasm-simd-threaded.asyncify.wasm',
];

const VOICE_SCHEME = 'ct-voice';

function totalBytes(model) {
  return model.files.reduce((sum, f) => sum + f.size, 0);
}

function getLocalVoiceModel(id) {
  return Object.prototype.hasOwnProperty.call(LOCAL_VOICE_MODELS, id) ? LOCAL_VOICE_MODELS[id] : null;
}

/** The model whose repository is `repo`, or null. */
function modelByRepo(repo) {
  return Object.values(LOCAL_VOICE_MODELS).find((m) => m.repo === repo) || null;
}

function downloadUrl(model, file) {
  return `${HF_HOST}/${model.repo}/resolve/${model.revision}/${file.path}`;
}

/**
 * Whisper language names, by the ISO codes the settings store. transformers.js
 * wants the name, Groq the code.
 */
const WHISPER_LANGUAGES = {
  fr: 'french',
  en: 'english',
  es: 'spanish',
  id: 'indonesian',
  zh: 'chinese',
  pt: 'portuguese',
  de: 'german',
  it: 'italian',
};

/**
 * The language to transcribe in, from the `voiceLanguage` setting.
 *
 * 'app' follows the interface language, which is what someone dictating in
 * the app almost always speaks. 'auto' lets Whisper detect it, which works on
 * long takes and misfires on short ones ("ok" in French comes back English).
 *
 * @param {string|undefined} setting
 * @param {string|undefined} appLanguage - e.g. 'fr', 'zh-CN', 'pt-BR'
 * @returns {string|null} ISO code, or null for auto-detection
 */
function resolveVoiceLanguage(setting, appLanguage) {
  const value = setting || 'app';
  if (value === 'auto') return null;
  const code = value === 'app' ? String(appLanguage || '').slice(0, 2).toLowerCase() : value;
  return Object.prototype.hasOwnProperty.call(WHISPER_LANGUAGES, code) ? code : null;
}

module.exports = {
  HF_HOST,
  LOCAL_VOICE_MODELS,
  DEFAULT_LOCAL_VOICE_MODEL,
  ORT_RUNTIME_FILES,
  VOICE_SCHEME,
  WHISPER_LANGUAGES,
  totalBytes,
  getLocalVoiceModel,
  modelByRepo,
  downloadUrl,
  resolveVoiceLanguage,
};
