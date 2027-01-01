import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRuntime } from './prepare-ffmpeg.mjs';
import { inspectBinary, validateDependencies } from './validate-bundled-binary.mjs';

const APP_EXECUTABLES = ['LUTlab.exe', 'auto-apply-lut.exe'];
const ENGINE_NAMES = ['ffmpeg.exe', 'ffprobe.exe'];
const REQUIRED_RESOURCES = [
  'ffmpeg-manifest.json',
  'libraw-manifest.json',
  'licenses/GPL-3.0.txt',
  'licenses/libraw-0.21.4-LICENSE-CDDL.txt',
  'licenses/libraw-0.21.4-COPYRIGHT.txt',
  'licenses/LibRaw-SOURCE.txt',
];
// The Rust/C++ Tauri GUI executable links Windows desktop/COM OS DLLs beyond
// the headless FFmpeg subset plus the official MSVC LibRaw dynamic release CRT
// (build.rs: static_crt(false)). Bundled FFmpeg binaries remain strictly on
// validateDependencies without these allowances.
const APP_ALLOWED_EXTRA_DLLS = new Set([
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'msvcp140.dll',
  'msvcp140_1.dll',
  'msvcp140_2.dll',
  'combase.dll',
  'cryptnet.dll',
  'd2d1.dll',
  'dcomp.dll',
  'dwrite.dll',
  'gdiplus.dll',
  'mpr.dll',
  'mswsock.dll',
  'oleacc.dll',
  'uiautomationcore.dll',
  'urlmon.dll',
  'uxtheme.dll',
  'windowscodecs.dll',
  'wldap32.dll',
]);

async function assertContainedFile(rootDir, targetPath, label) {
  let resolved;
  try {
    resolved = await realpath(targetPath);
  } catch {
    throw new Error(`Missing required ${label}: ${targetPath}`);
  }
  const relative = path.relative(rootDir, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Bundled ${label} points outside the application: ${targetPath}`);
  }
  if (!(await stat(resolved)).isFile()) {
    throw new Error(`Required ${label} is not a regular file: ${targetPath}`);
  }
  return resolved;
}

async function resolveAppExecutable(applicationDir) {
  const matches = [];
  for (const name of APP_EXECUTABLES) {
    const candidate = path.join(applicationDir, name);
    try {
      if ((await stat(candidate)).isFile()) matches.push(candidate);
    } catch {
      // Check the next candidate name.
    }
  }
  if (matches.length === 0) {
    throw new Error(`Missing main Windows executable (${APP_EXECUTABLES.join(' or ')}) in ${applicationDir}`);
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous Windows executables in ${applicationDir}: ${matches.map((p) => path.basename(p)).join(', ')}`);
  }
  return matches[0];
}

async function resolveResourceRoot(applicationDir) {
  for (const candidate of [applicationDir, path.join(applicationDir, 'resources')]) {
    const engineDir = path.join(candidate, 'bin', 'windows', 'x86_64');
    try {
      if ((await stat(engineDir)).isDirectory()) {
        return { resourceRoot: candidate, engineDirectory: engineDir };
      }
    } catch {
      // Try next Tauri resource layout.
    }
  }
  throw new Error(`Missing bundled Windows x86_64 FFmpeg directory under ${applicationDir}`);
}

export function validateAppDependencies(info) {
  const filtered = {
    ...info,
    slices: info.slices.map((slice) => ({
      ...slice,
      dependencies: slice.dependencies.filter((dep) => !APP_ALLOWED_EXTRA_DLLS.has(dep.toLowerCase())),
    })),
  };
  validateDependencies(filtered);
}

export function windowsSystemPath(env = process.env) {
  const root = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
  return `${path.win32.join(root, 'System32')};${root}`;
}

export async function verifyWindowsBundle(
  bundleDir,
  {
    platform = process.platform,
    arch = process.arch,
    runRuntime = verifyRuntime,
    env = process.env,
    log = console.log,
  } = {},
) {
  if (platform !== 'win32') throw new Error('The Windows release must be verified on Windows.');
  if (arch !== 'x64') throw new Error(`Unsupported Windows host architecture: ${arch}`);

  const application = await realpath(path.resolve(bundleDir));
  if (!(await stat(application)).isDirectory()) {
    throw new Error('The Windows application path must be an installed or extracted directory.');
  }

  const executable = await resolveAppExecutable(application);
  const { resourceRoot, engineDirectory } = await resolveResourceRoot(application);
  const engines = ENGINE_NAMES.map((name) => path.join(engineDirectory, name));

  log(`[verify-windows-release] Application: ${application}`);
  const appPath = await assertContainedFile(application, executable, 'executable');
  const appInfo = inspectBinary(await readFile(appPath));
  if (appInfo.platform !== 'win32' || !appInfo.slices.some((slice) => slice.arch === 'x86_64')) {
    throw new Error(`Expected a Windows x86_64 PE32+ executable: ${executable}`);
  }
  validateAppDependencies(appInfo);
  log(`[verify-windows-release] ${path.relative(application, executable)}: x86_64 PE32+; ${appInfo.slices[0].dependencies.length} allowed dependencies.`);

  for (const binary of engines) {
    const resolved = await assertContainedFile(application, binary, 'engine executable');
    const info = inspectBinary(await readFile(resolved));
    if (info.platform !== 'win32' || !info.slices.some((slice) => slice.arch === 'x86_64')) {
      throw new Error(`Expected a Windows x86_64 PE32+ executable: ${binary}`);
    }
    validateDependencies(info);
    log(`[verify-windows-release] ${path.relative(application, binary)}: x86_64 PE32+; ${info.slices[0].dependencies.length} system DLLs; no external libraries.`);
  }

  for (const resource of REQUIRED_RESOURCES) {
    await assertContainedFile(application, path.join(resourceRoot, resource), `resource (${resource})`);
  }
  log(`[verify-windows-release] Verified ${REQUIRED_RESOURCES.length} bundled manifests and license notices.`);

  // Narrow process.env while running the bundled engines so neither user PATH
  // nor FFMPEG_*/FFPROBE_* overrides can mask a broken standalone bundle.
  const previousEnvironment = { ...env };
  const systemPath = windowsSystemPath(previousEnvironment);
  try {
    for (const key of Object.keys(env)) {
      if (/^(?:DYLD_|LD_|FFMPEG(?:_|$)|FFPROBE(?:_|$)|FFPLAY(?:_|$))/i.test(key)) {
        delete env[key];
      }
    }
    // Keep case-insensitive Windows PATH keys consistent.
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'PATH') delete env[key];
    }
    env.PATH = systemPath;
    log(`[verify-windows-release] Runtime PATH=${systemPath}; FFmpeg overrides removed.`);
    await runRuntime(engineDirectory, ENGINE_NAMES);
    log('[verify-windows-release] PASS: bundled engines encode H.264 / HEVC / ProRes with audio, decode the HEIF primary grid, and pass preview/cache checks using only system dependencies.');
  } finally {
    for (const key of Object.keys(env)) {
      if (!(key in previousEnvironment)) delete env[key];
    }
    Object.assign(env, previousEnvironment);
  }
}

export async function main(args = process.argv.slice(2)) {
  if (args.length !== 1) {
    throw new Error('Usage: node scripts/verify-windows-release.mjs <path-to-installed-LUTlab-dir>');
  }
  await verifyWindowsBundle(args[0]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[verify-windows-release] FAILED: ${error.message}`);
    process.exitCode = 1;
  });
}
