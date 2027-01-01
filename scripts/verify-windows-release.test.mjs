import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { verifyWindowsBundle, windowsSystemPath } from './verify-windows-release.mjs';

function pe(dependencies = ['KERNEL32.dll']) {
  const buffer = Buffer.alloc(4096);
  buffer.write('MZ');
  buffer.writeUInt32LE(128, 0x3c);
  buffer.write('PE\0\0', 128);
  buffer.writeUInt16LE(0x8664, 132);
  buffer.writeUInt16LE(1, 134);
  buffer.writeUInt16LE(240, 148);
  buffer.writeUInt16LE(2, 150);
  const optional = 152;
  buffer.writeUInt16LE(0x20b, optional);
  buffer.writeUInt32LE(16, optional + 108);
  const tableSize = (dependencies.length + 1) * 20;
  buffer.writeUInt32LE(0x1000, optional + 120);
  buffer.writeUInt32LE(tableSize, optional + 124);
  const section = optional + 240;
  buffer.writeUInt32LE(0x1000, section + 12);
  buffer.writeUInt32LE(2048, section + 16);
  buffer.writeUInt32LE(512, section + 20);
  let nameRva = 0x1200;
  let nameOffset = 512 + 0x200;
  dependencies.forEach((name, index) => {
    buffer.writeUInt32LE(nameRva, 512 + index * 20 + 12);
    buffer.write(name, nameOffset);
    const step = Buffer.byteLength(name) + 1;
    nameRva += step;
    nameOffset += step;
  });
  return buffer;
}

async function createBundle({
  appName = 'LUTlab.exe',
  appDeps = ['KERNEL32.dll', 'VCRUNTIME140.dll', 'MSVCP140.dll'],
  ffmpegDeps = ['KERNEL32.dll', 'WS2_32.dll'],
  ffprobeDeps = ['KERNEL32.dll'],
  nestedResources = false,
  omitLicense = false,
} = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lutlab-win-verify-'));
  const resourceRoot = nestedResources ? path.join(dir, 'resources') : dir;
  const engineDir = path.join(resourceRoot, 'bin', 'windows', 'x86_64');
  const licenseDir = path.join(resourceRoot, 'licenses');
  await mkdir(engineDir, { recursive: true });
  await mkdir(licenseDir, { recursive: true });
  await writeFile(path.join(dir, appName), pe(appDeps));
  await writeFile(path.join(engineDir, 'ffmpeg.exe'), pe(ffmpegDeps));
  await writeFile(path.join(engineDir, 'ffprobe.exe'), pe(ffprobeDeps));
  await writeFile(path.join(resourceRoot, 'ffmpeg-manifest.json'), '{}');
  await writeFile(path.join(resourceRoot, 'libraw-manifest.json'), '{}');
  if (!omitLicense) {
    await writeFile(path.join(licenseDir, 'GPL-3.0.txt'), 'GPL');
  }
  await writeFile(path.join(licenseDir, 'libraw-0.21.4-LICENSE-CDDL.txt'), 'CDDL');
  await writeFile(path.join(licenseDir, 'libraw-0.21.4-COPYRIGHT.txt'), 'COPYRIGHT');
  await writeFile(path.join(licenseDir, 'LibRaw-SOURCE.txt'), 'SOURCE');
  return dir;
}

