/**
 * Electron Builder Configuration
 * Utilise les variables d'environnement pour les données sensibles
 *
 * asarUnpack: the list of packages that must live outside the asar archive is
 * computed at build time from package.json deps (see scripts/resolve-unpack-deps.js).
 * The MCP server runs as an external `node` process and cannot read asar, so every
 * runtime-required module in its dependency tree must be unpacked. Auto-resolving
 * avoids the recurring breakage where a new transitive dep would silently be left
 * inside asar (e.g. the `is-property` incident).
 */

const { resolveUnpackGlobs } = require('./scripts/resolve-unpack-deps');

const UNPACK_ROOTS = [
  // Agent SDK (spawned as child process)
  '@anthropic-ai/claude-agent-sdk',
  // Native modules (require .node binaries)
  'node-pty',
  'keytar',
  'better-sqlite3',
  'bindings',
  // DB drivers used by the MCP server
  'mysql2',
  'pg',
  'mongodb',
];

module.exports = {
  appId: "com.yanis.claude-terminal",
  productName: "Claude Terminal",
  directories: {
    output: "build"
  },
  files: [
    "main.js",
    "index.html",
    "quick-picker.html",
    "setup-wizard.html",
    "notification.html",
    "capture.html",
    "styles/**/*",
    "dist/**/*",
    // Sourcemaps are a build artefact, not a shipped one: 51 files and 11 MB of
    // the 22 MB dist/, carrying the full renderer source. esbuild still emits
    // them for local debugging, they just do not go in app.asar.
    "!dist/**/*.map",
    "src/main/**/*",
    "src/shared/**/*",
    "src/project-types/**/*",
    "assets/**/*",
    "resources/bundled-skills/**/*",
    "package.json"
  ],
  asarUnpack: resolveUnpackGlobs(UNPACK_ROOTS),
  extraResources: [
    {
      from: "resources/hooks",
      to: "hooks",
      filter: ["**/*"]
    },
    {
      from: "resources/scripts",
      to: "scripts",
      filter: ["**/*"]
    },
    {
      from: "remote-ui",
      to: "remote-ui",
      filter: ["**/*"]
    },
    {
      from: "resources/mcp-servers",
      to: "mcp-servers",
      filter: ["**/*"]
    }
    // NOTE: src/shared and src/main/workflow-nodes are NOT listed here on
    // purpose — see afterPack below.
  ],
  // The external MCP server process cannot read app.asar, so it needs
  // src/shared and src/main/workflow-nodes unpacked under resources/mcp-servers/.
  // They must NOT be extraResources: app-builder-lib turns every
  // extraResources.from inside the project into an exclude pattern for the app
  // files copy, which silently dropped src/shared from app.asar and crashed the
  // main process at startup (issue #68). afterPack runs after both copies.
  afterPack: "./scripts/copy-mcp-shared.js",
  win: {
    target: [
      {
        target: "nsis",
        arch: ["x64"]
      }
    ],
    icon: "assets/icon.ico"
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowElevation: true,
    allowToChangeInstallationDirectory: false, // false prevents keepShortcuts=false — preserves taskbar pin across updates
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    differentialPackage: true,
    license: "LICENSE",
    installerSidebar: "build-assets/installer-sidebar.bmp",
    uninstallerSidebar: "build-assets/uninstaller-sidebar.bmp",
    installerHeader: "build-assets/installer-header.bmp",
    include: "build-assets/installer-custom.nsh"
  },
  mac: {
    target: "dmg",
    icon: "assets/icon.png",
    category: "public.app-category.developer-tools",
    darkModeSupport: true,
    // Ad-hoc sign the whole bundle. With no certificate electron-builder signs
    // nothing, so the app ships with only the Electron binary's linker
    // signature, which does not cover the bundle's resources. macOS reports a
    // quarantined app signed that way as "damaged", and `xattr -cr` was the only
    // way past it. A valid ad-hoc signature gets the "could not verify the
    // developer" prompt instead, cleared once from Privacy & Security ->
    // "Open Anyway". Removing that prompt too needs a Developer ID + notarization.
    identity: "-",
    // The hardened runtime is only required for notarization, and under it the
    // microphone (voice dictation) needs an entitlement the default file lacks.
    hardenedRuntime: false
  },
  dmg: {
    // Disable background/window customization to avoid hdiutil "Resource busy" on CI
    background: null,
    window: { width: 540, height: 380 },
    writeUpdateInfo: true
  },
  linux: {
    target: [
      { target: "AppImage", arch: ["x64"] }
    ],
    icon: "assets/icon.png",
    category: "Development",
    // electron-builder supplies Name/Comment/Terminal in the desktop entry.
    synopsis: "Terminal for Claude Code projects"
  },
  publish: {
    provider: "github",
    owner: "Sterll",
    repo: "claude-terminal"
  }
};
