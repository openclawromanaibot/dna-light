'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_L2_BYTES = 1_000_000;
const MAX_INSTRUCTION_CHARS = 2_000;

const readTarget = target => {
  const info = fs.lstatSync(target);

  if (!info.isFile() || info.isSymbolicLink() || info.size > MAX_L2_BYTES) {
    throw new Error('unsafe-l2-target');
  }

  const realPath = fs.realpathSync(target);
  if (realPath !== target) throw new Error('redirected-l2-target');

  const descriptor = fs.openSync(
    target,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
  );

  try {
    const opened = fs.fstatSync(descriptor);
    if (
      !opened.isFile() ||
      opened.dev !== info.dev ||
      opened.ino !== info.ino ||
      opened.size !== info.size
    ) {
      throw new Error('l2-target-changed');
    }

    const bytes = fs.readFileSync(descriptor);
    if (bytes.length !== opened.size) throw new Error('incomplete-l2-read');

    return { bytes, mode: opened.mode & 0o777 };
  } finally {
    fs.closeSync(descriptor);
  }
};

const atomicWrite = (target, bytes, mode) => {
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;

  try {
    const descriptor = fs.openSync(temporary, 'wx', mode);
    try {
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }

    fs.renameSync(temporary, target);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // The rename already consumed the temporary file.
    }
  }
};

const appendL2Instruction = ({ root, relativePath, instruction }) => {
  if (
    typeof root !== 'string' ||
    !path.isAbsolute(root) ||
    typeof relativePath !== 'string' ||
    path.isAbsolute(relativePath) ||
    relativePath.includes('\\') ||
    relativePath.split('/').some(part => !part || part === '.' || part === '..') ||
    !/^skills\/[a-z0-9][a-z0-9-]{0,63}\/SKILL\.md$/.test(relativePath) ||
    typeof instruction !== 'string' ||
    !instruction.trim() ||
    instruction.length > MAX_INSTRUCTION_CHARS
  ) {
    return { ok: false, reason: 'invalid-activation-request' };
  }

  try {
    const canonicalRoot = fs.realpathSync(root);
    if (canonicalRoot !== root) return { ok: false, reason: 'unsafe-l2-root' };

    const target = path.resolve(root, relativePath);
    if (!target.startsWith(root + path.sep)) {
      return { ok: false, reason: 'l2-target-outside-root' };
    }

    const original = readTarget(target);
    const currentText = original.bytes.toString('utf8');
    const normalized = instruction.trim();

    if (currentText.includes(normalized)) {
      return { ok: true, status: 'already-present' };
    }

    const nextBytes = Buffer.from(
      currentText.replace(/\s*$/, '') + '\n\n' + normalized + '\n',
      'utf8',
    );

    if (nextBytes.length > MAX_L2_BYTES) {
      return { ok: false, reason: 'l2-file-too-large' };
    }

    const backup = target + '.bak';
    try {
      const backupInfo = fs.lstatSync(backup);
      if (backupInfo.isSymbolicLink() || !backupInfo.isFile()) {
        return { ok: false, reason: 'unsafe-backup-target' };
      }
      atomicWrite(backup, original.bytes, 0o600);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const descriptor = fs.openSync(backup, 'wx', 0o600);
      try {
        fs.writeFileSync(descriptor, original.bytes);
        fs.fsyncSync(descriptor);
      } finally {
        fs.closeSync(descriptor);
      }
    }

    try {
      atomicWrite(target, nextBytes, original.mode);
      const installed = readTarget(target).bytes;
      if (!installed.equals(nextBytes)) throw new Error('l2-readback-mismatch');
      return { ok: true, status: 'appended' };
    } catch {
      try {
        atomicWrite(target, original.bytes, original.mode);
        const restored = readTarget(target).bytes;
        return restored.equals(original.bytes)
          ? { ok: false, reason: 'activation-failed', rollback: 'succeeded' }
          : { ok: false, reason: 'activation-failed', rollback: 'failed' };
      } catch {
        return { ok: false, reason: 'activation-failed', rollback: 'failed' };
      }
    }
  } catch {
    return { ok: false, reason: 'l2-activation-preflight-failed' };
  }
};

module.exports = { appendL2Instruction };
