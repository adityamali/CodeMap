import { parseArgs } from 'node:util';
import * as path from 'node:path';
import { ContextIndex } from './ContextIndex';
import { estimateTokens, retrieve } from './retrieve';

async function main() {
    const { values } = parseArgs({ options: {
        root: { type: 'string', default: '.' }, query: { type: 'string', default: 'ContextIndex refresh' },
        budget: { type: 'string', default: '1200' }
    } });
    const index = new ContextIndex(path.resolve(values.root!));
    const snapshot = await index.refresh();
    const response = retrieve(snapshot, values.query, Number(values.budget));
    const fullRepositoryEstimate = Math.ceil(snapshot.files.reduce((sum, file) => sum + file.bytes, 0) / 4);
    console.log(JSON.stringify({
        query: values.query, revision: snapshot.revision, indexedFiles: snapshot.files.length,
        contextResponseEstimatedTokens: estimateTokens(response),
        fullIndexedRepositoryEstimatedTokens: fullRepositoryEstimate,
        comparisonRatio: fullRepositoryEstimate ? Number((fullRepositoryEstimate / estimateTokens(response)).toFixed(2)) : 0,
        method: 'UTF-8 bytes / 4. Compares one context response with reading every indexed file once.',
        limitations: 'Not agent savings: omits query, tool schemas, follow-up reads, model output, retries, and task correctness. Real agents may already read only a few files.'
    }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
