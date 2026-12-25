#!/usr/bin/env node
/**
 * Local IR / Memory Eval Harness CLI runner (`npm run eval` or `node scripts/run-eval.mjs`).
 *
 * Runs the zero-cloud, deterministic 72-case bilingual benchmark suite AND the
 * real-world Ops Regression Eval suite against MemLoomEngine, printing a
 * structured scorecard (or JSON with `--json`).
 *
 * Options:
 *   --json               Emit machine-readable JSON EvalReport
 *   --dimension <name>   Run only a single EvalDimension
 *   --ops-regression     Run only the real-world Ops Regression Eval suite
 *   --out <path>         Write JSON EvalReport to file
 *   -h, --help           Show usage help
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

/** Real-world Ops Regression corpus covering exact error codes, IP wildcards, bracketed logs, backslash commands & generic noise distractors. */
export const OPS_REGRESSION_CORPUS = [
  {
    id: 'L037',
    title: 'L037 ALB/Nginx 返回 HTTP 499 客户端取消请求排查',
    summary: 'HTTP 499 表示客户端在服务端响应前主动断开，检查上游耗时与 proxy_ignore_client_abort。',
    content: [
      '## 现象',
      '生产网关 Nginx/ALB 日志大量出现 HTTP 499，客户端主动取消请求导致上游重试风暴。',
      '## 根因',
      '上游查询超过客户端 3s 读超时，客户端提前关闭 TCP 连接，Nginx 记录 HTTP 499。',
      '## 处理',
      '优化慢 SQL 并确认幂等接口配置 `proxy_ignore_client_abort off` 与合理超时预算。',
      '## 验证',
      '压测后 5 分钟内 HTTP 499 比例降至 0.01% 以下。',
    ].join('\n'),
    type: 'postmortem',
    scope: 'global',
    tags: ['nginx', 'alb', 'http-499', 'timeout'],
    anchors: ['HTTP 499', 'proxy_ignore_client_abort'],
    pinned: true,
    verified: true,
    trustLevel: 'verified',
  },
  {
    id: 'pref-timeout-4990ms',
    title: '客户端超时偏好设置 4990ms',
    summary: '通用偏好：开发调试接口超时默认设为 4990ms 避免频繁取消。',
    content:
      '个人偏好：日常调试脚本时习惯把 HTTP 客户端请求超时设为 4990ms，并打印耗时日志，避免客户端误取消。',
    type: 'preference',
    scope: 'global',
    tags: ['preference', 'timeout'],
    verified: true,
    trustLevel: 'verified',
  },
  {
    id: 'L072',
    title: 'L072 Clash Fake-IP 198.18.x.x 导致内网与 K8s 连通异常',
    summary: 'DNS 解析命中 198.18.x.x 说明走入 Clash Fake-IP 段，将内网域名加入 fake-ip-filter。',
    content: [
      '## 现象',
      'curl 或 kubectl 访问内网域名时解析到 198.18.x.x 网段地址，连接超时或证书域名不匹配。',
      '## 根因',
      '本地代理开启 Clash Fake-IP 模式，默认分配 198.18.0.0/15 虚拟 IP。',
      '## 处理',
      '将内部集群域名加入 `fake-ip-filter` 白名单并刷新本地 DNS 缓存。',
      '## 验证',
      'dig 重新解析返回真实内网 IP，不再返回 198.18.x.x。',
    ].join('\n'),
    type: 'postmortem',
    scope: 'global',
    tags: ['dns', 'clash', 'fake-ip', 'network'],
    anchors: ['198.18.x.x', '198.18.0.0/15', 'fake-ip-filter'],
    pinned: true,
    verified: true,
    trustLevel: 'verified',
  },
  {
    id: 'L076',
    title: 'L076 ACK ECI Pod 启动报 [eci.imagecache]Missed image cache.',
    summary: 'ECI Event 出现 [eci.imagecache]Missed image cache. 需检查镜像缓存命名空间与版本匹配。',
    content: [
      '## 现象',
      'ACK Serverless ECI Pod 冷启动缓慢，Event 提示 `[eci.imagecache]Missed image cache.`。',
      '## 根因',
      'ImageCache 仅预热了旧 tag，新发布镜像层未命中缓存且未开启 k8s.aliyun.com/eci-image-cache=true 自动匹配。',
      '## 处理',
      '使用 `aliyun eci DescribeImageCaches` 核对缓存状态并刷新对应镜像 tag 的 ImageCache。',
      '## 验证',
      '新 Pod Event 显示 Hit image cache，冷启动时间从 45s 降至 6s。',
    ].join('\n'),
    type: 'postmortem',
    scope: 'global',
    tags: ['ack', 'eci', 'imagecache', 'kubernetes'],
    anchors: [
      '[eci.imagecache]Missed image cache.',
      '[eci.imagecache]',
      'aliyun eci DescribeImageCaches',
    ],
    pinned: true,
    verified: true,
    trustLevel: 'verified',
  },
  {
    id: 'L042',
    title: 'L042 pg_dump 输出 \\restrict 元命令导致旧版 psql 导入失败',
    summary: 'PostgreSQL 17.6+ pg_dump 导出 SQL 含 \\restrict，低版本 psql 需过滤或升级客户端。',
    content: [
      '## 现象',
      '使用新版 pg_dump `--no-owner` 导出备份后，在低版本 psql 执行导入时报 invalid command \\restrict。',
      '## 根因',
      'PostgreSQL 17.6 / 16.10 安全更新在 pg_dump 输出头部注入了 `\\restrict` 与 `\\unrestrict` 元命令。',
      '## 处理',
      '升级导入端 psql 至同小版本，或在受控导入管道中显式过滤 `\\restrict` / `\\unrestrict` 行。',
      '## 验证',
      'psql 导入退出码为 0 且表行数校验一致。',
    ].join('\n'),
    type: 'postmortem',
    scope: 'global',
    tags: ['postgresql', 'pg_dump', 'psql'],
    anchors: ['\\restrict', '\\unrestrict', 'pg_dump', '--no-owner'],
    pinned: true,
    verified: true,
    trustLevel: 'verified',
  },
  {
    id: 'L080',
    title: 'L080 wismodel-proxy-prod Pod OOMKilled 内存限额排查',
    summary: 'wismodel-proxy-prod 流式响应缓冲堆积触发 cgroup OOMKilled，限制并发缓冲并调优内存。',
    content: [
      '## 现象',
      '生产集群 `wismodel-proxy-prod` 副本在高峰期反复重启，Termination Reason 为 OOMKilled (exit code 137)。',
      '## 根因',
      '上游慢流式 SSE 响应未设置背压上限，单副本缓冲占用突破 2Gi 限额。',
      '## 处理',
      '开启流式转发背压限制并将 `wismodel-proxy-prod` limits.memory 调整为 4Gi。',
      '## 验证',
      '观察 24 小时内存水位稳定在 45% 以下，无重启。',
    ].join('\n'),
    type: 'postmortem',
    scope: 'global',
    tags: ['kubernetes', 'oomkilled', 'proxy'],
    anchors: ['wismodel-proxy-prod', 'OOMKilled', 'exit code 137'],
    pinned: true,
    verified: true,
    trustLevel: 'verified',
  },
];

