const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({ testDir: './tests/web', testMatch: '**/*.spec.cjs',
    use: { launchOptions: { executablePath: process.env.CODEMAP_TEST_BROWSER } },
    workers: 1, outputDir: 'test-results/web', reporter: 'list', timeout: 20000 });
