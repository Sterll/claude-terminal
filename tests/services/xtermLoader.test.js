/**
 * The lazy xterm loader.
 *
 * xterm and its WebGL addon are 719 KB and used to sit in the startup bundle
 * because five files require()d them at the top level. They are now fetched when
 * a terminal is actually mounted, which turns two things that could not fail
 * before into things that can: the emulator chunk, and the addon chunk.
 *
 * This suite pins the contract for both failures, because neither is allowed to
 * surface as an exception in a click handler.
 *
 * Note on the environment: dynamic import() is not available under Jest without
 * --experimental-vm-modules, so `import('@xterm/xterm')` rejects here. That is a
 * faithful stand-in for a chunk that will not load, and it is what lets the
 * degraded paths below be exercised for real rather than mocked.
 */

const LOADER = '../../src/renderer/services/xtermLoader';

// Reached through an instance rather than the bare HTMLCanvasElement global,
// which the lint config does not declare for this directory.
const canvasProto = document.createElement('canvas').constructor.prototype;

describe('loadWebgl', () => {
  beforeEach(() => jest.resetModules());

  it('resolves null rather than rejecting when there is no WebGL2 context', async () => {
    const { loadWebgl } = require(LOADER);
    await expect(loadWebgl()).resolves.toBeNull();
  });

  it('probes for a context only once', async () => {
    const { loadWebgl } = require(LOADER);
    const spy = jest.spyOn(canvasProto, 'getContext');

    await loadWebgl();
    await loadWebgl();

    // Memoized: the second call must not reach the canvas again, let alone
    // re-request the 242 KB chunk.
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('treats a canvas that throws as "no WebGL", not as an error', async () => {
    const { loadWebgl } = require(LOADER);
    const spy = jest.spyOn(canvasProto, 'getContext').mockImplementation(() => {
      throw new Error('context creation refused');
    });

    await expect(loadWebgl()).resolves.toBeNull();
    spy.mockRestore();
  });
});

describe('loadSpinnerGlyphs', () => {
  const realFonts = Object.getOwnPropertyDescriptor(document, 'fonts');
  const setFonts = (fonts) => Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
  beforeEach(() => jest.resetModules());
  afterEach(() => {
    if (realFonts) Object.defineProperty(document, 'fonts', realFonts);
    else delete document.fonts;
  });

  it('asks for the font with one of its own characters, or nothing would load', async () => {
    const load = jest.fn().mockResolvedValue([]);
    setFonts({ load });
    await require(LOADER).loadSpinnerGlyphs();
    expect(load).toHaveBeenCalledWith(expect.stringContaining('"Terminal Spinner"'), '\u273B');
  });

  it('never fails a terminal when the font is missing or fonts are unsupported', async () => {
    setFonts({ load: jest.fn().mockRejectedValue(new Error('no such font')) });
    await expect(require(LOADER).loadSpinnerGlyphs()).resolves.toBeUndefined();
    setFonts(undefined);
    await expect(require(LOADER).loadSpinnerGlyphs()).resolves.toBeUndefined();
  });

  it('is first in the Claude terminal font, and covers the oversized stars only', () => {
    const { TERMINAL_FONTS } = require('../../src/renderer/ui/themes/terminal-themes');
    expect(TERMINAL_FONTS.claude.fontFamily).toMatch(/^"Terminal Spinner", /);
    const css = require('fs').readFileSync(require('path').join(__dirname, '../../styles/terminal.css'), 'utf8');
    const face = css.match(/@font-face \{[^}]*'Terminal Spinner'[^}]*\}/)[0];
    expect(face).toMatch(/unicode-range: U\+2722, U\+2733, U\+273B, U\+273D;/);
  });
});

