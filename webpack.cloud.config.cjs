const path = require('node:path');
const bits = require('./src/react-bits/webpack.cjs');
const { ProvidePlugin } = require('webpack');
const CopyWebpackPlugin = require('copy-webpack-plugin');

const output = path.resolve(__dirname, 'dist');

module.exports = [{
    target: 'node24',
    mode: 'production',
    entry: { vercel: { import: './src/cloud/vercel.ts', library: { type: 'commonjs2' } }, cloud: './src/cloud/main.ts', 'cloud-connect': './src/cloud/connect.ts', 'cloud-runner': './src/cloud/runner-main.ts' },
    output: { path: output, filename: '[name].js' },
    resolve: { extensions: ['.ts', '.js'] },
    module: { rules: [{ test: /\.ts$/, exclude: /node_modules/, use: 'ts-loader' }] },
    plugins: [new CopyWebpackPlugin({ patterns: [{ from: 'src/cloud/web', to: 'cloud-web', globOptions: { ignore: ['**/workbench.js'] }, transform: bits.styles }] })],
    optimization: { minimize: false }
}, {
    target: 'web',
    mode: 'production',
    entry: { workbench: './src/cloud/web/workbench.js', effects: './src/react-bits/app.jsx', landing: './src/cloud/landing/index.jsx' },
    output: { path: path.join(output, 'cloud-web'), filename: '[name].js' },
    module: { rules: [
        bits.jsx,
        { test: /\.ts$/, exclude: /node_modules/, use: { loader: 'ts-loader', options: { transpileOnly: true } } }] },
    plugins: [bits.license(), new ProvidePlugin({
        CodeMapSyntax: path.resolve(__dirname, 'src/cloud/highlight.cjs'),
        CodeMapImportPath: path.resolve(__dirname, 'src/context/ImportPath.ts')
    })]
}];
