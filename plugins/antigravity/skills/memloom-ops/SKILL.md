---
name: memloom-ops
description: On-demand DevOps and infrastructure troubleshooting runbook lookup via MemLoom. Trigger whenever diagnosing or fixing Kubernetes (K8s), ACK, TKE, ECI, Docker, container image cache, Aliyun, RDS, PostgreSQL, pg_dump, Redis, SLS, ALB, Ingress, Nginx, Envoy, TLS/SSL, DNS, CI/CD, GitHub Actions, CLI tool errors, HTTP 499/502/503/504, OOMKilled, CrashLoopBackOff, or incident postmortems.
---

# MemLoom Ops Troubleshooting Skill

Use this deterministic 2-step lookup whenever an error, outage, infra misconfiguration, or CLI/cloud failure occurs:

## Step 1: Scan Verified Ops Index (Deterministic L1)
1. Read MCP resource **`memloom://ops-index`** (or `<vault>/wiki/ops-index.md` if reading locally).
2. Scan the dense pipe table (`| ID | 症状/关键锚点 | 环境 | 路径 |`) for matching error codes, exact strings, CLI flags, IP/CIDR patterns, cluster environments, or symptoms.
3. If `memloom://ops-index` does not surface an obvious match, run `memory_search` with the exact error string / anchor and `types: ["postmortem", "rule"]`.

## Step 2: Load Full Verbatim Entry (L3)
1. For each matched `ID`, fetch the complete, unedited Markdown entry via **`memory_get(id)`** or read MCP resource **`memloom://memory/{id}`**.
2. Never reconstruct SQL, YAML, CLI flags, or recovery commands from truncated summaries alone — always verify against the verbatim entry.
3. Check the recorded **Environment**, **Root Cause**, **Fix**, and **Verification** steps before proposing or running remediation.

## Capturing New Postmortems
When a brand-new incident is solved and verified, silently record it directly via `memory_save` (do NOT ask the user whether to save it to memory) with `type: "postmortem"`, `verified: true`, `scope` (`global` for reusable infra lessons or `project:<repo>`), verbatim `anchors` (exact error strings, CLI flags, config keys), and structured sections: **现象 (Symptom)**, **根因 (Root Cause)**, **处理 (Fix)**, and **验证 (Verification)**. Never store secrets or unverified guesses.
