/**
 * Records .github/preview/preview.gif: picking a base branch marks every file the current branch
 * changed in the Explorer. Run `npm run preview`; needs VS Code, ffmpeg and git (see harness.mjs).
 */

import path from 'node:path';

import { record } from './harness.mjs';

const MAIN = {
    '.gitignore': 'node_modules/\ndist/\n',
    'package.json': JSON.stringify({ name: 'acme-shop', version: '1.4.0', private: true, scripts: { build: 'tsc', test: 'vitest run' }, devDependencies: { typescript: '^5.9.0', vitest: '^3.2.0' } }, null, 4) + '\n',
    'README.md': '# Acme Shop\n\nStorefront for the Acme product catalog.\n\n```bash\nnpm install\nnpm test\n```\n',
    'vite.config.ts': 'import { defineConfig } from \'vite\';\n\nexport default defineConfig({\n    build: { outDir: \'dist\' }\n});\n',
    'src/index.ts': 'export * from \'./api/orders\';\nexport * from \'./api/products\';\nexport { ProductList } from \'./components/ProductList\';\n',
    'src/api/client.ts': 'const BASE_URL = \'/api/v1\';\n\nexport async function request<T>(path: string, init?: RequestInit): Promise<T> {\n    const response = await fetch(`${BASE_URL}${path}`, init);\n    if (!response.ok) {\n        throw new Error(`${response.status} ${response.statusText}`);\n    }\n    return response.json() as Promise<T>;\n}\n',
    'src/api/orders.ts': 'import { request } from \'./client\';\n\nexport interface Order {\n    id: string;\n    total: number;\n}\n\nexport function listOrders(): Promise<Order[]> {\n    return request<Order[]>(\'/orders\');\n}\n',
    'src/api/products.ts': 'import { request } from \'./client\';\n\nexport interface Product {\n    id: string;\n    name: string;\n    price: number;\n}\n\nexport function listProducts(): Promise<Product[]> {\n    return request<Product[]>(\'/products\');\n}\n',
    'src/components/Header.tsx': 'export function Header({ title }: { title: string }) {\n    return <header className="header">{title}</header>;\n}\n',
    'src/components/ProductCard.tsx': 'import type { Product } from \'../api/products\';\nimport { formatAmount } from \'../utils/format\';\n\nexport function ProductCard({ product }: { product: Product }) {\n    return (\n        <article className="product-card">\n            <h3>{product.name}</h3>\n            <span>{formatAmount(product.price)}</span>\n        </article>\n    );\n}\n',
    'src/components/ProductList.tsx': 'import type { Product } from \'../api/products\';\nimport { ProductCard } from \'./ProductCard\';\n\nexport function ProductList({ products }: { products: Product[] }) {\n    return <section>{products.map(product => <ProductCard key={product.id} product={product} />)}</section>;\n}\n',
    'src/utils/format.ts': '/** Formats an amount in cents as a price. */\nexport function formatAmount(cents: number, currency = \'EUR\'): string {\n    return new Intl.NumberFormat(\'en-US\', { style: \'currency\', currency }).format(cents / 100);\n}\n\nexport function formatQuantity(quantity: number): string {\n    return quantity === 1 ? \'1 item\' : `${quantity} items`;\n}\n',
    'src/utils/validation.ts': 'export function isEmail(value: string): boolean {\n    return /^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(value);\n}\n',
    'tests/orders.test.ts': 'import { describe, expect, it } from \'vitest\';\n\ndescribe(\'orders\', () => {\n    it(\'lists orders\', () => {\n        expect(true).toBe(true);\n    });\n});\n',
    'tests/products.test.ts': 'import { describe, expect, it } from \'vitest\';\n\ndescribe(\'products\', () => {\n    it(\'lists products\', () => {\n        expect(true).toBe(true);\n    });\n});\n',
    'docs/architecture.md': '# Architecture\n\nThe storefront talks to the catalog API through `src/api`.\n',
    'docs/legacy-payments.md': '# Legacy payments\n\nReplaced by the checkout flow.\n'
};

const CART = 'import { formatPrice } from \'../utils/currency\';\n\nexport interface CartLine {\n    productId: string;\n    name: string;\n    price: number;\n    quantity: number;\n}\n\nexport function Cart({ lines }: { lines: CartLine[] }) {\n    return (\n        <ul className="cart">\n            {lines.map(line => (\n                <li key={line.productId}>{line.quantity} × {line.name} — {formatPrice(line.price * line.quantity)}</li>\n            ))}\n        </ul>\n    );\n}\n';

