import assert from 'node:assert/strict'
import test from 'node:test'
import { fileSlug } from '../src/util.js'

test('turns titles into safe file names', () => {
  assert.equal(fileSlug('Hello World'), 'Hello-World')
  assert.equal(fileSlug('a/b:c*d?"e"'), 'a-b-c-d-e')
  assert.equal(fileSlug('سلام دنیا'), 'سلام-دنیا')
  assert.equal(fileSlug(''), 'output')
  assert.equal(fileSlug('...'), 'output')
  assert.equal(fileSlug('x'.repeat(200)).length, 80)
  assert.ok(!fileSlug('  a  b  ').includes(' '))
})
