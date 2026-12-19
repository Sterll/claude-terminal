/**
 * Which language a take is transcribed in, from the `voiceLanguage` setting.
 */

const { resolveVoiceLanguage, WHISPER_LANGUAGES, downloadUrl, LOCAL_VOICE_MODELS } = require('../../src/shared/voice-models');

describe('resolveVoiceLanguage', () => {
  test('"app" (and no setting) follows the interface language', () => {
    expect(resolveVoiceLanguage('app', 'fr')).toBe('fr');
    expect(resolveVoiceLanguage(undefined, 'fr')).toBe('fr');
    expect(resolveVoiceLanguage('', 'en')).toBe('en');
  });

  test('regional interface codes map to the Whisper language', () => {
    expect(resolveVoiceLanguage('app', 'zh-CN')).toBe('zh');
    expect(resolveVoiceLanguage('app', 'pt-BR')).toBe('pt');
  });

  test('"auto" lets Whisper detect', () => {
    expect(resolveVoiceLanguage('auto', 'fr')).toBeNull();
  });

  test('an explicit code wins over the interface', () => {
    expect(resolveVoiceLanguage('en', 'fr')).toBe('en');
  });

  test('a code Whisper is not given a name for falls back to detection', () => {
    expect(resolveVoiceLanguage('xx', 'fr')).toBeNull();
    expect(resolveVoiceLanguage('app', 'ja')).toBeNull();
  });

  test('every interface language has a Whisper name', () => {
    for (const code of ['fr', 'en', 'es', 'id', 'zh', 'pt']) expect(WHISPER_LANGUAGES[code]).toBeTruthy();
  });
});

test('downloads go to the pinned commit, never to a branch', () => {
  const model = LOCAL_VOICE_MODELS.turbo;
  expect(downloadUrl(model, model.files[0])).toBe(`https://huggingface.co/${model.repo}/resolve/${model.revision}/config.json`);
});
