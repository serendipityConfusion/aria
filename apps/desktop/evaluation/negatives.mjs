// Synthetic questions with no supported answer. Freeze these before tuning.
export const negatives = [
  // Everyday questions
  '如何修理自行车的刹车？',
  '杭州明天的气温是多少？',
  '怎么给钢琴调音？',
  '今晚能看见哪颗行星？',
  '蒸馒头需要放多少酵母？',
  // Familiar words, unrelated intent
  '发布一首单曲需要版权证明吗？',
  '游泳比赛怎么算抢跳？',
  '怎么种香菜发芽快？',
  '行李箱的密码锁怎么重置？',
  '耳机的蓝牙协议有哪些？',
  // Near matches to numbers and names
  '错误码 3210 是什么意思？',
  '3212 号公交车在哪里坐？',
  '32111 是哪儿的邮编？',
  '图书馆三号线地铁站有几个出口？',
  '车次 D3211 还有余票吗？',
  // Underspecified requests
  '能再说一遍吗？',
  '帮我看看这个。',
  '这个问题你怎么看？',
  '请继续刚才的话题。',
  '换个方式解释一下。',
].map((text) => ({ text, group: 'none', expected: [] }))
