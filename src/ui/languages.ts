/**
 * Languages for Studio's language pickers (ui/LanguageSelect.tsx): BCP 47 tags, their names in
 * the interface's language and in their own, and the common list offered first. Any other valid
 * tag can be typed. No browser needed, so it is tested directly.
 */
import type { SelectOption } from "./listbox";

/** The languages offered before any search: the most used on the web, and a few regional forms. */
export const COMMON_LANGUAGES = [
  "af", "am", "ar", "bg", "bn", "ca", "cs", "cy", "da", "de", "el", "en", "en-GB", "en-US", "es", "es-419", "es-MX", "et", "eu", "fa", "fi", "fil",
  "fr", "fr-CA", "ga", "gl", "gu", "ha", "he", "hi", "hr", "hu", "hy", "id", "ig", "is", "it", "ja", "ka", "kk", "km", "kn", "ko", "lt", "lv",
  "mk", "ml", "mr", "ms", "my", "nb", "ne", "nl", "pa", "pl", "pt", "pt-BR", "pt-PT", "ro", "ru", "si", "sk", "sl", "sq", "sr", "sv", "sw",
  "ta", "te", "th", "tr", "uk", "ur", "uz", "vi", "yo", "zh-Hans", "zh-Hant", "zu",
] as const;

const uiLanguage = () => {
  try {
    return new Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return "en";
  }
};

/** The canonical form of a BCP 47 tag ("pt-br" → "pt-BR"), or null when it is not one. */
export function canonicalTag(text: string): string | null {
  const t = text.trim().replace(/_/g, "-");
  if (!t || t.length > 35) return null;
  try {
    return Intl.getCanonicalLocales(t)[0] ?? null;
  } catch {
    return null;
  }
}

const names = new Map<string, Intl.DisplayNames | null>();
function displayNames(locale: string): Intl.DisplayNames | null {
  if (!names.has(locale)) {
    try {
      names.set(locale, new Intl.DisplayNames([locale], { type: "language", fallback: "none" }));
    } catch {
      names.set(locale, null);
    }
  }
  return names.get(locale)!;
}

/** A tag's name in `inLanguage` (the interface's by default): "fr" → "French". Undefined when unknown. */
export function languageName(tag: string, inLanguage = uiLanguage()): string | undefined {
  try {
    const n = displayNames(inLanguage)?.of(tag);
    return n && n !== tag ? n : undefined;
  } catch {
    return undefined;
  }
}

/** A tag's name in its own language: "fr" → "français", capitalised as a list shows it ("Français"). */
export function endonym(tag: string): string | undefined {
  const n = languageName(tag, tag);
  return n ? n.charAt(0).toLocaleUpperCase(tag) + n.slice(1) : undefined;
}

/**
 * Whether typed text is a language to offer: a valid tag whose language is known, or whose
 * language subtag is a plain two- or three-letter code (so "english" is not taken for a tag).
 */
export function offerableTag(text: string): string | null {
  const tag = canonicalTag(text);
  if (!tag) return null;
  const lang = tag.split("-")[0]!;
  return languageName(lang, "en") || /^[a-z]{2,3}$/.test(lang) ? tag : null;
}

/** A language as a Select row: "French", then "Français · fr" muted. */
export function languageOption(tag: string): SelectOption {
  const name = languageName(tag);
  const own = endonym(tag);
  const label = name ?? own ?? tag;
  const meta = own && own.toLocaleLowerCase() !== label.toLocaleLowerCase() ? `${own} · ${tag}` : tag;
  return { value: tag, label, meta, keywords: [own, languageName(tag, "en")].filter(Boolean).join(" ") };
}

/** The common languages and `extra` ones (current values), sorted by name, without duplicates. */
export function languageOptions(extra: readonly string[] = []): SelectOption[] {
  const tags = [...new Set<string>([...COMMON_LANGUAGES, ...extra.filter(Boolean)])];
  return tags.map(languageOption).sort((a, b) => a.label.localeCompare(b.label));
}
