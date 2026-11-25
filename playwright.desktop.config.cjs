const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({ testDir: './tests/desktop', testMatch: '**/*.spec.cjs', timeout: 90000, workers: 1,
  outputDir: 'test-results/desktop', reporter: 'list', use: { trace: 'retain-on-failure' } });
