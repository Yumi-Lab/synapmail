/**
 * Ce qui permet à un banc d'importer un module de `lib/` tel qu'il est écrit.
 *
 * L'application est compilée par un bundler, qui résout `./html` en `./html.ts` ; le
 * résolveur ESM de Node, lui, exige l'extension. Sans ce crochet, un banc ne pourrait
 * importer un module de `lib/` qu'en l'obligeant à écrire ses propres imports autrement
 * que le reste du code — le banc dicterait sa forme au produit qu'il mesure, et ce qui
 * serait mesuré ne serait plus tout à fait ce qui tourne.
 *
 * À importer AVANT le module à mesurer, donc à charger en premier, et le module à mesurer
 * par `await import(...)` : un `import` statique serait résolu avant que ce crochet ne soit
 * posé.
 *
 *   import './lib/ts-resolve.mjs'
 *   const { askEngine } = await import('../lib/tagging/engine.ts')
 */
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'

const EXTENSIONS = ['.ts', '.tsx', '.mjs', '.js']
// The bundler lets a `lib/` module call `require(...)` (`nodemailer/lib/mail-composer`); Node's
// ESM loader defines no `require` in a `.ts` file loaded as a module. Same net as above: the bench
// learns the bundler's tolerance, the module stays written the way it runs.
const REQUIRE_SHIM = "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      for (const ext of EXTENSIONS) {
        if (existsSync(new URL(specifier + ext, context.parentURL))) return nextResolve(specifier + ext, context)
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context)
    if (loaded.format !== 'module-typescript' || !url.endsWith('.ts')) return loaded
    const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString()
    if (!/\brequire\(/.test(source) || source.includes('createRequire')) return loaded
    return { ...loaded, source: `${REQUIRE_SHIM}\n${source}` }
  },
})
