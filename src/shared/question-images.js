/**
 * Images the user attaches to an answer in an AskUserQuestion card.
 *
 * The tool's answers are strings, with no room for an image. The images go to
 * the CLI as a message of their own, pushed just before the answer: the CLI
 * holds a message that arrives while a tool runs and hands it to the model
 * with that tool's result, in the same turn (it records it as a
 * `queued_command` attachment). Measured on CLI 2.1.355: the model has the
 * answer and its images together, with no extra turn.
 *
 * What ties the two is in the text. An answer ends on `[Image n]` tags,
 * numbered across the whole card, and the message carrying the images names
 * the tool call it belongs to, so a replayed transcript puts each image back
 * under the question it answered.
 */

'use strict';

/** The media types the Messages API accepts in an image block. */
const IMAGE_MEDIA_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** How many images one card may carry, all its questions together. */
const MAX_QUESTION_IMAGES = 5;

const LEAD = 'The user attached images to their answer to your question. [Image n] in the answer is the nth image below.';
const FRAME = /^<question-images tool-use-id="([\w-]*)" count="(\d+)"\/>$/;
const TRAILING_TAGS = /(?:\s*\[Image \d+\])+$/;

/**
 * An answer with the tags of its images: `like this one [Image 1] [Image 2]`.
 * An answer made of images alone is its tags.
 *
 * @param {string} answer
 * @param {number} from how many images the card's earlier questions carry
 * @param {number} count how many this one does
 * @returns {string}
 */
function tagAnswer(answer, from, count) {
  const tags = [];
  for (let n = from + 1; n <= from + count; n++) tags.push(`[Image ${n}]`);
  return [answer, ...tags].filter(Boolean).join(' ');
}

/**
 * The answer as the user gave it, and the images its tags name.
 *
 * Only tags at its end, and only when every one of them names an image there
 * is: with the images missing (a replay whose window starts after them), or a
 * number the user typed, the answer is left whole.
 *
 * @template T
 * @param {string} answer
 * @param {T[]} [images] the card's images, in order
 * @returns {{ text: string, images: T[] }}
 */
function readTaggedAnswer(answer, images) {
  const tail = Array.isArray(images) && images.length ? TRAILING_TAGS.exec(answer) : null;
  if (!tail) return { text: answer, images: [] };
  const named = [...tail[0].matchAll(/\d+/g)].map(([n]) => images[Number(n) - 1]);
  if (named.some((image) => !image)) return { text: answer, images: [] };
  return { text: answer.slice(0, tail.index), images: named };
}

/** The text of the message that carries the images. */
function questionImagesText(toolUseId, count) {
  const id = String(toolUseId || '').replace(/[^\w-]/g, '');
  return `${LEAD}\n<question-images tool-use-id="${id}" count="${count}"/>`;
}

/**
 * The tool call whose images a message carries, or null for any other
 * message. Only the whole text questionImagesText() writes reads as one: a
 * prompt quoting it is its author's.
 *
 * @param {string} text
 * @returns {{ toolUseId: string, count: number }|null}
 */
function parseQuestionImagesText(text) {
  if (typeof text !== 'string' || !text.startsWith(`${LEAD}\n`)) return null;
  const match = FRAME.exec(text.slice(LEAD.length + 1).trimEnd());
  return match ? { toolUseId: match[1], count: Number(match[2]) } : null;
}

/**
 * What the renderer handed over, down to the images the API takes.
 * @param {unknown} images
 * @returns {Array<{ base64: string, mediaType: string }>}
 */
function usableImages(images) {
  if (!Array.isArray(images)) return [];
  return images
    .filter((i) => i && typeof i.base64 === 'string' && i.base64 && IMAGE_MEDIA_TYPES.includes(i.mediaType))
    .slice(0, MAX_QUESTION_IMAGES)
    .map(({ base64, mediaType }) => ({ base64, mediaType }));
}

module.exports = {
  MAX_QUESTION_IMAGES,
  tagAnswer,
  readTaggedAnswer,
  questionImagesText,
  parseQuestionImagesText,
  usableImages,
};
