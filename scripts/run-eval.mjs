#!/usr/bin/env node
/**
 * Local IR / Memory Eval Harness CLI runner (`npm run eval` or `node scripts/run-eval.mjs`).
 *
 * Runs the zero-cloud, deterministic 72-case bilingual benchmark suite against
 * MemLoomEngine and prints a structured scorecard (or JSON with `--json`).
 *
 * Options:
 *   --json               Emit machine-readable JSON EvalReport
 *   --dimension <name>   Run only a single EvalDimension
 *   --out <path>         Write JSON EvalReport to file
 *   -h, --help           Show usage help
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = {
    json: false,
    dimension: undefined,
    out: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--dimension' && argv[i + 1]) {
      opts.dimension = argv[++i];
    } else if (arg === '--out' && argv[i + 1]) {
      opts.out = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: node scripts/run-eval.mjs [options]

Run MemLoom's zero-cloud deterministic local IR & memory evaluation suite.

Options:
  --json               Output machine-readable JSON report
  --dimension <name>   Filter to a single dimension (anchor_exact | bilingual_semantic | bitemporal_asof | supersede_conflict | multihop_entity | scope_trust_isolation | abstention_negative)
  --out <path>         Save full JSON report to <path>
  -h, --help           Show this help message`);
}

async function loadTsModules() {
  const metricsUrl = pathToFileURL(
    path.join(repoRoot, 'tests', 'eval', 'metrics.ts')
  ).href;
  const datasetUrl = pathToFileURL(
    path.join(repoRoot, 'tests', 'eval', 'dataset.ts')
  ).href;

  try {
    const [metricsMod, datasetMod] = await Promise.all([
      import(metricsUrl),
      import(datasetUrl),
    ]);
    return { metricsMod, datasetMod };
  } catch (err) {
    // Re-exec once with local tsx loader if invoked directly via plain `node`
    if (process.env.__MEMLOOM_EVAL_TSX_REEXEC !== '1') {
      const tsxBin = path.join(
        repoRoot,
        'node_modules',
        '.bin',
        process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
      );
      if (fs.existsSync(tsxBin)) {
        const res = spawnSync(tsxBin, [__filename, ...process.argv.slice(2)], {
          stdio: 'inherit',
          env: { ...process.env, __MEMLOOM_EVAL_TSX_REEXEC: '1' },
        });
        process.exit(res.status ?? 1);
      }
    }
    throw err;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const { metricsMod, datasetMod } = await loadTsModules();
  const { runEvalSuite, formatScorecard } = metricsMod;
  const { EVAL_CASES, EVAL_DIMENSIONS } = datasetMod;

  let cases = EVAL_CASES;
  if (opts.dimension) {
    if (!EVAL_DIMENSIONS.includes(opts.dimension)) {
      throw new Error(
        `Invalid --dimension "${opts.dimension}". Valid dimensions: ${EVAL_DIMENSIONS.join(', ')}`
      );
    }
    cases = EVAL_CASES.filter((c) => c.dimension === opts.dimension);
  }

  const report = await runEvalSuite({ cases });

  if (opts.out) {
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatScorecard(report));
    if (opts.out) {
      console.log(`Saved JSON eval report to ${opts.out}`);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
