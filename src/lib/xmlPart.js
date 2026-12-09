"use strict";

// The text of one XML part of an uploaded Office or OpenDocument file (pptx,
// odt, odp), decoded the way the XML parser in haxcms-php (libxml) reads it,
// so both backends see the same characters: a UTF-16 part is read as UTF-16,
// not as bytes of UTF-8.
//
// Security (SEC-DOS, SEC-UPLOAD): these parts never carry a DTD. A part is
// refused when its decoded text declares a DOCTYPE or ENTITY, whatever
// encoding it was written in; htmlparser2 never expands DTD entities, and
// this keeps the answer the same as haxcms-php SafeXml, which refuses the
// DOCTYPE in any encoding.

/**
 * @param {Uint8Array|Buffer} bytes  the part as stored in the zip
 * @returns {string}
 */
function xmlPartText(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const b0 = buf[0];
  const b1 = buf[1];
  // byte order marks
  if (b0 === 0xff && b1 === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  if (b0 === 0xfe && b1 === 0xff) {
    return swapBytes(buf.subarray(2)).toString("utf16le");
  }
  if (b0 === 0xef && b1 === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString("utf8");
  }
  // no mark: "<" followed or preceded by a zero byte is UTF-16 (XML 1.0 F.1)
  if (b0 === 0x3c && b1 === 0x00) {
    return buf.toString("utf16le");
  }
  if (b0 === 0x00 && b1 === 0x3c) {
    return swapBytes(buf).toString("utf16le");
  }
  return buf.toString("utf8");
}

function swapBytes(buf) {
  const even = buf.length - (buf.length % 2);
  const out = Buffer.alloc(even);
  for (let i = 0; i < even; i += 2) {
    out[i] = buf[i + 1];
    out[i + 1] = buf[i];
  }
  return out;
}

/** True when the text declares a DOCTYPE or ENTITY. */
function declaresDoctypeOrEntity(text) {
  return /<!DOCTYPE|<!ENTITY/i.test(String(text));
}

module.exports = { xmlPartText, declaresDoctypeOrEntity };
