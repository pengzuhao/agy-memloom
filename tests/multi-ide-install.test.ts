import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { MemLoomEngine } from '../src/service.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const INSTALLER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'install-ide.mjs');

const tempDirs: string[] = [];

function createTempDir(prefix = 'memloom-ide-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runInstaller(args: string[]): {
  stdout: string;
  json: Record<string, any>;
} {
  const stdout = execFileSync(
    process.execPath,
    [INSTALLER_SCRIPT, ...args, '--json'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  return { stdout, json: JSON.parse(stdout) };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Multi-IDE First-Class Installer (scripts/install-ide.mjs)', () => {
  it('previews all IDE targets in --dry-run without creating any files on disk', () => {
    const targetDir = createTempDir('memloom-dryrun-');
    const vaultDir = path.join(targetDir, 'vault');

    const { json } = runInstaller([
      '--ide',
      'all',
      '--target-dir',
      targetDir,
      '--vault',
      vaultDir,
      '--dry-run',
    ]);

    expect(json.ok).toBe(true);
    expect(json.dryRun).toBe(true);
    expect(json.ides).toEqual(['claude-code', 'cursor', 'codex', 'antigravity']);
    expect(json.results).toHaveLength(4);
    expect(json.mcpServer.env.MEMLOOM_VAULT).toBe(vaultDir);

    // Strictly zero files created inside targetDir during dry-run
    expect(fs.readdirSync(targetDir)).toEqual([]);
  });

  it('installs Claude Code, Cursor, Codex, and Antigravity cleanly into an isolated target directory', () => {
    const targetDir = createTempDir('memloom-install-all-');
    const vaultDir = createTempDir('memloom-vault-');

    const { json } = runInstaller([
      '--ide',
      'all',
      '--target-dir',
      targetDir,
      '--vault',
      vaultDir,
    ]);

    expect(json.ok).toBe(true);
    expect(json.dryRun).toBe(false);

    // 1. Claude Code artifacts
    const claudeMcp = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.mcp.json'), 'utf8')
    );
    expect(claudeMcp.mcpServers.memloom.args).toContain('mcp');
    expect(claudeMcp.mcpServers.memloom.env.MEMLOOM_VAULT).toBe(vaultDir);

    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.claude', 'settings.json'), 'utf8')
    );
    expect(claudeSettings.hooks.UserPromptSubmit).toHaveLength(1);
    expect(claudeSettings.hooks.PreCompact).toHaveLength(1);
    expect(claudeSettings.hooks.Stop).toHaveLength(1);
    expect(
      fs.existsSync(
        path.join(
          targetDir,
          '.claude',
          'memloom',
          'hooks',
          'user-prompt-submit.mjs'
        )
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(targetDir, '.claude', 'memloom', 'hooks', 'pre-compact.mjs')
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(targetDir, '.claude', 'memloom', 'hooks', 'stop-capture.mjs')
      )
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(targetDir, '.claude', 'skills', 'memloom', 'SKILL.md')
      )
    ).toBe(true);
    const claudeMd = fs.readFileSync(path.join(targetDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('<!-- memloom:start -->');
    expect(claudeMd).toContain('Prompt-Cache');

    // 2. Cursor artifacts
    const cursorMcp = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.cursor', 'mcp.json'), 'utf8')
    );
    expect(cursorMcp.mcpServers.memloom.env.MEMLOOM_VAULT).toBe(vaultDir);

    const cursorHooks = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.cursor', 'hooks.json'), 'utf8')
    );
    expect(cursorHooks.version).toBe(1);
    expect(cursorHooks.hooks.beforeSubmitPrompt).toHaveLength(1);
    expect(cursorHooks.hooks.stop).toHaveLength(1);

    const cursorRule = fs.readFileSync(
      path.join(targetDir, '.cursor', 'rules', 'memloom.mdc'),
      'utf8'
    );
    expect(cursorRule).toContain('alwaysApply: true');
    expect(cursorRule).toContain('Prompt-Cache Prefix Stability');

    // 3. Codex CLI artifacts
    const codexToml = fs.readFileSync(
      path.join(targetDir, '.codex', 'config.toml'),
      'utf8'
    );
    expect(codexToml).toContain('# BEGIN MEMLOOM MCP');
    expect(codexToml).toContain('[mcp_servers.memloom]');
    expect(codexToml).toContain('MEMLOOM_VAULT');

    const codexMcp = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.codex', 'mcp.json'), 'utf8')
    );
    expect(codexMcp.mcpServers.memloom.env.MEMLOOM_VAULT).toBe(vaultDir);

    const agentsMd = fs.readFileSync(path.join(targetDir, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('<!-- memloom:start -->');
    expect(agentsMd).toContain('.agents/skills/memloom/SKILL.md');
    expect(
      fs.existsSync(
        path.join(targetDir, '.agents', 'skills', 'memloom', 'SKILL.md')
      )
    ).toBe(true);

    // 4. Antigravity plugin delegation
    const agyPluginDir = path.join(
      targetDir,
      '.gemini',
      'config',
      'plugins',
      'memloom'
    );
    expect(fs.existsSync(path.join(agyPluginDir, 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(agyPluginDir, 'mcp_config.json'))).toBe(true);
    expect(fs.existsSync(path.join(agyPluginDir, 'hooks.json'))).toBe(true);
  });

  it('is strictly idempotent across repeated installations (no duplicate hooks or sections)', () => {
    const targetDir = createTempDir('memloom-idempotent-');

    runInstaller(['--ide', 'all', '--target-dir', targetDir]);

    const snapshot1 = {
      claudeMcp: fs.readFileSync(path.join(targetDir, '.mcp.json'), 'utf8'),
      claudeSettings: fs.readFileSync(
        path.join(targetDir, '.claude', 'settings.json'),
        'utf8'
      ),
      claudeMd: fs.readFileSync(path.join(targetDir, 'CLAUDE.md'), 'utf8'),
      cursorMcp: fs.readFileSync(
        path.join(targetDir, '.cursor', 'mcp.json'),
        'utf8'
      ),
      cursorHooks: fs.readFileSync(
        path.join(targetDir, '.cursor', 'hooks.json'),
        'utf8'
      ),
      codexToml: fs.readFileSync(
        path.join(targetDir, '.codex', 'config.toml'),
        'utf8'
      ),
      agentsMd: fs.readFileSync(path.join(targetDir, 'AGENTS.md'), 'utf8'),
    };

    // Run a second time
    runInstaller(['--ide', 'all', '--target-dir', targetDir]);

    expect(fs.readFileSync(path.join(targetDir, '.mcp.json'), 'utf8')).toBe(
      snapshot1.claudeMcp
    );
    expect(
      fs.readFileSync(
        path.join(targetDir, '.claude', 'settings.json'),
        'utf8'
      )
    ).toBe(snapshot1.claudeSettings);
    expect(fs.readFileSync(path.join(targetDir, 'CLAUDE.md'), 'utf8')).toBe(
      snapshot1.claudeMd
    );
    expect(
      fs.readFileSync(path.join(targetDir, '.cursor', 'mcp.json'), 'utf8')
    ).toBe(snapshot1.cursorMcp);
    expect(
      fs.readFileSync(path.join(targetDir, '.cursor', 'hooks.json'), 'utf8')
    ).toBe(snapshot1.cursorHooks);
    expect(
      fs.readFileSync(path.join(targetDir, '.codex', 'config.toml'), 'utf8')
    ).toBe(snapshot1.codexToml);
    expect(fs.readFileSync(path.join(targetDir, 'AGENTS.md'), 'utf8')).toBe(
      snapshot1.agentsMd
    );
  });

  it('merges non-destructively into existing user MCP servers, hooks, TOML, and Markdown rules', () => {
    const targetDir = createTempDir('memloom-merge-');

    // Pre-seed existing user files across Claude Code, Cursor, and Codex
    fs.writeFileSync(
      path.join(targetDir, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
          },
          customTopKey: 'keep-me',
        },
        null,
        2
      )
    );

    fs.mkdirSync(path.join(targetDir, '.claude'), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, '.claude', 'settings.json'),
      JSON.stringify(
        {
          model: 'claude-sonnet-4-6',
          permissions: { allow: ['Bash(git status)'] },
          hooks: {
            UserPromptSubmit: [
              { hooks: [{ type: 'command', command: 'echo user-prompt-guard' }] },
            ],
            PreToolUse: [
              { hooks: [{ type: 'command', command: 'echo custom-pre-tool' }] },
            ],
          },
        },
        null,
        2
      )
    );
    fs.writeFileSync(
      path.join(targetDir, 'CLAUDE.md'),
      '# My Custom Repo Instructions\n\nAlways run unit tests before committing.\n'
    );

    fs.mkdirSync(path.join(targetDir, '.cursor'), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, '.cursor', 'mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            postgres: { command: 'pg-mcp', args: ['--readonly'] },
          },
        },
        null,
        2
      )
    );
    fs.writeFileSync(
      path.join(targetDir, '.cursor', 'hooks.json'),
      JSON.stringify(
        {
          version: 1,
          hooks: {
            beforeSubmitPrompt: [{ command: 'echo user-cursor-hook' }],
            afterFileEdit: [{ command: 'npx biome check --write' }],
          },
        },
        null,
        2
      )
    );

    fs.mkdirSync(path.join(targetDir, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, '.codex', 'config.toml'),
      'model = "o3"\napproval_policy = "on-request"\n\n[mcp_servers.docs]\ncommand = "docs-mcp"\n'
    );
    fs.writeFileSync(
      path.join(targetDir, 'AGENTS.md'),
      '# Custom Agent Rules\n\nKeep PRs focused and well-tested.\n'
    );

    // Run installer twice to verify both non-destructive merge and idempotency
    runInstaller(['--ide', 'claude-code,cursor,codex', '--target-dir', targetDir]);
    runInstaller(['--ide', 'claude-code,cursor,codex', '--target-dir', targetDir]);

    // Verify Claude Code preservation
    const claudeMcp = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.mcp.json'), 'utf8')
    );
    expect(claudeMcp.customTopKey).toBe('keep-me');
    expect(claudeMcp.mcpServers.github.command).toBe('npx');
    expect(claudeMcp.mcpServers.memloom).toBeDefined();

    const claudeSettings = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.claude', 'settings.json'), 'utf8')
    );
    expect(claudeSettings.model).toBe('claude-sonnet-4-6');
    expect(claudeSettings.permissions.allow).toEqual(['Bash(git status)']);
    expect(claudeSettings.hooks.PreToolUse).toHaveLength(1);
    expect(claudeSettings.hooks.UserPromptSubmit).toHaveLength(2);
    expect(claudeSettings.hooks.UserPromptSubmit[0].hooks[0].command).toBe(
      'echo user-prompt-guard'
    );
    expect(claudeSettings.hooks.PreCompact).toHaveLength(1);
    expect(claudeSettings.hooks.Stop).toHaveLength(1);

    const claudeMd = fs.readFileSync(path.join(targetDir, 'CLAUDE.md'), 'utf8');
    expect(claudeMd).toContain('# My Custom Repo Instructions');
    expect(claudeMd.match(/<!-- memloom:start -->/g)).toHaveLength(1);

    // Verify Cursor preservation
    const cursorMcp = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.cursor', 'mcp.json'), 'utf8')
    );
    expect(cursorMcp.mcpServers.postgres.command).toBe('pg-mcp');
    expect(cursorMcp.mcpServers.memloom).toBeDefined();

    const cursorHooks = JSON.parse(
      fs.readFileSync(path.join(targetDir, '.cursor', 'hooks.json'), 'utf8')
    );
    expect(cursorHooks.hooks.beforeSubmitPrompt).toHaveLength(2);
    expect(cursorHooks.hooks.beforeSubmitPrompt[0].command).toBe(
      'echo user-cursor-hook'
    );
    expect(cursorHooks.hooks.afterFileEdit).toHaveLength(1);
    expect(cursorHooks.hooks.stop).toHaveLength(1);

    // Verify Codex preservation
    const codexToml = fs.readFileSync(
      path.join(targetDir, '.codex', 'config.toml'),
      'utf8'
    );
    expect(codexToml).toContain('model = "o3"');
    expect(codexToml).toContain('[mcp_servers.docs]');
    expect(codexToml.match(/# BEGIN MEMLOOM MCP/g)).toHaveLength(1);

    const agentsMd = fs.readFileSync(path.join(targetDir, 'AGENTS.md'), 'utf8');
    expect(agentsMd).toContain('# Custom Agent Rules');
    expect(agentsMd.match(/<!-- memloom:start -->/g)).toHaveLength(1);
  });

  it('executes installed Claude Code & Cursor prefetch hooks end-to-end against a real vault', async () => {
    const targetDir = createTempDir('memloom-hook-e2e-');
    const vaultDir = createTempDir('memloom-hook-vault-');

    const engine = new MemLoomEngine({ vaultPath: vaultDir });
    await engine.init();
    await engine.save({
      id: 'rule-hook-test-sqlite',
      title: 'Fix ERR_SQLITE_BUSY_SNAPSHOT with BEGIN IMMEDIATE',
      summary: 'Use BEGIN IMMEDIATE and PRAGMA busy_timeout = 5000.',
      content:
        'Always open SQLite WAL write transactions using `BEGIN IMMEDIATE` and `PRAGMA busy_timeout = 5000` to eliminate `ERR_SQLITE_BUSY_SNAPSHOT`.',
      type: 'postmortem',
      scope: 'global',
      tags: ['sqlite', 'wal'],
      keywords: ['sqlite', 'busy_timeout', 'wal'],
      anchors: ['ERR_SQLITE_BUSY_SNAPSHOT', 'BEGIN IMMEDIATE'],
      trustLevel: 'verified',
    });
    engine.close();

    runInstaller([
      '--ide',
      'claude-code,cursor',
      '--target-dir',
      targetDir,
      '--vault',
      vaultDir,
    ]);

    // Strip inherited MEMLOOM_VAULT / MEMLOOM_DIR so hooks read the vaultPath bound
    // into .memloom-runtime.json during installation.
    const cleanHookEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanHookEnv.MEMLOOM_VAULT;
    delete cleanHookEnv.MEMLOOM_DIR;

    // 1. Claude Code UserPromptSubmit hook injects additionalContext on relevant query
    const claudeHookPath = path.join(
      targetDir,
      '.claude',
      'memloom',
      'hooks',
      'user-prompt-submit.mjs'
    );
    const claudeOut = execFileSync(process.execPath, [claudeHookPath], {
      input: JSON.stringify({
        session_id: 'claude-sess-1',
        prompt: 'How do we fix ERR_SQLITE_BUSY_SNAPSHOT in SQLite WAL mode?',
        cwd: targetDir,
      }),
      encoding: 'utf8',
      env: cleanHookEnv,
    });
    const claudeRes = JSON.parse(claudeOut);
    expect(claudeRes.hookSpecificOutput?.hookEventName).toBe('UserPromptSubmit');
    expect(claudeRes.hookSpecificOutput?.additionalContext).toContain(
      '<memloom_prefetch'
    );
    expect(claudeRes.hookSpecificOutput?.additionalContext).toContain(
      'ERR_SQLITE_BUSY_SNAPSHOT'
    );

    // 1b. Explicit MEMLOOM_VAULT env var takes precedence over .memloom-runtime.json
    const overrideVaultDir = createTempDir('memloom-hook-override-vault-');
    const claudeOverrideOut = execFileSync(process.execPath, [claudeHookPath], {
      input: JSON.stringify({
        session_id: 'claude-sess-override',
        prompt: 'How do we fix ERR_SQLITE_BUSY_SNAPSHOT in SQLite WAL mode?',
        cwd: targetDir,
      }),
      encoding: 'utf8',
      env: { ...cleanHookEnv, MEMLOOM_VAULT: overrideVaultDir },
    });
    expect(JSON.parse(claudeOverrideOut)).toEqual({});

    // 2. Claude Code UserPromptSubmit abstains cleanly on chitchat
    const claudeChitchatOut = execFileSync(process.execPath, [claudeHookPath], {
      input: JSON.stringify({
        session_id: 'claude-sess-2',
        prompt: 'Hello, how are you doing today?',
        cwd: targetDir,
      }),
      encoding: 'utf8',
      env: cleanHookEnv,
    });
    expect(JSON.parse(claudeChitchatOut)).toEqual({});

    // 3. Cursor beforeSubmitPrompt hook returns lightweight { continue: true } (Cursor ignores additional_context on beforeSubmitPrompt),
    //    while Cursor sessionStart emits the compact <=150-token pointer mentioning memloom://ops-index + MCP tools.
    const cursorHookPath = path.join(
      targetDir,
      '.cursor',
      'memloom',
      'hooks',
      'before-submit-prompt.mjs'
    );
    const cursorOut = execFileSync(process.execPath, [cursorHookPath], {
      input: JSON.stringify({
        conversation_id: 'cursor-conv-1',
        prompt: 'How do we fix ERR_SQLITE_BUSY_SNAPSHOT in SQLite WAL mode?',
        workspace_roots: [targetDir],
      }),
      encoding: 'utf8',
      env: cleanHookEnv,
    });
    const cursorRes = JSON.parse(cursorOut);
    expect(cursorRes).toEqual({ continue: true });
    expect(cursorRes.additional_context).toBeUndefined();

    const cursorSessionStartPath = path.join(
      targetDir,
      '.cursor',
      'memloom',
      'hooks',
      'session-start.mjs'
    );
    const cursorSessionOut = execFileSync(
      process.execPath,
      [cursorSessionStartPath],
      {
        input: JSON.stringify({ conversation_id: 'cursor-conv-1' }),
        encoding: 'utf8',
        env: cleanHookEnv,
      }
    );
    const cursorSessionRes = JSON.parse(cursorSessionOut);
    expect(cursorSessionRes.continue).toBe(true);
    expect(cursorSessionRes.additional_context).toContain('memloom://ops-index');
    expect(cursorSessionRes.additional_context).toContain('memory_get');

    // 4. Claude Code Stop hook returns {} immediately when autoCapture is default-off
    const claudeStopPath = path.join(
      targetDir,
      '.claude',
      'memloom',
      'hooks',
      'stop-capture.mjs'
    );
    const stopOut = execFileSync(process.execPath, [claudeStopPath], {
      input: JSON.stringify({
        session_id: 'claude-sess-1',
        stop_hook_active: false,
      }),
      encoding: 'utf8',
      env: cleanHookEnv,
    });
    expect(JSON.parse(stopOut)).toEqual({});
  });
});
