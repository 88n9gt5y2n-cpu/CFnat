import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const DIST_DIR = path.join(ROOT, 'dist');
const OUT_DIR = path.join(ROOT, 'out');
const EMBEDDED_FILE = path.join(ROOT, 'server', 'embedded_assets.ts');

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function getMime(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_MAP[ext] ?? 'application/octet-stream';
}

function collectFiles(dir, base = '') {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = `${base}/${entry.name}`;
    if (entry.isDirectory()) {
      Object.assign(out, collectFiles(full, rel));
    } else if (entry.isFile()) {
      out[rel] = {
        mime: getMime(full),
        base64: fs.readFileSync(full).toString('base64'),
      };
    }
  }
  return out;
}

function run(cmd, args) {
  execFileSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
}

if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  run('npm', ['run', 'build']);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const originalEmbedded = fs.readFileSync(EMBEDDED_FILE, 'utf-8');
const assets = collectFiles(DIST_DIR);

try {
  const generated = `export interface EmbeddedAsset {\n  mime: string;\n  base64: string;\n}\n\nexport const EMBEDDED_ASSETS: Record<string, EmbeddedAsset> = ${JSON.stringify(assets)};\n`;
  fs.writeFileSync(EMBEDDED_FILE, generated, 'utf-8');

  const bundlePath = path.join(OUT_DIR, 'cfnat-bundle.cjs');
  run('npx', [
    'esbuild',
    'server.ts',
    '--bundle',
    '--platform=node',
    '--target=node22',
    '--format=cjs',
    '--external:vite',
    `--outfile=${bundlePath}`,
  ]);

  const blobPath = path.join(OUT_DIR, 'sea-prep.blob');
  const seaConfigPath = path.join(OUT_DIR, 'sea-config.json');
  fs.writeFileSync(
    seaConfigPath,
    JSON.stringify(
      {
        main: bundlePath,
        output: blobPath,
        disableExperimentalSEAWarning: true,
        useCodeCache: false,
      },
      null,
      2,
    ),
    'utf-8',
  );

  run(process.execPath, ['--experimental-sea-config', seaConfigPath]);

  const exeName = process.platform === 'win32' ? 'CFnat.exe' : 'CFnat';
  const exePath = path.join(OUT_DIR, exeName);
  if (fs.existsSync(exePath)) {
    fs.unlinkSync(exePath);
  }
  fs.copyFileSync(process.execPath, exePath);

  if (process.platform === 'win32') {
    try {
      execFileSync('signtool', ['remove', '/s', exePath], {
        stdio: 'ignore',
        shell: true,
      });
    } catch {
      // signtool optional; ignore if not in PATH
    }
  }

  run('npx', [
    '--yes',
    'postject',
    exePath,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ]);

  console.log(`Built standalone binary: ${exePath}`);
} finally {
  fs.writeFileSync(EMBEDDED_FILE, originalEmbedded, 'utf-8');
}
