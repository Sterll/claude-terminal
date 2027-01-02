/**
 * An image or a video over the whole window, to say what is wrong with it where
 * it is wrong: circle a place, or stop a video on a frame, and write a note.
 *
 * Every note carries a number, drawn on the picture too, so "2" means the same
 * thing to both sides. A video is stopped by the first stroke or the first
 * letter, and the note is about that frame, which is copied then and there: the
 * file may be rendered again before the review is sent.
 *
 * Nothing goes out from here. The notes come back to whoever opened the review
 * (an answer, the composer), which also holds them (`state`): closing it loses
 * nothing, opening it again finds them.
 */

'use strict';

const { t } = require('../../../i18n');
const { escapeHtml } = require('../../../utils');
const { formatTime, sameFrame, inOrder, drawMarks, copyPicture, reviewPictures, reviewText } = require('./mediaNotes');

const icon = (path) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const ICONS = {
  pen: icon('<path d="M3 17c4-8 7 4 10-3s4-9 8-9"/>'),
  arrow: icon('<path d="M5 19L19 5M9 5h10v10"/>'),
  box: icon('<rect x="4" y="6" width="16" height="12" rx="1"/>'),
  undo: icon('<path d="M9 14L4 9l5-5"/><path d="M4 9h11a5 5 0 010 10h-3"/>'),
  play: icon('<path d="M7 4l13 8-13 8z" fill="currentColor"/>'),
  pause: icon('<path d="M8 5v14M16 5v14"/>'),
  back: icon('<path d="M18 5l-9 7 9 7zM6 5v14"/>'),
  forward: icon('<path d="M6 5l9 7-9 7zM18 5v14"/>'),
  close: icon('<path d="M6 6l12 12M18 6L6 18"/>'),
};
const TOOLS = { pen: 'chat.mediaPen', arrow: 'chat.mediaArrow', box: 'chat.mediaBox' };
const SPEEDS = [0.1, 0.25, 0.5, 1, 2];

/** Nothing said about the picture yet: what a caller keeps between two openings. */
const emptyReview = () => ({ notes: [], draft: null, lastOrder: 0, sent: false });

function markup({ name, kind, submitLabel }) {
  const button = (action, label, content, extra = '') => `<button type="button" data-mr="${action}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}"${extra}>${content}</button>`;
  const video = kind === 'video';
  return `
    <div class="mr-stage">
      <div class="mr-frame">${video ? '<video class="mr-media" loop playsinline></video>' : '<img class="mr-media" alt="">'}<canvas class="mr-ink"></canvas></div>
      <p class="mr-error" hidden>${escapeHtml(t('chat.mediaUnreadable'))}</p>
    </div>
    <aside class="mr-side">
      <header class="mr-head">
        <span class="mr-name" title="${escapeHtml(name)}">${escapeHtml(name.split(/[\\/]/).pop() || t('chat.mediaImage'))}</span>
        ${button('close', t('common.close'), ICONS.close)}
      </header>
      <div class="mr-tools">
        ${Object.entries(TOOLS).map(([tool, key]) => button('tool', t(key), ICONS[tool], ` data-tool="${tool}" aria-pressed="${tool === 'pen'}"`)).join('')}
        ${button('undo', t('chat.mediaUndo'), ICONS.undo)}
      </div>
      <p class="mr-hint">${escapeHtml(t(video ? 'chat.mediaHintVideo' : 'chat.mediaHintImage'))}</p>
      <ol class="mr-notes"></ol>
      <div class="mr-editor">
        ${video ? '<span class="mr-at"></span>' : ''}
        <textarea rows="3" placeholder="${escapeHtml(t('chat.mediaNotePlaceholder'))}"></textarea>
        <button type="button" data-mr="add">${escapeHtml(t('chat.mediaNoteAdd'))}</button>
      </div>
      <button type="button" class="mr-submit" data-mr="submit">${escapeHtml(submitLabel)}</button>
    </aside>
    ${video ? `<div class="mr-transport">
      ${button('play', t('chat.mediaPlay'), ICONS.play)}
      ${button('back', t('chat.mediaFrameBack'), ICONS.back)}
      ${button('forward', t('chat.mediaFrameForward'), ICONS.forward)}
      <span class="mr-time"></span>
      <div class="mr-bar"><input type="range" min="0" max="0" step="any" value="0" aria-label="${escapeHtml(t('chat.mediaPosition'))}"><div class="mr-marks"></div></div>
      <select class="mr-speed" title="${escapeHtml(t('chat.mediaSpeed'))}" aria-label="${escapeHtml(t('chat.mediaSpeed'))}">${SPEEDS.map((s) => `<option value="${s}"${s === 1 ? ' selected' : ''}>×${s}</option>`).join('')}</select>
    </div>` : ''}`;
}

