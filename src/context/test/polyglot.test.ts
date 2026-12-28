import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ContextIndex } from '../ContextIndex';
import { languageOf, languages } from '../Languages';
import { retrieve } from '../retrieve';

async function fixture(t: { after: (cleanup: () => Promise<unknown>) => void }, sources: Record<string, string>) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-polyglot-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    await Promise.all(Object.entries(sources).map(async ([name, content]) => {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), content);
    }));
    return { root, index: new ContextIndex(root) };
}

test('all requested languages and common hybrid extensions have stable language identities', () => {
    const cases: Record<string, string> = {
        'a.js': 'JavaScript', 'a.mjs': 'JavaScript', 'a.cjs': 'JavaScript', 'a.jsx': 'JavaScript',
        'a.ts': 'TypeScript', 'a.mts': 'TypeScript', 'a.cts': 'TypeScript', 'a.TSX': 'TypeScript',
        'a.html': 'HTML', 'a.htm': 'HTML', 'a.css': 'CSS', 'a.scss': 'CSS', 'a.sass': 'CSS', 'a.less': 'CSS',
        'a.sql': 'SQL', 'a.psql': 'SQL', 'a.py': 'Python', 'a.pyi': 'Python', 'a.java': 'Java',
        'a.sh': 'Shell', 'a.bash': 'Shell', 'a.zsh': 'Shell', '.bashrc': 'Shell',
        'a.cs': 'C#', 'a.cpp': 'C++', 'a.cc': 'C++', 'a.cxx': 'C++', 'a.hpp': 'C++',
        'a.ps1': 'PowerShell', 'a.psm1': 'PowerShell', 'a.psd1': 'PowerShell', 'a.c': 'C', 'a.h': 'C',
        'a.php': 'PHP', 'a.blade.php': 'PHP', 'a.go': 'Go', 'a.rs': 'Rust', 'a.kt': 'Kotlin', 'a.kts': 'Kotlin',
        'a.vue': 'Vue', 'a.svelte': 'Svelte', 'a.astro': 'Astro', 'a.razor': 'Razor', 'a.cshtml': 'Razor', 'a.mdx': 'Markdown'
    };
    for (const [name, expected] of Object.entries(cases)) {
        assert.equal(languageOf(name), expected, name);
        assert.ok(languages.includes(expected as typeof languages[number]));
    }
    assert.equal(languageOf('image.png'), undefined);
});

