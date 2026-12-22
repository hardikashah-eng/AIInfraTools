// Reads the JSON files the CLIs take (--input, --sites, --rules, --known, a .json --config) the way a person saved them.
// Windows PowerShell 5.1 writes UTF-8 with a byte order mark (Out-File, Set-Content and Export-* with -Encoding UTF8),
// and so does Notepad's "UTF-8 with BOM". RFC 8259 section 8.1 lets a JSON parser ignore a leading BOM, but JSON.parse
// (ECMA-262 section 25.5.1) does not: it fails with "Unexpected token". Sources: RFC 8259; ECMA-262; Microsoft's
// about_Character_Encoding (PowerShell 5.1 -Encoding UTF8 is "UTF-8 with BOM"). UTF-16 files are not decoded here.
import { readFileSync } from 'node:fs';

// Drops one leading U+FEFF. Anything else, a BOM in the middle included, is left for the parser to judge.
export const stripBom = text => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

// Reads a UTF-8 text file without its BOM.
export const readText = file => stripBom(readFileSync(file, 'utf8'));

// Reads and parses a JSON file. A parse error names the file, since one command can take several.
export function readJson(file) {
  const text = readText(file);
  try { return JSON.parse(text); } catch (e) { throw new Error(`${file}: ${e.message}`); }
}