export const OPS_REGRESSION_CASES = [
  {
    id: 'ops-http-499',
    query: 'HTTP 499 客户端取消',
    expectedTop1: 'L037',
    forbiddenTop1: ['pref-timeout-4990ms'],
    expectAbstain: false,
  },
  {
    id: 'ops-fake-ip-198-18',
    query: '198.18.0.12',
    expectedTop1: 'L072',
    forbiddenTop1: [],
    expectAbstain: false,
  },
  {
    id: 'ops-eci-imagecache',
    query: '[eci.imagecache]Missed image cache.',
    expectedTop1: 'L076',
    forbiddenTop1: [],
    expectAbstain: false,
  },
  {
    id: 'ops-pg-restrict',
    query: '\\restrict',
    expectedTop1: 'L042',
    forbiddenTop1: [],
    expectAbstain: false,
  },
  {
    id: 'ops-k8s-pod-hash',
    query: 'wismodel-proxy-prod-7c64b499d9-92zzd',
    expectedTop1: 'L080',
    forbiddenTop1: [],
    expectAbstain: false,
  },
  {
    id: 'ops-abstain-thanks',
    query: '好的谢谢',
    expectedTop1: null,
    forbiddenTop1: [],
    expectAbstain: true,
  },
  {
    id: 'ops-abstain-continue',
    query: '继续',
    expectedTop1: null,
    forbiddenTop1: [],
    expectAbstain: true,
  },
  {
    id: 'ops-abstain-rename-var',
    query: '帮我改个变量名',
    expectedTop1: null,
    forbiddenTop1: [],
    expectAbstain: true,
  },
];

