export default {
  'app.name': 'Claude Terminal',
  'nav.chats': 'Conversations', 'nav.projects': 'Projects', 'nav.new': 'New conversation',
  'common.back': 'Back', 'common.close': 'Close', 'common.retry': 'Try again', 'common.copy': 'Copy', 'common.copied': 'Copied', 'common.search': 'Search', 'common.more': 'More options',

  'pair.title': 'Link this phone to your computer',
  'pair.account': 'On your computer, open Claude Terminal, then Devices, then "Add a device". Scan the code with this phone\'s camera, or paste the link here.',
  'pair.link': 'Phone link', 'pair.go': 'Link this phone', 'pair.badLink': 'That is not a phone link. On your computer, use "Copy the phone link".',
  'pair.used': 'This link was already used or has expired. Show a new one on your computer.', 'pair.failed': 'Linking failed. Try again in a moment.', 'pair.offline': 'No internet connection.', 'pair.insecure': 'Open this page over https to link this phone.',
  'pair.pin': '6-digit code', 'pair.lan': 'Enter the code shown on your computer, in Claude Terminal, Devices, "Phone on the same Wi-Fi".', 'pair.badPin': 'That code is wrong or has expired.', 'pair.enter': 'Connect',
  'pair.linking': 'Linking',

  'link.connecting': 'Connecting to your computer', 'link.reconnecting': 'Reconnecting',
  'link.away': '{name} is off, or Claude Terminal is closed there', 'link.use': 'Switch to {name}',
  'link.awayAny': 'None of your computers is on', 'link.awayHint': 'Claude Terminal has to be open on the computer. This page reconnects by itself.',
  'link.updateApp': 'Update Claude Terminal on your computer to use this page.', 'link.updatePage': 'There is a newer version of this page. Reload it.', 'link.reload': 'Reload',
  'link.removed': 'This phone was removed from the account. Link it again.',

  'home.waiting': 'Waiting for you', 'home.working': 'Working', 'home.recent': 'Recent', 'home.unread': 'To read',
  'home.empty': 'No open conversation', 'home.emptyHint': 'Start one on any of your projects, or pick up an old conversation from Projects.',
  'home.you': 'You: {text}', 'home.open': 'Open', 'home.readPlan': 'Read the plan', 'home.showAll': 'See all of it to decide', 'home.answer': 'Answer',

  'ask.command': 'Claude wants to run a command', 'ask.edit': 'Claude wants to edit a file', 'ask.write': 'Claude wants to write a file', 'ask.read': 'Claude wants to read a file', 'ask.web': 'Claude wants to open a page', 'ask.tool': 'Claude wants to use {tool}',
  'ask.question': 'Claude has a question for you', 'ask.plan': 'Claude suggests a plan', 'ask.action': 'Claude needs you', 'ask.input': 'Claude is waiting for your answer', 'ask.report': 'A report is waiting for your decision', 'ask.due': 'The planned date has come', 'ask.error': 'The conversation stopped on an error',
  'ask.allow': 'Allow', 'ask.deny': 'Deny', 'ask.always': 'Always allow in this conversation', 'ask.whyDeny': 'Tell Claude why (optional)', 'ask.denySend': 'Deny',
  'ask.other': 'Another answer', 'ask.next': 'Next', 'ask.previous': 'Previous', 'ask.send': 'Send', 'ask.step': 'Question {n} of {total}', 'ask.several': 'You can pick several',
  'ask.approve': 'Approve the plan', 'ask.change': 'Ask for changes', 'ask.whatChange': 'What Claude should change', 'ask.sendChange': 'Send',
  'ask.did': 'Done', 'ask.cannot': 'I can\'t', 'ask.note': 'A word for Claude (optional)',
  'ask.gone': 'Already settled elsewhere',

  'chat.placeholder': 'Message Claude', 'chat.send': 'Send', 'chat.stop': 'Stop', 'chat.attach': 'Attach', 'chat.photo': 'Photo or image', 'chat.pdf': 'PDF document', 'chat.file': 'Project file',
  'chat.empty': 'Tell Claude what you want to do.', 'chat.older': 'Show older messages', 'chat.latest': 'Latest messages', 'chat.loading': 'Loading the conversation',
  'chat.thinking': 'Claude is thinking', 'chat.writing': 'Claude is writing', 'chat.working': 'Claude is working', 'chat.interrupted': 'Interrupted', 'chat.queued': 'Claude will read it at its next step',
  'chat.notSent': 'Not sent', 'chat.image': 'Image', 'chat.imageGone': 'Image not available. Tap to try again', 'chat.resumed': 'The conversation went on from a summary of what is above', 'chat.summing': 'Claude sums the conversation up to go on in a new one', 'chat.pdfs.one': '1 PDF', 'chat.pdfs.other': '{count} PDFs', 'chat.fromSession': 'Message from another conversation', 'chat.compacted': 'Conversation summarized to make room', 'chat.error': 'An error stopped Claude',
  'chat.closed': 'This conversation was closed on the computer.', 'chat.close': 'Close the conversation', 'chat.closeHint': 'It stays in the project\'s past conversations.', 'chat.cannotClose': 'Other conversations report to this one: close them first.', 'chat.changes': 'Project changes',
  'chat.tooBig': 'This file is too large (8 MB at most).', 'chat.maxTurns': 'Turn limit reached. Send a message to go on.',
  'chat.fileSearch': 'File name', 'chat.noFile': 'No file found',

  'tools.count.one': '1 action', 'tools.count.other': '{count} actions', 'tools.failed.one': '1 failed', 'tools.failed.other': '{count} failed',
  'tool.run': 'Run', 'tool.read': 'Read', 'tool.edit': 'Edit', 'tool.write': 'Write', 'tool.search': 'Search', 'tool.web': 'Open', 'tool.agent': 'Subagent', 'tool.todo': 'Task list', 'tool.plan': 'Plan', 'tool.question': 'Question', 'tool.thought': 'Thinking',
  'tool.output': 'Result', 'tool.noOutput': 'No result shown', 'tool.whole': 'Show all of it', 'tool.cut': 'Start of the result',

  'pick.title': 'Model and mode', 'pick.model': 'Model', 'pick.effort': 'Thinking effort', 'pick.mode': 'Permissions', 'pick.olderModels': 'More models', 'pick.default': 'Default', 'pick.premium': 'Separate usage limit',
  'effort.low': 'Low', 'effort.medium': 'Medium', 'effort.high': 'High', 'effort.xhigh': 'Very high', 'effort.max': 'Maximum',
  'mode.default': 'Ask first', 'mode.default.hint': 'Claude asks before it acts', 'mode.acceptEdits': 'Accept edits', 'mode.acceptEdits.hint': 'Files without asking, the rest asks', 'mode.plan': 'Plan', 'mode.plan.hint': 'Claude suggests a plan before touching anything', 'mode.auto': 'Auto', 'mode.auto.hint': 'Claude decides alone what is safe', 'mode.bypassPermissions': 'Allow everything', 'mode.bypassPermissions.hint': 'Claude never asks',

  'new.title': 'New conversation', 'new.project': 'Project', 'new.pick': 'Choose a project', 'new.start': 'Start',

  'projects.none': 'No project on this computer', 'projects.noMatch': 'No project by that name', 'projects.open.one': '1 open', 'projects.open.other': '{count} open', 'projects.on': 'on {host}',
  'project.chats': 'Conversations', 'project.changes': 'Changes', 'project.openNow': 'Open', 'project.past': 'Past', 'project.noPast': 'No past conversation', 'project.untitled': 'Untitled', 'project.messages.one': '1 message', 'project.messages.other': '{count} messages',

  'git.clean': 'Nothing to commit', 'git.cleanHint': 'Everything is in the last commit.', 'git.files.one': '1 changed file', 'git.files.other': '{count} changed files', 'git.all': 'All', 'git.noRepo': 'This folder is not a Git repository.', 'git.noGit': 'Git is not installed on this computer.', 'git.disconnected': 'The machine this project lives on is not connected.',
  'git.message': 'Commit message', 'git.propose': 'Suggest', 'git.commit.one': 'Commit 1 file', 'git.commit.other': 'Commit {count} files', 'git.commitNone': 'Choose files', 'git.committed': 'Committed', 'git.push': 'Push', 'git.pushed': 'Pushed', 'git.pull': 'Pull', 'git.pulled': 'Up to date', 'git.publish': 'Publish the branch', 'git.synced': 'In sync with the remote', 'git.local': 'No remote', 'git.recent': 'Latest commits',
  'git.binary': 'Binary file: nothing to compare here.', 'git.folder': 'New folder.', 'git.new': 'New file.', 'git.large': 'This file is too large to show here.', 'git.noDiff': 'No changed line.', 'git.cutDiff': 'Only the start is shown.', 'git.more': 'and {count} more',
  'git.added': 'added', 'git.deleted': 'deleted', 'git.renamed': 'renamed', 'git.modified': 'modified', 'git.untracked': 'new',

  'settings.title': 'Settings', 'settings.computers': 'Your computers', 'settings.usage': 'Claude usage', 'settings.session': '5-hour session', 'settings.weekly': 'Week', 'settings.resets': 'Resets {when}',
  'settings.notify': 'Notifications', 'settings.notifyHint': 'When Claude waits for you or is done, and you are not at the computer.', 'settings.notifyBlocked': 'Notifications are blocked for this page in the phone\'s settings.', 'settings.notifyInstall': 'On iPhone, first add this page to the home screen: Share button, then "Add to Home Screen".', 'settings.notifyLan': 'Only with an account: this page goes through your Wi-Fi.', 'settings.notifyFailed': 'Notifications could not be turned on.',
  'settings.theme': 'Appearance', 'theme.auto': 'Same as the phone', 'theme.dark': 'Dark', 'theme.light': 'Light', 'settings.language': 'Language',
  'settings.leave': 'Unlink this phone', 'settings.leaveHint': 'To remove it from the account too, use Devices on your computer.', 'settings.leaveSure': 'Tap again to unlink',

  'notice.permission': 'Claude asks for permission', 'notice.question': 'Claude has a question for you', 'notice.plan': 'Claude suggests a plan', 'notice.action': 'Claude needs you', 'notice.input': 'Claude is waiting for your answer', 'notice.report': 'A report is waiting for your decision', 'notice.error': 'Stopped on an error', 'notice.due': 'The planned date has come', 'notice.result': 'Claude is done',
  'notice.waits': '{name} is waiting for you',

  'time.now': 'just now', 'time.today': 'Today', 'time.yesterday': 'Yesterday', 'time.week': 'This week', 'time.older': 'Older',

  'error.offline': 'Your computer cannot be reached.', 'error.timeout': 'Your computer did not answer.', 'error.no-tab': 'This conversation is no longer open.', 'error.no-project': 'This project is no longer on that computer.', 'error.no-window': 'Claude Terminal has no window open on that computer.', 'error.too-large': 'That is too large to get through.', 'error.no-session': 'This conversation no longer exists.', 'error.no-file': 'These changes are no longer there.', 'error.unknown': 'Update Claude Terminal on your computer.', 'error.failed': 'That did not work. Try again.',
};
