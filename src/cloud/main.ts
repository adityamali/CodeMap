import { createCloudServer } from './server';

async function main(): Promise<void> {
    const port = Number(process.env.PORT ?? '8080');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('PORT must be an integer from 1 through 65535');
    }
    const host = process.env.CODEMAP_HOST ?? '127.0.0.1';
    const server = await createCloudServer();
    server.on('error', error => {
        console.error(`CodeMap could not serve requests: ${error.message}`);
        process.exitCode = 1;
        server.close();
    });
    server.listen(port, host, () => console.log(`CodeMap listening on ${host}:${port}`));
    const shutdown = () => { server.close(); };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
}

void main().catch(error => {
    console.error(`CodeMap could not start: ${error.message}`);
    process.exitCode = 1;
});
