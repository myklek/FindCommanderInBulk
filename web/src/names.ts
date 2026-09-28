// Card-name normalization. Must stay in sync with crawler/fcib/names.py.

const CHAR_MAP: Record<string, string> = {
  'æ': 'ae', 'Æ': 'ae', 'œ': 'oe', 'Œ': 'oe',
  '’': "'", '‘': "'", '“': '"', '”': '"', '–': '-', '—': '-',
}

export function norm(name: string): string {
  return name
    .replace(/[æÆœŒ‘’“”–—]/g, (c) => CHAR_MAP[c])
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replaceAll(' / ', ' // ')
}
