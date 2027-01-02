/**
 * Terminal Themes
 * Shared terminal theme configurations
 */

/**
 * All available terminal themes
 */
const TERMINAL_THEMES = {
  claude: {
    name: 'Claude',
    background: '#1a1a1a',
    foreground: '#f5f5f5',
    cursor: '#d97706',
    cursorAccent: '#1a1a1a',
    selection: 'rgba(217, 119, 6, 0.35)',
    black: '#262626',
    red: '#ef4444',
    green: '#22c55e',
    yellow: '#f59e0b',
    blue: '#3b82f6',
    magenta: '#a855f7',
    cyan: '#06b6d4',
    white: '#f5f5f5',
    brightBlack: '#525252',
    brightRed: '#f87171',
    brightGreen: '#4ade80',
    brightYellow: '#fbbf24',
    brightBlue: '#60a5fa',
    brightMagenta: '#c084fc',
    brightCyan: '#22d3ee',
    brightWhite: '#ffffff'
  },

  matrix: {
    name: 'Matrix',
    background: '#0a0a0a',
    foreground: '#00ff41',
    cursor: '#00ff41',
    cursorAccent: '#0a0a0a',
    selection: 'rgba(0, 255, 65, 0.25)',
    black: '#0a0a0a',
    red: '#ff0040',
    green: '#00ff41',
    yellow: '#00ff41',
    blue: '#00cc33',
    magenta: '#00ff88',
    cyan: '#33ff99',
    white: '#00ff41',
    brightBlack: '#005500',
    brightRed: '#ff3366',
    brightGreen: '#33ff66',
    brightYellow: '#66ff99',
    brightBlue: '#00ff55',
    brightMagenta: '#44ffaa',
    brightCyan: '#77ffbb',
    brightWhite: '#ccffcc'
  },

  cyberpunk: {
    name: 'Cyberpunk',
    background: '#0c0014',
    foreground: '#00f0ff',
    cursor: '#ff00aa',
    cursorAccent: '#0c0014',
    selection: 'rgba(255, 0, 170, 0.3)',
    black: '#120020',
    red: '#ff0055',
    green: '#00ff9f',
    yellow: '#ffcc00',
    blue: '#00f0ff',
    magenta: '#ff00aa',
    cyan: '#00f0ff',
    white: '#eeffff',
    brightBlack: '#4d3366',
    brightRed: '#ff3377',
    brightGreen: '#33ffb5',
    brightYellow: '#ffdd44',
    brightBlue: '#44f4ff',
    brightMagenta: '#ff44bb',
    brightCyan: '#66f9ff',
    brightWhite: '#ffffff'
  },

  dracula: {
    name: 'Dracula',
    background: '#1e1f29',
    foreground: '#f8f8f2',
    cursor: '#ff79c6',
    cursorAccent: '#1e1f29',
    selection: 'rgba(255, 121, 198, 0.25)',
    black: '#21222c',
    red: '#ff5555',
    green: '#50fa7b',
    yellow: '#f1fa8c',
    blue: '#bd93f9',
    magenta: '#ff79c6',
    cyan: '#8be9fd',
    white: '#f8f8f2',
    brightBlack: '#6272a4',
    brightRed: '#ff6e6e',
    brightGreen: '#69ff94',
    brightYellow: '#ffffa5',
    brightBlue: '#d6acff',
    brightMagenta: '#ff92df',
    brightCyan: '#a4ffff',
    brightWhite: '#ffffff'
  },

  nord: {
    name: 'Nord Aurora',
    background: '#242933',
    foreground: '#e5e9f0',
    cursor: '#88c0d0',
    cursorAccent: '#242933',
    selection: 'rgba(136, 192, 208, 0.25)',
    black: '#3b4252',
    red: '#bf616a',
    green: '#a3be8c',
    yellow: '#ebcb8b',
    blue: '#81a1c1',
    magenta: '#b48ead',
    cyan: '#88c0d0',
    white: '#e5e9f0',
    brightBlack: '#4c566a',
    brightRed: '#d08770',
    brightGreen: '#a3be8c',
    brightYellow: '#ebcb8b',
    brightBlue: '#5e81ac',
    brightMagenta: '#b48ead',
    brightCyan: '#8fbcbb',
    brightWhite: '#eceff4'
  },

  tokyoNight: {
    name: 'Tokyo Night',
    background: '#16161e',
    foreground: '#c0caf5',
    cursor: '#ff9e64',
    cursorAccent: '#16161e',
    selection: 'rgba(187, 154, 247, 0.25)',
    black: '#15161e',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
    white: '#c0caf5',
    brightBlack: '#414868',
    brightRed: '#f7768e',
    brightGreen: '#9ece6a',
    brightYellow: '#e0af68',
    brightBlue: '#7aa2f7',
    brightMagenta: '#bb9af7',
    brightCyan: '#7dcfff',
    brightWhite: '#c0caf5'
  },

  synthwave: {
    name: 'Synthwave',
    background: '#1a1025',
    foreground: '#ff7edb',
    cursor: '#03edf9',
    cursorAccent: '#1a1025',
    selection: 'rgba(3, 237, 249, 0.25)',
    black: '#241b30',
    red: '#fe4450',
    green: '#72f1b8',
    yellow: '#fede5d',
    blue: '#03edf9',
    magenta: '#ff7edb',
    cyan: '#36f9f6',
    white: '#f0e6ff',
    brightBlack: '#614d85',
    brightRed: '#ff6b6b',
    brightGreen: '#95ffd2',
    brightYellow: '#fff089',
    brightBlue: '#6dffff',
    brightMagenta: '#ff9de6',
    brightCyan: '#6dffff',
    brightWhite: '#ffffff'
  },

  catppuccin: {
    name: 'Catppuccin',
    background: '#181825',
    foreground: '#cdd6f4',
    cursor: '#f5c2e7',
    cursorAccent: '#181825',
    selection: 'rgba(245, 194, 231, 0.2)',
    black: '#313244',
    red: '#f38ba8',
    green: '#a6e3a1',
    yellow: '#f9e2af',
    blue: '#89b4fa',
    magenta: '#f5c2e7',
    cyan: '#94e2d5',
    white: '#cdd6f4',
    brightBlack: '#45475a',
    brightRed: '#f38ba8',
    brightGreen: '#a6e3a1',
    brightYellow: '#f9e2af',
    brightBlue: '#89b4fa',
    brightMagenta: '#f5c2e7',
    brightCyan: '#94e2d5',
    brightWhite: '#bac2de'
  },

  ocean: {
    name: 'Deep Ocean',
    background: '#0a1628',
    foreground: '#8fbcbb',
    cursor: '#00d4aa',
    cursorAccent: '#0a1628',
    selection: 'rgba(0, 212, 170, 0.25)',
    black: '#0f2030',
    red: '#ff6b9d',
    green: '#00d4aa',
    yellow: '#ffc56d',
    blue: '#4fc1ff',
    magenta: '#c792ea',
    cyan: '#89ddff',
    white: '#c5d4dd',
    brightBlack: '#3d5a6c',
    brightRed: '#ff8cb4',
    brightGreen: '#33ddb8',
    brightYellow: '#ffd185',
    brightBlue: '#72cfff',
    brightMagenta: '#d4a5f5',
    brightCyan: '#a8e7ff',
    brightWhite: '#e8f0f5'
  },

  sunset: {
    name: 'Sunset',
    background: '#1c1017',
    foreground: '#ffeedd',
    cursor: '#ff6b6b',
    cursorAccent: '#1c1017',
    selection: 'rgba(255, 107, 107, 0.25)',
    black: '#2a1a1f',
    red: '#ff6b6b',
    green: '#95e6a0',
    yellow: '#ffc86b',
    blue: '#7eb8da',
    magenta: '#e87fbf',
    cyan: '#79dfc1',
    white: '#ffeedd',
    brightBlack: '#5c4550',
    brightRed: '#ff8888',
    brightGreen: '#aaf0b4',
    brightYellow: '#ffd68a',
    brightBlue: '#9dcbe8',
    brightMagenta: '#f098ce',
    brightCyan: '#96ebd4',
    brightWhite: '#ffffff'
  },

  midnight: {
    name: 'Midnight',
    background: '#0d1117',
    foreground: '#c9d1d9',
    cursor: '#58a6ff',
    cursorAccent: '#0d1117',
    selection: 'rgba(88, 166, 255, 0.25)',
    black: '#161b22',
    red: '#ff7b72',
    green: '#7ee787',
    yellow: '#ffa657',
    blue: '#58a6ff',
    magenta: '#d2a8ff',
    cyan: '#79c0ff',
    white: '#c9d1d9',
    brightBlack: '#484f58',
    brightRed: '#ffa198',
    brightGreen: '#a5f0b5',
    brightYellow: '#ffbc7a',
    brightBlue: '#79c0ff',
    brightMagenta: '#e2c5ff',
    brightCyan: '#9dd6ff',
    brightWhite: '#f0f6fc'
  },

  monokai: {
    name: 'Monokai Pro',
    background: '#1e1f1c',
    foreground: '#fcfcfa',
    cursor: '#ffd866',
    cursorAccent: '#1e1f1c',
    selection: 'rgba(255, 216, 102, 0.2)',
    black: '#1e1f1c',
    red: '#ff6188',
    green: '#a9dc76',
    yellow: '#ffd866',
    blue: '#78dce8',
    magenta: '#ab9df2',
    cyan: '#78dce8',
    white: '#fcfcfa',
    brightBlack: '#727072',
    brightRed: '#ff6188',
    brightGreen: '#a9dc76',
    brightYellow: '#ffd866',
    brightBlue: '#78dce8',
    brightMagenta: '#ab9df2',
    brightCyan: '#78dce8',
    brightWhite: '#fcfcfa'
  },

  gruvbox: {
    name: 'Gruvbox',
    background: '#1d2021',
    foreground: '#ebdbb2',
    cursor: '#fe8019',
    cursorAccent: '#1d2021',
    selection: 'rgba(254, 128, 25, 0.25)',
    black: '#282828',
    red: '#fb4934',
    green: '#b8bb26',
    yellow: '#fabd2f',
    blue: '#83a598',
    magenta: '#d3869b',
    cyan: '#8ec07c',
    white: '#ebdbb2',
    brightBlack: '#928374',
    brightRed: '#fb4934',
    brightGreen: '#b8bb26',
    brightYellow: '#fabd2f',
    brightBlue: '#83a598',
    brightMagenta: '#d3869b',
    brightCyan: '#8ec07c',
    brightWhite: '#ebdbb2'
  },

  oneDark: {
    name: 'One Dark',
    background: '#1e2127',
    foreground: '#abb2bf',
    cursor: '#61afef',
    cursorAccent: '#1e2127',
    selection: 'rgba(97, 175, 239, 0.25)',
    black: '#1e2127',
    red: '#e06c75',
    green: '#98c379',
    yellow: '#e5c07b',
    blue: '#61afef',
    magenta: '#c678dd',
    cyan: '#56b6c2',
    white: '#abb2bf',
    brightBlack: '#5c6370',
    brightRed: '#e06c75',
    brightGreen: '#98c379',
    brightYellow: '#e5c07b',
    brightBlue: '#61afef',
    brightMagenta: '#c678dd',
    brightCyan: '#56b6c2',
    brightWhite: '#ffffff'
  },

  aurora: {
    name: 'Aurora',
    background: '#07090f',
    foreground: '#e0e5f0',
    cursor: '#78dce8',
    cursorAccent: '#07090f',
    selection: 'rgba(120, 220, 232, 0.2)',
    black: '#0f1219',
    red: '#f07178',
    green: '#c3e88d',
    yellow: '#ffcb6b',
    blue: '#82aaff',
    magenta: '#c792ea',
    cyan: '#78dce8',
    white: '#e0e5f0',
    brightBlack: '#3d4455',
    brightRed: '#f78c8e',
    brightGreen: '#d4f0a0',
    brightYellow: '#ffd98c',
    brightBlue: '#9ab8ff',
    brightMagenta: '#d4a5f5',
    brightCyan: '#95e6f0',
    brightWhite: '#ffffff'
  },

  rosePine: {
    name: 'Rosé Pine',
    background: '#191724',
    foreground: '#e0def4',
    cursor: '#ebbcba',
    cursorAccent: '#191724',
    selection: 'rgba(235, 188, 186, 0.2)',
    black: '#26233a',
    red: '#eb6f92',
    green: '#9ccfd8',
    yellow: '#f6c177',
    blue: '#31748f',
    magenta: '#c4a7e7',
    cyan: '#9ccfd8',
    white: '#e0def4',
    brightBlack: '#6e6a86',
    brightRed: '#eb6f92',
    brightGreen: '#9ccfd8',
    brightYellow: '#f6c177',
    brightBlue: '#31748f',
    brightMagenta: '#c4a7e7',
    brightCyan: '#9ccfd8',
    brightWhite: '#e0def4'
  },

  hacker: {
    name: 'Hacker',
    background: '#000000',
    foreground: '#20ff20',
    cursor: '#20ff20',
    cursorAccent: '#000000',
    selection: 'rgba(32, 255, 32, 0.2)',
    black: '#000000',
    red: '#ff3333',
    green: '#20ff20',
    yellow: '#ffff33',
    blue: '#3333ff',
    magenta: '#ff33ff',
    cyan: '#33ffff',
    white: '#20ff20',
    brightBlack: '#006600',
    brightRed: '#ff6666',
    brightGreen: '#66ff66',
    brightYellow: '#ffff66',
    brightBlue: '#6666ff',
    brightMagenta: '#ff66ff',
    brightCyan: '#66ffff',
    brightWhite: '#aaffaa'
  },

  frost: {
    name: 'Frost',
    background: '#0f1318',
    foreground: '#d4e5f7',
    cursor: '#7fdbff',
    cursorAccent: '#0f1318',
    selection: 'rgba(127, 219, 255, 0.2)',
    black: '#1a2026',
    red: '#ff6b7f',
    green: '#8cffba',
    yellow: '#ffe066',
    blue: '#7fdbff',
    magenta: '#b8a4ff',
    cyan: '#7fdbff',
    white: '#d4e5f7',
    brightBlack: '#4a5666',
    brightRed: '#ff8c9a',
    brightGreen: '#a8ffcc',
    brightYellow: '#ffe88a',
    brightBlue: '#99e5ff',
    brightMagenta: '#ccbbff',
    brightCyan: '#99e5ff',
    brightWhite: '#ffffff'
  }
};

