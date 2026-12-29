export function declinesShell(query: string) {
  return /(?:只|仅|先)(?:需|要|给出|做)?(?:计划|方案|规划)|^(?:请)?(?:解释|说明|如何|怎么)|(?:是什么意思|怎么用|有什么作用)[？?。]?$|(?:不要|不用|别|禁止|无需|不许|不(?:要)?再|避免|不允许|不想|不必|不运行|不执行)[^，。！？\n]{0,20}(?:shell|bash|cli|命令|终端|执行|运行)|只(?:需|要)?(?:解释|说明|分析|给出方案)|不(?:运行|执行)|\b(?:do not|don't|never|without)\s+(?:use|using|run|running|execute|executing|invoke)|\b(?:just|only) explain\b/iu.test(
    query.normalize('NFKC').trim(),
  )
}

export function requestsShell(query: string) {
  if (declinesShell(query)) return false
  return /\b(?:shell|bash|cli)\b|命令行|终端|(?:运行|执行)(?:一下)?(?:命令|\s*[a-z])|(?:使用|用|调用)\s*[a-z][\w.+-]*\s+(?:--?[a-z]|[a-z]+\b)|\b(?:run|execute)\s+[a-z]/iu.test(
    query,
  )
}
