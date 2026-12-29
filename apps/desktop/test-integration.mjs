// 启动真实设备协议与临时服务端，绕过 GUI、用户钥匙串和已有数据目录。
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('./src-tauri/', import.meta.url))
const output = execFileSync('cargo', ['test', '--locked', '--no-run', '--message-format=json'], {
  cwd,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
  maxBuffer: 32 * 1024 * 1024,
})
const executable = output
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
  .find(
    (entry) =>
      entry.reason === 'compiler-artifact' &&
      entry.target.name === 'aria-desktop' &&
      entry.profile.test &&
      entry.executable,
  )?.executable
if (!executable) throw Error('DESKTOP_TEST_BINARY_NOT_FOUND')
const run = (args) =>
  execFileSync('pnpm', args, { stdio: 'inherit', env: { ...process.env, ARIA_TEST_DESKTOP_BINARY: executable } })
const smoke = process.argv.includes('--smoke')
if (!smoke) run(['--filter', '@aria/server', 'exec', 'vitest', 'run', 'src/composition/desktop.test.ts'])
run(['build'])
run([
  'exec',
  'playwright',
  'test',
  'e2e/devices.spec.ts',
  'e2e/memory.spec.ts',
  'e2e/handoff.spec.ts',
  'e2e/project.spec.ts',
  'e2e/execution-results.spec.ts',
  'e2e/model-preferences.spec.ts',
  'e2e/first-run.spec.ts',
  'e2e/default-recovery.spec.ts',
  ...(smoke
    ? [
        '--grep',
        '首次连接从空工作区|仅选择目录不创建会话|授权目录清理|自动模式授权|窄屏从结果直达失败命令链路|日程核对前、取消和核对成功|文件撤销后按调用编号|项目任务模式|项目计划、命令状态|命令回执未知时刷新|无 CLI 的历史|CLI 缺失、兼容|自动记忆需明确开启|本机记忆读写|满额记忆库|空白 Mac 从会话直接添加目录|授权目录时同步启用文件检索',
      ]
    : ['e2e/desktop-ui.spec.ts', 'e2e/host-boundary.spec.ts', 'e2e/model-transfer.spec.ts']),
])
