const Prism = require('prismjs');
require('prismjs/components/prism-typescript');
require('prismjs/components/prism-jsx');
require('prismjs/components/prism-tsx');
require('prismjs/components/prism-python');
require('prismjs/components/prism-go');
require('prismjs/components/prism-java');
require('prismjs/components/prism-markdown');
require('prismjs/components/prism-sql');
require('prismjs/components/prism-bash');
require('prismjs/components/prism-c');
require('prismjs/components/prism-cpp');
require('prismjs/components/prism-csharp');
require('prismjs/components/prism-powershell');
require('prismjs/components/prism-markup-templating');
require('prismjs/components/prism-php');
require('prismjs/components/prism-rust');
require('prismjs/components/prism-kotlin');
require('prismjs/components/prism-scss');
require('prismjs/components/prism-less');
require('prismjs/components/prism-cshtml');

const languages = { JavaScript: 'javascript', TypeScript: 'typescript', Python: 'python', Go: 'go', Java: 'java', Markdown: 'markdown',
    HTML: 'markup', CSS: 'css', SQL: 'sql', Shell: 'bash', 'C#': 'csharp', 'C++': 'cpp', PowerShell: 'powershell',
    C: 'c', PHP: 'php', Rust: 'rust', Kotlin: 'kotlin', Vue: 'markup', Svelte: 'markup', Astro: 'markup', Razor: 'cshtml' };

module.exports = (code, file) => {
    const extension = file.path.split('.').pop().toLowerCase();
    const language = ({ tsx: 'tsx', jsx: 'jsx', scss: 'scss', sass: 'scss', less: 'less' })[extension] ?? languages[file.language];
    const grammar = Prism.languages[language];
    return grammar && code.length <= 24000 ? Prism.tokenize(code, grammar) : [code];
};
