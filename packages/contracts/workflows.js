// Drafts only. No tool invocation or implicit directory selection.
export const workflows = [
  {
    id: 'weekly',
    title: '周报摘要',
    requires: 'files',
    text: '请读取本对话授权目录中近一周的周报，按成果、风险、下周待办汇总，标注来源文件。缺失的信息请注明，不修改文件。',
  },
  {
    id: 'meeting',
    title: '会议准备',
    requires: 'calendar',
    text: '请先问我会议主题、时间范围和时长，再查询系统日历空档，准备议程、待确认问题和会前清单。需要建日程时先给我确认，未经确认不写入。',
  },
  {
    id: 'review',
    title: '目录审查',
    requires: 'files',
    text: '只审查本对话授权目录中的结构和文件清单，列出重复、命名和归档问题，给出逐项整理方案。先等我确认，再对每项支持的写入展示预览并请求确认。不要删除、移动或覆盖文件。',
  },
  {
    id: 'downloads',
    title: '整理下载目录',
    requires: 'files',
    text: '请先核实我授权的目录是要整理的下载目录。按文件类型和日期列出分类清单，标出疑似重复项，先给整理方案。仅在我确认后通过文件写入预览创建整理清单，不删除或移动原文件。',
  },
]
