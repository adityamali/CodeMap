const path = require('node:path');
const CopyWebpackPlugin = require('copy-webpack-plugin');
const fs = require('node:fs');
const base = { mode: 'production', devtool: 'source-map', resolve: { extensions: ['.ts', '.js'] },
  module: { rules: [{ test: /\.ts$/, exclude: /node_modules/, use: 'ts-loader' }] },
  output: { path: path.resolve(__dirname, 'desktop-dist'), filename: '[name].js' } };
const report = fs.existsSync('docs/agent-benchmark-batched-results.json') ? 'docs/agent-benchmark-batched-results.json' : 'docs/agent-benchmark-results.json';
module.exports = [
  { ...base, target: 'electron-main', entry: { main: './src/desktop/main.ts' }, externals: { electron: 'commonjs electron' } },
  { ...base, target: 'electron-preload', entry: { preload: './src/desktop/preload.ts' }, externals: { electron: 'commonjs electron' } },
  { ...base, target: 'node', entry: { 'mcp-cli': './src/context/cli.ts' } },
  { ...base, target: 'web', entry: { renderer: './src/desktop/renderer.ts' }, plugins: [new CopyWebpackPlugin({ patterns: [
      { from: 'desktop/index.html', to: 'index.html' }, { from: 'desktop/style.css', to: 'style.css' }, { from: 'desktop/icon.svg', to: 'icon.svg' },
      { from: report, to: 'benchmark-results.json' }
    ] })] }
];