test('C, C++, C#, PHP, Rust, Kotlin, shell, PowerShell and SQL expose declarations and local dependencies', async t => {
    const { index } = await fixture(t, {
        'c/main.c': '#include "lib.h"\nint main(void) { return value(); }\n',
        'c/lib.h': 'int value(void);\n',
        'cpp/main.cpp': '#include "widget.hpp"\nint run() { return 1; }\n',
        'cpp/widget.hpp': 'class Widget {\npublic:\n    int value() { return 1; }\n};\n',
        'dotnet/Controller.cs': 'using Shop.Models;\nnamespace Shop.Web;\npublic class Controller {\n    public int Get() { return 1; }\n}\n',
        'dotnet/User.cs': 'namespace Shop.Models;\npublic record User(int Id) {}\n',
        'php/Controller.php': '<?php\nnamespace App;\nuse App\\Models\\User;\nrequire __DIR__ . "/helper.php";\nclass Controller {\n    public function index() { return 1; }\n}\n',
        'php/User.php': '<?php\nnamespace App\\Models;\nclass User {}\n',
        'php/helper.php': '<?php\nfunction helper() { return 1; }\n',
        'rust/src/lib.rs': 'mod models;\nuse crate::models::User;\npub fn run() -> i32 { 1 }\n',
        'rust/src/models.rs': 'pub struct User { pub id: i32 }\n',
        'kotlin/Controller.kt': 'package shop.web\nimport shop.models.User\nclass Controller {\n    suspend fun get(): Int { return 1 }\n}\n',
        'kotlin/User.kt': 'package shop.models\ndata class User(val id: Int)\n',
        'scripts/run.sh': '#!/usr/bin/env bash\nsource "./lib.sh"\nrun() { echo ready; }\n',
        'scripts/lib.sh': 'helper() { echo helper; }\n',
        'powershell/run.ps1': 'Import-Module "$PSScriptRoot/Tools.psm1"\nfunction Get-Value {\n    return 1\n}\n',
        'powershell/Tools.psm1': 'function Get-Helper { return 1 }\n',
        'sql/users.sql': 'CREATE TABLE "public"."users" (id INTEGER PRIMARY KEY);\n',
        'sql/report.sql': 'CREATE VIEW report AS SELECT id FROM "public"."users";\n'
    });
    const snapshot = await index.refresh();
    const file = (name: string) => {
        const found = snapshot.files.find(file => file.path === name);
        assert.ok(found, 'indexed ' + name); return found;
    };
    const expected: Array<[string, string[], string]> = [
        ['c/main.c', ['c/lib.h'], 'main'], ['cpp/main.cpp', ['cpp/widget.hpp'], 'run'],
        ['dotnet/Controller.cs', ['dotnet/User.cs'], 'Controller.Get'],
        ['php/Controller.php', ['php/User.php', 'php/helper.php'], 'Controller.index'],
        ['rust/src/lib.rs', ['rust/src/models.rs'], 'run'],
        ['kotlin/Controller.kt', ['kotlin/User.kt'], 'Controller.get'],
        ['scripts/run.sh', ['scripts/lib.sh'], 'run'], ['powershell/run.ps1', ['powershell/Tools.psm1'], 'Get-Value'],
        ['sql/report.sql', ['sql/users.sql'], 'report']
    ];
    for (const [name, dependencies, symbol] of expected) {
        assert.deepEqual(file(name).dependencies, dependencies, name);
        assert.ok(file(name).symbols.some(item => item.name === symbol), name + ' symbol ' + symbol);
        assert.match(await index.readSource(name, 1, 5), /1:/);
        assert.match(retrieve(snapshot, name, 1000), new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.ok(file('c/lib.h').symbols.some(symbol => symbol.name === 'value'));
    assert.ok(file('cpp/widget.hpp').symbols.some(symbol => symbol.name === 'Widget.value'));
    assert.deepEqual(file('powershell/run.ps1').symbols.map(symbol => [symbol.start, symbol.end]), [[2, 4]]);
    assert.equal(snapshot.unsupportedSources?.length, 0);
    assert.equal((await new ContextIndex(index.root).refresh()).parsed, 0);
});

test('React/Next TSX, Vue/Nuxt, SvelteKit, Astro, Angular and HTML/CSS retain cross-file edges and original lines', async t => {
    const { index } = await fixture(t, {
        'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'], '$lib/*': ['src/lib/*'] }, jsx: 'react-jsx' } }),
        'src/app/page.tsx': 'import Button from "@/Button.vue";\nimport "./page.css";\nexport default function Page() { return <Button />; }\n',
        'src/app/page.css': '@import "../styles/theme.scss";\n.page { color: red; }\n',
        'src/Button.vue': '<template><button>{{ title }}</button></template>\n<script setup lang="ts">\nimport { title } from "./lib/title";\nfunction click(): string { return title; }\n</script>\n<style lang="scss">\n@use "./styles/tokens";\n.button { color: red; }\n</style>\n',
        'src/lib/title.ts': 'export const title = "hello";\n',
        'src/styles/_tokens.scss': '$color: red;\n',
        'src/styles/tokens.ts': 'export const unrelated = true;\n',
        'src/styles/theme.scss': '@forward "./base.less";\n.theme { color: red; }\n',
        'src/styles/base.less': '@color: red;\n',
        'src/routes/+page.svelte': '<script lang="ts">\nimport { title } from "$lib/title";\nconst greeting: string = title;\n</script>\n<h1>{greeting}</h1>\n',
        'src/pages/index.astro': '---\nimport Button from "../Button.vue";\nconst title: string = "hello";\n---\n<Button />\n',
        'src/angular/card.ts': 'import { Component } from "@angular/core";\n@Component({templateUrl: "./card.html", styleUrls: ["./card.css"]})\nexport class Card {}\n',
        'src/angular/card.html': '<h1>Card</h1>\n',
        'src/angular/card.css': '.card { display: block; }\n',
        'index.html': '<!-- <script src="./missing.js"></script> -->\n<link rel="stylesheet" href="./src/app/page.css?v=2">\n<script src="./src/app/page.tsx" type="module"></script>\n<script>\nimport "./src/lib/title.ts";\nfunction boot() {}\n</script>\n',
        'guide.mdx': '# Guide\nimport Button from "./src/Button.vue";\n\n<Button />\n```js\nimport fake from "./missing.js";\n```\n'
    });
    const snapshot = await index.refresh();
    const file = (name: string) => snapshot.files.find(file => file.path === name)!;
    assert.deepEqual(file('src/app/page.tsx').dependencies, ['src/Button.vue', 'src/app/page.css']);
    assert.deepEqual(file('src/Button.vue').dependencies, ['src/lib/title.ts', 'src/styles/_tokens.scss']);
    assert.deepEqual(file('src/routes/+page.svelte').dependencies, ['src/lib/title.ts']);
    assert.deepEqual(file('src/pages/index.astro').dependencies, ['src/Button.vue']);
    assert.deepEqual(file('src/angular/card.ts').dependencies, ['src/angular/card.css', 'src/angular/card.html']);
    assert.deepEqual(file('src/app/page.css').dependencies, ['src/styles/theme.scss']);
    assert.deepEqual(file('src/styles/theme.scss').dependencies, ['src/styles/base.less']);
    assert.deepEqual(file('index.html').dependencies, ['src/app/page.css', 'src/app/page.tsx', 'src/lib/title.ts']);
    assert.deepEqual(file('guide.mdx').dependencies, ['src/Button.vue']);
    assert.deepEqual(file('guide.mdx').imports, ['./src/Button.vue']);
    assert.equal(file('guide.mdx').kind, 'document');
    assert.equal(file('src/Button.vue').symbols.find(symbol => symbol.name === 'click')?.start, 4);
    assert.equal(file('src/Button.vue').importSites?.find(site => site.specifier === './lib/title')?.line, 3);
    assert.equal(file('index.html').symbols.find(symbol => symbol.name === 'boot')?.start, 6);
});