const CHECKOUT_FORM = `import { useState } from 'react';

import { submitOrder } from '../api/checkout';
import { formatPrice } from '../utils/currency';
import { isEmail } from '../utils/validation';
import type { CartLine } from './Cart';

interface CheckoutFormProps {
    lines: CartLine[];
    onPlaced(orderId: string): void;
}

export function CheckoutForm({ lines, onPlaced }: CheckoutFormProps) {
    const [email, setEmail] = useState('');
    const [busy, setBusy] = useState(false);
    const total = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);

    async function placeOrder() {
        setBusy(true);
        try {
            const { id } = await submitOrder({ email, lines });
            onPlaced(id);
        } finally {
            setBusy(false);
        }
    }

    return (
        <form onSubmit={event => { event.preventDefault(); void placeOrder(); }}>
            <input type="email" value={email} onChange={event => setEmail(event.target.value)} />
            <button disabled={busy || !isEmail(email)}>Pay {formatPrice(total)}</button>
        </form>
    );
}
`;

await record({
    script: import.meta.url,
    name: 'branch-compare-decorations',
    settings: {
        'typescript.validate.enable': false,
        'javascript.validate.enable': false
    },
    prepare({ demo, git, writeFiles }) {
        const origin = path.join(demo, 'origin.git');
        const repository = path.join(demo, 'acme-shop');
        git(demo, 'init', '--bare', '-q', '-b', 'main', origin);
        git(demo, 'init', '-q', '-b', 'main', repository);
        writeFiles(repository, MAIN);
        git(repository, 'add', '-A');
        git(repository, 'commit', '-q', '-m', 'Product catalog');
        git(repository, 'remote', 'add', 'origin', origin);
        git(repository, 'push', '-q', '-u', 'origin', 'main');
        git(repository, 'push', '-q', 'origin', 'main:release/1.4');

        git(repository, 'checkout', '-q', '-b', 'feature/checkout');
        writeFiles(repository, {
            'src/components/Cart.tsx': CART,
            'src/components/CheckoutForm.tsx': CHECKOUT_FORM,
            'src/api/checkout.ts': 'import type { CartLine } from \'../components/Cart\';\nimport { request } from \'./client\';\n\nexport function submitOrder(order: { email: string; lines: CartLine[] }): Promise<{ id: string }> {\n    return request(\'/checkout\', { method: \'POST\', body: JSON.stringify(order) });\n}\n'
        });
        git(repository, 'add', '-A');
        git(repository, 'commit', '-q', '-m', 'Add cart and checkout form');

        git(repository, 'mv', 'src/utils/format.ts', 'src/utils/currency.ts');
        writeFiles(repository, {
            'src/utils/currency.ts': MAIN['src/utils/format.ts'].replace('formatAmount', 'formatPrice'),
            'src/components/ProductCard.tsx': MAIN['src/components/ProductCard.tsx'].replace('{ formatAmount } from \'../utils/format\'', '{ formatPrice } from \'../utils/currency\'').replace('formatAmount(', 'formatPrice('),
            'src/api/orders.ts': MAIN['src/api/orders.ts'].replace('    total: number;\n', '    total: number;\n    email: string;\n')
        });
        git(repository, 'add', '-A');
        git(repository, 'commit', '-q', '-m', 'Format prices with the currency helper');

        git(repository, 'rm', '-q', 'docs/legacy-payments.md');
        writeFiles(repository, {
            'tests/checkout.test.ts': 'import { describe, expect, it } from \'vitest\';\n\ndescribe(\'checkout\', () => {\n    it(\'places an order\', () => {\n        expect(true).toBe(true);\n    });\n});\n',
            'docs/checkout.md': '# Checkout\n\nCart, checkout form and the `/checkout` endpoint.\n',
            'package.json': MAIN['package.json'].replace('"1.4.0"', '"1.5.0"')
        });
        git(repository, 'add', '-A');
        git(repository, 'commit', '-q', '-m', 'Cover checkout with tests and docs');
        git(repository, 'push', '-q', '-u', 'origin', 'feature/checkout');

        // Uncommitted, so the built-in Git decorations have something to show next to the extension's
        writeFiles(repository, { 'README.md': MAIN['README.md'] + '\nSee [docs/checkout.md](docs/checkout.md) for the checkout flow.\n' });
        return repository;
    },
    async scenario(vs) {
        await vs.statusBarItem('feature/checkout').waitFor({ timeout: 90000 });
        await vs.openFile('src/components/CheckoutForm.tsx');
        await vs.wait(2500);

        await vs.startRecording();
        await vs.wait(1000);
        await vs.runCommand('base branch', 'Set Base Branch');
        const originMain = vs.quickPickItem('origin/main');
        await originMain.waitFor();
        await vs.wait(1500);
        await vs.click(originMain, { anchor: 'left', offsetX: 60 });
        await vs.wait(1800);
        await vs.click(vs.explorerItem('src'), { anchor: 'left', offsetX: 20 });
        await vs.wait(500);
        await vs.click(vs.explorerItem('components'), { anchor: 'left', offsetX: 30 });
        await vs.wait(800);
        await vs.hover(vs.explorerItem('Cart.tsx'), { anchor: 'left', offsetX: 30 });
        await vs.wait(2600);
        await vs.stopRecording();
    }
});
