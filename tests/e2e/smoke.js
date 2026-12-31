#!/usr/bin/env node
/**
 * End-to-end smoke test.
 *
 * The 125 Jest suites all run in jsdom against a mocked `window.electron_api`,
 * which means nothing in the repository has ever asserted that the actual
 * application starts. Every regression of the shape "the window opens but panel
 * X throws on first render" has had to be found by a human opening the app.
 * That is the gap this covers, and only that: it is a smoke test, not a
 * feature suite.
 *
 * Four assertions:
 *
 *   1. The window opens and the custom titlebar renders.
 *   2. Every sidebar tab can be opened without a renderer console error or an
 *      uncaught page error.
 *   3. At the minimum window size the collapsed sidebar rail keeps its icons
 *      inside itself instead of painting them over its own footer, and a rail
 *      icon still names itself on hover. Layout that only breaks at a size
 *      nobody develops at, and that throws nothing when it does.
 *   4. ErrorLogService recorded no `critical` entry during the run — which, per
 *      that service, means no uncaughtException and no unhandledRejection in
 *      the main process.
 *
 * Isolation. The run must not touch the developer's real data, and must not be
 * disturbed by their running copy of the app:
 *
 *   - HOME / USERPROFILE point at a throwaway directory, so `os.homedir()`
 *     relocates BOTH `~/.claude-terminal` and `~/.claude` for the main process
 *     and the renderer alike. This is why the env is overridden rather than
 *     adding a CT_DATA_DIR to paths.js: only one of the two is app data.
 *   - `--user-data-dir` gives Electron its own profile, which also scopes
 *     `app.requestSingleInstanceLock()`. Without it the launch would hit the
 *     developer's existing instance and quit immediately.
 *   - settings.json is seeded with `setupCompleted: true`, because a genuinely
 *     first-launch profile opens the setup wizard instead of the main window.
 *     Networked and background features are seeded off: this test is about the
 *     UI booting, not about reaching a server.
 *
 * Run with `npm run test:e2e`. Kept out of `npm test` on purpose: it needs a
 * display (`xvfb-run` on Linux CI) and a built renderer bundle.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { _electron: electron } = require('playwright');

const ROOT = path.join(__dirname, '..', '..');

/** Per-tab budget for the panel to mount and settle. */
const TAB_SETTLE_MS = 700;
/** Hard ceiling on the whole run, so CI cannot hang on a stuck window. */
const RUN_TIMEOUT_MS = 120_000;

/**
 * Electron binary to launch instead of the one `node_modules/electron`
 * resolves to. For a checkout whose node_modules holds no usable binary, e.g.
 * a git worktree sharing another checkout's dependencies: point this at an
 * Electron of the version package.json asks for, installed anywhere.
 */
const ELECTRON_BINARY = process.env.CT_E2E_ELECTRON || null;

// ── Reporting ────────────────────────────────────────────────────────────────

const failures = [];
let checksRun = 0;

function check(name, ok, detail) {
  checksRun++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail && !ok ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(`${name}${detail ? `: ${detail}` : ''}`);
}

// ── Throwaway profile ────────────────────────────────────────────────────────

/**
 * Build an isolated home directory with just enough settings to reach the main
 * window, and return the paths plus a cleanup function.
 */
