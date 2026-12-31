const fs = require('node:fs');
const path = require('node:path');
const { BannerPlugin } = require('webpack');

exports.jsx = {
    test: /\.jsx$/,
    exclude: /node_modules/,
    use: { loader: 'ts-loader', options: { transpileOnly: true, compilerOptions: { allowJs: true, jsx: 'react-jsx' } } }
};

exports.license = () => new BannerPlugin({
    banner: fs.readFileSync(path.join(__dirname, 'LICENSE.md'), 'utf8'),
    stage: 1000
});

// Keep styles in the existing same-origin stylesheets, including the VS Code webview.
exports.styles = (content, source) => {
    if (!['landing.css', 'workbench.css', 'webview.css'].includes(path.basename(source))) { return content; }
    return Buffer.concat([content, fs.readFileSync(path.join(__dirname, 'components.css'))]);
};
