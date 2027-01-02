/**
 * The notes left on an image or a video (chat/mediaReview.js), and what they
 * become for the session: a text that numbers them, and the pictures they were
 * left on with the same numbers drawn in.
 *
 * A note is `{ at, order, shapes, text, frame }`. `at` is the time in the video
 * of the frame it is about, 0 for an image. Shapes are kept as fractions of the
 * picture, so that what was drawn over a small player lands at the same place
 * on the full frame. `frame` is that frame, copied when the note was started.
 */

'use strict';

const { t, getCurrentLanguage } = require('../../../i18n');

/** What the API keeps of an image: past this it is scaled down anyway. */
const MAX_EDGE = 1568;
/** Under this, a mark would hide what it points at. */
const MIN_EDGE = 640;
/** Two times of one video under this apart are the same frame. */
const SAME_FRAME = 0.008;

// On the picture, so out of the theme's reach: one colour no artwork blends
// with, edged in white for the one that does.
const MARK = '#ff2d55';
const EDGE = '#ffffff';
const CAPTION_BACK = '#111111';
/** Around a place that was only clicked, in strokes. */
const RING = 8;

const sameFrame = (a, b) => Math.abs(a - b) < SAME_FRAME;
const inOrder = (notes) => [...notes].sort((a, b) => (sameFrame(a.at, b.at) ? a.order - b.order : a.at - b.at));

