export const languages = ['TypeScript', 'JavaScript', 'Python', 'Go', 'Java', 'Markdown'] as const;
export type SourceLanguage = typeof languages[number];

export function languageOf(filePath: string): SourceLanguage | undefined {
    if (/\.(?:[cm]?ts|tsx)$/i.test(filePath)) { return 'TypeScript'; }
    if (/\.(?:[cm]?js|jsx)$/i.test(filePath)) { return 'JavaScript'; }
    if (/\.pyi?$/i.test(filePath)) { return 'Python'; }
    if (/\.go$/i.test(filePath)) { return 'Go'; }
    if (/\.java$/i.test(filePath)) { return 'Java'; }
    if (/\.mdx?$/i.test(filePath)) { return 'Markdown'; }
}

export function isScriptFile(filePath: string): boolean {
    const language = languageOf(filePath);
    return language === 'TypeScript' || language === 'JavaScript';
}
