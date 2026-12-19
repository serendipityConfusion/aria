// Questions about the grant itself must not become a search for files under that grant.
export function asksDirectoryScope(text: string) {
  return /^(?:请|请问|帮我|请帮我)?(?:列出|看看|查看|告诉我|显示)?(?:我|本会话|当前会话)?(?:现在|当前|目前)?(?:有(?:哪些|什么))?(?:已|已经)?(?:授权|选中|选择)(?:给你)?(?:了)?(?:哪些|什么|的)?(?:目录|文件夹)(?:列表|有哪些|是什么|是哪些|有哪些呢|是哪个)?[？?。！!]?$/u.test(
    text.trim(),
  )
}