/** Cut rather than rounded: a time past the frame would name the next one. */
function formatTime(seconds) {
  const cut = Math.floor(Math.max(0, seconds) * 100 + 1e-4) / 100;
  const number = (n, digits) => n.toLocaleString(getCurrentLanguage(), { minimumIntegerDigits: digits, minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return cut < 60 ? `${number(cut, 1)} s` : `${Math.floor(cut / 60)}:${number(cut % 60, 2)}`;
}

/** The size a picture is sent in. */
function outputSize({ width, height }) {
  const long = Math.max(width, height);
  const scale = long > MAX_EDGE ? MAX_EDGE / long : Math.max(1, MIN_EDGE / long);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function trace(ctx, shape, size, unit) {
  const [first, ...rest] = shape.points.map(([x, y]) => [x * size.width, y * size.height]);
  const last = rest[rest.length - 1] || first;
  ctx.beginPath();
  if (shape.kind === 'spot') {
    ctx.arc(first[0], first[1], unit * RING, 0, Math.PI * 2);
  } else if (shape.kind === 'box') {
    ctx.rect(first[0], first[1], last[0] - first[0], last[1] - first[1]);
  } else {
    ctx.moveTo(first[0], first[1]);
    for (const [x, y] of rest) ctx.lineTo(x, y);
    if (shape.kind === 'arrow') {
      const angle = Math.atan2(last[1] - first[1], last[0] - first[0]);
      for (const side of [-1, 1]) {
        ctx.moveTo(last[0], last[1]);
        ctx.lineTo(last[0] - unit * 7 * Math.cos(angle + side * 0.5), last[1] - unit * 7 * Math.sin(angle + side * 0.5));
      }
    }
  }
  ctx.stroke();
}

/** Where a note's number goes: off the top left of what it drew, kept inside. */
function numberSpot(shapes, size, radius, ring) {
  const inside = (value, max) => Math.min(Math.max(value, radius), max - radius);
  const first = (axis, length) => Math.min(...shapes.flatMap((shape) =>
    shape.points.map((point) => point[axis] * length - (shape.kind === 'spot' ? ring : 0))));
  return [
    inside(first(0, size.width) - radius, size.width),
    inside(first(1, size.height) - radius, size.height),
  ];
}

/**
 * Draws the marks of some notes over a picture of that size.
 * @param {CanvasRenderingContext2D} ctx
 * @param {{ width: number, height: number }} size
 * @param {Array<{ number: number, shapes: Array<object> }>} notes
 */
function drawMarks(ctx, size, notes) {
  const unit = Math.max(2, Math.max(size.width, size.height) / 400);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const { shapes } of notes) {
    for (const [color, width] of [[EDGE, unit * 2.2], [MARK, unit * 1.3]]) {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      for (const shape of shapes) trace(ctx, shape, size, unit);
    }
  }
  const radius = Math.max(9, unit * 4.5);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `600 ${Math.round(radius * 1.25)}px sans-serif`;
  for (const { number, shapes } of notes) {
    if (!shapes.length) continue;
    const [x, y] = numberSpot(shapes, size, radius, unit * RING);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.fillStyle = MARK;
    ctx.fill();
    ctx.strokeStyle = EDGE;
    ctx.lineWidth = Math.max(1, unit * 0.5);
    ctx.stroke();
    ctx.fillStyle = EDGE;
    ctx.fillText(String(number), x, y);
  }
}

/** A copy of a picture, at the size it would be sent in. */
function copyPicture(source, natural) {
  const size = outputSize(natural);
  const canvas = document.createElement('canvas');
  Object.assign(canvas, size);
  canvas.getContext('2d').drawImage(source, 0, 0, size.width, size.height);
  return canvas;
}

/** One picture with its marks, and a caption under it rather than over it. */
function pictureOf(copy, notes, name, caption) {
  const bar = caption ? Math.max(24, Math.round(copy.width / 40)) : 0;
  const canvas = document.createElement('canvas');
  canvas.width = copy.width;
  canvas.height = copy.height + bar;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(copy, 0, 0);
  drawMarks(ctx, copy, notes);
  if (bar) {
    ctx.fillStyle = CAPTION_BACK;
    ctx.fillRect(0, copy.height, canvas.width, bar);
    ctx.fillStyle = EDGE;
    ctx.textAlign = 'left';
    ctx.font = `${Math.round(bar * 0.6)}px sans-serif`;
    ctx.fillText(caption, bar * 0.4, copy.height + bar / 2, canvas.width - bar * 0.8);
  }
  const url = canvas.toDataURL('image/jpeg', 0.92);
  return { base64: url.slice(url.indexOf(',') + 1), mediaType: 'image/jpeg', name, dataUrl: url };
}

const baseName = (path) => String(path || '').split(/[\\/]/).pop();

/**
 * The pictures of a review: one frame per moment of a video, one picture for
 * an image, and none for an image nothing was drawn on when the session can
 * read the file the text names.
 *
 * @param {{ name: string, kind: 'image'|'video', notes: object[], copy?: HTMLCanvasElement }} review
 *   `name` is the path as the session knows it, empty for an image without one
 */
function reviewPictures({ name, kind, notes, copy }) {
  const numbered = inOrder(notes).map((note, i) => ({ ...note, number: i + 1 }));
  const file = baseName(name) || 'image';
  if (kind === 'image') {
    return copy && (!name || numbered.some((note) => note.shapes.length)) ? [pictureOf(copy, numbered, file)] : [];
  }
  const moments = [];
  for (const note of numbered) {
    const last = moments[moments.length - 1];
    if (last && sameFrame(last[0].at, note.at)) last.push(note);
    else moments.push([note]);
  }
  return moments.filter((moment) => moment.some((note) => note.frame)).map((moment) => pictureOf(
    moment.find((note) => note.frame).frame, moment, file,
    `${file}   ${formatTime(moment[0].at)}   ${moment.map((note) => `n° ${note.number}`).join(', ')}`,
  ));
}

/** The review in words, each note under the number its picture carries. */
function reviewText({ name, kind, notes }) {
  if (!notes.length) return '';
  const lines = inOrder(notes).map((note, i) => {
    const text = note.text.trim().replace(/\n/g, '\n   ') || t('chat.mediaMarked');
    return `${i + 1}. ${kind === 'video' ? `${t('chat.mediaAt', { time: formatTime(note.at) })} ` : ''}${text}`;
  });
  return [name ? t('chat.mediaReviewOf', { name }) : t('chat.mediaReviewImage'), ...lines].join('\n');
}

module.exports = { formatTime, outputSize, sameFrame, inOrder, drawMarks, copyPicture, reviewPictures, reviewText };
