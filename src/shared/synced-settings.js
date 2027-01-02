'use strict';
/**
 * Which settings follow the user from one computer to the next.
 *
 * A list of what travels, never of what stays: a setting added tomorrow stays
 * on its machine until someone decides. `tests/shared/syncedSettings.test.js`
 * fails until every key of the defaults is in one list or the other.
 */
const SYNCED = [
  // How the app looks
  'accentColor', 'appTheme', 'customThemes', 'terminalTheme', 'terminalFontSize', 'reduceMotion', 'uiFont', 'uiRadius', 'uiBorders',
  'chatWidth', 'chatWidthFullDefault', 'layoutStyle', 'layoutMode', 'navigationMode', 'compactProjects', 'cardButtons', 'agentColors',
  'ambientMotion', 'ambientBrightness', 'ambientSoundEnabled', 'ambientSoundVolume', 'ambientSoundTrack', 'companionEnabled', 'companionPromptDone',
  'pinnedTabs', 'pinnedTabsBackfilled', 'tabsOrder', 'showDotfiles', 'showTabModeToggle', 'filesDockedInChat', 'explorerIgnorePatterns',
  // How it behaves
  'language', 'shortcuts', 'terminalShortcuts', 'customPresets', 'defaultTerminalMode', 'confirmCloseTab', 'tabRenameOnSlashCommand',
  'restoreTerminalSessions', 'dailyGoal', 'discoverySuggestionsEnabled', 'notificationsEnabled',
  // How conversations run
  'chatModel', 'effortLevel', 'aiCommitMessages', 'aiTabNaming', 'sessionBriefEnabled', 'enableFollowupSuggestions', 'chatOpenReadImages', 'enhancePrompts', 'autoClaudeMdUpdate',
  'contextHandoffEnabled', 'contextHandoffThreshold', 'idleCompactEnabled', 'chatAutoResume', 'awayAuto', 'chatAutoCompactWindow', 'accountSwitchCarry', 'chatHibernateMinutes',
  'chatSubagentEffort', 'personaName', 'personaInstructions', 'voiceLanguage', 'parallelMaxAgents',
];

const LOCAL = [
  // About this machine: its programs, its hardware, its network
  'editor', 'customEditorCommand', 'terminalWebglRenderer', 'terminalShell', 'terminalShellCustomPath', 'terminalShellCustomArgs', 'externalTerminal',
  'externalTerminalProfile', 'externalTerminalCustomCommand', 'voiceEngine', 'voiceLocalModel', 'voiceGroqModel', 'voiceInputDevice', 'ambientQuality',
  'ambientFps', 'ambientPauseUnfocused', 'remoteEnabled', 'remotePort', 'remoteSelectedIp', 'remotePersistentPin', 'remotePersistentPinValue',
  'githubApiUrl', 'githubHostname', 'projectsRootDir', 'discordRpcEnabled', 'discordRpcShowProject', 'closeAction', 'filesDockWidth',
  // Permissions: allowing something on one computer never allows it on another
  'skipPermissions', 'executionMode', 'maxTurns', 'enable1MContext', 'chatBlockWritesOutsideCwd', 'alwaysAllowBypassesSession', 'mcpPermissionGrantsEnabled', 'chromeBridgeEnabled',
  'claudeRemoteControlEnabled', 'claudeRemoteControlDrive', 'claudeRemoteControlTerminals', 'projectTypeExtensionsEnabled', 'enabledProjectTypeExtensions',
  'hooksEnabled', 'hooksConsentShown', 'orphanReaperEnabled', 'globalShortcuts', 'globalShortcutsEnabled', 'shortcut',
  'telemetryEnabled', 'telemetryUuid', 'telemetryCategories', 'telemetryConsentShown',
  // Where this window was
  'activeTab', 'openProjectIds', 'zenMode', 'ticketsView', 'dashboardViews', 'lastSeenVersion', 'accountOnboardingDone', 'projectImportDone',
];

module.exports = { SYNCED, LOCAL };
