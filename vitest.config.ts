import { defineConfig, configDefaults } from "vitest/config";

export default defineConfig({
  test: {
    // .corpus-cache holds cloned public repos (the real-world gate) — don't run THEIR test files.
    exclude: [...configDefaults.exclude, ".corpus-cache/**"],
  },
});
