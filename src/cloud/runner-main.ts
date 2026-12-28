import { createWorkflowRunner } from './runner';

void createWorkflowRunner().then(server => server.listen(Number(process.env.CODEMAP_RUNNER_PORT ?? 8091), '127.0.0.1'))
    .catch(() => { console.error('CodeMap runner failed to start. Check runner configuration.'); process.exitCode = 1; });
