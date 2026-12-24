// The text of a Word file. A .docx is a ZIP archive; its words are in word/document.xml
const zlib = require('node:zlib');

const MAX_XML = 20 * 1024 * 1024;

function unzip(bytes, wanted) {
  const end = bytes.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error('not a zip file');
  let at = bytes.readUInt32LE(end + 16);
  for (let i = bytes.readUInt16LE(end + 10); i > 0; i--) {
    const [method, size, nameLength, extra, comment, header] = [bytes.readUInt16LE(at + 10), bytes.readUInt32LE(at + 20), bytes.readUInt16LE(at + 28), bytes.readUInt16LE(at + 30), bytes.readUInt16LE(at + 32), bytes.readUInt32LE(at + 42)];
    if (bytes.toString('utf8', at + 46, at + 46 + nameLength) === wanted) {
      const start = header + 30 + bytes.readUInt16LE(header + 26) + bytes.readUInt16LE(header + 28);
      const data = bytes.subarray(start, start + size);
      return method === 0 ? data : zlib.inflateRawSync(data, { maxOutputLength: MAX_XML });
    }
    at += 46 + nameLength + extra + comment;
  }
  throw new Error(`no ${wanted} in the file`);
}

const ENTITIES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&amp;': '&' };

function docxText(bytes) {
  return unzip(bytes, 'word/document.xml').toString()
    .replace(/<w:tab\/>|<\/w:tc>/g, '\t').replace(/<w:br\/>|<\/w:p>/g, '\n')
    .replace(/<[^>]*>/g, '').replace(/&(lt|gt|quot|apos|amp);/g, (e) => ENTITIES[e]).trim();
}

module.exports = { docxText };