function makeProfile() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-e2e-'));
  const home = path.join(base, 'home');
  const userData = path.join(base, 'user-data');
  fs.mkdirSync(path.join(home, '.claude-terminal'), { recursive: true });
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(userData, { recursive: true });

  fs.writeFileSync(
    path.join(home, '.claude-terminal', 'settings.json'),
    JSON.stringify({
      setupCompleted: true,
      language: 'en',
      // `navigationMode: null` means "never chosen, ask once on the next
      // launch", and skipping the wizard leaves it null — so without this the
      // "Choose your navigation" modal opens over the app a second or two in
      // and swallows every subsequent click. Pinning it is not hiding a bug:
      // the prompt is correct behaviour for a profile that never ran the
      // wizard, and this profile never will.
      navigationMode: 'sidebar',
      // Everything that would reach the network, spawn a server or ask the user
      // a question stays off. A smoke test should fail because a panel threw,
      // not because a server was unreachable.
      telemetryEnabled: false,
      telemetryConsentShown: true,
      hooksEnabled: false,
      hooksConsentShown: true,
      remoteEnabled: false,
      claudeRemoteControlEnabled: false,
      chromeBridgeEnabled: false,
      discordRpcEnabled: false,
      restoreTerminalSessions: false,
      globalShortcutsEnabled: false,
      notificationsEnabled: false,
      // The first-launch prompts, for the same reason as navigationMode: this
      // profile has no projects and no Claude login, so "Connect your Claude
      // account" opened over the app and took every click. The import has
      // nothing to offer from an empty home, but it is asked once all the same.
      accountOnboardingDone: true,
      projectImportDone: true,
      // The first-launch question about the desk companion (ui/companion/prompt.js),
      // answered no: its modal would sit over every tab this test opens.
      companionPromptDone: true,
      companionEnabled: false,
    }, null, 2)
  );

  // No projects: the tree renders its empty state, which is a state worth
  // booting anyway, and it keeps the run from touching real repositories.
  fs.writeFileSync(
    path.join(home, '.claude-terminal', 'projects.json'),
    JSON.stringify({ projects: [], folders: [], rootOrder: [] }, null, 2)
  );

  return {
    home,
    userData,
    cleanup() {
      try {
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
      } catch {
        // A locked file on Windows is not worth failing the run over; the
        // directory is under the OS temp dir either way.
      }
    },
  };
}

// ── Page helpers ─────────────────────────────────────────────────────────────

/**
 * Title of the modal currently covering the app, or null when none is open.
 *
 * The overlay element is always in the DOM and only gains `.active` when a
 * modal is up, so presence alone means nothing.
 *
 * @param {import('playwright').Page} win
 * @returns {Promise<string|null>}
 */
function openModalTitle(win) {
  return win.evaluate(() => {
    const overlay = document.getElementById('modal-overlay');
    if (!overlay || !overlay.classList.contains('active')) return null;
    const title = document.getElementById('modal-title');
    return (title?.textContent || overlay.innerText || 'untitled').trim().slice(0, 120);
  });
}

// ── Launch diagnostics ───────────────────────────────────────────────────────

/**
 * Playwright reports a failed Electron launch as a bare "Process failed to
 * launch!" and swallows the process's own stderr, which is where the actual
 * reason lives — a missing shared library, or a sandbox the kernel refused.
 * That message cost a full CI round trip to diagnose the first time.
 *
 * So on failure we start the same binary ourselves, with the same flags, and
 * print what it says. `--version` makes it exit immediately: a binary that
 * cannot even print its version has a environment problem, not an app problem.
 *
 * @returns {Promise<string>} whatever the binary emitted, or a note that it ran fine
 */
function diagnoseLaunch(env) {
  return new Promise((resolve) => {
    let binary = ELECTRON_BINARY;
    try {
      if (!binary) binary = require('electron');
    } catch (e) {
      return resolve(`could not resolve the electron package: ${e.message}`);
    }
    if (typeof binary !== 'string') {
      return resolve('the electron package did not resolve to a binary path (run `node node_modules/electron/install.js`)');
    }
    if (!fs.existsSync(binary)) {
      return resolve(`the electron binary is missing at ${binary} (run \`node node_modules/electron/install.js\`)`);
    }

    const child = spawn(binary, ['--no-sandbox', '--version'], { env, timeout: 20_000 });
    let out = '';
    child.stdout?.on('data', (d) => { out += d; });
    child.stderr?.on('data', (d) => { out += d; });
    child.on('error', (e) => resolve(`could not spawn ${binary}: ${e.message}`));
    child.on('close', (code) => resolve(
      out.trim() ? `\`${binary} --version\` (exit ${code}) said:\n${out.trim()}`
        : `\`${binary} --version\` exited ${code} silently`
    ));
  });
}

// ── Test ─────────────────────────────────────────────────────────────────────