function parseArgs(argv) {
  const opts = {
    json: false,
    dimension: undefined,
    opsRegression: false,
    out: undefined,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--ops-regression') {
      opts.opsRegression = true;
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
  --ops-regression     Run only the real-world Ops Regression Eval suite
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
  const serviceUrl = pathToFileURL(
    path.join(repoRoot, 'src', 'service.ts')
  ).href;

  try {
    const [metricsMod, datasetMod, serviceMod] = await Promise.all([
      import(metricsUrl),
      import(datasetUrl),
      import(serviceUrl),
    ]);
    return { metricsMod, datasetMod, serviceMod };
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

export async function runOpsRegressionEval(MemLoomEngine) {
  const vaultPath = fs.mkdtempSync(path.join(os.tmpdir(), 'memloom-ops-eval-'));
  const engine = new MemLoomEngine({
    vaultPath,
    now: () => new Date('2026-06-15T12:00:00.000Z'),
  });

  try {
    await engine.init();
    for (const item of OPS_REGRESSION_CORPUS) {
      await engine.save(item);
    }

    const cases = [];
    for (let i = 0; i < OPS_REGRESSION_CASES.length; i++) {
      const c = OPS_REGRESSION_CASES[i];
      const searchHits = await engine.search({ query: c.query, limit: 5 });
      const top1Id = searchHits[0]?.entry.id ?? null;
      const prefetchRes = await engine.prefetch({
        query: c.query,
        sessionId: `ops-reg-${c.id}-${i}`,
      });
      const prefetchedIds = prefetchRes.injected.map((x) => x.id);

      let passed = false;
      let failureReason;
      if (c.expectAbstain) {
        passed = prefetchedIds.length === 0 && prefetchRes.estimatedTokens === 0;
        if (!passed) {
          failureReason = `Expected 0 prefetch injection, got [${prefetchedIds.join(', ')}] (${prefetchRes.estimatedTokens} tok)`;
        }
      } else {
        const top1Ok = top1Id === c.expectedTop1;
        const notForbidden = !c.forbiddenTop1.includes(top1Id);
        const prefetchOk = prefetchedIds[0] === c.expectedTop1;
        passed = top1Ok && notForbidden && prefetchOk;
        if (!passed) {
          failureReason = `Expected top1=${c.expectedTop1} in search & prefetch, got searchTop1=${top1Id}, prefetch=[${prefetchedIds.join(', ')}]`;
        }
      }

      cases.push({
        id: c.id,
        query: c.query,
        expectedTop1: c.expectedTop1,
        expectAbstain: c.expectAbstain,
        searchTop1: top1Id,
        searchTop5: searchHits.map((h) => h.entry.id),
        prefetchedIds,
        injectedTokens: prefetchRes.estimatedTokens,
        passed,
        ...(failureReason ? { failureReason } : {}),
      });
    }

    const passedCount = cases.filter((c) => c.passed).length;
    return {
      totalCases: cases.length,
      passedCases: passedCount,
      passRate: cases.length > 0 ? passedCount / cases.length : 1,
      cases,
    };
  } finally {
    engine.close();
    fs.rmSync(vaultPath, { recursive: true, force: true });
  }
}

function formatOpsRegressionScorecard(opsReport) {
  const lines = [
    '====================================================================================',
    ` MemLoom Ops Regression Eval (${opsReport.passedCases}/${opsReport.totalCases} passed, ${(opsReport.passRate * 100).toFixed(1)}%)`,
    '====================================================================================',
  ];
  for (const c of opsReport.cases) {
    const status = c.passed ? 'PASS' : 'FAIL';
    const detail = c.expectAbstain
      ? `abstain (injected=${c.prefetchedIds.length}, tok=${c.injectedTokens})`
      : `top1=${c.searchTop1 ?? 'none'} prefetch=[${c.prefetchedIds.join(',')}] (${c.injectedTokens} tok)`;
    lines.push(` [${status}] ${c.id.padEnd(22)} | ${c.query} -> ${detail}`);
    if (c.failureReason) {
      lines.push(`        Reason: ${c.failureReason}`);
    }
  }
  lines.push(
    '===================================================================================='
  );
  return lines.join('\n');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const { metricsMod, datasetMod, serviceMod } = await loadTsModules();
  const { runEvalSuite, formatScorecard } = metricsMod;
  const { EVAL_CASES, EVAL_DIMENSIONS } = datasetMod;
  const { MemLoomEngine } = serviceMod;

  if (opts.opsRegression) {
    const opsRegression = await runOpsRegressionEval(MemLoomEngine);
    if (opts.out) {
      fs.mkdirSync(path.dirname(opts.out), { recursive: true });
      fs.writeFileSync(opts.out, `${JSON.stringify(opsRegression, null, 2)}\n`, 'utf8');
    }
    if (opts.json) {
      console.log(JSON.stringify(opsRegression, null, 2));
    } else {
      console.log(formatOpsRegressionScorecard(opsRegression));
    }
    if (opsRegression.passedCases < opsRegression.totalCases) {
      process.exitCode = 1;
    }
    return;
  }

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
  const opsRegression = opts.dimension
    ? undefined
    : await runOpsRegressionEval(MemLoomEngine);
  const fullReport = opsRegression ? { ...report, opsRegression } : report;

  if (opts.out) {
    fs.mkdirSync(path.dirname(opts.out), { recursive: true });
    fs.writeFileSync(opts.out, `${JSON.stringify(fullReport, null, 2)}\n`, 'utf8');
  }

  if (opts.json) {
    console.log(JSON.stringify(fullReport, null, 2));
  } else {
    console.log(formatScorecard(report));
    if (opsRegression) {
      console.log(formatOpsRegressionScorecard(opsRegression));
    }
    if (opts.out) {
      console.log(`Saved JSON eval report to ${opts.out}`);
    }
  }
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
