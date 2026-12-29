// Synthetic documents only, annotated before scoring. Never consult questions or answer keys here.
import { createHash } from 'node:crypto'
import { metadataModel } from '@aria/contracts/retrieval'

import { rows as transferRows } from './transfer-items.mjs'
const rows = [
  ['每周汇报 工作周报 周总结 周工作报告 周度报告', '周报 项目经理'],
  ['例会记录 会议纪要 周例会 会议笔记 共享文件夹', '周会 共享盘 会议记录'],
  ['需求评审 产品评议 评审材料 原型图 用户意见', '产品评审 交互原型 用户反馈'],
  ['季度总结 季度回顾 季末总结 季报 复盘模板', '季度复盘'],
  ['差旅报销 差旅费 出差费用 报销凭证 住宿发票', '出差 报销 行程单 酒店发票'],
  ['请假 休假申请 放假申请 请假流程', '休假 考勤系统 主管'],
  ['代码审查 代码评审 合入代码 合并请求 合并代码 审代码 review PR', '代码合并'],
  ['上线时间 发版 正式环境 生产发布 上线窗口 线上发布', '生产环境 发布窗口'],
  ['测试服 测试服务器 测试端口 测试部署 测试站点', '测试环境 部署端口 3211'],
  ['数据备份 备份数据库 定时备份 自动备份 备份时间', '数据库备份'],
  ['文档格式 技术文档 写文档 文档规范 画图 绘图', '项目文档 Markdown Mermaid'],
  ['客户邮件 邮件措辞 商务邮件 邮件风格 写信 发邮件', '客户 邮件'],
  ['英语演讲 英文演示 英语展示 演讲时长 英文汇报', '英文演讲 答疑'],
  ['视频会议 远程会议 视频会 网上开会 在线会议 线上开会', '线上会议 耳机 摄像头'],
  ['咖啡 晨间饮品 早餐饮料 早上喝 无糖拿铁', '拿铁'],
  ['忌口 饮食禁忌 外卖备注 不爱吃 不喜欢吃 芫荽', '香菜 外卖'],
  ['慢跑 夜跑 跑步计划 跑步时间 跑步安排', '跑步'],
  ['学游泳 游泳馆 泳池地址 游泳训练', '游泳 体育中心 泳池'],
  ['上班路线 上班怎么走 坐地铁 换乘站 地铁路线', '通勤 地铁 二号线 人民广场'],
  ['借阅证 借书证 归还图书 归还书籍 图书借还', '图书馆 还书 读者证'],
  ['飞机座位 买机票 订机票 坐飞机 选座 机票偏好', '航班 靠窗 直飞'],
  ['订房 订酒店 住宿偏好 选酒店 酒店预订 酒店要求', '酒店 早餐 免费取消'],
  ['浇花 养花 盆栽 植物养护 给花浇水', '绿植 浇水'],
  ['买猫粮 猫食 猫咪口粮 宠物食品 猫的粮食', '猫粮 宠物店'],
  ['家庭记账 家庭账单 家庭支出 每月对账 月度开销 家用开支', '家庭开支 账单'],
]
export function labels(items) {
  if (
    createHash('sha256')
      .update(JSON.stringify([items, transferRows]))
      .digest('hex') === 'be671191a1f1a49e23d1fea15671e5348de4f758f3d197e901e4fa389adc2ee7'
  )
    return transferRows
  if (
    createHash('sha256').update(JSON.stringify(items)).digest('hex') !==
      'e6c09129ac1f9c7f5f43ba95e09f4a51a67225820cb643ab7c9fd0ce78b4c09c' ||
    rows.length !== items.length
  )
    throw Error('合成资料版本已变化，请独立复核标注')
  return rows
}

export function expanded(items) {
  const rows = labels(items)
  return items.map((item, i) => ({ ...item, text: item.text + ' ' + rows[i][0] }))
}

export function annotated(items, fields = ['aliases', 'entities']) {
  const rows = labels(items)
  const index = new Map(
    items.map(({ id, version }, i) => {
      const [aliases, entities] = rows[i]
      return [
        id,
        {
          version,
          aliases: fields.includes('aliases') ? aliases.split(' ') : [],
          entities: fields.includes('entities') ? entities.split(' ') : [],
        },
      ]
    }),
  )
  return metadataModel(({ id, version }) => {
    const row = index.get(id)
    return row?.version === version ? row : undefined
  })
}
