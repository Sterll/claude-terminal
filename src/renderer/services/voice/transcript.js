'use strict';

/**
 * What a transcription becomes before it reaches a composer or a terminal.
 *
 * Whisper was trained on subtitled video, so given silence, breath or a
 * keyboard it confidently "hears" the credits of that video: "Sous-titres
 * réalisés par la communauté d'Amara.org", "Thanks for watching!". Those are
 * dropped when they are the whole take; a sentence that merely contains the
 * words is kept, since the user may well have said them.
 */

const HALLUCINATIONS = [
  /^sous-titres? (réalisés|faits?) (par|pour) .*$/i,
  /^sous-titrage .*$/i,
  // Not "merci" or "thank you" alone: people do say that to Claude.
  // `\s*` before the punctuation: French writes "vidéo !".
  /^merci d'avoir regardé( cette vidéo)?\s*[.!]*$/i,
  /^thanks? (you )?for watching\s*[.!]*$/i,
  /^(please )?subscribe( to (my|the) channel)?\s*[.!]*$/i,
  /^amara\.org.*$/i,
  /^\[?(musique|music|silence|applaudissements|applause|rires|laughter)\]?\s*[.!]*$/i,
  /^[.\s…!?-]*$/,
];

/**
 * @param {string} text - raw model output
 * @returns {string} what to insert, '' when there is nothing worth inserting
 */
function cleanTranscript(text) {
  const trimmed = String(text || '')
    // Whisper sometimes breaks a take into lines; a composer or a CLI prompt
    // would read a newline as "send".
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!trimmed) return '';
  if (HALLUCINATIONS.some((re) => re.test(trimmed))) return '';
  return trimmed;
}

/**
 * The separator to put before dictated text, given what precedes the caret.
 * Dictating twice in a row should read "first sentence. Second one", not
 * "first sentence.Second one".
 *
 * @param {string} before - the text just before the insertion point
 * @returns {string}
 */
function joinPrefix(before) {
  if (!before) return '';
  return /\s$/.test(before) ? '' : ' ';
}

module.exports = { cleanTranscript, joinPrefix, HALLUCINATIONS };