test('nested jsconfig aliases resolve hybrid modules and respect config-only changes', async t => {
    const { root, index } = await fixture(t, {
        'frontend/jsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@ui/*': ['ui/*'] } } }),
        'frontend/pages/home.jsx': 'import Card from "@ui/Card.vue";\nexport const Home = () => <Card />;\n',
        'frontend/ui/Card.vue': '<template><h1>Card</h1></template>\n',
        'frontend/other/Card.vue': '<template><h1>Other card</h1></template>\n'
    });
    const first = await index.refresh();
    assert.deepEqual(first.files.find(file => file.path === 'frontend/pages/home.jsx')?.dependencies, ['frontend/ui/Card.vue']);
    await fs.writeFile(path.join(root, 'frontend/jsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@ui/*': ['other/*'] } } }));
    const changed = await index.refresh();
    assert.equal(changed.parsed, 0);
    assert.deepEqual(changed.files.find(file => file.path === 'frontend/pages/home.jsx')?.dependencies, ['frontend/other/Card.vue']);
    assert.notEqual(first.revision, changed.revision);
});

test('raw strings, here strings, heredocs and SQL dollar quotes stay out of the import graph', async t => {
    const { index } = await fixture(t, {
        'src/lib.rs': 'let example = r#"\nuse crate::secret::Thing;\n"#;\nmod real;\n',
        'src/secret.rs': 'pub struct Thing {}\n',
        'src/real.rs': 'pub fn real() {}\n',
        'run.ps1': 'Write-Output @"\nImport-Module "./secret.psm1"\n"@\nImport-Module "./real.psm1"\n',
        'secret.psm1': 'function Get-Secret {}\n',
        'real.psm1': 'function Get-Real {}\n',
        'run.sh': 'cat <<EOF\nsource ./secret.sh\nEOF\nsource ./real.sh\n',
        'secret.sh': 'secret() {}\n',
        'real.sh': 'real() {}\n',
        'query.sql': 'SELECT $query$\nSELECT * FROM secret;\n$query$;\nSELECT * FROM real;\n',
        'secret.sql': 'CREATE TABLE secret (id INT);\n',
        'real.sql': 'CREATE TABLE real (id INT);\n'
    });
    const snapshot = await index.refresh();
    for (const [name, dependency] of [['src/lib.rs', 'src/real.rs'], ['run.ps1', 'real.psm1'], ['run.sh', 'real.sh'], ['query.sql', 'real.sql']]) {
        assert.deepEqual(snapshot.files.find(file => file.path === name)?.dependencies, [dependency], name);
    }
});

