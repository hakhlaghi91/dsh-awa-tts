import assert from 'node:assert/strict'
import test from 'node:test'
import { extractDshProviders } from '../src/dshProviders.js'

const PROFILE = `- insert:
    - id: llm
      name: '@deepseek-ai/dsh-llm-pi-ai'
      config:
        providers:
          zenproxy:
            apiKeyEnv: ZENPROXY_API_KEY
            baseURL: http://127.0.0.1:8787/v1
            models:
              - id: model-a
              - id: model-b
          subq:
            apiKeyEnv: SUBQ_API_KEY
            baseURL: https://api.subq.ai/v1
            models:
              - id: subq-savant-1.4
          google:
            apiKeyEnv: GOOGLE_API_KEY
            models:
              - id: gemini-2.5-flash
  env: !!js process.env.SECRET_VALUE
`

test('extracts providers, endpoints, key env names and models', () => {
  const providers = extractDshProviders(PROFILE)
  assert.deepEqual(
    providers.map((provider) => provider.id),
    ['google', 'subq', 'zenproxy'],
  )
  const zen = providers.find((provider) => provider.id === 'zenproxy')
  assert.equal(zen.baseUrl, 'http://127.0.0.1:8787/v1')
  assert.equal(zen.apiKeyEnv, 'ZENPROXY_API_KEY')
  assert.deepEqual(zen.models, ['model-a', 'model-b'])
  const google = providers.find((provider) => provider.id === 'google')
  assert.equal(google.baseUrl, null)
  assert.equal(google.transport, 'gemini-native')
  assert.equal(google.apiKeyEnv, 'GOOGLE_API_KEY')
  assert.deepEqual(google.models, ['gemini-2.5-flash'])
  // The !!js expression is replaced before parsing and never resolved.
  assert.ok(!JSON.stringify(providers).includes('SECRET_VALUE'))
  assert.ok(!JSON.stringify(providers).includes('process.env'))
})

test('returns nothing for YAML without provider declarations', () => {
  assert.deepEqual(extractDshProviders('- id: timer\n  name: timer\n'), [])
})
