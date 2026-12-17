const Prism = require('prismjs');
require('prismjs/components/prism-typescript');
require('prismjs/components/prism-jsx');
require('prismjs/components/prism-tsx');
require('prismjs/components/prism-python');
require('prismjs/components/prism-go');
require('prismjs/components/prism-java');
require('prismjs/components/prism-markdown');

const languages = { JavaScript: 'javascript', TypeScript: 'typescript', Python: 'python', Go: 'go', Java: 'java', Markdown: 'markdown' };

module.exports = (code, file) => {
    const language = file.path.endsWith('.tsx') ? 'tsx' : file.path.endsWith('.jsx') ? 'jsx' : languages[file.language];
    const grammar = Prism.languages[language];
    return grammar && code.length <= 24000 ? Prism.tokenize(code, grammar) : [code];
};
