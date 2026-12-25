#!/usr/bin/env node
/**
 * Builds MemLoom's unified single-file frontend bundle (`dist/mcp/app.html`).
 *
 * Powers both the native Antigravity MCP App (`ui://memloom/app.html`) and the
 * standalone HTTP Web Console (`src/server/ui.ts`) from a single modular codebase.
 *
 * Bundles `src/mcp-app/main.ts` (fallback: `src/mcp-app/client.ts`) with esbuild
 * (browser IIFE, minified), inlines `src/mcp-app/styles.css` and the JS bundle
 * into `src/mcp-app/template.html`, and enforces the <750 KB size budget.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const APP_SRC_DIR = path.join(ROOT_DIR, 'src', 'mcp-app');
const MAIN_ENTRY = path.join(APP_SRC_DIR, 'main.ts');
const LEGACY_CLIENT_ENTRY = path.join(APP_SRC_DIR, 'client.ts');
const STYLES_PATH = path.join(APP_SRC_DIR, 'styles.css');
const TEMPLATE_PATH = path.join(APP_SRC_DIR, 'template.html');
const OUT_FILE = path.join(ROOT_DIR, 'dist', 'mcp', 'app.html');
const MAX_BUNDLE_BYTES = 750 * 1024;

const strictMode = process.argv.includes('--strict');

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function escapeInlineScript(js) {
  return js.replace(/<\/script/gi, '<\\/script');
}

function escapeInlineStyle(css) {
  return css.replace(/<\/style/gi, '<\\/style');
}

async function resolveEntryPoint() {
  if (await exists(MAIN_ENTRY)) return MAIN_ENTRY;
  if (await exists(LEGACY_CLIENT_ENTRY)) return LEGACY_CLIENT_ENTRY;
  return null;
}

const pruneUnusedZodLocalesPlugin = {
  name: 'prune-unused-zod-locales',
  setup(build) {
    build.onLoad({ filter: /zod[\\/]v4[\\/]locales[\\/][^\\/]+\.js$/ }, (args) => {
      const base = path.basename(args.path);
      if (base === 'en.js' || base === 'index.js') return null;
      return {
        contents: 'export default function(){return{localeError:()=>"Invalid input"}};',
        loader: 'js',
      };
    });
  },
};

async function buildMcpApp() {
  const entryPoint = await resolveEntryPoint();
  if (!entryPoint) {
    const msg = `[build:app] ${path.relative(ROOT_DIR, MAIN_ENTRY)} not found yet; skipping unified UI bundle.`;
    if (strictMode) {
      throw new Error(msg);
    }
    console.warn(msg);
    return;
  }

  const [hasTemplate, hasStyles] = await Promise.all([
    exists(TEMPLATE_PATH),
    exists(STYLES_PATH),
  ]);

  if (!hasTemplate) {
    throw new Error(
      `[build:app] Missing required template: ${path.relative(ROOT_DIR, TEMPLATE_PATH)}`
    );
  }

  const [templateHtml, rawCss, bundleResult] = await Promise.all([
    fs.readFile(TEMPLATE_PATH, 'utf8'),
    hasStyles ? fs.readFile(STYLES_PATH, 'utf8') : Promise.resolve(''),
    esbuild.build({
      entryPoints: [entryPoint],
      bundle: true,
      format: 'iife',
      platform: 'browser',
      target: ['es2022', 'chrome114', 'safari16', 'firefox115'],
      minify: true,
      charset: 'utf8',
      sourcemap: false,
      legalComments: 'none',
      plugins: [pruneUnusedZodLocalesPlugin],
      write: false,
      define: {
        'process.env.NODE_ENV': '"production"',
      },
    }),
  ]);

  const output = bundleResult.outputFiles?.[0];
  if (!output) {
    throw new Error('[build:app] esbuild produced no output bundle.');
  }

  // Minify CSS cleanly via esbuild transform as well
  let minifiedCss = rawCss;
  if (rawCss.trim()) {
    const cssTransform = await esbuild.transform(rawCss, {
      loader: 'css',
      minify: true,
      target: ['chrome114', 'safari16', 'firefox115'],
    });
    minifiedCss = cssTransform.code.trim();
  }

  const safeCss = escapeInlineStyle(minifiedCss);
  const safeJs = escapeInlineScript(output.text.trim());

  let html = templateHtml;

  if (html.includes('<!-- __MEMLOOM_APP_CSS__ -->')) {
    html = html.replace(
      '<!-- __MEMLOOM_APP_CSS__ -->',
      () => `<style>${safeCss}</style>`
    );
  } else if (html.includes('/* __MEMLOOM_APP_CSS__ */')) {
    html = html.replace('/* __MEMLOOM_APP_CSS__ */', () => safeCss);
  } else if (safeCss) {
    html = html.replace('</head>', () => `<style>${safeCss}</style>\n</head>`);
  }

  if (html.includes('<!-- __MEMLOOM_APP_JS__ -->')) {
    html = html.replace(
      '<!-- __MEMLOOM_APP_JS__ -->',
      () => `<script>${safeJs}</script>`
    );
  } else if (html.includes('/* __MEMLOOM_APP_JS__ */')) {
    html = html.replace('/* __MEMLOOM_APP_JS__ */', () => safeJs);
  } else {
    html = html.replace('</body>', () => `<script>${safeJs}</script>\n</body>`);
  }

  const byteLength = Buffer.byteLength(html, 'utf8');
  if (byteLength >= MAX_BUNDLE_BYTES) {
    throw new Error(
      `[build:app] Bundle dist/mcp/app.html is ${(byteLength / 1024).toFixed(1)} KB, exceeding the 750 KB limit.`
    );
  }

  await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
  const tmpFile = `${OUT_FILE}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmpFile, html, 'utf8');
    await fs.rename(tmpFile, OUT_FILE);
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => undefined);
    throw err;
  }

  console.log(
    `[build:app] Built ${path.relative(ROOT_DIR, OUT_FILE)} from ${path.relative(ROOT_DIR, entryPoint)} (${(byteLength / 1024).toFixed(1)} KB)`
  );
}

buildMcpApp().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
