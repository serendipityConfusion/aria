const pluginCreation =
  /(?:创建|新建|新增|制作|生成|开发|编写|写|做|做成|封装成|打包成)(?:一?[个款][^，,。！？!?、；;：:\n]{0,40}?|\s*(?:Aria\s*)?)插件(?!的)|\b(?:create|build|write) (?:an? )?(?:new )?(?:aria )?plugin\b/iu
const savePackage =
  /^(?:请|帮我|请帮我)?(?:保存|导出)(?:这个|这份|当前|该|生成的|刚才的)?(?:Aria\s*)?插件(?:包|草稿|源码)/iu

export function requestsPluginCreation(query) {
  return !/^\s*(?:grep|find|count)\s/iu.test(query) && (pluginCreation.test(query) || savePackage.test(query.trim()))
}

// Separate the requested artifact from the behavior of the plugin being
// designed. A filename inside the description must not become the save target.
export function pluginSaveRequest(query) {
  const output = query.replace(pluginCreation, '')
  return output
    .split(/[，,。；;！!\n]|并且?|然后|接着|\band\b/iu)
    .map((part) => part.trim().replace(/^(?:再|同时|请|帮我|直接|顺便|please )+/iu, ''))
    .findLast(
      (part) =>
        savePackage.test(part) ||
        /^(?:(?:把|将)(?:它|这个插件|插件包|生成的插件包))?(?:保存为|另存为|保存到|导出为|输出到|写到|写入).{0,80}(?:\.json\b|文件|目录|本地)/iu.test(
          part,
        ) ||
        /^(?:保存|导出)$|^save (?:it |the plugin )?(?:as|to)\b/iu.test(part),
    )
}

function asksRun(query, verifyChanges) {
  return (
    verifyChanges ||
    /(?:运行|执行|跑|编译|构建|打包|run ).{0,24}(?:测试|命令|脚本|项目|test|build|make)|(?:编译|构建|打包)(?:一下)?[。！!]?\s*$|\b(?:make [\w-]+|(?:pnpm|npm|go|cargo|mvn|mvnw|bun|yarn|gradle|gradlew|swift|dotnet) (?:-r )?(?:run )?(?:test|build|compile|check|typecheck|package|verify)|pytest|vitest run|node --test|cmake --build|ctest)\b/iu.test(
      query,
    )
  )
}
export function development(query) {
  return /(?:修复|修好|重构|实现|优化|改造|开发|新增|添加|修改).{0,36}(?:代码|项目|功能|接口|模块|报错|错误|问题|失败|测试|bug|组件|逻辑|脚本|支持|\.(?:ts|js|rs|py|go|java|tsx|jsx)\b)|(?:直接|帮我|请)(?:修复|重构|实现)(?:一下)?[。！!]?\s*$|(?:bug|报错|问题|功能).{0,20}(?:修复|实现)|\b(?:fix|implement|refactor)\b/iu.test(
    query,
  )
}
function asksWrite(query) {
  if (development(query) && !/(?:只分析|仅分析|只解释|怎么|如何|给我建议|给出方案|只读|\bhow to\b)/iu.test(query))
    return true
  return /(?:新建|(?:读取|读一下|读完).{0,80}(?:追加|修改|更新|补充)|(?:创建|修改|更新|追加|替换|覆盖|编辑|保存|导出|生成).{0,24}(?:文档|文件|报告|记录|周报|笔记)|(?:周报|文档|文件).{0,12}(?:补充|追加|修改|更新)|写入|写到|写进|另存为|保存到|保存为|输出到|追加到|(?:新建|创建|修改|更新|追加|替换|覆盖|编辑|生成|保存|导出)(?:一[个份])?(?:文本)?文件|(?:新建|创建|修改|更新|追加|替换|覆盖|编辑|生成|保存|导出).{0,64}\.[a-z0-9]{1,12}\b|(?:并|再|然后|接着)(?:将|把)?.{0,40}(?:保存|追加|修改|更新|新建)|\b(?:write to|save as|append to|(?:create|edit|update|write|replace|modify|save|append)\b.{0,64}(?:\bfile\b|\.[a-z0-9]{1,12}\b)))/iu.test(
    query,
  )
}

