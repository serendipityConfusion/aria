import { expect, test } from 'vitest'
import { runPluginTool } from './plugin-tools.js'

const run = (
  ext: string,
  source: string,
  params: Record<string, unknown> = { args: ['hello a', '你好'], stdin: '42' },
) => runPluginTool({ kind: 'codex', path: 'scripts/example.' + ext, source }, params, new AbortController().signal)
test('Mac 脚本通过参数和标准输入交互，参数按原文传入', async () => {
  expect(
    await run('py', 'import sys,json\nprint(json.dumps([sys.argv[1:],int(sys.stdin.read())],ensure_ascii=False))'),
  ).toMatchObject({ stdout: '[["hello a", "你好"], 42]\n' })
  expect(await run('sh', 'read -r x || :; printf "%s|%s|%s" "$1" "$2" "$x"')).toMatchObject({
    stdout: 'hello a|你好|42',
  })
  expect(await run('sh', 'printf "%s" "$1"', { args: ['a; echo ignored'] })).toMatchObject({
    stdout: 'a; echo ignored',
  })
})
test('隔离的 JS 可返回对象或输出文本，不能访问宿主 API', async () => {
  expect(await run('js', 'function run({args,stdin}){return {value:args[1]+stdin,host:typeof require}}')).toEqual({
    value: '你好42',
    host: 'undefined',
  })
  expect(await run('js', 'console.log("hello",args[1])')).toEqual({ stdout: 'hello 你好\n' })
  await expect(run('js', 'async function run(){ return 1 }')).rejects.toThrow()
  await expect(run('js', 'while(true){}')).rejects.toThrow()
})
test('Mac 沙箱不继承私有环境、不得读取用户目录、写文件或发起网络连接', async () => {
  process.env.ARIA_TEST_PRIVATE = 'must-not-be-inherited'
  try {
    expect(await run('py', 'import os;print(os.getenv("ARIA_TEST_PRIVATE"))')).toMatchObject({ stdout: 'None\n' })
  } finally {
    delete process.env.ARIA_TEST_PRIVATE
  }
  await expect(run('py', 'import os;print(os.listdir("/Users"))')).rejects.toThrow()
  await expect(run('py', 'open("test-output","w").write("data")')).rejects.toThrow()
  await expect(run('py', 'import socket; socket.socket().bind(("127.0.0.1",0))')).rejects.toThrow()
  await expect(run('sh', 'printf "a" > output')).rejects.toThrow()
  await expect(run('sh', '/usr/bin/true')).rejects.toThrow()
  await expect(run('py', 'import os;os.fork()')).rejects.toThrow()
  await expect(run('sh', 'exit 2')).rejects.toThrow()
  await expect(run('py', 'print("A"*70000)')).rejects.toThrow()
})

test('脚本只能读取明确传入的文件副本，支持多目录前缀，不允许改写或越界', async () => {
  const file = '目录1/子目录/项目 说明.txt'
  const invoke = (ext: string, source: string, path = file) =>
    runPluginTool(
      { kind: 'codex', path: 'scripts/main.' + ext, source },
      { args: [path], files: [path] },
      new AbortController().signal,
      { [path]: '你好🌏' },
    )
  expect(await invoke('js', 'console.log(files[args[0]])')).toEqual({ stdout: '你好🌏\n' })
  expect(await invoke('py', 'import sys;print(open(sys.argv[1]).read())')).toEqual({ stdout: '你好🌏\n' })
  expect(await invoke('sh', 'IFS= read -r line < "$1" || :;printf "%s" "$line"')).toEqual({ stdout: '你好🌏' })
  await expect(invoke('py', 'import sys;open(sys.argv[1],"w").write("x")')).rejects.toThrow()
  await expect(invoke('sh', 'echo yes', '../outside')).rejects.toThrow()
  await expect(invoke('py', 'print(42)', '/absolute')).rejects.toThrow()
})
