/**
 * Claude Terminal - Main Process Entry Point
 * Minimal entry point that bootstraps the modular architecture
 */

// First, before anything can load the Agent SDK: it changes process.env, and
// the user's terminals must get the environment the app was started with.
require('./src/main/utils/inheritedEnv');
const { app, globalShortcut, session, ipcMain, powerMonitor } = require('electron');
const rendererSecurity = require('./src/main/utils/rendererSecurity');
rendererSecurity.install(ipcMain);

// ============================================
// FIX PATH on macOS/Linux - Apps launched from Finder/Dock have a minimal PATH
// Async version: resolves PATH in background without blocking startup
// ============================================
if (process.platform !== 'win32') {
  const { execFile } = require('child_process');
  const shell = process.env.SHELL || '/bin/zsh';
  execFile(shell, ['-lc', 'echo $PATH'], {
    encoding: 'utf8',
    timeout: 5000,
  }, (err, stdout) => {
    if (!err && stdout) {
      const shellPath = stdout.trim();
      if (shellPath) {
        process.env.PATH = shellPath;
      }
    }
  });
}

// ============================================
// DEV MODE - Allow running alongside production
// ============================================
const isDev = process.argv.includes('--dev');
if (isDev) {
  app.setName('Claude Terminal Dev');
}

// ============================================
// SINGLE INSTANCE LOCK - Must be first!
// ============================================
// ============================================
// CUSTOM SCHEMES - Must be declared before app is ready
// ============================================
require('./src/main/ipc/preview.ipc').registerPreviewScheme();
// ct-voice: model files and wasm for the local speech engine (voice.ipc.js)
require('./src/main/ipc/voice.ipc').registerVoiceScheme();

const gotTheLock = app.requestSingleInstanceLock(isDev ? { dev: true } : undefined);

if (!gotTheLock) {
  console.log('Another instance of Claude Terminal is already running. Focusing existing window.');
  app.quit();
} else {
  bootstrapApp();
}

