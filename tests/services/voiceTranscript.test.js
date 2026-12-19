/**
 * What a Whisper transcription becomes before it is inserted.
 */

const { cleanTranscript, joinPrefix } = require('../../src/renderer/services/voice/transcript');

describe('cleanTranscript', () => {
  test('trims the leading space Whisper puts on every take', () => {
    expect(cleanTranscript(' Bonjour Claude.')).toBe('Bonjour Claude.');
  });

  test('joins lines, since a newline would send the prompt', () => {
    expect(cleanTranscript('Ouvre le projet.\nPuis lance les tests.')).toBe('Ouvre le projet. Puis lance les tests.');
  });

  test.each([
    "Sous-titres réalisés par la communauté d'Amara.org",
    'Sous-titrage ST\' 501',
    "Merci d'avoir regardé cette vidéo !",
    'Thanks for watching!',
    '[Musique]',
    '...',
    '   ',
  ])('drops the silence hallucination %j', (text) => {
    expect(cleanTranscript(text)).toBe('');
  });

  test.each([
    'Merci',
    'Thank you',
    'Merci beaucoup Claude, ça marche.',
    "J'ai lu les sous-titres réalisés par l'équipe, corrige-les.",
  ])('keeps %j, which people do say', (text) => {
    expect(cleanTranscript(text)).toBe(text);
  });
});

describe('joinPrefix', () => {
  test('nothing before: no separator', () => expect(joinPrefix('')).toBe(''));
  test('text before: one space', () => expect(joinPrefix('Premier.')).toBe(' '));
  test('already spaced: no second space', () => expect(joinPrefix('Premier. ')).toBe(''));
  test('after a newline: nothing', () => expect(joinPrefix('ligne\n')).toBe(''));
});
