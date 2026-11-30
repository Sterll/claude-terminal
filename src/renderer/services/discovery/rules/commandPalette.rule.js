/**
 * Screens opened one sidebar click at a time: the command palette jumps
 * straight to any of them, and to a project, a session, a git branch, an MCP
 * server or a quick action besides.
 *
 * Signal: `nav:screen`, raised by the host each time `body[data-active-tab]`
 * changes, so it counts every screen switch however it was made. Opening the
 * palette at all marks `command-palette` as used (`openCommandPalette` in
 * renderer.js), which retires this rule for good - including the switches the
 * palette itself causes, so a user who already has the habit is never told.
 *
 * The count is persisted in the rule's own memory rather than held for the
 * session: someone who switches four screens a launch and never opens the
 * palette is exactly who this is for.
 */

const MIN_SWITCHES = 12;

module.exports = {
  id: 'commandPalette',
  triggers: ['nav:screen'],
  usedWhen: ['command-palette'],
  titleKey: 'discovery.rules.commandPalette.title',
  bodyKey: 'discovery.rules.commandPalette.body',
  action: { type: 'palette' },
  cooldownDays: 30,
  maxShows: 2,
  countsWhileQuiet: true,

  condition(payload, ctx) {
    const memory = ctx.memory.get();
    const switches = (memory.switches || 0) + 1;
    ctx.memory.set({ ...memory, switches });
    if (switches < MIN_SWITCHES) return false;
    return { params: { shortcut: ctx.paletteShortcut ? ctx.paletteShortcut() : 'Ctrl+K' } };
  },

  MIN_SWITCHES,
};
