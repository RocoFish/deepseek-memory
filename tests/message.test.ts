/**
 * Local message construction tests.
 *
 * The plugin reproduces the SDK's UserMessage helper locally to avoid a runtime
 * SDK import, so its freezing contract is asserted directly here.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMemoryUserMessage } from '../src/message.ts'

test('createMemoryUserMessage freezes the message, content array, and text block', () => {
  const message = createMemoryUserMessage('hello')
  assert.equal(message.role, 'user')
  assert.equal(Object.isFrozen(message), true)
  assert.equal(Object.isFrozen(message.content), true)
  assert.equal(Object.isFrozen(message.content[0]), true)
  assert.throws(() => {
    (message.content[0] as { text: string }).text = 'changed'
  }, TypeError)
})
