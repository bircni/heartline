import { describe, expect, it } from 'vitest';
import { CATALOG } from '../src/software/catalog.ts';
import { OSV_BASE } from '../src/software/sources/osv.ts';

// Queries the live OSV API, so it only runs on request: LIVE_INTEL=1 pnpm exec vitest run test/catalog-live.test.ts
describe.runIf(process.env.LIVE_INTEL === '1')('catalog against live sources', () => {
  it('maps every OSV package to one that has advisories', { timeout: 120_000 }, async () => {
    const empty: string[] = [];
    for (const e of Object.values(CATALOG)) {
      if (!e.osv) continue;
      const res = await fetch(`${OSV_BASE}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ package: e.osv }),
      });
      expect(res.ok, `${e.slug}: HTTP ${res.status}`).toBe(true);
      const { vulns = [] } = (await res.json()) as { vulns?: unknown[] };
      if (vulns.length === 0) empty.push(`${e.slug} (${e.osv.ecosystem} ${e.osv.name})`);
    }
    expect(empty).toEqual([]);
  });
});