export function projectIntent(query, selected = 'auto', skillId) {
  if (selected === 'explain' || selected === 'plan') return { mode: selected, write: false, run: false }

  const text = query.normalize('NFKC').replace(/\s+/gu, ' ').trim()
  const plan =
    /(?:只|仅|先)(?:要|需|做|给我|给出|列出)?(?:规划|计划|方案)|(?:给出|列出|制定|给我).{0,36}(?:计划|方案)|等我(?:确认|同意)|\b(?:plan only|only plan|wait for (?:my )?(?:approval|confirmation))\b/iu
  if (plan.test(text)) return { mode: 'plan', write: false, run: false }
  const explain =
    /(?:只|仅)(?:需|要)?(?:看|读|分析|解释|讨论|说明|回答|预览)|(?:请|帮我|先)解释|(?:说明|解释).{0,24}(?:用法|含义|作用|原因)|^(?:请|帮我|请帮我)?(?:解释|分析一下|说明一下|如何|怎么|为什么)|(?:工作原理|是否提到|评估.{0,50}风险)|(?:是什么意思|是做什么的|有什么作用|怎么用|为什么失败|有什么用|会做什么|是干什么的)[?。!]*$|\b(?:explain|what does|how to|how do i|read[ -]?only)\b/iu
  // A request to report a result after a test is still a verification request.
  const reportAfterTest =
    /^(?:请)?(?:只|仅)(?:运行|执行|跑|编译|构建|测试)[^,。;]{0,80}[,。;]\s*(?:说明|解释)(?:失败)?原因/u.test(text)
  if (explain.test(text) && !reportAfterTest) return { mode: 'explain', write: false, run: false }

  const verifyOnly =
    /(?:只|仅)(?:需|要)?(?:运行|执行|跑|编译|构建|测试|验证)|\b(?:(?:run )?(?:tests?|build) only|only (?:run|test|build))\b/iu.test(
      text,
    )
  const noWrite =
    /(?:禁止|无需|不用|别|不允许|不得|不要|不必)[^,。;!？?]{0,8}(?:修复|重构|实现|优化|改动|修改|改代码|改文件|改项目|写入|动代码|编辑|保存|覆盖|创建|新建|追加|落盘|变更|更改)|不(?:修复|修改|写入|改动)|\b(?:do not|don't|never) (?:fix|implement|refactor|edit|write|modify|save|create|change)\b/iu.test(
      text,
    )
  if (skillId === 'plugin.create' || requestsPluginCreation(text)) {
    const write = selected !== 'verify' && !verifyOnly && !noWrite && !!pluginSaveRequest(query)
    return { mode: write ? 'modify' : 'explain', write, run: false }
  }
  const noRun =
    /(?:不要|禁止|无需|不用|别|不允许|不必|不得)[^,。;!？?]{0,8}(?:执行|运行|跑|测试|编译|构建|命令|打包|make\b|pnpm\b|npm\b|pytest\b)|不(?:运行|执行|编译|测试|构建|跑)|如何|怎么|\b(?:do not|don't|never) (?:run|execute|build|test)\b/iu.test(
      text,
    )
  // Verification must never inherit the implicit test run of a development request.
  const explicitEdit = /(?:把|将)\s*[^,。;]{1,80}\.[a-z0-9]{1,12}\s*(?:修改|替换|更新)为/iu.test(text)
  const write = selected !== 'verify' && !verifyOnly && !noWrite && (asksWrite(text) || explicitEdit)
  const run =
    !noRun &&
    asksRun(text, (write && development(text)) || (verifyOnly && /测试|编译|构建|\b(?:tests?|build)\b/iu.test(text)))
  return { mode: write ? 'modify' : run ? 'verify' : 'explain', write, run }
}

// Only treat independent positive directives as conflicting. A command mentioned in
// an explanation or a negated repair is not a request to execute that action.
export function conflictingProjectActions(query) {
  const text = query.normalize('NFKC')
  const clauses = text.split(/[,。;!\n]|然后|接着|并且|同时|但是|但要|失败后|失败就|并(?=运行|执行|修改|修复)/u)
  if (clauses.length < 2) return false
  const { write, run } = projectIntent(text)
  if (
    !/(?:只|仅|别|禁止|不(?:要|许|得|必|运行|执行|修改|改动|写入|允许)|等我确认|无需|不用|only|do not|never|don't)/iu.test(
      text,
    )
  )
    return false
  return clauses.some((clause) => {
    const instruction = clause.trim().replace(/^(?:请|帮我|直接|立即|自动|再|还是|必须|也要|就|please )+/iu, '')
    if (!write && /^(?:修复|修改|重构|实现|写入|新建|覆盖|替换|编辑|fix |edit |write |modify )/iu.test(instruction)) {
      return !/(?:建议|步骤|方案|原因|说明|思路|影响|后的|之前)/u.test(instruction)
    }
    return !run && /^(?:执行|运行|编译|构建|跑一下|run |execute )/iu.test(instruction)
  })
}
