// A cell of an input row. The CSV reader keeps a blank cell as "", so `r.rank ?? 16` gives "" (and Number("") is 0)
// where a left-out column or a JSON null gives 16. A blank cell is a value left out for that row: the first of the
// named columns that holds a value, else `dflt`.
export function cell(r, names, dflt) {
  for (const n of names) {
    const v = r[n];
    if (v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')) return v;
  }
  return dflt;
}
