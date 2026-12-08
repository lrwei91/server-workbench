'use strict';

const { Transform } = require('node:stream');
const STDERR_LIMIT = 8192;

/** Preserve the command's exit status without buffering a file behind an HTTP client. */
function relayCommandDownload(stream, res, { begin, fail }) {
  return new Promise((resolve) => {
    let settled = false, sent = false, drained = false, exitCode;
    let diagnosticSize = 0;
    const diagnostics = [];
    const headers = () => { if (!sent) { begin(); sent = true; } };
    const output = new Transform({ transform(chunk, _encoding, callback) {
      try { headers(); callback(null, chunk); } catch (error) { callback(error); }
    } });
    const stderr = (chunk) => {
      if (diagnosticSize >= STDERR_LIMIT) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const copy = Buffer.from(b.subarray(0, STDERR_LIMIT - diagnosticSize));
      diagnostics.push(copy);
      diagnosticSize += copy.length;
    };
    function cleanup() {
      stream.unpipe(output); output.unpipe(res);
      stream.off('close', close); stream.off('error', error);
      stream.stderr?.off('data', stderr);
      output.off('end', end); output.off('error', error);
      res.off('close', cancel); res.off('error', cancel);
    }
    function finish(success, reason) {
      if (settled) return;
      settled = true;
      cleanup();
      if (res.destroyed) {
        output.destroy();
        stream.destroy();
      } else if (success) {
        headers();
        res.end();
      } else if (sent || res.headersSent) {
        res.destroy();
      } else {
        fail(reason || Buffer.concat(diagnostics, diagnosticSize).toString('utf8').trim(), exitCode);
      }
      resolve();
    }
    function cancel() {
      if (settled) return;
      settled = true; cleanup();
      output.destroy(); stream.destroy(); resolve();
    }
    function error(failure) { finish(false, failure?.message); }
    function close(code) {
      exitCode = code;
      if (code !== 0) { finish(false); return; }
      if (drained) finish(true);
    }
    function end() {
      drained = true;
      if (exitCode === 0) finish(true);
    }
    if (res.destroyed) { cancel(); return; }
    stream.on('error', error); stream.once('close', close);
    stream.stderr?.on('data', stderr);
    res.once('close', cancel); res.once('error', cancel);
    output.once('end', end); output.on('error', error);
    output.pipe(res, { end: false });
    stream.pipe(output);
  });
}
module.exports = { relayCommandDownload };
