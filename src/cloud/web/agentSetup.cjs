/** The prompt is generated locally and is never saved in repository files. */
function agentSetupPrompt(endpoint, credential, repository, write) {
    if (!endpoint || !credential) { throw new Error('Create a connection first.'); }
    return `Connect this agent to my CodeMap repository ${repository} using remote Streamable HTTP MCP.

Endpoint: ${endpoint}
Authorization header: Bearer ${credential}
Requested access: ${write ? 'read indexed source and read/write shared repository memory' : 'read indexed source and shared repository memory'}.

Use this agent's supported MCP setup command or configuration format. Add a server named codemap with the endpoint and Authorization header above. Use user-level configuration outside the repository and a private credential store or environment variable where supported. Preserve other MCP servers. Never commit, print, or include the credential in a command URL. Do not request broader access or install an untrusted bridge.

After configuration, reconnect the MCP client if required, list CodeMap's tools and run a read-only repository overview to verify access. Report success only after the tool call succeeds. If you cannot configure MCP from this environment, explain the exact manual steps for this client. Some hosted clients require their owner to add the server in settings.

The CodeMap connection persists across browser logouts and deployments. CodeMap renews GitHub access automatically while GitHub authorization remains valid. I can revoke this connection from CodeMap's Agent connections screen.`;
}
module.exports = { agentSetupPrompt };
