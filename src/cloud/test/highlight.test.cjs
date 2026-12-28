const { test } = require('node:test');
const assert = require('node:assert/strict');
const highlight = require('../highlight.cjs');

const samples = [
    ['JavaScript', 'app.jsx', 'export function App() { return <h1>Hello</h1>; }'],
    ['TypeScript', 'app.TSX', 'export const App = (): string => <h1>Hello</h1>;'],
    ['HTML', 'index.html', '<h1 class="title">Hello</h1>'],
    ['CSS', 'app.css', '.app { display: block; }'],
    ['CSS', 'app.scss', '$color: red; .app { color: $color; }'],
    ['CSS', 'app.less', '@color: red; .app { color: @color; }'],
    ['SQL', 'query.sql', 'SELECT id FROM users;'],
    ['Python', 'main.py', 'def run():\n    return True'],
    ['Java', 'Main.java', 'public class Main {}'],
    ['Shell', 'run.sh', '#!/bin/bash\necho "hello"'],
    ['C#', 'Main.cs', 'public class Main {}'],
    ['C++', 'main.cpp', '#include <vector>\nint main() { return 0; }'],
    ['PowerShell', 'main.ps1', 'function Get-Name { return "name" }'],
    ['C', 'main.c', '#include <stdio.h>\nint main(void) { return 0; }'],
    ['PHP', 'index.blade.php', '<?php function run() { return true; } ?>'],
    ['Go', 'main.go', 'package main\nfunc main() {}'],
    ['Rust', 'lib.rs', 'pub fn main() {}'],
    ['Kotlin', 'Main.kt', 'fun main() { println("hello") }'],
    ['Vue', 'App.vue', '<template><h1>Hello</h1></template>'],
    ['Svelte', 'App.svelte', '<h1>Hello</h1>'],
    ['Astro', 'index.astro', '<h1>Hello</h1>'],
    ['Razor', 'Index.cshtml', '@model User\n<h1>@Model.Name</h1>']
];
const flatten = tokens => typeof tokens === 'string' ? tokens : Array.isArray(tokens) ? tokens.map(flatten).join('') : flatten(tokens.content);

for (const [language, path, code] of samples) {
    test('syntax highlighting preserves source for ' + path, () => {
        const tokens = highlight(code, { path, language });
        assert.equal(flatten(tokens), code);
        assert.ok(tokens.some(token => typeof token !== 'string'), language + ' grammar loaded');
    });
}

test('unknown grammars and large sources retain a plain-text fallback', () => {
    assert.deepEqual(highlight('example', { path: 'unknown.xyz', language: 'Unknown' }), ['example']);
    const large = 'x'.repeat(24001);
    assert.deepEqual(highlight(large, { path: 'app.rs', language: 'Rust' }), [large]);
});
