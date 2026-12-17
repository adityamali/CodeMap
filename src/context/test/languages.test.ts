import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ContextIndex } from '../ContextIndex';
import { ContextService } from '../ContextService';

test('Python, Go, and Java provide declarations, line evidence, and repository-local import edges', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'codemap-languages-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (name: string, text: string) => {
        const file = path.join(root, name);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, text);
    };
    await Promise.all([
        write('app/checkout.py', 'from . import pricing\n\nclass Cart:\n    async def checkout(self):\n        return pricing.quote()\n'),
        write('app/pricing.py', 'def quote():\n    return 1200\n'),
        write('tests/test_checkout.py', 'from app.checkout import Cart\n'),
        write('go.mod', 'module example.com/shop\n'),
        write('cmd/main.go', 'package main\n\nimport (\n    pkg "example.com/shop/internal/order"\n    "fmt"\n)\nfunc main() { fmt.Print(pkg.New()) }\n'),
        write('internal/order/order.go', 'package order\ntype Order struct {}\nfunc New() *Order { return nil }\nfunc (o *Order) Total() int { return 7 }\n'),
        write('internal/order/storage.go', 'package order\nfunc read() {}\n'),
        write('internal/order/order_test.go', 'package order\n'),
        write('java/OrderService.java', 'package demo.svc;\nimport demo.helpers.Rate;\nimport static demo.helpers.Catalog.tax;\npublic class OrderService { public int total() { return tax(); } }\n'),
        write('java/Rate.java', 'package demo.helpers;\npublic record Rate(int value) {}\n'),
        write('java/Catalog.java', 'package demo.helpers;\npublic class Catalog { public static int tax() { return 7; } }\n')
    ]);
    const index = new ContextIndex(root);
    const snapshot = await index.refresh();
    const file = (name: string) => snapshot.files.find(file => file.path === name)!;
    assert.deepEqual(file('app/checkout.py').dependencies, ['app/pricing.py']);
    assert.deepEqual(file('app/checkout.py').symbols.map(symbol => [symbol.name, symbol.start]), [['Cart', 3], ['Cart.checkout', 4]]);
    assert.deepEqual(file('cmd/main.go').dependencies, ['internal/order/order.go', 'internal/order/storage.go']);
    assert.deepEqual(file('internal/order/order.go').symbols.map(symbol => symbol.name), ['Order', 'New', 'Order.Total']);
    assert.deepEqual(file('java/OrderService.java').dependencies, ['java/Catalog.java', 'java/Rate.java']);
    assert.deepEqual(file('java/OrderService.java').symbols.map(symbol => symbol.name), ['OrderService', 'OrderService.total']);
    const service = new ContextService(index);
    assert.match(await service.source('app/checkout.py', 4, 5), /async def checkout/);
    assert.match(await service.context('Cart.checkout', 1200, undefined, { evidence: true }), /return pricing.quote/);
    assert.match(await service.impact({ path: 'app/checkout.py' }, 1200), /Test candidate via imports tests\/test_checkout.py/);
    await assert.rejects(service.impact({ path: 'app/checkout.py', symbol: 'Cart.checkout' }, 1200), /omit the symbol/);

    const cache = await new ContextIndex(root).refresh();
    assert.equal(cache.parsed, 0);
    assert.deepEqual(cache.files, snapshot.files);
    await write('go.mod', 'module example.com/changed\n');
    const changed = await index.refresh();
    assert.deepEqual(changed.files.find(file => file.path === 'cmd/main.go')?.dependencies, []);
    assert.notEqual(changed.revision, snapshot.revision);
});
