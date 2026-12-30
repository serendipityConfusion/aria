import {
  readPackage,
  checkPackage,
  packPlugin,
  scaffold,
  writeLock,
  verifyLock,
  type Starter,
  type PluginTarget,
} from '@aria/assistant-core/distribution/sdk'
import { keygen, signPackage } from './sign.js'
import { basename } from 'node:path'
import { publish } from './publisher.js'

async function main() {
  const [command, path, ...args] = process.argv.slice(2)
  if (command === 'help' || command === '--help') {
    console.log(
      'pnpm plugin init <目录> [skill|script|consumer]\npnpm plugin check <输入> [registry|desktop] [依赖包...] [--locked 文件]\npnpm plugin pack <输入> <新文件.json> [registry|desktop] [依赖包...] [--locked 文件]\npnpm plugin lock <输入> <新锁文件> desktop [依赖包...]\npnpm plugin keygen <新私钥>\npnpm plugin sign <插件包> <新签名包> <私钥> <作者> <分类> [标签...]\npnpm plugin publish <文件.json>',
    )
    return
  }
  if (!path) throw Error('用法见 docs/development/plugin-sdk.md')
  if (command === 'keygen' && !args.length) {
    console.log('作者公钥', await keygen(path))
    return
  }
  if (command === 'sign' && args.length >= 4) {
    const [output, key, name, category, ...tags] = args
    console.log(await signPackage(path, output!, key!, name!, category!, ...tags))
    return
  }
  if (command === 'init' && args.length <= 1) {
    await scaffold(path, basename(path), (args[0] ?? 'skill') as Starter)
    console.log('已创建', path)
    return
  }
  if (command === 'publish' && !args.length) {
    if (!process.env.ARIA_REGISTRY_PUBLIC_KEY) throw Error('请设置 ARIA_REGISTRY_PUBLIC_KEY')
    return publish('auto', path)
  }
  if (command === 'check' || command === 'pack' || command === 'lock') {
    const index = args.indexOf('--locked')
    if (index !== -1 && (command === 'lock' || index !== args.length - 2))
      throw Error('请在末尾指定 --locked 和锁文件路径')
    const lock = index === -1 ? undefined : args.splice(index, 2)[1]
    const output = command !== 'check' ? args.shift() : undefined
    if (command !== 'check' && !output) throw Error('请指定新的输出文件')
    const target = (args.shift() ?? 'registry') as PluginTarget
    const report =
      output && command === 'pack'
        ? await packPlugin(path, output, target, args, lock)
        : await checkPackage(await readPackage(path), target, await Promise.all(args.map(readPackage)))
    if (command === 'lock' && output) await writeLock(output, report)
    if (command === 'check' && lock) await verifyLock(lock, report)
    console.log(JSON.stringify(report, null, 2))
    if (!report.compatible) process.exitCode = 1
    return
  }
  throw Error('支持 init、check、lock、pack、keygen、sign、publish，详见 docs/development/plugin-sdk.md')
}
main().catch((error) => {
  console.error(
    error instanceof SyntaxError
      ? 'JSON 格式错误'
      : error instanceof Error && !(error instanceof TypeError)
        ? error.message
        : '插件操作失败，请核对文件编码、仓库与参数。',
  )
  process.exitCode = 1
})
