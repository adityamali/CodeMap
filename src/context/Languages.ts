export const languages = ['TypeScript', 'JavaScript', 'HTML', 'CSS', 'SQL', 'Python', 'Java', 'Shell', 'C#',
    'C++', 'PowerShell', 'C', 'PHP', 'Go', 'Rust', 'Kotlin', 'Vue', 'Svelte', 'Astro', 'Razor', 'Markdown'] as const;
export type SourceLanguage = typeof languages[number];

export function languageOf(filePath: string): SourceLanguage | undefined {
    if (/\.(?:[cm]?ts|tsx)$/i.test(filePath)) { return 'TypeScript'; }
    if (/\.(?:[cm]?js|jsx)$/i.test(filePath)) { return 'JavaScript'; }
    if (/\.pyi?$/i.test(filePath)) { return 'Python'; }
    if (/\.go$/i.test(filePath)) { return 'Go'; }
    if (/\.java$/i.test(filePath)) { return 'Java'; }
    if (/\.(?:html?|xhtml)$/i.test(filePath)) { return 'HTML'; }
    if (/\.(?:css|scss|sass|less)$/i.test(filePath)) { return 'CSS'; }
    if (/\.(?:sql|psql|ddl|dml)$/i.test(filePath)) { return 'SQL'; }
    if (/\.(?:sh|bash|zsh|ksh|fish)$|(?:^|\/)(?:\.?(?:bashrc|bash_profile|zshrc|zprofile))$/i.test(filePath)) { return 'Shell'; }
    if (/\.cs$/i.test(filePath)) { return 'C#'; }
    if (/\.(?:cpp|cc|cxx|c\+\+|hpp|hh|hxx|ipp|ixx)$/i.test(filePath)) { return 'C++'; }
    if (/\.(?:ps1|psm1|psd1)$/i.test(filePath)) { return 'PowerShell'; }
    if (/\.(?:c|h)$/i.test(filePath)) { return 'C'; }
    if (/\.(?:php\d?|phtml)$/i.test(filePath)) { return 'PHP'; }
    if (/\.rs$/i.test(filePath)) { return 'Rust'; }
    if (/\.(?:kt|kts)$/i.test(filePath)) { return 'Kotlin'; }
    if (/\.vue$/i.test(filePath)) { return 'Vue'; }
    if (/\.svelte$/i.test(filePath)) { return 'Svelte'; }
    if (/\.astro$/i.test(filePath)) { return 'Astro'; }
    if (/\.(?:razor|cshtml)$/i.test(filePath)) { return 'Razor'; }
    if (/\.mdx?$/i.test(filePath)) { return 'Markdown'; }
}

export function hasEmbeddedScript(filePath: string): boolean {
    return /\.(?:vue|svelte|astro|html?|xhtml)$/i.test(filePath);
}

export function isScriptFile(filePath: string): boolean {
    const language = languageOf(filePath);
    return language === 'TypeScript' || language === 'JavaScript';
}
