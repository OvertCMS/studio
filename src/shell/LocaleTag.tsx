/**
 * The small muted language code ("FR") after the name of an entry in another language than the
 * site's default, in Changes and the Publish dialog. Nothing on a single-language site, or for an
 * entry in the default language.
 */
import { useStore, type Entry } from "../lib/store";
import "../styles/languages.css";

/** A language's English name ("French"), or the code. */
export function languageLabel(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function LocaleTag({ entry }: { entry: Entry }) {
  const s = useStore();
  if (!s.multilingual || s.inDefaultLocale(entry)) return null;
  const code = s.localeOf(entry);
  return (
    <abbr className="locale-tag" data-tip={languageLabel(code)} aria-label={languageLabel(code)} data-locale-tag={code}>
      {code.toUpperCase()}
    </abbr>
  );
}