describe('attachWebglAddon', () => {
  beforeEach(() => jest.resetModules());

  /** An opened xterm Terminal, as far as this module is concerned. */
  function fakeTerminal() {
    const element = document.createElement('div');
    document.body.appendChild(element);
    return { element, loadAddon: jest.fn() };
  }

  it('reports no attachment and leaves the terminal alone when WebGL is unavailable', async () => {
    const { attachWebglAddon } = require(LOADER);
    const terminal = fakeTerminal();

    await expect(attachWebglAddon(terminal)).resolves.toBe(false);

    // The DOM renderer is already drawing; the addon simply never arrives.
    expect(terminal.loadAddon).not.toHaveBeenCalled();
  });

  it('does not reject when handed a terminal that is already gone', async () => {
    const { attachWebglAddon } = require(LOADER);

    await expect(attachWebglAddon(null)).resolves.toBe(false);
    await expect(attachWebglAddon({ element: null })).resolves.toBe(false);
  });

  // The escape hatch for #207. A glyph atlas that disagrees with the font's
  // real metrics is driver-specific and cannot be probed for, and --disable-gpu
  // does not avoid it: Electron still answers getContext('webgl2') through
  // SwiftShader. Only this setting takes the renderer out of the picture, so it
  // has to work without the module even looking for a context.
  it('never reaches for a context when the renderer is turned off', async () => {
    const { attachWebglAddon } = require(LOADER);
    const terminal = fakeTerminal();
    const spy = jest.spyOn(canvasProto, 'getContext');

    await expect(attachWebglAddon(terminal, { enabled: false })).resolves.toBe(false);

    expect(spy).not.toHaveBeenCalled();
    expect(terminal.loadAddon).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('is on when the caller says nothing, so the setting is opt-out', async () => {
    const { attachWebglAddon } = require(LOADER);
    const terminal = fakeTerminal();
    const spy = jest.spyOn(canvasProto, 'getContext');

    await attachWebglAddon(terminal);

    // It still resolves false here (jsdom has no WebGL2), but it looked.
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('clearGlyphAtlas', () => {
  beforeEach(() => jest.resetModules());

  // The atlas holds glyphs rasterised for the grid in force when it was cut.
  // Changing the font size and redrawing from it lays the new size out on the
  // old advance widths, which is the same ghosting/offset the renderer toggle
  // exists for — except this one we cause ourselves.
  it('drops the cached atlas of a terminal that has one', () => {
    const { clearGlyphAtlas } = require(LOADER);
    const clearTextureAtlas = jest.fn();

    clearGlyphAtlas({ _ctWebglAddon: { clearTextureAtlas } });

    expect(clearTextureAtlas).toHaveBeenCalledTimes(1);
  });

  it('is a no-op on a DOM-rendered terminal, which has no atlas', () => {
    const { clearGlyphAtlas } = require(LOADER);

    expect(() => clearGlyphAtlas({})).not.toThrow();
    expect(() => clearGlyphAtlas(null)).not.toThrow();
  });

  it('survives an addon disposed underneath it', () => {
    const { clearGlyphAtlas } = require(LOADER);
    const addon = { clearTextureAtlas: () => { throw new Error('disposed'); } };

    expect(() => clearGlyphAtlas({ _ctWebglAddon: addon })).not.toThrow();
  });
});

describe('loadXterm', () => {
  beforeEach(() => jest.resetModules());

  it('rejects rather than resolving half a module when the chunk will not load', async () => {
    const { loadXterm, isXtermLoaded, getXtermSync } = require(LOADER);

    await expect(loadXterm()).rejects.toBeDefined();
    expect(isXtermLoaded()).toBe(false);
    expect(getXtermSync()).toBeNull();
  });

  it('drops the memo on failure so the next terminal retries', async () => {
    const mod = require(LOADER);

    await expect(mod.loadXterm()).rejects.toBeDefined();
    const second = mod.loadXterm();
    // A cached rejected promise would make the first flaky failure permanent.
    await expect(second).rejects.toBeDefined();
  });
});

describe('trackForRepaintOnReturn', () => {
  const originalProcess = window.electron_nodeModules.process;

  function fakeTerminal() {
    const element = document.createElement('div');
    document.body.appendChild(element);
    return { element, rows: 24, refresh: jest.fn() };
  }
  function fakeWebgl() {
    return { clearTextureAtlas: jest.fn(), onContextLoss: jest.fn() };
  }
  const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 5));

  beforeEach(() => jest.resetModules());
  afterEach(() => {
    window.electron_nodeModules.process = originalProcess;
    document.body.innerHTML = '';
  });

  it('re-cuts the atlas once per return on Linux, even when focus and visibility both fire', async () => {
    window.electron_nodeModules.process = { ...originalProcess, platform: 'linux' };
    const { trackForRepaintOnReturn } = require(LOADER);
    const terminal = fakeTerminal();
    const webgl = fakeWebgl();
    trackForRepaintOnReturn(terminal, webgl);

    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    await nextFrame();

    expect(webgl.clearTextureAtlas).toHaveBeenCalledTimes(1);
    expect(terminal.refresh).toHaveBeenCalledWith(0, 23);
  });

  it('forgets a terminal once it is closed', async () => {
    window.electron_nodeModules.process = { ...originalProcess, platform: 'linux' };
    const { trackForRepaintOnReturn } = require(LOADER);
    const terminal = fakeTerminal();
    const webgl = fakeWebgl();
    trackForRepaintOnReturn(terminal, webgl);

    terminal.element.remove();
    window.dispatchEvent(new Event('focus'));
    await nextFrame();

    expect(webgl.clearTextureAtlas).not.toHaveBeenCalled();
  });

  it('does nothing off Linux, where the fault has not been seen', async () => {
    window.electron_nodeModules.process = { ...originalProcess, platform: 'win32' };
    const { trackForRepaintOnReturn } = require(LOADER);
    const webgl = fakeWebgl();
    trackForRepaintOnReturn(fakeTerminal(), webgl);

    window.dispatchEvent(new Event('focus'));
    await nextFrame();

    expect(webgl.clearTextureAtlas).not.toHaveBeenCalled();
  });

  // The addon shares one atlas between terminals but clears the glyph positions
  // of one: repainting only the new terminal scrambled the text of the others.
  it('repaints every open terminal when a new one settles its fonts, on any platform', async () => {
    window.electron_nodeModules.process = { ...originalProcess, platform: 'win32' };
    const fonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } });
    try {
      const { trackForRepaintOnReturn, repaintWhenFontsSettle } = require(LOADER);
      const [first, second] = [0, 1].map(() => ({ terminal: fakeTerminal(), webgl: fakeWebgl() }));
      trackForRepaintOnReturn(first.terminal, first.webgl);
      trackForRepaintOnReturn(second.terminal, second.webgl);

      repaintWhenFontsSettle(second.terminal);
      await nextFrame();

      for (const { terminal, webgl } of [first, second]) {
        expect(webgl.clearTextureAtlas).toHaveBeenCalledTimes(1);
        expect(terminal.refresh).toHaveBeenCalledWith(0, 23);
      }
    } finally {
      if (fonts) Object.defineProperty(document, 'fonts', fonts);
      else delete document.fonts;
    }
  });
});

describe('withContentBoxFit (issue #242)', () => {
  beforeEach(() => jest.resetModules());

  /**
   * addon-fit's arithmetic, reduced to what matters here: the parent's computed
   * size, the 14px scrollbar it reserves, and a 16x8 cell.
   */
  class StubFitAddon {
    activate(terminal) { this._terminal = terminal; }
    proposeDimensions() {
      const style = window.getComputedStyle(this._terminal.element.parentElement);
      return {
        rows: Math.floor(parseInt(style.height) / 16),
        cols: Math.floor((parseInt(style.width) - 14) / 8)
      };
    }
  }

  function mountTerminal(parentStyle, { core = true } = {}) {
    const parent = document.createElement('div');
    Object.assign(parent.style, parentStyle);
    const element = document.createElement('div');
    parent.appendChild(element);
    document.body.appendChild(parent);
    return {
      element,
      options: { scrollback: 5000 },
      _core: core ? { _renderService: { dimensions: { css: { cell: { height: 16, width: 8 } } } } } : undefined
    };
  }

  function fitFor(terminal) {
    const { withContentBoxFit } = require(LOADER);
    const Fit = withContentBoxFit(StubFitAddon);
    const fit = new Fit();
    fit.activate(terminal);
    return fit.proposeDimensions();
  }

  it("sizes the grid for the parent's content box, not its padding", () => {
    // A .terminal-wrapper: 787px tall with 8px padding leaves the terminal 771px.
    const terminal = mountTerminal({
      boxSizing: 'border-box', height: '787px', width: '1000px', padding: '8px'
    });

    // FitAddon alone would say 49 rows: the 49th is the one drawn below the window.
    expect(fitFor(terminal)).toEqual({ rows: 48, cols: 121 });
  });

  it('leaves a content-box parent to FitAddon', () => {
    const terminal = mountTerminal({
      boxSizing: 'content-box', height: '787px', width: '1000px', padding: '8px'
    });

    expect(fitFor(terminal)).toEqual({ rows: 49, cols: 123 });
  });

  it("falls back to FitAddon's answer when xterm's internals are not there", () => {
    const terminal = mountTerminal({
      boxSizing: 'border-box', height: '787px', width: '1000px', padding: '8px'
    }, { core: false });

    expect(fitFor(terminal)).toEqual({ rows: 49, cols: 123 });
  });
});
