import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // Orca panels use the host-provided orca/testing runtime, not Vitest.
    // Run them separately with `npm run test:orca` on an Orca host.
    include: ['tests/**/*.test.ts'],
  },
})
