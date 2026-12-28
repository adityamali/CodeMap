const path = require('node:path');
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
    plugins: [new CopyWebpackPlugin({ patterns: [{ from: 'src/cloud/web', to: 'cloud-web', globOptions: { ignore: ['**/workbench.js'] } }] })],
    optimization: { minimize: false }
}, {
    target: 'web',
    mode: 'production',
    entry: './src/cloud/web/workbench.js',
    output: { path: path.join(output, 'cloud-web'), filename: 'workbench.js' },
    module: { rules: [{ test: /\.ts$/, exclude: /node_modules/, use: { loader: 'ts-loader', options: { transpileOnly: true } } }] },
    plugins: [new ProvidePlugin({
        CodeMapSyntax: path.resolve(__dirname, 'src/cloud/highlight.cjs'),
        CodeMapImportPath: path.resolve(__dirname, 'src/context/ImportPath.ts')
    })]
}];
