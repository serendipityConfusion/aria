// Only inspect the user's request. A tool result or model proposal cannot authorize a write.
export function asksWritePreview(query: string) {
  return /(?:写入前先确认|先(?:让我|给我)?(?:预览|确认)|(?:确认|同意)后再(?:写|改|保存)|\b(?:ask before writing|preview first)\b)/iu.test(
    query.split(/[：:\n]/u, 1)[0]!,
  )
}

export function requestsProjectRun(query: string, verifyChanges = false) {
  if (
    /(?:不要|禁止|无需|不用|别|不允许|不必).{0,8}(?:执行|运行|跑|测试|编译|命令)|只读|只看|只分析|如何|怎么|read.only|do not run|don't run|how to/iu.test(
      query,
    )
  )
    return false
  return (
    verifyChanges ||
    /(?:运行|执行|跑|编译|构建|打包|run ).{0,24}(?:测试|命令|脚本|项目|test|build|make)|(?:编译|构建|打包)(?:一下)?[。！!]?\s*$|\b(?:make [\w-]+|(?:pnpm|npm|go|cargo|mvn|mvnw|bun|yarn|gradle|gradlew|swift|dotnet) (?:-r )?(?:run )?(?:test|build|compile|check|typecheck|package|verify)|pytest|vitest run|node --test|cmake --build|ctest)\b/iu.test(
      query,
    )
  )
}
export function development(query: string) {
  return /(?:修复|修好|重构|实现|优化|改造|开发|新增|添加|修改).{0,36}(?:代码|项目|功能|接口|模块|报错|错误|问题|失败|测试|bug|组件|逻辑|脚本|支持|\.(?:ts|js|rs|py|go|java|tsx|jsx)\b)|(?:直接|帮我|请)(?:修复|重构|实现)(?:一下)?[。！!]?\s*$|(?:bug|报错|问题|功能).{0,20}(?:修复|实现)|\b(?:fix|implement|refactor)\b/iu.test(
    query,
  )
}
export function requestsFileWrite(query: string) {
  if (
    /(?:只分析|仅分析|只解释|只读|不要|禁止|无需|不用|不允许|不得|别).{0,8}(?:修复|重构|实现|优化|改动|修改|写入)|\b(?:do not|don't|never) (?:fix|implement|refactor)\b/iu.test(
      query,
    )
  )
    return false
  if (development(query) && !/(?:只分析|仅分析|只解释|怎么|如何|给我建议|给出方案|只读|\bhow to\b)/iu.test(query))
    return true
  return /(?:新建|(?:读取|读一下|读完).{0,80}(?:追加|修改|更新|补充)|(?:创建|修改|更新|追加|替换|覆盖|编辑|保存|导出|生成).{0,24}(?:文档|文件|报告|记录|周报|笔记)|(?:周报|文档|文件).{0,12}(?:补充|追加|修改|更新)|写入|写到|写进|另存为|保存到|保存为|输出到|追加到|(?:新建|创建|修改|更新|追加|替换|覆盖|编辑|生成|保存|导出)(?:一[个份])?(?:文本)?文件|(?:新建|创建|修改|更新|追加|替换|覆盖|编辑|生成|保存|导出).{0,64}\.[a-z0-9]{1,12}\b|(?:并|再|然后|接着)(?:将|把)?.{0,40}(?:保存|追加|修改|更新|新建)|\b(?:write to|save as|append to|(?:create|edit|update|write|replace|modify|save|append)\b.{0,64}(?:\bfile\b|\.[a-z0-9]{1,12}\b)))/iu.test(
    query,
  )
}
