export default {
  'app.name': 'Claude Terminal',
  'nav.chats': '对话', 'nav.projects': '项目', 'nav.new': '新对话',
  'common.back': '返回', 'common.close': '关闭', 'common.retry': '重试', 'common.copy': '复制', 'common.copied': '已复制', 'common.search': '搜索', 'common.more': '更多选项',

  'pair.title': '将这部手机连接到您的电脑',
  'pair.account': '在电脑上打开 Claude Terminal，进入“设备”，再点“添加设备”。用这部手机的相机扫描二维码，或把链接粘贴到这里。',
  'pair.link': '手机链接', 'pair.go': '连接这部手机', 'pair.badLink': '这不是手机链接。请在电脑上使用“复制手机链接”。',
  'pair.used': '此链接已使用或已过期。请在电脑上显示新的链接。', 'pair.failed': '连接失败，请稍后再试。', 'pair.offline': '没有网络连接。', 'pair.insecure': '请通过 https 打开此页面来连接手机。',
  'pair.pin': '6 位数字码', 'pair.lan': '输入电脑上显示的数字码：Claude Terminal，“设备”，“同一 Wi-Fi 下的手机”。', 'pair.badPin': '数字码不正确或已过期。', 'pair.enter': '连接',
  'pair.linking': '正在连接',

  'link.connecting': '正在连接您的电脑', 'link.reconnecting': '正在重新连接',
  'link.away': '{name} 已关机，或未打开 Claude Terminal', 'link.use': '切换到 {name}',
  'link.awayAny': '您的电脑都没有开机', 'link.awayHint': '电脑上需要打开 Claude Terminal。此页面会自动重新连接。',
  'link.updateApp': '请更新电脑上的 Claude Terminal 以使用此页面。', 'link.updatePage': '此页面有新版本，请重新加载。', 'link.reload': '重新加载',
  'link.removed': '这部手机已从账户中移除，请重新连接。',

  'home.waiting': '等待您', 'home.working': '进行中', 'home.recent': '最近', 'home.unread': '未读',
  'home.empty': '没有打开的对话', 'home.emptyHint': '在任意项目中开始新对话，或从“项目”继续以前的对话。',
  'home.you': '您：{text}', 'home.open': '打开', 'home.readPlan': '查看计划', 'home.showAll': '查看全部后决定', 'home.answer': '回答',

  'ask.command': 'Claude 想运行一条命令', 'ask.edit': 'Claude 想修改一个文件', 'ask.write': 'Claude 想写入一个文件', 'ask.read': 'Claude 想读取一个文件', 'ask.web': 'Claude 想打开一个网页', 'ask.tool': 'Claude 想使用 {tool}',
  'ask.question': 'Claude 有问题问您', 'ask.plan': 'Claude 提出了计划', 'ask.action': 'Claude 需要您', 'ask.input': 'Claude 在等您的回答', 'ask.report': '有报告等您决定', 'ask.due': '计划的日期到了', 'ask.error': '对话因错误停止',
  'ask.allow': '允许', 'ask.deny': '拒绝', 'ask.always': '在此对话中始终允许', 'ask.whyDeny': '告诉 Claude 原因（可选）', 'ask.denySend': '拒绝',
  'ask.other': '其他回答', 'ask.next': '下一个', 'ask.previous': '上一个', 'ask.send': '发送', 'ask.step': '第 {n} 个问题，共 {total} 个', 'ask.several': '可以多选',
  'ask.approve': '批准计划', 'ask.change': '要求修改', 'ask.whatChange': 'Claude 应该修改什么', 'ask.sendChange': '发送',
  'ask.did': '完成了', 'ask.cannot': '我做不到', 'ask.note': '给 Claude 留言（可选）',
  'ask.gone': '已在别处处理',

  'chat.placeholder': '给 Claude 发消息', 'chat.send': '发送', 'chat.stop': '停止', 'chat.attach': '添加附件', 'chat.photo': '照片或图片', 'chat.pdf': 'PDF 文档', 'chat.file': '项目文件',
  'chat.empty': '告诉 Claude 您想做什么。', 'chat.older': '显示更早的消息', 'chat.latest': '最新消息', 'chat.loading': '正在加载对话',
  'chat.thinking': 'Claude 正在思考', 'chat.writing': 'Claude 正在输入', 'chat.working': 'Claude 正在工作', 'chat.interrupted': '已中断', 'chat.queued': 'Claude 会在下一步读取',
  'chat.notSent': '未发送', 'chat.image': '图片', 'chat.imageGone': '图片不可用。点按重试', 'chat.resumed': '对话从以上内容的摘要继续', 'chat.summing': 'Claude 正在总结对话，以便在新对话中继续', 'chat.pdfs.one': '1 个 PDF', 'chat.pdfs.other': '{count} 个 PDF', 'chat.fromSession': '来自另一个对话的消息', 'chat.compacted': '对话已压缩以腾出空间', 'chat.error': 'Claude 因错误停止',
  'chat.closed': '此对话已在电脑上关闭。', 'chat.close': '关闭对话', 'chat.closeHint': '仍保留在项目的以往对话中。', 'chat.cannotClose': '还有其他对话向它汇报，请先关闭它们。', 'chat.changes': '项目改动',
  'chat.tooBig': '文件太大（最大 8 MB）。', 'chat.maxTurns': '已达到轮数上限。发送消息以继续。',
  'chat.fileSearch': '文件名', 'chat.noFile': '没有找到文件',

  'tools.count.one': '1 个操作', 'tools.count.other': '{count} 个操作', 'tools.failed.one': '1 个失败', 'tools.failed.other': '{count} 个失败',
  'tool.run': '运行', 'tool.read': '读取', 'tool.edit': '修改', 'tool.write': '写入', 'tool.search': '搜索', 'tool.web': '打开', 'tool.agent': '子代理', 'tool.todo': '任务列表', 'tool.plan': '计划', 'tool.question': '问题', 'tool.thought': '思考',
  'tool.output': '结果', 'tool.noOutput': '没有可显示的结果', 'tool.whole': '显示全部', 'tool.cut': '结果开头',

  'pick.title': '模型与模式', 'pick.model': '模型', 'pick.effort': '思考强度', 'pick.mode': '权限', 'pick.olderModels': '更多模型', 'pick.default': '默认', 'pick.premium': '单独的用量限制',
  'effort.low': '低', 'effort.medium': '中', 'effort.high': '高', 'effort.xhigh': '很高', 'effort.max': '最高',
  'mode.default': '先询问', 'mode.default.hint': 'Claude 行动前先询问', 'mode.acceptEdits': '接受修改', 'mode.acceptEdits.hint': '修改文件不询问，其他仍询问', 'mode.plan': '计划', 'mode.plan.hint': 'Claude 先提出计划，再动手', 'mode.auto': '自动', 'mode.auto.hint': 'Claude 自行判断哪些是安全的', 'mode.bypassPermissions': '全部允许', 'mode.bypassPermissions.hint': 'Claude 从不询问',

  'new.title': '新对话', 'new.project': '项目', 'new.pick': '选择项目', 'new.start': '开始',

  'projects.none': '这台电脑上没有项目', 'projects.noMatch': '没有这个名称的项目', 'projects.open.one': '1 个打开', 'projects.open.other': '{count} 个打开', 'projects.on': '位于 {host}',
  'project.chats': '对话', 'project.changes': '改动', 'project.openNow': '已打开', 'project.past': '以往', 'project.noPast': '没有以往的对话', 'project.untitled': '无标题', 'project.messages.one': '1 条消息', 'project.messages.other': '{count} 条消息',

  'git.clean': '没有需要提交的内容', 'git.cleanHint': '一切都在最近一次提交中。', 'git.files.one': '1 个文件有改动', 'git.files.other': '{count} 个文件有改动', 'git.all': '全部', 'git.noRepo': '此文件夹不是 Git 仓库。', 'git.noGit': '这台电脑没有安装 Git。', 'git.disconnected': '此项目所在的机器未连接。',
  'git.message': '提交说明', 'git.propose': '建议', 'git.commit.one': '提交 1 个文件', 'git.commit.other': '提交 {count} 个文件', 'git.commitNone': '请选择文件', 'git.committed': '已提交', 'git.push': '推送', 'git.pushed': '已推送', 'git.pull': '拉取', 'git.pulled': '已是最新', 'git.publish': '发布分支', 'git.synced': '与远程同步', 'git.local': '没有远程仓库', 'git.recent': '最近提交',
  'git.binary': '二进制文件，无法在此比较。', 'git.folder': '新文件夹。', 'git.new': '新文件。', 'git.large': '文件太大，无法在此显示。', 'git.noDiff': '没有改动的行。', 'git.cutDiff': '仅显示开头部分。', 'git.more': '还有 {count} 个',
  'git.added': '已添加', 'git.deleted': '已删除', 'git.renamed': '已重命名', 'git.modified': '已修改', 'git.untracked': '新',

  'settings.title': '设置', 'settings.computers': '您的电脑', 'settings.usage': 'Claude 用量', 'settings.session': '5 小时会话', 'settings.weekly': '本周', 'settings.resets': '{when}重置',
  'settings.notify': '通知', 'settings.notifyHint': '当 Claude 等您或已完成，而您不在电脑前时。', 'settings.notifyBlocked': '手机设置中已阻止此页面的通知。', 'settings.notifyInstall': '在 iPhone 上，请先将此页面添加到主屏幕：点“分享”，再点“添加到主屏幕”。', 'settings.notifyLan': '仅限使用账户时：此页面通过您的 Wi-Fi 连接。', 'settings.notifyFailed': '无法开启通知。',
  'settings.theme': '外观', 'theme.auto': '跟随手机', 'theme.dark': '深色', 'theme.light': '浅色', 'settings.language': '语言',
  'settings.leave': '断开这部手机', 'settings.leaveHint': '如需同时从账户中移除，请在电脑的“设备”中操作。', 'settings.leaveSure': '再点一次以断开',

  'notice.permission': 'Claude 请求权限', 'notice.question': 'Claude 有问题问您', 'notice.plan': 'Claude 提出了计划', 'notice.action': 'Claude 需要您', 'notice.input': 'Claude 在等您的回答', 'notice.report': '有报告等您决定', 'notice.error': '因错误停止', 'notice.due': '计划的日期到了', 'notice.result': 'Claude 已完成',
  'notice.waits': '{name} 在等您',

  'time.now': '刚刚', 'time.today': '今天', 'time.yesterday': '昨天', 'time.week': '本周', 'time.older': '更早',

  'error.offline': '无法连接到您的电脑。', 'error.timeout': '您的电脑没有响应。', 'error.no-tab': '此对话已不再打开。', 'error.no-project': '此项目已不在那台电脑上。', 'error.no-window': '那台电脑上的 Claude Terminal 没有打开窗口。', 'error.too-large': '内容太大，无法发送。', 'error.no-session': '此对话已不存在。', 'error.no-file': '这些改动已不存在。', 'error.unknown': '请更新电脑上的 Claude Terminal。', 'error.failed': '操作失败，请重试。',
};
