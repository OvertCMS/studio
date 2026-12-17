/**
 * Language pickers: LanguageSelect, one BCP 47 language from a searchable list ("French",
 * "Français · fr" muted), the common ones first and any other valid tag typed in; and
 * LanguagesField, a site's main language and its others as rows, with "Add language". Logic:
 * ui/languages.ts. Styles: styles/shell.css.
 */
import { Badge, Button, cx } from "./controls";
import { Icon } from "./Icon";
import { Select, dataOf, type DataProps } from "./Select";
import { languageOption, languageOptions, offerableTag } from "./languages";

export interface LanguageSelectProps extends DataProps {
  /** A BCP 47 tag, or "" for none. */
  value: string;
  onChange: (tag: string) => void;
  look?: "field" | "inline";
  size?: "sm" | "md";
  id?: string;
  label?: string;
  /** Shown while none is chosen. Default "Choose a language". */
  placeholder?: string;
  disabled?: boolean;
  /** Tags not to offer (the ones a list has already). */
  exclude?: readonly string[];
  /** What the closed button shows instead of the language ("Add language"). */
  display?: string;
  icon?: string;
  chevron?: boolean;
  placement?: "bottom-start" | "bottom-end";
  className?: string;
}

/** One language (see the file's comment). */
export function LanguageSelect(props: LanguageSelectProps) {
  const { value, onChange, look = "field", size, id, label, placeholder = "Choose a language", disabled, exclude = [], display, icon, chevron, placement, className, ...rest } = props;
  const options = languageOptions(value ? [value] : []).filter((o) => o.value === value || !exclude.includes(o.value));
  return (
    <Select<string>
      value={value}
      options={options}
      onChange={onChange}
      look={look}
      size={size}
      id={id}
      label={label}
      placeholder={placeholder}
      disabled={disabled}
      search
      searchPlaceholder="Search languages, or type a code"
      extra={(q) => {
        const tag = offerableTag(q);
        return tag && !exclude.includes(tag) ? languageOption(tag) : null;
      }}
      display={display}
      icon={icon}
      chevron={chevron}
      placement={placement}
      panelWidth={300}
      className={className}
      empty="No language by that name or code"
      {...dataOf(rest)}
    />
  );
}

/**
 * A site's languages: the main one first, marked Default, then the others, each removable or
 * made the default; "Add language" below. `onChange` gets the new main language and the full
 * list, main one first.
 */
export function LanguagesField({ defaultLocale, locales, onChange, disabled, max = 50, id }: { defaultLocale: string; locales: readonly string[]; onChange: (next: { defaultLocale: string; locales: string[] }) => void; disabled?: boolean; max?: number; id?: string }) {
  const all = [defaultLocale, ...locales.filter((l) => l && l !== defaultLocale)].filter(Boolean);
  return (
    <div className="lang-field" id={id} data-languages={all.join(",")}>
      <ul className="lang-list" aria-label="Languages">
        {all.map((tag) => {
          const o = languageOption(tag);
          const main = tag === defaultLocale;
          return (
            <li key={tag} className={cx("lang-row", main && "main")} data-language={tag}>
              <span className="lang-name">{o.label}</span>
              <span className="lang-meta">{o.meta}</span>
              {main ? (
                <Badge>Default</Badge>
              ) : (
                <>
                  <Button kind="quiet" size="sm" disabled={disabled} onClick={() => onChange({ defaultLocale: tag, locales: [tag, ...all.filter((x) => x !== tag)] })} data-language-default={tag}>
                    Make default
                  </Button>
                  <button type="button" className="lang-remove" aria-label={`Remove ${o.label}`} data-tip="Remove" disabled={disabled} onClick={() => onChange({ defaultLocale, locales: all.filter((x) => x !== tag) })} data-language-remove={tag}>
                    <Icon name="x" size={14} />
                  </button>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {all.length < max && (
        <LanguageSelect
          value=""
          onChange={(tag) => onChange({ defaultLocale: defaultLocale || tag, locales: [...all, tag] })}
          exclude={all}
          look="inline"
          icon="plus"
          chevron={false}
          display="Add language"
          label="Add language"
          placement="bottom-start"
          disabled={disabled}
          className="lang-add"
          data-language-add=""
        />
      )}
    </div>
  );
}
