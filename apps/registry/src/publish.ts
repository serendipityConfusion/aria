import { publish } from './publisher.js'
const [kind, file, ...rest] = process.argv.slice(2)
publish(kind, file, ...rest).catch((e) => {
  console.error(
    e instanceof SyntaxError
      ? 'JSON 格式错误'
      : e instanceof Error && !(e instanceof TypeError)
        ? e.message
        : '请检查仓库可用性及发布文件。',
  )
  process.exitCode = 1
})
