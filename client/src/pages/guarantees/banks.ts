/**
 * The three issuance banks on the BG register. Short code + full caption so the Add BG
 * dropdown and the Bank filter stay distinct (IOB / UBI / HDFC no longer look alike when truncated).
 */
export const BG_BANKS = [
  { code: "HDFC", name: "HDFC Bank Limited" },
  { code: "IOB", name: "Indian Overseas Bank" },
  { code: "UBI", name: "Union Bank of India" },
] as const;

export type BgBankName = (typeof BG_BANKS)[number]["name"];

/** Label shown in selects: short code + full bank name. */
export const bankOptionLabel = (name: string) => {
  const known = BG_BANKS.find((bank) => bank.name === name || bank.code === name);
  if (known) return `${known.code} — ${known.name}`;
  return name;
};

/** Canonical full name when the value is a known code or name; otherwise the trimmed text. */
export const canonicalBank = (value: string) => {
  const text = value.trim();
  if (!text) return "";
  const known = BG_BANKS.find((bank) => bank.name === text || bank.code.toLowerCase() === text.toLowerCase() || bank.name.toLowerCase() === text.toLowerCase());
  return known?.name ?? text;
};

/** Options for a bank `<select>`: the three known banks, plus any extra already on a row. */
export function bankSelectOptions(extra: string[] = []) {
  const names = new Set<string>(BG_BANKS.map((bank) => bank.name));
  for (const name of extra) {
    const canon = canonicalBank(name);
    if (canon) names.add(canon);
  }
  return [...names].sort((a, b) => a.localeCompare(b)).map((name) => ({ value: name, label: bankOptionLabel(name) }));
}
