/**
 * Gate tests.
 *
 * The gate decides whether the plugin spends a model call after a turn, so its
 * two failure modes both matter: it must fire on real durable signals, and it
 * must stay quiet on chatter. Both directions are pinned here.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describeDecision, evaluateGate } from '../src/gate.ts'

const message = (text: string) =>
  createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

const decide = (text: string, assistantText?: string) =>
  evaluateGate({ userMessages: [message(text)], ...(assistantText === undefined ? {} : { assistantText }) })

test('an explicit request to remember always fires', () => {
  for (const text of [
    '记住我用 pnpm',
    '请记下来：部署要先跑迁移',
    '别忘了这个仓库用 ESM',
    'remember that I use pnpm',
    'make a note that the build is flaky',
    "don't forget the staging URL",
  ]) {
    const decision = decide(text)
    assert.equal(decision.run, true, `expected the gate to fire on: ${text}`)
    assert.equal(decision.signals[0]?.kind, 'explicit-remember')
  }
})

test('a correction fires, because it must override existing memory', () => {
  for (const text of [
    '不对，我用的是 npm 不是 pnpm',
    '以后不要用 emoji',
    '纠正一下，我搬到上海了',
    'actually, the config lives in the profile',
    'from now on do not add comments',
  ]) {
    assert.equal(decide(text).run, true, `expected the gate to fire on: ${text}`)
  }
})

test('a standing preference fires', () => {
  for (const text of ['我更喜欢简洁的回答', '请总是用中文回复', 'I prefer tabs over spaces']) {
    assert.equal(decide(text).run, true, `expected the gate to fire on: ${text}`)
  }
})

test('a decision or convention fires', () => {
  for (const text of ['我们决定用 tsdown 构建', 'the convention is one export per file']) {
    assert.equal(decide(text).run, true, `expected the gate to fire on: ${text}`)
  }
})

test('a durable constraint or gotcha fires, while ordinary task must/注意 does not', () => {
  for (const text of ['以后这个接口必须带 token', 'the catch is it only works offline']) {
    assert.equal(decide(text).run, true, `expected the gate to fire on: ${text}`)
  }
  for (const text of [
    '这个接口必须带 token',
    '注意这里可能为空',
    '我需要你帮我写个排序函数',
    '把变量名改成 foo',
    'Actually, can you show me the diff?',
    'I want to know how closures work',
    '普通技术讨论里提到必须和限制不一定值得长期保存',
  ]) {
    assert.equal(decide(text).run, false, `ordinary discussion must stay below the gate: ${text} (${describeDecision(decide(text))})`)
  }
})

test('identity and tool-use statements fire, including the README examples', () => {
  for (const text of [
    'I use pnpm, not npm.',
    'I always use pnpm for this repo.',
    'My name is Alice and I live in Berlin.',
    '我叫小明，在上海工作',
    '我一直用 pnpm，不用 npm',
    '我用 pnpm 而不是 npm',
    '请记住我住在上海',
    '请记下这个约定',
    '请记得部署前先迁移',
  ]) {
    assert.equal(decide(text).run, true, `expected the gate to fire on durable identity/tool fact: ${text}`)
  }
})

test('natural personal facts, tool use, and project conventions fire', () => {
  for (const text of [
    'I use pnpm.',
    '我用 pnpm。',
    '我用 TypeScript 写项目。',
    '我用中文回复。',
    'This project uses pnpm.',
    '这个项目用 pnpm。',
    '我们的仓库依赖 TypeScript。',
    '以后提交信息用中文。',
    '我的名字是 Alice。',
    "I'm based in Berlin.",
    '我是后端工程师。',
    '我一般用 pnpm。',
    '我常用 pnpm。',
    '我们团队用 pnpm。',
    "I'm using pnpm for this project.",
  ]) {
    assert.equal(decide(text).run, true, `expected the gate to fire on natural durable fact: ${text} (${describeDecision(decide(text))})`)
  }
})

test('transient tool talk and transactional 请记/禁止 do not trigger consolidation', () => {
  for (const text of [
    '我用这个函数修一下',
    '我常用这个函数',
    '我用了三小时',
    '我用一个循环处理数组',
    'I use a loop here',
    'I use the function below',
    'I use it here',
    "I'm using a loop here",
    '我们团队用了三天',
    '这个项目用了三小时',
    '这个项目使用了一周',
    '请记录一下日志',
    '讨论 lint 规则时，禁止裸 any 只是这条规则的一部分',
  ]) {
    assert.equal(decide(text).run, false, `ordinary task talk must stay below the gate: ${text} (${describeDecision(decide(text))})`)
  }
})

test('ordinary task chatter stays quiet', () => {
  for (const text of [
    '帮我看看这个函数',
    '跑一下测试',
    'ok',
    '现在几点',
    'fix the failing test in foo.ts',
    'what does this error mean?',
  ]) {
    const decision = decide(text)
    assert.equal(decision.run, false, `expected the gate to stay quiet on: ${text} (matched ${describeDecision(decision)})`)
  }
})

test('the assistant cannot create a preference, only narrate a decision', () => {
  // A model describing its own taste must not become a stored user preference.
  const preference = evaluateGate({
    userMessages: [message('继续')],
    assistantText: 'I prefer using a reducer here',
  })
  assert.equal(preference.run, false, 'assistant prose alone must not store a preference')

  // Assistant-only decisions/constraints are recorded but fall below the run
  // threshold; they must not trigger a consolidator run by themselves.
  const decision = evaluateGate({
    userMessages: [message('继续')],
    assistantText: 'We decided to standardize on tsdown for builds.',
  })
  assert.equal(decision.run, false, 'assistant prose alone must not trigger consolidation')
  assert.equal(decision.signals[0]?.kind, 'decision')
  assert.ok((decision.signals[0]?.weight ?? 0) < 40, 'assistant signals must be discounted below the run threshold')
})

test('the strongest signal wins and every match is reported', () => {
  const decision = decide('不对，记住我用的是 npm')
  assert.equal(decision.run, true)
  assert.equal(decision.signals[0]?.kind, 'explicit-remember')
  assert.ok(decision.signals.length >= 2, 'a correction alongside an explicit request should report both')
})

test('an empty turn stays quiet', () => {
  assert.equal(evaluateGate({ userMessages: [] }).run, false)
})

test('describeDecision explains both outcomes', () => {
  assert.match(describeDecision({ run: false, signals: [] }), /no durable signal/)
  assert.match(describeDecision(decide('记住这个')), /explicit-remember/)
})