function createMediaReview() {
  /** What closes the review on screen, if there is one. */
  let dismiss = null;

  /**
   * @param {object} media
   * @param {string} media.url
   * @param {string} [media.name] as the session knows the file, which the text quotes
   * @param {'image'|'video'} media.kind
   * @param {ReturnType<typeof emptyReview>} media.state the caller's, kept up to date
   * @param {string} media.submitLabel
   * @param {number} [media.startAt] where a player already stopped this video
   * @param {boolean} [media.submitOnClose] leaving hands the notes over too
   * @param {(review: { text: string, images: object[], count: number }) => void} media.onSubmit
   */
  function open({ url, name = '', kind, state, submitLabel, startAt = 0, submitOnClose = false, onSubmit }) {
    dismiss?.();
    const el = document.createElement('dialog');
    el.className = `media-review ${kind}`;
    el.setAttribute('aria-label', name || t('chat.mediaImage'));
    el.innerHTML = markup({ name, kind, submitLabel });
    document.body.appendChild(el);

    const $ = (selector) => el.querySelector(selector);
    const media = $('.mr-media');
    const video = kind === 'video' ? media : null;
    const frame = $('.mr-frame');
    const ink = $('.mr-ink');
    const field = $('textarea');
    const range = $('.mr-bar input');

    let tool = 'pen';
    let stroke = null; // the shape being drawn
    let shown = startAt; // the time of the frame on screen
    let step = null; // how long one frame lasts, once two have been seen
    let raf = 0;
    let scrubbing = false;

    const natural = () => (video ? { width: video.videoWidth, height: video.videoHeight } : { width: media.naturalWidth, height: media.naturalHeight });
    const ready = () => natural().width > 0 && (!video || video.readyState >= 2);
    const onScreen = (note) => !video || sameFrame(note.at, shown);
    const saysSomething = (note) => !!note && (note.shapes.length > 0 || note.text.trim() !== '');
    const all = () => inOrder(saysSomething(state.draft) ? [...state.notes, state.draft] : state.notes);

    // ── Drawing ──

    function fit() {
      const { width, height } = natural();
      const stage = $('.mr-stage');
      if (!width || !stage.clientWidth) return;
      // A sprite is shown larger than it is, a screenshot hardly is
      const most = video ? Infinity : Math.max(2, 640 / Math.max(width, height));
      const scale = Math.min((stage.clientWidth - 32) / width, (stage.clientHeight - 32) / height, most);
      frame.style.width = `${Math.round(width * scale)}px`;
      frame.style.height = `${Math.round(height * scale)}px`;
      const ratio = window.devicePixelRatio || 1;
      ink.width = Math.round(width * scale * ratio);
      ink.height = Math.round(height * scale * ratio);
      paint();
    }

    function paint() {
      const ctx = ink.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, ink.width, ink.height);
      const numbered = all().map((note, i) => ({ number: i + 1, shapes: note.shapes, note }));
      drawMarks(ctx, ink, numbered.filter(({ note }) => onScreen(note)));
    }

    function drawNotes() {
      const notes = all();
      $('.mr-hint').hidden = notes.length > 0;
      $('.mr-notes').innerHTML = notes.map((note, i) => (note === state.draft ? '' : `<li value="${i + 1}">
        <button type="button" data-mr="open" data-order="${note.order}"><b>${i + 1}</b>${video ? `<span class="mr-note-at">${formatTime(note.at)}</span>` : ''}<span class="mr-note-text">${escapeHtml(note.text.trim() || t('chat.mediaMarked'))}</span></button>
        <button type="button" data-mr="delete" data-order="${note.order}" title="${escapeHtml(t('common.delete'))}" aria-label="${escapeHtml(t('common.delete'))}">${ICONS.close}</button>
      </li>`)).join('');
      $('[data-mr="add"]').disabled = !saysSomething(state.draft);
      $('[data-mr="undo"]').disabled = !state.draft?.shapes.length;
      // Nothing left of a review already handed over is a change too
      $('[data-mr="submit"]').disabled = !notes.length && !state.sent;
      if (video) {
        $('.mr-marks').innerHTML = video.duration > 0 ? notes.map((note, i) => `<i style="left:${(100 * note.at) / video.duration}%">${i + 1}</i>`).join('') : '';
      }
      paint();
      drawTime();
    }

    function drawTime() {
      if (!video) return;
      $('.mr-at').textContent = formatTime(state.draft ? state.draft.at : shown);
      $('.mr-time').textContent = `${formatTime(shown)} / ${formatTime(video.duration || 0)}`;
      if (!scrubbing) range.value = String(video.currentTime);
    }

    // ── Notes ──

    /** The frame a note is about, while it is the one on screen. */
    function keepFrame() {
      const { draft } = state;
      if (!video || !draft || draft.frame || video.seeking || !ready() || !onScreen(draft)) return;
      try { draft.frame = copyPicture(video, natural()); } catch { /* the text still names the moment */ }
    }

    const newDraft = () => ({ at: video ? shown : 0, order: ++state.lastOrder, shapes: [], text: '', frame: null });

    /** What is being written goes among the notes. */
    function commit() {
      if (saysSomething(state.draft)) state.notes.push(state.draft);
      state.draft = null;
      field.value = '';
    }

    /** Stops a video that plays on the frame that was seen, not on the one after. */
    function hold() {
      if (!video || video.paused) return;
      video.pause();
      seek(shown);
    }

    /** The note a stroke belongs to: a mark on another frame is another note. */
    function draftToDraw() {
      hold();
      if (state.draft && !onScreen(state.draft)) {
        if (state.draft.shapes.length) commit();
        else Object.assign(state.draft, { at: shown, frame: null });
      }
      state.draft ||= newDraft();
      keepFrame();
      return state.draft;
    }

    function onType() {
      if (!state.draft) {
        hold();
        state.draft = newDraft();
        keepFrame();
      }
      state.draft.text = field.value;
      if (!saysSomething(state.draft)) state.draft = null;
      drawNotes();
    }

    function edit(order) {
      const note = state.notes.find((n) => n.order === order);
      if (!note) return;
      commit();
      state.notes = state.notes.filter((n) => n !== note);
      state.draft = note;
      field.value = note.text;
      if (video) { video.pause(); seek(note.at); }
      drawNotes();
    }

    function submit() {
      commit();
      const review = { name, kind, notes: state.notes };
      let images = [];
      try {
        const copy = !video && ready() && state.notes.length ? copyPicture(media, natural()) : undefined;
        images = state.notes.length ? reviewPictures({ ...review, copy }) : [];
      } catch (err) {
        // A picture this page may not read back: the notes go without it
        console.warn('[MediaReview] picture not readable:', err?.message);
        require('../Toast').showToast({ message: t('chat.mediaNoPicture'), type: 'warning' });
      }
      state.sent = state.notes.length > 0;
      close(); // first: nothing outside a modal dialog takes the focus
      onSubmit({ text: reviewText(review), images, count: state.notes.length });
    }

    // ── Pen ──

    const pointOf = (e) => {
      const box = ink.getBoundingClientRect();
      const part = (value, size) => Math.min(1, Math.max(0, size ? value / size : 0));
      return [part(e.clientX - box.left, box.width), part(e.clientY - box.top, box.height)];
    };

    ink.addEventListener('mousedown', (e) => e.preventDefault()); // the note keeps the focus
    ink.addEventListener('pointerdown', (e) => {
      if (e.button || !ready()) return;
      stroke = { kind: tool, points: [pointOf(e)] };
      draftToDraw().shapes.push(stroke);
      ink.setPointerCapture?.(e.pointerId);
      drawNotes();
    });
    ink.addEventListener('pointermove', (e) => {
      if (!stroke) return;
      const point = pointOf(e);
      if (stroke.kind === 'pen') stroke.points.push(point);
      else stroke.points[1] = point;
      paint();
    });
    const lift = () => {
      if (!stroke) return;
      // A click points at something: it becomes a ring around it
      const [x, y] = stroke.points[0];
      if (!stroke.points.some(([px, py]) => Math.hypot(px - x, py - y) > 0.01)) Object.assign(stroke, { kind: 'spot', points: [[x, y]] });
      stroke = null;
      field.focus();
      drawNotes();
    };
    ink.addEventListener('pointerup', lift);
    ink.addEventListener('pointercancel', lift);

    // ── Video ──

    function seek(time) {
      // A hair past the start of the frame, or rounding shows the one before
      video.currentTime = Math.min(Math.max(0, time + 0.0005), video.duration || 0);
    }

    function stepFrame(direction) {
      const one = step || 1 / 30;
      video.pause();
      seek(shown + direction * one + one / 4); // inside the frame, whatever the rounding
    }

    function onFrame(_now, { mediaTime }) {
      const gap = mediaTime - shown;
      if (!video.paused && gap > 1 / 250 && gap < 1 / 9) step = Math.min(step || 1, gap);
      shown = mediaTime;
      keepFrame();
      if (video.paused) { paint(); drawTime(); }
      video.requestVideoFrameCallback?.(onFrame);
    }

    function follow() {
      cancelAnimationFrame(raf);
      const playing = !video.paused;
      if (!playing && !video.requestVideoFrameCallback) shown = video.currentTime;
      const button = $('[data-mr="play"]');
      const label = t(playing ? 'chat.mediaPause' : 'chat.mediaPlay');
      button.innerHTML = playing ? ICONS.pause : ICONS.play;
      button.title = label;
      button.setAttribute('aria-label', label);
      const tick = () => { paint(); drawTime(); raf = requestAnimationFrame(tick); };
      if (playing) tick(); else drawNotes();
    }

    const toggle = () => { if (video.paused) video.play().catch(() => {}); else video.pause(); };

    if (video) {
      video.addEventListener('loadedmetadata', () => {
        range.max = String(video.duration || 0);
        if (startAt) seek(startAt);
        else if (!state.notes.length && !state.draft) toggle();
        else seek((state.draft || inOrder(state.notes)[0]).at);
        fit();
        drawNotes();
      });
      video.addEventListener('play', follow);
      video.addEventListener('pause', follow);
      video.addEventListener('seeked', () => {
        if (!video.requestVideoFrameCallback) shown = video.currentTime;
        keepFrame();
        paint();
        drawTime();
      });
      video.requestVideoFrameCallback?.(onFrame);
      range.addEventListener('input', () => { scrubbing = true; video.pause(); seek(Number(range.value)); });
      range.addEventListener('change', () => { scrubbing = false; field.focus(); });
      $('.mr-speed').addEventListener('change', (e) => { video.playbackRate = Number(e.target.value); field.focus(); });
    } else {
      media.addEventListener('load', () => { fit(); drawNotes(); });
    }
    media.addEventListener('error', () => {
      if (!media.getAttribute('src')) return; // let go of on the way out
      frame.hidden = true;
      $('.mr-error').hidden = false;
    });

    // ── The rest ──

    function leave() {
      if (submitOnClose && (all().length || state.sent)) submit();
      else close();
    }

    const actions = {
      close: leave,
      add: () => { commit(); drawNotes(); },
      submit,
      undo: () => {
        if (!state.draft?.shapes.length) return;
        state.draft.shapes.pop();
        if (!saysSomething(state.draft)) state.draft = null;
        drawNotes();
      },
      tool: (button) => {
        tool = button.dataset.tool;
        for (const one of el.querySelectorAll('[data-tool]')) one.setAttribute('aria-pressed', String(one === button));
      },
      open: (button) => edit(Number(button.dataset.order)),
      delete: (button) => { state.notes = state.notes.filter((n) => n.order !== Number(button.dataset.order)); drawNotes(); },
      play: toggle,
      back: () => stepFrame(-1),
      forward: () => stepFrame(1),
    };
    el.addEventListener('click', (e) => {
      const button = e.target.closest('[data-mr]');
      if (!button || button.disabled) return;
      actions[button.dataset.mr](button);
      // Back to the note, unless the keyboard is what pressed the button
      if (e.detail && el.isConnected) field.focus();
    });
    field.addEventListener('input', onType);

    // Nothing behind the review answers a key while it is open
    function onKey(e) {
      e.stopPropagation();
      if (e.isComposing) return;
      const writing = e.target === field;
      const mod = e.ctrlKey || e.metaKey;
      if (e.key === 'Escape' && e.target?.tagName !== 'SELECT') {
        e.preventDefault();
        leave();
      } else if (writing && e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (!mod) actions.add();
        else if (!$('[data-mr="submit"]').disabled) submit();
      } else if (mod && e.key.toLowerCase() === 'z' && !(writing && field.value)) {
        e.preventDefault();
        actions.undo();
      } else if (video && !mod && !(writing && field.value) && e.target?.tagName !== 'SELECT') {
        if (e.key === ' ' && e.target?.tagName !== 'BUTTON') toggle();
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          const direction = e.key === 'ArrowLeft' ? -1 : 1;
          if (e.shiftKey) { video.pause(); seek(shown + direction); } else stepFrame(direction);
        } else return;
        e.preventDefault();
      }
    }
    window.addEventListener('keydown', onKey, true);
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(fit) : null;
    resize?.observe($('.mr-stage'));

    function close() {
      if (dismiss !== close) return;
      dismiss = null;
      cancelAnimationFrame(raf);
      resize?.disconnect();
      window.removeEventListener('keydown', onKey, true);
      // A video element keeps its file open, which the next render writes over
      video?.pause();
      media.removeAttribute('src');
      video?.load();
      el.close?.();
      el.remove();
    }
    dismiss = close;
    el.addEventListener('cancel', (e) => { e.preventDefault(); leave(); });

    if (el.showModal) el.showModal(); else el.setAttribute('open', '');
    field.value = state.draft?.text || '';
    drawNotes();
    media.src = url;
    field.focus();
  }

  return { open, close: () => dismiss?.(), destroy: () => dismiss?.() };
}

module.exports = { createMediaReview, emptyReview };
