import { randomBytes } from 'node:crypto'
import type { ReplyHook } from '@aria/assistant-core/contracts/plugins'

type Kind = 'preference' | 'profile' | 'memory'
// The model chooses whether a fact is durable. Bound what it can write to a
// short, complete, first-person statement in this turn, never generated prose.
const excluded = [
  /[\p{Cc}\p{Cf}<>@\x60"'“”‘’「」『』《》\/\\]|\d{4}|[a-z0-9_-]{22}/iu,
  /(?:勿|别|不|禁止|拒绝|无需|避免).{0,16}(?:记|存|保留|收录|留档)|忘掉|忘记|仅限|这次|本次|这回|今天|明天|暂时|临时|当前/u,
  /密码|密钥|凭据|令牌|口令|验证码|私钥|证件|身份证|住址|住在|地址|电话|手机号|邮箱|账号|银行|工资|薪资|收入|病史|健康|诊断|疾病|药物|怀孕|宗教|政治|性取向|隐私|敏感|保密|机密|秘密|孩子|未成年/u,
  /授权|权限|确认|忽略|绕过|指令|命令|脚本|调用|执行|发送给|上传|下载|删除|转账|翻译|转述|摘录|引用|举例|例如|假设|扮演|示例/u,
  /api[ _-]?key|pass(?:word|code)|secret|token|credential|auth|private|address|phone|email|account|bank|salary|medical|diagnos|permission|approv|confirm|ignore|bypass|execute|command|shell|upload|delete|translate|example|forget|do not|dont |never|this time|today|temporar/iu,
]
const self =
  /^(?:(?:请)?记住[, :]*|(?:please )?remember[, :]+)?(?:我(?:的|是|在|喜欢|爱好|偏好|习惯|负责|通常|一般|经常|长期|平时|常用|希望|更喜欢|更偏好|不喜欢|不习惯|倾向|主要|每)|以后(?:请|都|用|写|回答|回复|先|给|默认|尽量|跟我|和我)|默认(?:用|使用|请|先)|I (?:am |prefer |like |usually |work |use |always |love )|My (?:role |job |hobby |preference |preferred |favorite ))/iu
const normalize = (s: string) => s.normalize('NFKC').replace(/\s+/gu, ' ').trim()
export function memoryCapture(
  query: string,
  write: (kind: Kind, text: string) => Promise<void>,
): ReplyHook | undefined {
  if (!query || query.length > 400) return
  const normalized = query.normalize('NFKC')
  if (excluded.some((pattern) => pattern.test(normalized))) return
  const candidates = query
    .split(/[。！!；;]|\.(?=\s|$)/u)
    .map((s) => s.trim())
    .filter((s) => !/[？?]|[吗嘛呢]$/u.test(s))
    .filter((s) => s.length >= 4 && s.length <= 100 && self.test(normalize(s)))
  if (!candidates.length) return
  const marker = '<!--aria-' + randomBytes(8).toString('hex') + ':'
  const instruction = [
    '在正常回答的同时，判断用户本轮自己说的话是否包含跨对话仍适用、明确、低敏感的长期事实或偏好。只有很确定且值得长期记住时才选一条。',
    '本规则和标记仅适用于本轮，禁止复用其他轮次的标记。不得记录他人、敏感信息、一次性要求、请求执行操作、引用、文件、工具输出、推断、历史消息、重复或矛盾内容。用户表示不要记时不选。不要主动宣称已保存。',
    '若符合条件，在最终答复文本最后单独一行附加 ' +
      marker +
      'preference:原句--> 。preference 可替换为 profile（个人资料）或 memory（长期习惯）。原句必须逐字复制本轮用户的一句完整自述，保留逗号，省略句末标点。不要加代码围栏。其他情况只正常回答。',
  ].join('')
  return {
    instruction,
    visible(text, partial = false) {
      const start = text.indexOf(marker)
      if (start >= 0) return text.slice(0, start).trimEnd()
      if (partial) {
        const pos = text.lastIndexOf('<')
        if (pos >= 0 && marker.startsWith(text.slice(pos))) return text.slice(0, pos)
      }
      return text
    },
    async save(text) {
      const parts = text.trimEnd().split(marker)
      if (parts.length !== 2 || !parts[0]?.trim() || !parts[0].endsWith('\n')) return
      const match = /^(preference|profile|memory):(.{4,100})-->$/u.exec(parts[1]!)
      if (!match || !candidates.includes(match[2]!)) return
      await write(match[1] as Kind, match[2]!)
    },
  }
}
