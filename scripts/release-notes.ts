/**
 * Prints the body of a tag's GitHub release: its CHANGELOG.md section and a link to the upgrade notes.
 *
 *   node scripts/release-notes.ts v1.2.3 [CHANGELOG.md]
 */
import { readFileSync } from 'node:fs';
import { releaseBody } from './release-lib.ts';

const [tag, file = 'CHANGELOG.md'] = process.argv.slice(2);
if (!tag) {
  console.error('usage: node scripts/release-notes.ts <tag> [changelog]');
  process.exit(2);
}
// Set in GitHub Actions; a fork's releases link to its own docs.
const repo = process.env.GITHUB_REPOSITORY ?? 'bircni/heartline';
process.stdout.write(`${releaseBody(readFileSync(file, 'utf8'), tag, repo)}\n`);
