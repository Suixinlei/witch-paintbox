import { writable } from 'svelte/store'
import { afterEach, describe, expect, test, vi } from 'vitest'

// ── 换成要测的条目和对话 ──────────────────────────────────────────────
// 条目照 RisuAI 存档里的字段写：key 是用逗号连起来的触发词，content 开头是装饰器行
const { lore, messages } = vi.hoisted(() => ({
  lore: [
    {
      comment: '规则', key: '', alwaysActive: true, insertorder: 1,
      content: '@@priority 100001\n@@position pt_常驻世界书\n规则正文',
    },
    {
      comment: '某人', key: '智树,トモキ,Tomoki', insertorder: 140,
      content: '@@reverse_depth 4\n某人的条目',
    },
    {
      comment: '秘密', key: '', alwaysActive: true, insertorder: 150,
      content: '@@priority 100150\n@@position pt_常驻世界书\n{{#when::var::sc_test}}\n秘密正文\n{{/}}',
    },
  ] as { comment: string, key: string, alwaysActive?: boolean, insertorder: number, content: string }[],
  messages: [
    { role: 'user', data: '我想去找智树聊聊。' },
    { role: 'char', data: '他正在屋顶上。' },
  ] as { role: string, data: string }[],
}))
// ─────────────────────────────────────────────────────────────────

vi.mock(import('../../../stores.svelte'), () => {
  const char = {
    name: '测试卡', chatPage: 0,
    loreSettings: { tokenBudget: 40000, scanDepth: 10, recursiveScanning: false, fullWordMatching: false },
    globalLore: lore,
    chats: [{ message: messages, scriptstate: {} }],
    defaultVariables: '',
  }
  return {
    DBState: {
      db: {
        characters: [char], globalChatVariables: {}, templateDefaultVariables: '',
        username: '笑斌', loreBookDepth: 10, loreBookToken: 40000,
      },
    },
    selIdState: { selId: 0 },
    selectedCharID: writable(0),
  } as typeof import('../../../stores.svelte')
})
vi.mock(import('../../../process/modules'), async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../process/modules')>()),
  getModuleLorebooks: () => [],          // 不带全局模块；要测模块里的条目就在这里返回
}))

const { loadLoreBookV3Prompt } = await import('../../../process/lorebook.svelte')
const { risuChatParser } = await import('../../parser.svelte')
const { getChatVar, setChatVar } = await import('../../chatVar.svelte')
const { DBState } = await import('../../../stores.svelte')

afterEach(() => { vi.resetAllMocks() })

// 进上下文的条目 → 渲染后的文字。装饰器在取条目那一步已经去掉，宏（{{#when}} 这些）在这一步展开
const rendered = async () => {
  const char = DBState.db.characters[0]
  const { actives, matchLog } = await loadLoreBookV3Prompt()
  return {
    matchLog,
    text: Object.fromEntries(actives.map(a => [a.source, risuChatParser(a.prompt, { chara: char, chatID: 0 }).trim()])),
  }
}

describe('世界书在 RisuAI 真实管线里的表现', () => {
  test('命中的触发条目和常驻条目都进了上下文，装饰器不进正文', async () => {
    const { actives, matchLog } = await loadLoreBookV3Prompt()
    expect(actives.map(a => a.source)).toEqual(['规则', '某人', '秘密'])      // 顺序＝排序号从小到大
    expect(actives[1].prompt).not.toContain('@@')
    expect(actives[1].pos).toBe('reverse_depth')
    expect(matchLog.some(m => m.activated === '智树')).toBe(true)
  })

  test('没被提到的触发条目不进', async () => {
    messages.splice(0, messages.length, { role: 'user', data: '河边有人在钓鱼。' })
    const { actives } = await loadLoreBookV3Prompt()
    expect(actives.map(a => a.source)).toEqual(['规则', '秘密'])
  })

  test('锁着的秘密渲染后不出字，旗标立起来才出', async () => {
    expect((await rendered()).text['秘密']).toBe('')
    setChatVar('sc_test', '1')
    expect((await rendered()).text['秘密']).toContain('秘密正文')
  })

  test('模型写的 [unlock:旗标] 经卡内正则变成 setvar，执行后不留字、旗标立起来', async () => {
    const char = DBState.db.characters[0]
    setChatVar('sc_test', '0')
    const unlock = /\[unlock:([a-z_]+)\]/g                              // 卡里 editoutput 正则的 in／out
    const text = '他想起了那个梦。[unlock:sc_test]'.replace(unlock, '{{setvar::$1::1}}')
    expect(risuChatParser(text, { chara: char, chatID: 0, runVar: true }).trim()).toBe('他想起了那个梦。')
    expect(getChatVar('sc_test')).toBe('1')
  })

  test('<Thoughts> 里的词不算命中，触发词里的空格不影响', async () => {
    lore[1].key = '长着翅膀的女孩,ices cream'
    messages.splice(0, messages.length, { role: 'char', data: '<Thoughts>长着翅膀的女孩</Thoughts>什么也没有。' })
    expect((await loadLoreBookV3Prompt()).actives.map(a => a.source)).not.toContain('某人')
    messages.splice(0, messages.length, { role: 'user', data: '我要吃 ices   cream。' })
    expect((await loadLoreBookV3Prompt()).actives.map(a => a.source)).toContain('某人')
  })
})