async function run() {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'renderer.bundle.js'))) {
    console.error('dist/renderer.bundle.js is missing. Run `npm run build:renderer` first.');
    process.exit(1);
  }

  const profile = makeProfile();
  let app;

  // Collected across the whole session and attributed to whichever tab was
  // open at the time, so a failure names the panel that produced it.
  const consoleErrors = [];
  let currentTab = 'startup';

  const env = {
    ...process.env,
    HOME: profile.home,
    USERPROFILE: profile.home,
    // Electron reads this on Windows for some path lookups, and leaving the
    // developer's value would leak the real profile back in.
    APPDATA: path.join(profile.home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(profile.home, 'AppData', 'Local'),
    CT_DATA_DIR: path.join(profile.home, '.claude-terminal'),
    CT_E2E: '1',
  };

  try {
    app = await electron.launch({
      ...(ELECTRON_BINARY ? { executablePath: ELECTRON_BINARY } : {}),
      args: [
        ROOT,
        `--user-data-dir=${profile.userData}`,
        // Chromium's sandbox needs unprivileged user namespaces, which Ubuntu
        // 24.04 restricts by default and CI containers usually deny outright.
        // Without this the process dies before printing anything and Playwright
        // reports only "Process failed to launch!". Safe here specifically
        // because this profile is a throwaway directory loading local files.
        '--no-sandbox',
        // Xvfb has no GPU; leaving this out costs a few seconds of probing and
        // a wall of driver warnings on every run.
        '--disable-gpu',
      ],
      cwd: ROOT,
      env,
      timeout: 60_000,
    });

    const win = await app.firstWindow({ timeout: 60_000 });

    win.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push({ tab: currentTab, text: msg.text() });
    });
    win.on('pageerror', (err) => {
      consoleErrors.push({ tab: currentTab, text: `uncaught: ${err.message}` });
    });

    await win.waitForLoadState('domcontentloaded');

    // ── 1. The window opens and the shell renders ───────────────────────────

    const title = await win.textContent('.titlebar-title').catch(() => null);
    check('window opens with its custom titlebar', title === 'Claude Terminal', `got ${JSON.stringify(title)}`);

    await win.waitForSelector('.nav-tab[data-tab]', { timeout: 30_000 });

    // ── 2. Every sidebar tab opens without a console error ──────────────────

    const tabs = await win.$$eval('.nav-tab[data-tab]', (els) =>
      els.map((el) => el.dataset.tab)
    );
    check('sidebar exposes its tabs', tabs.length > 0, `found ${tabs.length}`);

    for (const tab of tabs) {
      currentTab = tab;
      const before = consoleErrors.length;

      // A modal overlay swallows pointer events, so a click on a covered tab
      // burns the full Playwright timeout and then reports a wall of retry
      // logs that never names the modal. Checking first turns 30 wasted
      // seconds into one line saying what is in the way.
      const blocking = await openModalTitle(win);
      if (blocking !== null) {
        check(`tab "${tab}" opens cleanly`, false, `blocked by an open modal: "${blocking}"`);
        break;
      }

      await win.click(`.nav-tab[data-tab="${tab}"]`, { timeout: 10_000 });
      await win.waitForTimeout(TAB_SETTLE_MS);

      const produced = consoleErrors.slice(before);
      check(
        `tab "${tab}" opens cleanly`,
        produced.length === 0,
        produced.map((e) => e.text).join(' | ').slice(0, 300)
      );
    }

    // ── 3. The collapsed rail stays inside the sidebar ──────────────────────
    //
    // With every tab pinned the icons-only rail is ~750px tall, well past the
    // 600px minimum window height. It used to keep `overflow: visible` so its
    // tooltips could escape the 56px rail, so the overflowing icons were
    // painted straight over the footer and past the bottom of the sidebar —
    // the bell, the gear and the version string all on top of each other. This
    // is geometry no unit test can see and no panel throws over.

    currentTab = 'sidebar-rail';
    // At the default 1400x900 the rail only just overflows; check it at the
    // window's own minimum, where it overflows by a third of its height.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 600));
    await win.waitForTimeout(400);

    // The list is taller than the window here, and has to scroll rather than
    // squash its group headings to a sliver of their text.
    const cutLabels = await win.$$eval('.sidebar .nav-separator', (els) => els
      .filter((el) => el.offsetParent && el.scrollHeight > el.clientHeight + 1)
      .map((el) => `${el.textContent.trim()} ${el.clientHeight}/${el.scrollHeight}px`));
    check('sidebar group headings are not cut when the list overflows', cutLabels.length === 0, cutLabels.join(', '));

    await win.click('#btn-collapse-sidebar', { timeout: 10_000 });
    await win.waitForTimeout(400);

    // Asked of the compositor, not of the boxes: a scrolled-away icon still
    // reports a rect below the rail, and the whole question here is whether it
    // is clipped there or drawn. `elementFromPoint` answers what is on screen.
    const rail = await win.evaluate(() => {
      const sidebar = document.querySelector('.sidebar');
      const nav = document.querySelector('.nav-tabs');
      const footer = document.querySelector('.sidebar-footer');
      const box = footer.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const intruders = new Set();
      for (let y = box.top + 2; y < box.bottom - 2; y += 4) {
        const hit = document.elementFromPoint(x, y);
        if (hit && !footer.contains(hit) && hit !== footer) {
          intruders.add(hit.closest('.nav-tab')?.dataset.tab || hit.tagName.toLowerCase());
        }
      }
      return {
        collapsed: sidebar.classList.contains('collapsed'),
        overflowing: nav.scrollHeight > nav.clientHeight + 1,
        intruders: [...intruders],
      };
    });

    check('collapse toggle folds the sidebar into a rail', rail.collapsed);
    check(
      'collapsed rail keeps its icons out of the footer',
      rail.overflowing && rail.intruders.length === 0,
      rail.overflowing
        ? `drawn over the footer: ${rail.intruders.join(', ')}`
        : 'the rail did not overflow at all, so this proves nothing — check the window size'
    );

    // Hovering a rail icon must still name it: the label moved out of the item
    // (an `::after` the scroll container would now clip) into a body portal.
    // Scrolled to first: the rail drops its label when it scrolls, and hover()
    // would scroll an icon that is out of view with the pointer already on it.
    await win.locator('.nav-tab[data-tab="git"]').scrollIntoViewIfNeeded();
    await win.waitForTimeout(200);
    await win.hover('.nav-tab[data-tab="git"]');
    await win.waitForTimeout(300);
    const tooltip = await win.evaluate(() => {
      const tip = document.querySelector('.rail-tooltip');
      if (!tip || !tip.classList.contains('visible')) return null;
      const box = tip.getBoundingClientRect();
      const item = document.querySelector('.nav-tab[data-tab="git"]').getBoundingClientRect();
      return { text: tip.textContent.trim(), clear: box.left >= item.right, inView: box.right < window.innerWidth };
    });
    check(
      'a collapsed rail icon still names itself on hover',
      !!tooltip && tooltip.text.length > 0 && tooltip.clear && tooltip.inView,
      JSON.stringify(tooltip)
    );

    await win.click('#btn-collapse-sidebar', { timeout: 10_000 });
    await win.waitForTimeout(400);

    currentTab = 'teardown';

    // ── 4. The main process logged nothing critical ─────────────────────────

    const stats = await win.evaluate(async () => {
      try {
        return await window.electron_api.errorLog.getStats();
      } catch (e) {
        return { unavailable: String(e && e.message) };
      }
    });

    if (stats && stats.unavailable) {
      check('error log is reachable', false, stats.unavailable);
    } else {
      check(
        'main process logged no critical error',
        (stats?.critical ?? 0) === 0,
        `critical=${stats?.critical}, domains=${JSON.stringify(stats?.domains || {})}`
      );

      // Not a failure: warnings are the normal degraded-path noise (no Claude
      // CLI credentials in a throwaway home, no network). Printed because a
      // sudden jump is worth a human look.
      console.log(`\n     (main process warnings during the run: ${stats?.warning ?? 0})`);
    }
  } catch (err) {
    // A launch failure is the one error worth explaining rather than rethrowing:
    // Playwright's message names no cause, and the cause is almost always in the
    // environment rather than in the app.
    if (/failed to launch/i.test(String(err && err.message))) {
      console.error('\nElectron did not start. Playwright reports no reason, so here is the binary itself:\n');
      console.error(await diagnoseLaunch(env));
      console.error('\nOn Linux this is usually a missing shared library — `npx playwright install-deps chromium` installs the set Chromium needs.');
    }
    throw err;
  } finally {
    if (app) await app.close().catch(() => {});
    profile.cleanup();
  }

  // ── Report ────────────────────────────────────────────────────────────────

  if (failures.length) {
    console.error(`\n${failures.length} of ${checksRun} smoke checks failed:\n`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }

  console.log(`\nSmoke test passed (${checksRun} checks).`);
}

const guard = setTimeout(() => {
  console.error(`\nSmoke test exceeded ${RUN_TIMEOUT_MS / 1000}s and was aborted.`);
  process.exit(1);
}, RUN_TIMEOUT_MS);
guard.unref();

run().catch((err) => {
  console.error('\nSmoke test crashed:', err && err.stack ? err.stack : err);
  process.exit(1);
});
