import { memoryPluginId } from './personal.js'

// Trusted package metadata only. Neither downloaded manifests nor model replies
// can add a bridge operation or an endpoint to this list.
export const systemPlugins = [
  { id: 'writing', name: '写作', bundle: true },
  { id: 'plugin', name: '创建插件', bundle: true },
  { id: 'clock', reuseOrder: 0, name: '时间', bundle: true, bindings: ['clock.now'] },
  { id: 'reports', reuseOrder: 2, name: '报告', bundle: true, bindings: ['reports.read', 'reports.search'] },
  { id: 'files', reuseOrder: 1, name: '文件', bundle: true, bindings: ['files.search', 'files.read'], tab: 'list' },
  {
    id: 'toolchain',
    environment: true,
    name: '运行环境',
    tab: 'options',
    requires: ['shell'],
    fields: [
      { key: 'managed', type: 'inventory', label: '所选工具链目录允许读取和执行，每类选一个。', projectOnly: true },
      { key: 'build', type: 'checkbox', label: '允许构建副本生成单个 64 MiB 以内的文件', projectOnly: true },
      {
        key: 'gradle',
        type: 'checkbox',
        label: 'Gradle 单进程构建，临时命令可绑定 UDP 文件锁端口，禁止外联',
        projectOnly: true,
      },
    ],
  },
  { id: 'git', name: 'Git', tab: 'git', requires: ['files'] },
  { id: 'checkpoint', name: '任务检查点', tab: 'checkpoint', requires: ['files'] },
  { id: 'calendar', reuseOrder: 3, name: '日历', bundle: true, bindings: ['calendar.free_busy', 'calendar.create'] },
  { id: memoryPluginId, name: '个人记忆' },
  {
    id: 'shell',
    environment: true,
    name: '本机 Shell',
    settings: {
      endpoint: 'shell/settings',
      title: '运行与授权',
      open: '配置运行环境',
      save: '保存运行环境',
      success: '已保存。之前的命令申请需重新核对。',
      failure: '无法读取或保存。请核对变量名、值和超时范围。',
      description:
        '在直连对话中说“用 Shell 排序并统计行数”，或先发送 /skill shell.run。请核对完整命令、标准输入和权限。输出会发给当前模型。部分固定只读命令可限时授权，其余逐次确认。',
      notes: [
        '默认使用离线空目录。选择一个目录后，可读取只读副本或修改临时副本，修改不会自动写回。临时文件在同任务中可复用 5 分钟。',
        '联网命令只能在未选择目录时申请，可能向外部发送数据。目录副本默认限时 90 秒，空目录限时 20 秒。需要保存时选择「允许修改」，再单独确认文件差异。',
      ],
    },
    fields: [
      {
        key: 'timeout',
        type: 'number',
        label: '目录命令超时（5–600 秒）',
        projectLabel: '目录命令超时（秒）',
        min: 5,
        max: 600,
      },
      {
        key: 'path',
        type: 'select',
        label: 'PATH 搜索顺序',
        projectLabel: 'PATH 优先级',
        options: [
          ['brew', 'Homebrew 优先'],
          ['system', '系统优先'],
        ],
      },
      {
        key: 'env',
        type: 'environment',
        label: '构建环境变量',
        projectLabel: '构建变量，每行 KEY=value，勿填密钥',
        allow: ['CI', 'NODE_ENV', 'PYTHONUTF8', 'NO_COLOR', 'RUST_BACKTRACE', 'TZ', 'LANG'],
      },
    ],
  },
]
const ids = new Set(systemPlugins.map((plugin) => plugin.id))
if (ids.size !== systemPlugins.length || systemPlugins.some((plugin) => plugin.requires?.some((id) => !ids.has(id))))
  throw Error('INVALID_SYSTEM_PLUGIN')
export const bundledPlugins = systemPlugins.filter((p) => p.bundle).map((p) => p.id)
// Opt in explicitly. New host bindings must never become available to v1 packages by default.
export const reusableBindings = systemPlugins
  .filter((p) => p.reuseOrder !== undefined)
  .sort((a, b) => a.reuseOrder - b.reuseOrder)
  .flatMap((p) => p.bindings ?? [])
export const desktopBindings = systemPlugins.flatMap((p) => p.bindings ?? [])
export const environmentFields = systemPlugins
  .filter((p) => p.environment)
  .flatMap((p) => p.fields ?? [])
  .sort((a, b) => Number(!!a.projectOnly) - Number(!!b.projectOnly))
export const environmentKeys = environmentFields.find((f) => f.key === 'env').allow
export const commandTimeout = environmentFields.find((f) => f.key === 'timeout')
export function parseEnvironment(text, allow = environmentKeys) {
  const env = {}
  for (const line of text.split('\n').filter(Boolean)) {
    const [key, value, ...rest] = line.split('=')
    if (!key || !value || rest.length || Object.hasOwn(env, key) || !allow.includes(key)) throw Error('INVALID_INPUT')
    env[key] = value
  }
  return env
}
