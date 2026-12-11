'use strict';
// Exercises the exact ES5 SHA-256 implementation embedded in app.js, without copying it.
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var assert = require('assert');
var source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
var start = source.indexOf('  function sha256(buffer) {');
var end = source.indexOf('  function verifyShaImplementation()', start);
assert(start >= 0 && end > start, 'could not locate embedded SHA-256 implementation');
var sha256 = Function(source.slice(start, end) + '\nreturn sha256;')();
function asBuffer(bytes) { return (new Uint8Array(bytes)).buffer; }
assert.strictEqual(sha256(asBuffer([])), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
assert.strictEqual(sha256(asBuffer([97, 98, 99])), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
var binary = Buffer.from([0, 1, 127, 128, 254, 255]);
assert.strictEqual(sha256(asBuffer(binary)), crypto.createHash('sha256').update(binary).digest('hex'));
console.log('SHA-256: 3 vectors passed (empty, abc, binary ArrayBuffer).');
