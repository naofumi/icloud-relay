# Polish workflow

## Done predicate

A usable iCloud Mail MCP connector (no push) that is documented for humans and agents, covered by automated tests including an E2E path against the fake IMAP fixture, free of dead infra, with history rewrite prepared but not force-pushed without operator OK.

## Units (riskiest unknown first)

1. Feature inventory vs connector needs → `.audit/feature-coverage.md`
2. Test gap + E2E design → `.audit/test-coverage.md`
3. Dead weight list → `.audit/dead-weight.md`
4. Subtract dead files/deps; clarity refactor (pin tests green)
5. Close test gaps; land `npm run test:e2e`
6. README (how-to) + AGENTS.md (agent reference)
7. Prepare orphan clean history locally; stop before force-push

## Verification harness

- Baseline: `npm test && npm run typecheck` (must stay green after each unit)
- E2E: script spins fake IMAP + node MCP, exercises tools/call for list/search/read without live credentials
- Live spot-check optional via iCloud Mail Bridge MCP (read-only), not required for CI
