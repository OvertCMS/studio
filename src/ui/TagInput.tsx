/** A list of short strings as chips: type and press Enter (or a comma) to add, Backspace to remove the last. */
import { useState } from "react";
import { Icon } from "./Icon";

export function TagInput({ value, onChange, max, label = "Add an item" }: { value: string[]; onChange: (v: string[]) => void; max?: number; label?: string }) {
  const [text, setText] = useState("");
  const add = () => {
    const t = text.trim().replace(/,$/, "");
    if (!t || value.includes(t) || (max && value.length >= max)) {
      setText("");
      return;
    }
    onChange([...value, t]);
    setText("");
  };
  return (
    <div className="tags">
      {value.map((tag, i) => (
        <span key={`${tag}-${i}`} className="chip">
          <span className="chip-label">{tag}</span>
          <button type="button" className="chip-btn" data-tip={`Remove ${tag}`} aria-label={`Remove ${tag}`} onClick={() => onChange(value.filter((_, j) => j !== i))}>
            <Icon name="x" size={11} />
          </button>
        </span>
      ))}
      <input
        className="tags-input"
        value={text}
        aria-label={label}
        placeholder={value.length ? "Add…" : "Type and press Enter"}
        onChange={(e) => (e.target.value.endsWith(",") ? (setText(e.target.value), setTimeout(add)) : setText(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          } else if (e.key === "Backspace" && !text && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={add}
      />
    </div>
  );
}