/**
 * Get theme by ID
 * @param {string} themeId - Theme identifier
 * @returns {Object} Theme configuration
 */
function getTerminalTheme(themeId) {
  return TERMINAL_THEMES[themeId] || TERMINAL_THEMES.claude;
}

/**
 * Get all theme options for UI
 * @returns {Array} Array of {id, name} objects
 */
function getThemeOptions() {
  return Object.entries(TERMINAL_THEMES).map(([id, theme]) => ({
    id,
    name: theme.name
  }));
}

// Legacy exports for compatibility
const CLAUDE_TERMINAL_THEME = TERMINAL_THEMES.claude;
const FIVEM_TERMINAL_THEME = TERMINAL_THEMES.claude;

/**
 * Terminal font configuration
 */
const TERMINAL_FONTS = {
  claude: {
    // 'Terminal Spinner' (terminal.css) only holds the spinner's stars
    fontFamily: '"Terminal Spinner", Cascadia Code, Consolas, monospace',
    fontSize: 14
  },
  fivem: {
    fontFamily: 'Consolas, "Courier New", monospace',
    fontSize: 13
  }
};

module.exports = {
  TERMINAL_THEMES,
  getTerminalTheme,
  getThemeOptions,
  CLAUDE_TERMINAL_THEME,
  FIVEM_TERMINAL_THEME,
  TERMINAL_FONTS
};
