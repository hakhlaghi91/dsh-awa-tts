import { existsSync, readdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseAllDocuments } from 'yaml'

/**
 * Replace `!!js <expression>` values with a harmless placeholder so the profile
 * patch (which references process.env for secrets) can be parsed without ever
 * resolving or exposing those expressions.
 */
const sanitizeJsTags = (text) =>
  text
    .split('\n')
    .map((line) => line.replace(/(:\s*)!!js\s+.*$/, '$1"<js>"'))
    .join('\n')

/** Candidate cordis patch files, most specific first. */
export function candidateConfigPaths(settings = {}, env = process.env) {
  const paths = []
  if (settings.dshConfigPath) paths.push(settings.dshConfigPath)
  if (env.DSH_PROFILE_DIR) paths.push(join(env.DSH_PROFILE_DIR, 'cordis.patch.yml'))
  if (env.DSH_HOME) {
    paths.push(join(env.DSH_HOME, 'cordis.patch.yml'))
    try {
      for (const name of readdirSync(join(env.DSH_HOME, 'profiles'))) {
        paths.push(join(env.DSH_HOME, 'profiles', name, 'cordis.patch.yml'))
      }
    } catch {
      // no profiles directory
    }
  }
  return [...new Set(paths)].filter((path) => existsSync(path))
}

/**
 * Find every provider declaration (an object with baseURL and models) in one
 * Cordis patch document. Returns provider id, endpoint, key env name and models.
 */
export function extractDshProviders(yamlText) {
  const documents = parseAllDocuments(sanitizeJsTags(yamlText))
  const providers = new Map()
  const walk = (node, parentKey) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item, parentKey)
      return
    }
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node.models) && node.models.length > 0) {
      const id = String(parentKey ?? node.name ?? 'provider')
      const entry = providers.get(id) ?? {
        id,
        baseUrl: null,
        apiKeyEnv: null,
        transport: 'native',
        models: new Set(),
      }
      if (typeof node.baseURL === 'string') {
        entry.baseUrl = node.baseURL
        entry.transport = 'openai-compatible'
      } else if (id === 'google') {
        // Google's native Gemini API, not an OpenAI-compatible endpoint.
        entry.transport = 'gemini-native'
      }
      if (typeof node.apiKeyEnv === 'string') entry.apiKeyEnv = node.apiKeyEnv
      for (const model of node.models) {
        const modelId = typeof model === 'string' ? model : model?.id
        if (modelId) entry.models.add(String(modelId))
      }
      providers.set(id, entry)
    }
    for (const [key, value] of Object.entries(node)) walk(value, key)
  }
  for (const document of documents) walk(document.toJS(), null)
  return [...providers.values()]
    .map((provider) => ({ ...provider, models: [...provider.models] }))
    .filter((provider) => provider.models.length > 0)
    .sort((a, b) => a.id.localeCompare(b.id))
}

/**
 * Read every reachable DSH profile patch and merge their provider catalogs.
 * Secrets are never resolved: only apiKeyEnv names are reported.
 */
export async function loadDshProviders({ settings = {}, env = process.env } = {}) {
  const configPaths = candidateConfigPaths(settings, env)
  if (configPaths.length === 0) {
    return {
      configPaths,
      providers: [],
      warning:
        'No DSH cordis.patch.yml was found. Set dshConfigPath or run the server from a DSH profile.',
    }
  }
  const merged = new Map()
  for (const path of configPaths) {
    const text = await readFile(path, 'utf8')
    for (const provider of extractDshProviders(text)) {
      const existing = merged.get(provider.id)
      if (!existing) {
        merged.set(provider.id, { ...provider })
      } else {
        existing.models = [...new Set([...existing.models, ...provider.models])]
        existing.apiKeyEnv ??= provider.apiKeyEnv
        if (!existing.baseUrl && provider.baseUrl) {
          existing.baseUrl = provider.baseUrl
          existing.transport = provider.transport
        }
      }
    }
  }
  return {
    configPaths,
    providers: [...merged.values()].sort((a, b) => a.id.localeCompare(b.id)),
    warning: null,
  }
}