test('Laravel Blade and ASP.NET Razor resolve indexed view and namespace dependencies', async t => {
    const { index } = await fixture(t, {
        'resources/views/home.blade.php': '@extends("layouts.app")\n@include("partials.header")\n<h1>Home</h1>\n',
        'resources/views/layouts/app.blade.php': '<main>@yield("content")</main>\n',
        'resources/views/partials/header.blade.php': '<header>Header</header>\n',
        'Models/User.cs': 'namespace Shop.Models;\npublic class User {}\n',
        'Views/Home/Index.cshtml': '@using Shop.Models\n<partial name="_Header" />\n',
        'Views/Shared/_Header.cshtml': '<h1>Header</h1>\n'
    });
    const snapshot = await index.refresh();
    assert.deepEqual(snapshot.files.find(file => file.path === 'resources/views/home.blade.php')?.dependencies,
        ['resources/views/layouts/app.blade.php', 'resources/views/partials/header.blade.php']);
    assert.deepEqual(snapshot.files.find(file => file.path === 'Views/Home/Index.cshtml')?.dependencies,
        ['Models/User.cs', 'Views/Shared/_Header.cshtml']);
});

test('comments, literals, remote URLs and ambiguous definitions do not invent dependencies', async t => {
    const { root, index } = await fixture(t, {
        'app.sql': "-- FROM users\nSELECT 'FROM users';\nSELECT * FROM duplicate;\n",
        'users.sql': 'CREATE TABLE users (id INT);\n',
        'a.sql': 'CREATE TABLE duplicate (id INT);\n',
        'b.sql': 'CREATE TABLE duplicate (id INT);\n',
        'app.php': '<?php\n// require "hidden.php";\n$text = "require \'hidden.php\';";\n',
        'hidden.php': '<?php\nfunction hidden() {}\n',
        'app.cpp': '// #include "hidden.h"\nconst char *example = "#include \\"hidden.h\\"";\n',
        'hidden.h': 'void hidden();\n',
        'index.html': '<!-- <script src="./hidden.php"></script> -->\n<script type="application/ld+json">{"name":"<script>import \'./hidden.php\'</script>"}</script>\n<link href="https://example.com/style.css">\n',
        '.env': 'SECRET=hidden\n',
        'ignored.rs': 'pub fn ignored() {}\n',
        '.codemapignore': 'ignored.rs\n'
    });
    const snapshot = await index.refresh();
    for (const name of ['app.sql', 'app.php', 'app.cpp', 'index.html']) {
        assert.deepEqual(snapshot.files.find(file => file.path === name)?.dependencies, [], name);
    }
    assert.ok(!snapshot.files.some(file => file.path === '.env' || file.path === 'ignored.rs'));
    const cached = JSON.parse(await fs.readFile(path.join(root, '.codemap/index.json'), 'utf8'));
    delete cached.parserVersion;
    await fs.writeFile(path.join(root, '.codemap/index.json'), JSON.stringify(cached));
    const upgraded = await new ContextIndex(root).refresh();
    assert.equal(upgraded.parsed, snapshot.files.length, 'older parser caches are rebuilt');
});
