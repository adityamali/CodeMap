const { Accounts } = require('../out/cloud/Accounts');
Accounts.open(process.env.CODEMAP_STATE_DIR, process.env.CODEMAP_CONNECTIONS_KEY, process.env)
    .then(store => store.rotateStoredConnections())
    .then(count => console.log('Connections checked:', count))
    .catch(() => { console.error('Rotation incomplete. Preserve both keys.'); process.exitCode = 1; });