test('verifyWindowsBundle validates installed bundle, cleans env, and restores env after runtime check', async () => {
  const bundle = await createBundle();
  try {
    const fakeEnv = {
      SystemRoot: 'C:\\Windows',
      Path: 'C:\\custom\\ffmpeg;C:\\Windows\\System32',
      FFMPEG_PATH: 'C:\\custom\\ffmpeg.exe',
      FFPROBE_PATH: 'C:\\custom\\ffprobe.exe',
      KEEP_ME: '1',
    };
    let observed = null;
    await verifyWindowsBundle(bundle, {
      platform: 'win32',
      arch: 'x64',
      env: fakeEnv,
      log: () => {},
      runRuntime: async (engineDir, names) => {
        observed = { engineDir, names, env: { ...fakeEnv } };
      },
    });
    assert.deepEqual(observed.names, ['ffmpeg.exe', 'ffprobe.exe']);
    assert.equal(observed.engineDir, path.join(bundle, 'bin', 'windows', 'x86_64'));
    assert.equal(observed.env.PATH, windowsSystemPath({ SystemRoot: 'C:\\Windows' }));
    assert.equal(observed.env.Path, undefined);
    assert.equal(observed.env.FFMPEG_PATH, undefined);
    assert.equal(observed.env.FFPROBE_PATH, undefined);
    assert.equal(observed.env.KEEP_ME, '1');
    // Caller env must be restored cleanly afterwards.
    assert.equal(fakeEnv.FFMPEG_PATH, 'C:\\custom\\ffmpeg.exe');
    assert.equal(fakeEnv.Path, 'C:\\custom\\ffmpeg;C:\\Windows\\System32');
  } finally {
    await rm(bundle, { recursive: true, force: true });
  }
});

test('verifyWindowsBundle supports nested resources layout and restores env on runtime failure', async () => {
  const bundle = await createBundle({ appName: 'auto-apply-lut.exe', nestedResources: true });
  try {
    const fakeEnv = { SystemRoot: 'C:\\Windows', FFMPEG_PATH: 'C:\\bad.exe' };
    await assert.rejects(
      () =>
        verifyWindowsBundle(bundle, {
          platform: 'win32',
          arch: 'x64',
          env: fakeEnv,
          log: () => {},
          runRuntime: async () => {
            throw new Error('simulated runtime failure');
          },
        }),
      /simulated runtime failure/,
    );
    assert.equal(fakeEnv.FFMPEG_PATH, 'C:\\bad.exe');
  } finally {
    await rm(bundle, { recursive: true, force: true });
  }
});

test('verifyWindowsBundle rejects non-system DLLs in FFmpeg and unexpected DLLs in app binary', async () => {
  const badEngine = await createBundle({ ffmpegDeps: ['KERNEL32.dll', 'VCRUNTIME140.dll'] });
  const badApp = await createBundle({ appDeps: ['KERNEL32.dll', 'libraw.dll'] });
  try {
    await assert.rejects(
      () => verifyWindowsBundle(badEngine, { platform: 'win32', arch: 'x64', log: () => {}, runRuntime: async () => {} }),
      /Non-system dependency/,
    );
    await assert.rejects(
      () => verifyWindowsBundle(badApp, { platform: 'win32', arch: 'x64', log: () => {}, runRuntime: async () => {} }),
      /Non-system dependency/,
    );
  } finally {
    await rm(badEngine, { recursive: true, force: true });
    await rm(badApp, { recursive: true, force: true });
  }
});

test('verifyWindowsBundle rejects missing license notices, symlink escapes, and wrong host platform', async () => {
  const missingLicense = await createBundle({ omitLicense: true });
  const escapeBundle = await createBundle();
  const outside = await mkdtemp(path.join(os.tmpdir(), 'lutlab-win-outside-'));
  try {
    await assert.rejects(
      () => verifyWindowsBundle(missingLicense, { platform: 'win32', arch: 'x64', log: () => {}, runRuntime: async () => {} }),
      /Missing required resource/,
    );
    await assert.rejects(
      () => verifyWindowsBundle(escapeBundle, { platform: 'linux', arch: 'x64', log: () => {}, runRuntime: async () => {} }),
      /must be verified on Windows/,
    );
    const escapedFile = path.join(outside, 'ffmpeg.exe');
    await writeFile(escapedFile, pe(['KERNEL32.dll']));
    const targetEngine = path.join(escapeBundle, 'bin', 'windows', 'x86_64', 'ffmpeg.exe');
    await rm(targetEngine);
    await symlink(escapedFile, targetEngine);
    await assert.rejects(
      () => verifyWindowsBundle(escapeBundle, { platform: 'win32', arch: 'x64', log: () => {}, runRuntime: async () => {} }),
      /points outside the application/,
    );
  } finally {
    await rm(missingLicense, { recursive: true, force: true });
    await rm(escapeBundle, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
