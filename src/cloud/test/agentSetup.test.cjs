const { test } = require('node:test');
const assert = require('node:assert/strict');
const { agentSetupPrompt } = require('../web/agentSetup.cjs');
test('setup prompt supplies the exact MCP endpoint and credential with scoped verification steps', () => {
    const prompt = agentSetupPrompt('https://codemap.example/workspaces/gh-1-2/mcp', 'cma_fixture', 'owner/repo', false);
    assert.ok(prompt.includes('Endpoint: https://codemap.example/workspaces/gh-1-2/mcp'));
    assert.ok(prompt.includes('Authorization header: Bearer cma_fixture'));
    assert.ok(prompt.includes('read-only repository overview'));
    assert.ok(prompt.includes('outside the repository'));
    assert.ok(prompt.includes('Never commit, print'));
    assert.ok(!prompt.includes('read/write'));
    assert.ok(agentSetupPrompt('https://example/mcp', 'cma_fixture', 'owner/repo', true).includes('read/write shared repository memory'));
    assert.throws(() => agentSetupPrompt('', '', 'owner/repo', false));
});