function bootstrapApp() {
  // Mirror console.error / console.warn into the error log before anything else
  // in the main process can log, so caught-and-degraded failures show up in the
  // shipped app instead of only in a dev terminal. Entries are buffered until
  // setMainWindow() runs in launchMainApp(), then stream to the renderer.
  require('./src/main/services/ErrorLogService').installConsoleCapture();

  // Set AUMID explicitly for NSIS builds — must match appId in electron-builder.config.js.
  // Without this, Electron may generate a different runtime AUMID, causing the taskbar
  // to show duplicate icons and breaking the taskbar pin across updates.
  if (process.platform === 'win32') {
    app.setAppUserModelId('com.yanis.claude-terminal');
  }

  const fs = require('fs');
  const { loadAccentColor, settingsFile } = require('./src/main/utils/paths');
  const { resolveGlobalShortcuts, matchesAccelerator } = require('./src/shared/global-shortcuts');
  const { initializeServices, cleanupServices, hookEventServer } = require('./src/main/services');
  const { registerAllHandlers } = require('./src/main/ipc');
  const {
    createMainWindow,
    getMainWindow,
    showMainWindow,
    setQuitting
  } = require('./src/main/windows/MainWindow');
  const {
    createQuickPickerWindow,
    registerQuickPickerHandlers
  } = require('./src/main/windows/QuickPickerWindow');
  const {
    createSetupWizardWindow,
    isFirstLaunch
  } = require('./src/main/windows/SetupWizardWindow');
  const {
    createTray,
    registerTrayHandlers
  } = require('./src/main/windows/TrayManager');
  const {
    registerNotificationHandlers
  } = require('./src/main/windows/NotificationWindow');
  const { updaterService } = require('./src/main/services');
  const telemetryService = require('./src/main/services/TelemetryService');

  // Handle second instance attempt - show existing window
  //
  // A launch flag runs the matching global shortcut action instead. That is
  // how a global shortcut is reached where the OS grab cannot be: on GNOME
  // before 48 under Wayland, bind a custom system shortcut to
  // `<launcher> --new-terminal` and this instance does the rest.
  const SECOND_INSTANCE_ACTIONS = {
    '--new-terminal': 'globalNewTerminal',
    '--quick-picker': 'globalQuickPicker',
    '--new-worktree': 'globalNewWorktree',
    '--push-to-talk': 'globalPushToTalk',
    '--capture-screen': 'globalCaptureScreen'
  };
  app.on('second-instance', (_event, argv) => {
    const flag = (argv || []).find(a => Object.prototype.hasOwnProperty.call(SECOND_INSTANCE_ACTIONS, a));
    if (flag) {
      runGlobalShortcutAction(SECOND_INSTANCE_ACTIONS[flag]);
      return;
    }
    const mainWindow = getMainWindow();
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      mainWindow.show();
      mainWindow.focus();
    }
  });

  /**
   * Launch the main application (after setup wizard or directly)
   */
  function launchMainApp() {
    const accentColor = loadAccentColor();
    const isDev = process.argv.includes('--dev');
    const mainWindow = createMainWindow({ isDev });

    const errorLogService = require('./src/main/services/ErrorLogService');
    errorLogService.setMainWindow(mainWindow);
    errorLogService.installGlobalHandlers();

    initializeServices(mainWindow);
    registerAllHandlers(mainWindow);
    registerQuickPickerHandlers();
    registerTrayHandlers();
    registerNotificationHandlers();
    require('./src/main/windows/CaptureWindow').registerCaptureHandlers();
    createTray(accentColor);
    registerGlobalShortcuts();
    attachInWindowShortcuts(mainWindow);

    // Start hook event server if hooks are enabled
    try {
      if (fs.existsSync(settingsFile)) {
        const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        if (settings.hooksEnabled) {
          hookEventServer.start(mainWindow);
        } else {
          // Enabled hooks are repaired by the renderer's verify; disabled ones
          // are never looked at again, so drop any left pointing at a removed install.
          const pruneResult = require('./src/main/services/HooksService').pruneDeadHooks();
          if (pruneResult.pruned > 0) console.log(`[Hooks] Pruned ${pruneResult.pruned} hooks pointing at a removed install`);
          if (pruneResult.migrated > 0) console.log(`[Hooks] Rewrote ${pruneResult.migrated} hooks in the form Windows runs without Git Bash`);
        }
      }
    } catch (e) {
      console.error('[Hooks] Failed to start event server:', e);
    }

    updaterService.checkForUpdates(app.isPackaged);

    // Send anonymous telemetry startup ping (if opted-in)
    telemetryService.sendStartupPing();
  }

  /**
   * Initialize the application
   * Checks for first launch and shows setup wizard if needed
   */
  function initializeApp() {
    if (isFirstLaunch()) {
      createSetupWizardWindow({
        onComplete: (settings) => {
          // Apply launch-at-startup setting if requested
          if (settings.launchAtStartup) {
            app.setLoginItemSettings({ openAtLogin: true });
          }
          launchMainApp();
        },
        onSkip: () => {
          launchMainApp();
        }
      });
    } else {
      launchMainApp();
    }
  }

  // IPC: Re-run setup wizard from settings panel
  ipcMain.on('setup-wizard-rerun', () => {
    createSetupWizardWindow({
      onComplete: (settings) => {
        const mainWindow = getMainWindow();
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('settings-changed-externally', settings);
        }
      },
      onSkip: () => { /* no-op, wizard was dismissed */ }
    });
  });

  /**
   * Global shortcut action handlers
   */
  const GLOBAL_SHORTCUT_ACTIONS = {
    /**
     * Push-to-talk. Unbound by default — the user has to pick a key, see
     * GLOBAL_SHORTCUT_DEFAULTS in src/shared/global-shortcuts.js.
     *
     * Unlike every other global action this must NOT call showMainWindow():
     * the whole point is to dictate while a fullscreen game holds focus, and
     * raising the window would minimise the game.
     *
     * It toggles rather than holds because globalShortcut only reports the key
     * press — Electron exposes no key-release event — so the renderer stops on
     * silence instead.
     */
    globalPushToTalk: () => {
      const mainWindow = getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('voice:push-to-talk');
      }
    },
    /**
     * A region of the screen into the active chat. The window is left where it
     * is until the region is drawn: raising it now would put it in the picture.
     */
    globalCaptureScreen: () => {
      const mainWindow = getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('capture:shortcut');
      }
    },
    globalQuickPicker: () => {
      const mainWindow = getMainWindow();
      if (mainWindow) {
        showMainWindow();
        setTimeout(() => {
          mainWindow.webContents.send('open-quick-picker');
        }, 100);
      }
    },
    globalNewTerminal: () => {
      let mainWindow = getMainWindow();
      if (!mainWindow) {
        mainWindow = createMainWindow({ isDev: process.argv.includes('--dev') });
        attachInWindowShortcuts(mainWindow);
      }
      showMainWindow();
      setTimeout(() => {
        mainWindow.webContents.send('open-terminal-current-project');
      }, 100);
    },
    globalNewWorktree: () => {
      const mainWindow = getMainWindow();
      if (mainWindow) {
        showMainWindow();
        setTimeout(() => {
          mainWindow.webContents.send('open-new-worktree');
        }, 100);
      }
    }
  };

  /**
   * Load global shortcut overrides from settings.json
   */
  function loadGlobalShortcutSettings() {
    try {
      if (fs.existsSync(settingsFile)) {
        const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        return {
          overrides: settings.globalShortcuts || {},
          enabled: settings.globalShortcutsEnabled !== false
        };
      }
    } catch (e) {
      console.error('[GlobalShortcuts] Failed to load settings:', e);
    }
    return { overrides: {}, enabled: true };
  }

  /** Currently registered accelerators (for selective unregister) */
  const registeredAccelerators = new Set();

  /** The resolved bindings, also matched inside the window (see attachInWindowShortcuts) */
  let activeShortcuts = [];

  /** Last time each action ran, so an OS grab and the in-window match cannot both fire it */
  const lastShortcutRun = new Map();

  function runGlobalShortcutAction(id) {
    const action = GLOBAL_SHORTCUT_ACTIONS[id];
    if (!action) return;
    const now = Date.now();
    if (now - (lastShortcutRun.get(id) || 0) < 300) return;
    lastShortcutRun.set(id, now);
    action();
  }

  /**
   * Answer the global accelerators while the window itself has focus.
   *
   * `globalShortcut.register()` cannot be trusted to report whether the
   * shortcut will ever fire: on native Wayland it returns true with no
   * GlobalShortcuts portal behind it (GNOME < 48, i.e. Ubuntu 24.04), and the
   * key is then delivered to the page, which has no handler for it. Where the
   * OS grab works it consumes the key before this sees it.
   *
   * Linux only. On Windows and macOS the grab is reliable, and answering here
   * as well would add a second matcher that has to agree with the OS on every
   * layout, for no shortcut that does not already fire.
   */
  function attachInWindowShortcuts(win) {
    if (process.platform !== 'linux') return;
    if (!win || win.isDestroyed()) return;
    win.webContents.on('before-input-event', (event, input) => {
      for (const { id, accelerator } of activeShortcuts) {
        if (matchesAccelerator(accelerator, input)) {
          event.preventDefault();
          runGlobalShortcutAction(id);
          return;
        }
      }
    });
  }

  /**
   * Register global keyboard shortcuts (reads config from settings or IPC payload)
   */
  function registerGlobalShortcuts(overrides) {
    // Unregister only our own shortcuts (not all global shortcuts)
    for (const acc of registeredAccelerators) {
      try { globalShortcut.unregister(acc); } catch (_) {}
    }
    registeredAccelerators.clear();

    const config = overrides || loadGlobalShortcutSettings();
    const { resolved, rejected } = resolveGlobalShortcuts(config);

    for (const { id, accelerator, reason } of rejected) {
      console.warn(`[GlobalShortcuts] Refusing to register ${id} (${accelerator}): ${reason}`);
    }

    activeShortcuts = resolved.filter(({ id }) => GLOBAL_SHORTCUT_ACTIONS[id]);

    for (const { id, accelerator } of activeShortcuts) {
      try {
        globalShortcut.register(accelerator, () => runGlobalShortcutAction(id));
        registeredAccelerators.add(accelerator);
      } catch (e) {
        console.error(`[GlobalShortcuts] Failed to register ${id} (${accelerator}):`, e);
      }
    }
  }

  // IPC: Renderer requests global shortcut re-registration
  ipcMain.on('update-global-shortcuts', (_event, payload) => {
    registerGlobalShortcuts(payload);
  });

  /**
   * Cleanup before quit
   */
  let _cleanedUp = false;
  function cleanup() {
    if (_cleanedUp) return;
    _cleanedUp = true;
    globalShortcut.unregisterAll();
    cleanupServices();
  }

  // App lifecycle
  app.whenReady().then(() => {
    // Linux AppImage: register/refresh the .desktop entry so the app appears
    // in the application menu (and survives version bumps that change the
    // AppImage filename). Best-effort, never throws.
    if (process.platform === 'linux') {
      try {
        require('./src/main/services/LinuxDesktopIntegration').run();
      } catch (e) {
        console.warn('[LinuxDesktopIntegration] skipped:', e && e.message);
      }
    }

    // Permission gate. Electron denies getUserMedia by default, so voice
    // control needs 'media' explicitly. Everything else stays denied: this is
    // an allowlist, not a passthrough, because the renderer displays
    // model-authored content and must not be able to ask for geolocation,
    // notifications or anything else on its own.
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(permission === 'media' && rendererSecurity.allowMicrophone(contents, details) ||
        permission === 'clipboard-sanitized-write' && rendererSecurity.allowMainDocument(contents, details));
    });
    session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) => {
      return permission === 'media' && (rendererSecurity.allowMicrophone(contents, details, origin) || rendererSecurity.allowDeviceList(contents, details, origin)) ||
        permission === 'clipboard-sanitized-write' && rendererSecurity.allowMainDocument(contents, details, origin);
    });

    // Content Security Policy - allow only local file:// resources
    // Prevents XSS attacks from loading remote scripts/styles/iframes
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
          'Content-Security-Policy': [
            "default-src 'self' 'unsafe-inline' 'unsafe-eval' file: data: blob:; " +
            "script-src 'self' 'unsafe-inline' 'unsafe-eval' file:; " +
            "style-src 'self' 'unsafe-inline' file: data:; " +
            "img-src 'self' file: data: blob: https:; " +
            "font-src 'self' file: data:; " +
            // ct-voice: the local speech engine's models and wasm, served by main
            "connect-src 'self' file: ct-voice: ws://localhost:* http://localhost:* http://127.0.0.1:* https://claude-terminal-hub.claudeterminal.workers.dev; " +
            // ct-preview: serves sandboxed ```html previews with their own CSP
            "frame-src ct-preview:; " +
            "object-src 'none'"
          ]
        }
      });
    });

    // Serve ```html markdown previews over ct-preview://
    require('./src/main/ipc/preview.ipc').registerPreviewProtocol();
    // Serve the local speech engine's model files and wasm over ct-voice://
    require('./src/main/ipc/voice.ipc').registerVoiceProtocol();

    // Back from sleep: SSH hosts waiting out a reconnect backoff retry now,
    // and connected ones are pinged, since a suspended TCP connection is
    // usually dead without anyone having noticed yet.
    powerMonitor.on('resume', () => {
      try { require('./src/main/services/SshHostService').onResume(); } catch (e) {
        console.warn('[SSH] resume retry failed:', e.message);
      }
      require('./src/main/ipc/cloud.ipc').resumeCloud();
    });

    initializeApp();
  });
  app.on('will-quit', cleanup);
  app.on('before-quit', () => {
    telemetryService.sendQuitPing();
    setQuitting(true);
    const mainWindow = getMainWindow();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('app-will-quit');
    }
    cleanup();
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
  app.on('activate', () => {
    if (!getMainWindow()) {
      launchMainApp();
    } else {
      showMainWindow();
    }
  });
}
