import * as React from "react";
import { Search, X } from "lucide-react";
import { ActionButton } from "@/components/ui/action-button";
import { cn } from "@/lib/utils";

type Props = {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  inputClassName?: string;
  size?: "default" | "compact";
  autoFocus?: boolean;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onSubmit?: () => void;
  ariaLabel?: string;
};

/** Keep typed text visible instantly, but debounce notifying the parent by a
 * short interval: on large catalogs every keystroke re-runs the full filter
 * pipeline and re-renders the whole channel grid, which janks weak machines. */
const NOTIFY_DEBOUNCE_MS = 150;

export function SearchBox({
  value,
  onChange,
  placeholder,
  className,
  inputClassName,
  size = "default",
  autoFocus,
  inputRef,
  onSubmit,
  ariaLabel,
}: Props) {
  const [draft, setDraft] = React.useState(value);
  const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(() => {
    setDraft(value);
  }, [value]);
  React.useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  const notify = (next: string, immediate = false) => {
    setDraft(next);
    if (timer.current) clearTimeout(timer.current);
    if (immediate) {
      timer.current = null;
      onChange(next);
      return;
    }
    timer.current = setTimeout(() => {
      timer.current = null;
      onChange(next);
    }, NOTIFY_DEBOUNCE_MS);
  };
  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    // Commit the pending text immediately instead of waiting for the timer.
    notify(draft, true);
    onSubmit?.();
  };
  return (
    <form
      className={cn(
        "youtv-search",
        size === "compact" && "is-compact",
        className,
      )}
      onSubmit={submit}
      role="search"
    >
      <span className="youtv-search-icon" aria-hidden="true">
        <Search size={size === "compact" ? 16 : 18} />
      </span>
      <input
        ref={inputRef}
        value={draft}
        autoFocus={autoFocus}
        onChange={(e) => notify(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel || placeholder || "Search"}
        className={cn("youtv-search-input", inputClassName)}
        autoComplete="off"
        spellCheck={false}
      />
      {draft ? (
        <ActionButton
          className="youtv-search-clear"
          onClick={() => notify("", true)}
          aria-label="Clear search"
        >
          <X size={size === "compact" ? 15 : 16} />
        </ActionButton>
      ) : (
        <span className="youtv-search-hint" aria-hidden="true">
          /
        </span>
      )}
    </form>
  );
}
