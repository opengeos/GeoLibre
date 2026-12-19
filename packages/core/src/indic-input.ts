// These nine Unicode blocks share the ISCII layout for letters, signs and digits.
export function normalizeIndicDigits(text: string): string {
  return text.replace(/[०-९০-৯੦-੯૦-૯୦-୯௦-௯౦-౯೦-೯൦-൯]/g, (c) =>
    String((c.charCodeAt(0) & 127) - 102),
  );
}

const consonants =
  "k kh g gh ng ch chh j jh ny t th d dh n t th d dh n n p ph b bh m y r r l l zh v sh sh s h".split(
    " ",
  );
const vowels = "a a i i u u ri li e e e ai o o o au".split(" ");
const nukta: Record<number, string> = {
  21: "q",
  22: "kh",
  23: "gh",
  28: "z",
  33: "r",
  34: "rh",
  43: "f",
  47: "y",
};
const special: Record<string, string> = {
  ৰ: "r",
  ৱ: "w",
  ൻ: "n",
  ർ: "r",
  ൽ: "l",
  ൾ: "l",
  ൺ: "n",
};

export function transliterateIndic(input: string): string {
  const text = normalizeIndicDigits(input)
    .normalize("NFC")
    .replace(/[\u200c\u200d]/g, "");
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x900 || code >= 0xd80) {
      out += text[i];
      continue;
    }
    const block = code & ~127;
    const offset = code - block;
    const next = () => text.charCodeAt(i + 1) - block;
    if ((offset >= 21 && offset <= 57) || "ৰৱ".includes(text[i])) {
      let letter = special[text[i]] ?? consonants[offset - 21];
      if (next() === 60) {
        letter = nukta[offset] ?? letter;
        i++;
      }
      out += letter;
      const sign = next();
      if (sign === 77)
        i++; // halant
      else if (sign >= 62 && sign <= 76) {
        out += vowels[sign - 61];
        i++;
      } else if (
        sign === 1 ||
        sign === 2 ||
        sign === 3 ||
        (sign >= 21 && sign <= 57) ||
        block >= 0xb80
      )
        out += "a";
    } else if (offset >= 5 && offset <= 20) out += vowels[offset - 5];
    else if (offset === 1 || offset === 2 || text[i] === "ੰ" || text[i] === "ਂ")
      out +=
        (next() >= 21 && next() <= 25) || text[i] === "ং"
          ? "ng"
          : next() >= 42 && next() <= 46
            ? "m"
            : "n";
    else if (offset === 3) out += "h";
    else out += special[text[i]] ?? " ";
  }
  return out;
}

export function normalizeIndianPin(text: string): string | null {
  return (
    normalizeIndicDigits(text)
      .trim()
      .match(/^(?:pin(?:\s*code)?\s*[:-]?\s*)?([1-9]\d{2})[ -]?(\d{3})$/i)
      ?.slice(1)
      .join("") ?? null
  );
}
