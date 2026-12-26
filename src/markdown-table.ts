// Split a GFM table row into trimmed cells. Strips the optional outer
// pipes and honors escaped pipes (\|) inside cells.
export const splitTableRow = (line: string): string[] => {
  const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i++;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
};

// A GFM separator row: every cell is made of dashes with optional
// leading/trailing alignment colons (---, :---, ---:, :---:), at least
// one dash per cell, and at least one cell.
export const tableSeparatorWidth = (line: string): number => {
  const cells = splitTableRow(line);
  return cells.every((c) => /^:?-+:?$/.test(c)) ? cells.length : 0;
};
