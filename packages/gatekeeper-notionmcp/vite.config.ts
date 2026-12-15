// Vite+ per-package settings: upstream's shared gatekeeper config, linked from the submodule. It
// declares `build:configurator` (the grant form's codegen into `src/generated/`), `build` (`tsc`,
// after the codegen) and `test`. See cloudflare-os/scripts/gatekeeper-configurator-vite-config.ts.
import { withTests } from '@gadgets/scripts/gatekeeper-configurator'

export default {
  ...withTests,
  // Only the sources: wrangler's capnweb-validate build copies `__tests__` into `.wrangler/`.
  test: { include: ['__tests__/**/*.test.ts'] },
}
